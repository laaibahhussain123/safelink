/**
 * Single source of truth for how far (in metres) an incident is considered
 * relevant to a resident. Used both for SMS alerts and the resident incident feed.
 */
export function alertRadiusMeters(incidentType: string, severity: number) {
  const level = Math.min(3, Math.max(1, Math.round(Number(severity) || 1)));

  if (incidentType === "intrusion") return 120;
  if (incidentType === "water") return 60; // the home and its immediate neighbours
  if (incidentType === "gas") return level === 3 ? 300 : level === 2 ? 200 : 120;
  return level === 3 ? 360 : level === 2 ? 240 : 140;
}
