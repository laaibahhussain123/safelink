/**
 * Physics-based spread forecasts. Two published, peer-reviewed models, no training data needed.
 *
 * 1. FIRE: Hamada urban fire rate-of-spread model, version 1 (with WIRC-SJSU wind-direction ellipse).
 *    Ported line-for-line from FireBench (github.com/wirc-sjsu/firebench, Apache-2.0),
 *    firebench/ros_models/surface_for_urban.py -> Hamada_1.hamada_1.
 *
 * 2. GAS: Gaussian plume dispersion (ground-level point source with ground reflection),
 *    Briggs (1973) urban dispersion coefficients for Pasquill stability classes.
 *
 * These are forecasts, not measurements: building size and the leak rate are estimates (see spreadForecast route).
 */

/* ------------------------------------------------------------------ fire: Hamada 1 */

/**
 * Urban fire rate of spread [m/s] in the direction (nx, ny) (unit vector, x = east, y = north).
 * @param sideLength  building side length [m]
 * @param separation  gap between buildings [m]
 * @param windU       wind blowing TOWARD east [m/s]
 * @param windV       wind blowing TOWARD north [m/s]
 * @param fireResistantRatio share of fire-resistant (RCC) buildings, model default 0.6
 */
export function hamadaRos(
  sideLength: number,
  separation: number,
  windU: number,
  windV: number,
  nx: number,
  ny: number,
  fireResistantRatio = 0.6
) {
  const a = sideLength;
  const d = separation;
  const r = fireResistantRatio;
  const wind = Math.hypot(windU, windV);

  // minutes for the fire to cross one building + gap: downwind, orthogonal, upwind
  const tD =
    ((1 - r) * (3 + 0.375 * a + (8 * d) / (25 + 2.5 * wind)) + r * (5 + 0.625 * a + (16 * d) / (25 + 2.5 * wind))) /
    (1.5 * (1 + 0.1 * wind + 0.007 * wind ** 2));
  const tO =
    ((1 - r) * (3 + 0.375 * a + (8 * d) / (5 + 0.25 * wind)) + r * (5 + 0.625 * a + (16 * d) / (5 + 0.25 * wind))) /
    (1 + 0.005 * wind ** 2);
  const tU =
    ((1 - r) * (3 + 0.375 * a + (8 * d) / (5 + 0.2 * wind)) + r * (5 + 0.625 * a + (16 * d) / (5 + 0.2 * wind))) /
    (1 + 0.002 * wind ** 2);

  const rosD = (a + d) / tD;
  const rosO = (a + d) / tO;
  const rosU = (a + d) / tU;

  // ellipse: k = cos(angle between spread direction and wind)
  const k = wind > 0 ? (nx * windU + ny * windV) / wind : 1;
  if (k >= 0) {
    const e = (rosD - rosO) / rosD;
    const aEllipse = rosD ** 2 / (2 * rosD - rosO);
    return (aEllipse * (1 - e ** 2)) / (1 - e * k) / 60;
  }
  return (rosO * rosU) / Math.sqrt(rosU ** 2 * (1 - k ** 2) + rosO ** 2 * k ** 2) / 60;
}

/* ------------------------------------------------------------------ gas: Gaussian plume */

export type Stability = "A-B" | "C" | "D" | "E-F";

/** Briggs urban sigma_y, sigma_z [m] at downwind distance x [m]. */
function briggsUrban(x: number, s: Stability) {
  switch (s) {
    case "A-B":
      return { sy: 0.32 * x * (1 + 0.0004 * x) ** -0.5, sz: 0.24 * x * (1 + 0.001 * x) ** 0.5 };
    case "C":
      return { sy: 0.22 * x * (1 + 0.0004 * x) ** -0.5, sz: 0.2 * x };
    case "D":
      return { sy: 0.16 * x * (1 + 0.0004 * x) ** -0.5, sz: 0.14 * x * (1 + 0.0003 * x) ** -0.5 };
    case "E-F":
      return { sy: 0.11 * x * (1 + 0.0004 * x) ** -0.5, sz: 0.08 * x * (1 + 0.0015 * x) ** -0.5 };
  }
}

/** Simplified Pasquill class from wind speed and day/night (no cloud data). */
export function stabilityClass(windSpeed: number, isDay: boolean): Stability {
  if (isDay) return windSpeed < 2 ? "A-B" : windSpeed < 5 ? "C" : "D";
  return windSpeed < 3 ? "E-F" : "D";
}

/**
 * Ground-level concentration [g/m^3] at (x downwind, y crosswind) metres from a leak of q g/s.
 * Source and receptor heights in metres (ground reflection included).
 */
export function plumeConcentration(
  q: number,
  windSpeed: number,
  x: number,
  y: number,
  stability: Stability,
  sourceHeight = 1,
  receptorHeight = 1.5
) {
  if (x <= 0.5) return 0;
  const u = Math.max(1, windSpeed); // the plume model breaks down in calm air: floor at 1 m/s
  const { sy, sz } = briggsUrban(x, stability);
  const lateral = Math.exp(-(y ** 2) / (2 * sy ** 2));
  const vertical =
    Math.exp(-((receptorHeight - sourceHeight) ** 2) / (2 * sz ** 2)) +
    Math.exp(-((receptorHeight + sourceHeight) ** 2) / (2 * sz ** 2));
  return (q / (2 * Math.PI * u * sy * sz)) * lateral * vertical;
}

/** LPG (propane) ppm -> g/m^3 at 25 °C. */
export const lpgPpmToGm3 = (ppm: number) => (ppm * 44.1) / 24.45 / 1000;

/**
 * Downwind length [m] and half-width [m] at each distance of the zone where concentration >= limit.
 * Returned as an outline in local metres (x downwind, y crosswind), ready to rotate onto the map.
 */
export function plumeOutline(q: number, windSpeed: number, stability: Stability, limitGm3: number, maxX = 800) {
  const right: [number, number][] = [];
  let reach = 0;
  for (let x = 1; x <= maxX; x += x < 20 ? 1 : x < 100 ? 4 : 10) {
    const c0 = plumeConcentration(q, windSpeed, x, 0, stability);
    if (c0 < limitGm3) {
      if (reach > 0) break;
      continue;
    }
    // solve lateral Gaussian for the half-width where c = limit
    const { sy } = briggsUrban(x, stability);
    const halfWidth = sy * Math.sqrt(2 * Math.log(c0 / limitGm3));
    right.push([x, halfWidth]);
    reach = x;
  }
  if (!right.length) return { reach: 0, outline: [] as [number, number][] };
  const outline: [number, number][] = [[0, 0], ...right.map(([x, w]) => [x, -w] as [number, number])];
  outline.push(...right.slice().reverse().map(([x, w]) => [x, w] as [number, number]));
  return { reach, outline };
}
