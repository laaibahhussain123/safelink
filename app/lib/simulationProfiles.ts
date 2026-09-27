import { distanceMeters } from "./geo";

export type AreaProfile = {
  area: string;
  zone: string;
  latitude: number;
  longitude: number;
  fireRisk: number;
  responseMinutes: number;
  commonCause: string;
  avgTemp?: number;
  maxTemp?: number;
  avgHumidity?: number;
  avgWind?: number;
  avgRain?: number;
};

export const AREA_PROFILES: AreaProfile[] = [
  { area: "Abids", zone: "Old City", latitude: 17.3858, longitude: 78.4737, fireRisk: 1.648, responseMinutes: 5.01, commonCause: "Electrical Short Circuit" },
  { area: "Ameerpet", zone: "Commercial", latitude: 17.4374, longitude: 78.4487, fireRisk: 1.306, responseMinutes: 4.95, commonCause: "Cause Undetermined", avgTemp: 28.16, maxTemp: 36.6, avgHumidity: 61.6, avgWind: 4.22, avgRain: 2.78 },
  { area: "Banjara Hills", zone: "Residential", latitude: 17.4138, longitude: 78.4394, fireRisk: 0.861, responseMinutes: 5, commonCause: "Cause Undetermined" },
  { area: "Begumpet", zone: "Commercial", latitude: 17.4432, longitude: 78.4682, fireRisk: 1.106, responseMinutes: 4.99, commonCause: "Cause Undetermined" },
  { area: "Charminar", zone: "Old City", latitude: 17.3616, longitude: 78.4747, fireRisk: 1.709, responseMinutes: 4.96, commonCause: "Electrical Short Circuit", avgTemp: 28.66, maxTemp: 37.35, avgHumidity: 61.72, avgWind: 4.88, avgRain: 2.86 },
  { area: "Dilsukhnagar", zone: "Suburban", latitude: 17.3688, longitude: 78.5272, fireRisk: 1.321, responseMinutes: 5.05, commonCause: "Electrical Short Circuit" },
  { area: "Gachibowli", zone: "IT Hub", latitude: 17.4401, longitude: 78.3489, fireRisk: 0.819, responseMinutes: 4.92, commonCause: "Cause Undetermined" },
  { area: "Hitech City", zone: "IT Hub", latitude: 17.4476, longitude: 78.371, fireRisk: 0.757, responseMinutes: 5.05, commonCause: "Unattended Flame / Stove" },
  { area: "Jubilee Hills", zone: "Residential", latitude: 17.4314, longitude: 78.4063, fireRisk: 0.85, responseMinutes: 4.89, commonCause: "Cause Undetermined" },
  { area: "Kondapur", zone: "Suburban", latitude: 17.4605, longitude: 78.361, fireRisk: 0.887, responseMinutes: 5.01, commonCause: "Cause Undetermined" },
  { area: "Kukatpally", zone: "Suburban", latitude: 17.4849, longitude: 78.3996, fireRisk: 1.117, responseMinutes: 5.02, commonCause: "Cause Undetermined" },
  { area: "LB Nagar", zone: "Suburban", latitude: 17.3473, longitude: 78.5528, fireRisk: 1.142, responseMinutes: 4.93, commonCause: "Unattended Flame / Stove" },
  { area: "Madhapur", zone: "IT Hub", latitude: 17.4418, longitude: 78.391, fireRisk: 0.81, responseMinutes: 4.85, commonCause: "Electrical Short Circuit" },
  { area: "Miyapur", zone: "Suburban", latitude: 17.4948, longitude: 78.3553, fireRisk: 0.931, responseMinutes: 4.92, commonCause: "Cause Undetermined" },
  { area: "Nampally", zone: "Old City", latitude: 17.3812, longitude: 78.4706, fireRisk: 1.53, responseMinutes: 5.02, commonCause: "Cause Undetermined", avgTemp: 28.52, maxTemp: 36.9, avgHumidity: 62.16, avgWind: 7.71, avgRain: 2.96 },
  { area: "Secunderabad", zone: "Commercial", latitude: 17.4399, longitude: 78.4983, fireRisk: 1.37, responseMinutes: 4.98, commonCause: "Cause Undetermined", avgTemp: 28.28, maxTemp: 36.8, avgHumidity: 63, avgWind: 5.82, avgRain: 3.11 },
];

export const GAS_BASELINE = {
  averageResponseMinutes: 4.03,
  severityDistribution: { low: 0.047, moderate: 0.892, high: 0.061 },
  moderateLeakShare: 0.892,
};

export const INTRUSION_BASELINE = {
  attackProbability: 0.336,
  falseAlarmProbability: 0.664,
  mitmAttackShare: 0.79,
  dosAttackShare: 0.21,
  offDeviceAttackShare: 0.104,
};

export function nearestAreaProfile(latitude: number, longitude: number) {
  return AREA_PROFILES.reduce((nearest, profile) => {
    const distance = distanceMeters(
      { latitude, longitude },
      { latitude: profile.latitude, longitude: profile.longitude }
    );

    return distance < nearest.distance ? { profile, distance } : nearest;
  }, { profile: AREA_PROFILES[0], distance: Number.POSITIVE_INFINITY }).profile;
}

export function fireBehavior(profile: AreaProfile, severity: number) {
  const areaRiskMultiplier = Math.min(1.6, Math.max(0.75, profile.fireRisk / 1.2));
  const heatMultiplier = profile.maxTemp && profile.maxTemp > 36.5 ? 1.08 : 1;
  const rainMultiplier = profile.avgRain && profile.avgRain > 2.8 ? 0.92 : 1;
  const severityMultiplier = severity === 3 ? 1.25 : severity === 2 ? 1 : 0.82;
  const risk = Math.round(45 * areaRiskMultiplier * heatMultiplier * severityMultiplier);

  return {
    risk: Math.min(100, Math.max(30, risk)),
    decay: Math.min(0.9, Math.max(0.58, 0.66 * areaRiskMultiplier * rainMultiplier)),
    responseMinutes: profile.responseMinutes,
    cause: profile.commonCause,
  };
}

export function gasBehavior(profile: AreaProfile, severity: number) {
  const wind = profile.avgWind ?? 5;
  const humidity = profile.avgHumidity ?? 62;
  const windDispersal = wind > 7 ? 0.82 : wind < 4.5 ? 1.12 : 1;
  const humidityDampening = humidity > 64 ? 0.94 : 1;
  const severityMultiplier = severity === 3 ? 1.2 : severity === 2 ? 1 : 0.72;
  const risk = Math.round(52 * severityMultiplier * windDispersal * humidityDampening);

  return {
    risk: Math.min(95, Math.max(25, risk)),
    decay: Math.min(0.86, Math.max(0.5, 0.62 * windDispersal)),
    responseMinutes: GAS_BASELINE.averageResponseMinutes,
    cause: "Natural/LP gas leak baseline",
  };
}

export function intrusionBehavior() {
  const isFalseAlarm = Math.random() < INTRUSION_BASELINE.falseAlarmProbability;
  const attackType =
    Math.random() < INTRUSION_BASELINE.dosAttackShare ? "dos" : "mitm";

  return {
    isFalseAlarm,
    attackType: isFalseAlarm ? "normal" : attackType,
    radiusMeters: isFalseAlarm ? 70 : attackType === "dos" ? 180 : 120,
    riskScore: isFalseAlarm ? 20 : 100,
  };
}
