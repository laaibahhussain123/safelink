export type EmergencyFacility = {
  id: string;
  name: string;
  kind: "hospital" | "fire_station" | "ambulance" | "police_station";
  latitude: number;
  longitude: number;
  phone?: string;
  emergency?: boolean;
  area?: string;
  hospital?: string;
  distanceMeters: number;
  routeDistanceMeters?: number;
  durationSeconds?: number;
  showRoute?: boolean;
  routeFrom?: "origin" | "facility";
  route?: {
    positions: [number, number][];
    distanceMeters: number;
    durationSeconds?: number;
    approximate: boolean;
  };
};

export type EmergencyResponse = {
  incident_id: string;
  incident_type?: string;
  origin: { node_id: string; latitude: number; longitude: number };
  hospital?: EmergencyFacility;
  ambulance?: EmergencyFacility;
  fireStation?: EmergencyFacility;
  policeStation?: EmergencyFacility;
  notifications: string[];
};
