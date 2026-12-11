"use client";

import {
  MapContainer,
  TileLayer,
  CircleMarker,
  Circle,
  Popup,
  Polyline,
  Rectangle,
  Pane,
  Polygon,
  useMap,
} from "react-leaflet";
import L, { type LatLngExpression, type LatLngTuple } from "leaflet";
import { useEffect, useMemo, useRef, useState } from "react";
import "leaflet/dist/leaflet.css";
import { cellToBounds } from "../lib/geo";
import type { EmergencyFacility, EmergencyResponse } from "../lib/emergencyTypes";
import type { AffectedHousehold, SimulationState } from "../lib/simulationState";
import ResponseVehicles, { type VehicleRoute } from "./ResponseVehicles";
import type { SpreadForecast } from "./SpreadForecastPanel";

type Household = {
  node_id: string;
  node_number?: number | null;
  latitude: number;
  longitude: number;
};

type UserLocation = {
  latitude: number;
  longitude: number;
  accuracy: number;
  updatedAt?: number;
  timestamp?: number;
};

type MapViewProps = {
  state: SimulationState | null;
  emergency?: EmergencyResponse[] | null;
  selectedNodeId?: string;
  selectedHousehold?: Household | null;
  hiddenIncidentIds?: string[];
  /** When set, only these incidents are drawn (resident view). */
  incidentFilter?: string[];
  onNodeSelect?: (nodeId: string) => void;
  responseView?: "simulator" | "resident";
  /** Extra household nodes to show for context (grey dots), e.g. the resident's neighbourhood. */
  contextNodes?: Household[];
  /** Nearby facilities to always show (resident view), even when there is no incident. */
  contextFacilities?: ContextFacility[];
  /** Latest GPS reading from the page (shown even if live tracking is unavailable). */
  gpsFix?: UserLocation | null;
  /** Physics spread forecast (Hamada fire rings, Gaussian gas plume) drawn as dashed outlines. */
  forecast?: SpreadForecast[];
};

type ContextFacility = {
  id: string;
  name: string;
  kind: EmergencyFacility["kind"];
  latitude: number;
  longitude: number;
  phone?: string;
  distanceMeters?: number;
};

const MAX_ZOOM = 19;

const FACILITY_COLOR: Record<EmergencyFacility["kind"], string> = {
  ambulance: "#54a399",
  hospital: "#16a34a",
  police_station: "#2563eb",
  fire_station: "#f97316",
};

const FACILITY_LABEL: Record<EmergencyFacility["kind"], string> = {
  ambulance: "Nearest ambulance",
  hospital: "Nearest hospital",
  police_station: "Nearest police station",
  fire_station: "Nearest fire station",
};

function FocusController({
  household,
  fitPositions,
  fitKey,
  userLocation,
}: {
  household?: Household | null;
  fitPositions: LatLngTuple[];
  fitKey: string;
  userLocation?: UserLocation | null;
}) {
  const map = useMap();
  const lastFit = useRef("");
  const lastNode = useRef("");
  const userMoved = useRef(false);
  const controlsRef = useRef<HTMLDivElement>(null);

  // Any wheel / drag / pinch / zoom-button press by the user means "leave my view alone".
  useEffect(() => {
    const container = map.getContainer();
    const markMoved = () => {
      userMoved.current = true;
    };
    container.addEventListener("wheel", markMoved, { passive: true });
    container.addEventListener("pointerdown", markMoved);
    container.addEventListener("touchstart", markMoved, { passive: true });
    return () => {
      container.removeEventListener("wheel", markMoved);
      container.removeEventListener("pointerdown", markMoved);
      container.removeEventListener("touchstart", markMoved);
    };
  }, [map]);

  useEffect(() => {
    if (controlsRef.current) {
      L.DomEvent.disableClickPropagation(controlsRef.current);
      L.DomEvent.disableScrollPropagation(controlsRef.current);
    }
  }, []);

  const fitRoutes = () => {
    if (fitPositions.length >= 2) {
      map.fitBounds(fitPositions, { animate: true, padding: [50, 50], maxZoom: 17 });
    }
  };

  // Auto-fit only ONCE per new incident, and never after the user has moved or zoomed the map.
  useEffect(() => {
    if (!fitKey || fitKey === lastFit.current || fitPositions.length < 2) return;
    lastFit.current = fitKey;
    userMoved.current = false;
    map.fitBounds(fitPositions, { animate: true, padding: [50, 50], maxZoom: 17 });
  }, [fitKey, fitPositions, map]);

  // Centre on a newly selected node (only when the node actually changes).
  useEffect(() => {
    if (!household || household.node_id === lastNode.current) return;
    lastNode.current = household.node_id;
    if (!userMoved.current || !fitKey) {
      map.setView([household.latitude, household.longitude], 17, { animate: true });
    }
  }, [fitKey, household, map]);

  const buttonClass =
    "block w-full border-b border-[#cfc5b2] bg-white px-3 py-2 text-left text-[11px] font-black uppercase tracking-[0.08em] text-[#101018] last:border-b-0 hover:bg-[#f7f3ea]";

  return (
    <div className="leaflet-top leaflet-right">
      <div ref={controlsRef} className="leaflet-control leaflet-bar overflow-hidden">
        {fitPositions.length >= 2 && (
          <button type="button" className={buttonClass} onClick={fitRoutes}>
            Show routes
          </button>
        )}
        {household && (
          <button
            type="button"
            className={buttonClass}
            onClick={() => map.setView([household.latitude, household.longitude], 18, { animate: true })}
          >
            {userLocation ? "My node" : "Selected node"}
          </button>
        )}
        {userLocation && (
          <button
            type="button"
            className={buttonClass}
            onClick={() =>
              map.setView([userLocation.latitude, userLocation.longitude], 18, { animate: true })
            }
          >
            My location
          </button>
        )}
      </div>
    </div>
  );
}

export default function MapView({
  state,
  emergency,
  selectedNodeId,
  selectedHousehold,
  hiddenIncidentIds = [],
  incidentFilter,
  onNodeSelect,
  responseView = "simulator",
  contextNodes,
  contextFacilities,
  gpsFix,
  forecast,
}: MapViewProps) {
  const [liveLocation, setUserLocation] = useState<UserLocation | null>(null);
  // Prefer the most accurate of: live tracking vs. the page's explicit GPS reading.
  const userLocation =
    liveLocation && gpsFix
      ? liveLocation.accuracy <= gpsFix.accuracy
        ? liveLocation
        : gpsFix
      : liveLocation ?? gpsFix ?? null;

  const isVisible = useMemo(() => {
    const hidden = new Set(hiddenIncidentIds);
    const only = incidentFilter ? new Set(incidentFilter) : null;
    return (incidentId: string) => !hidden.has(incidentId) && (!only || only.has(incidentId));
  }, [hiddenIncidentIds, incidentFilter]);

  // Live GPS dot is only useful for residents.
  useEffect(() => {
    if (responseView !== "resident" || !("geolocation" in navigator)) return;

    const watchId = navigator.geolocation.watchPosition(
      (position) =>
        setUserLocation({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: position.coords.accuracy,
          updatedAt: position.timestamp,
        }),
      (error) => console.warn("SafeLink GPS tracking unavailable:", error.message),
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 12000 }
    );

    return () => navigator.geolocation.clearWatch(watchId);
  }, [responseView]);

  const cells = useMemo(
    () => (state?.cells ?? []).filter((cell) => isVisible(cell.incident_id)),
    [state, isVisible]
  );
  const affected = useMemo(
    () => (state?.affected ?? []).filter((item) => isVisible(item.incident_id)),
    [state, isVisible]
  );
  const incidents = useMemo(
    () => (state?.incidents ?? []).filter((incident) => isVisible(incident.incident_id)),
    [state, isVisible]
  );
  const responses = useMemo(
    () => (emergency ?? []).filter((response) => isVisible(response.incident_id)),
    [emergency, isVisible]
  );

  const facilities = useMemo(
    () =>
      responses.flatMap((response) =>
        [response.hospital, response.fireStation, response.policeStation, response.ambulance]
          .filter((facility): facility is EmergencyFacility => Boolean(facility))
          .map((facility) => ({ response, facility }))
      ),
    [responses]
  );

  const routes = facilities.filter(({ facility }) => facility.showRoute && facility.route);

  const vehicleRoutes: VehicleRoute[] = routes
    .filter(({ facility }) => !facility.route!.approximate)
    .map(({ response, facility }) => ({
      key: `${response.incident_id}-${facility.kind}-${facility.id}`,
      kind: facility.kind,
      name: facility.name,
      positions: facility.route!.positions,
      distanceMeters: facility.route!.distanceMeters,
      durationSeconds: facility.route!.durationSeconds,
      fromIncident: facility.routeFrom === "origin",
    }));

  // Re-fit only when the set of incidents with routes changes (not when a route redraws).
  const fitKey = Array.from(new Set(routes.map(({ response }) => response.incident_id))).join("|");
  const fitPositions = useMemo(
    () =>
      routes.flatMap(({ facility }) => facility.route!.positions as LatLngTuple[]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fitKey]
  );

  const households = useMemo(() => {
    const map = new Map<string, Household & Partial<AffectedHousehold>>();
    for (const item of affected) map.set(item.node_id, item);
    for (const incident of incidents) {
      if (incident.origin && !map.has(incident.origin.node_id)) {
        map.set(incident.origin.node_id, incident.origin);
      }
    }
    if (selectedHousehold) {
      map.set(selectedHousehold.node_id, { ...map.get(selectedHousehold.node_id), ...selectedHousehold });
    }
    return Array.from(map.values());
  }, [affected, incidents, selectedHousehold]);

  const center: LatLngExpression = selectedHousehold
    ? [selectedHousehold.latitude, selectedHousehold.longitude]
    : [17.4401, 78.3489];

  return (
    <MapContainer
      center={center}
      zoom={16}
      maxZoom={MAX_ZOOM}
      className="h-full w-full"
      preferCanvas
    >
      <FocusController
        household={selectedHousehold}
        fitPositions={fitPositions}
        fitKey={fitKey}
        userLocation={responseView === "resident" ? userLocation : null}
      />
      <TileLayer
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution="&copy; OpenStreetMap contributors"
        maxZoom={MAX_ZOOM}
        maxNativeZoom={19}
      />

      {(contextNodes ?? []).map((node) => (
        <CircleMarker
          key={`ctx-${node.node_id}`}
          center={[node.latitude, node.longitude]}
          radius={4}
          pathOptions={{ color: "#6b7280", fillColor: "#9ca3af", fillOpacity: 0.8, weight: 1 }}
        >
          <Popup>
            <strong>{node.node_number ? `Node ${node.node_number}` : `Node ${node.node_id.slice(0, 8)}`}</strong>
            <br />
            Neighbouring household node
          </Popup>
        </CircleMarker>
      ))}

      {(contextFacilities ?? [])
        .filter((facility) => !facilities.some(({ facility: f }) => f.id === facility.id))
        .map((facility) => (
          <CircleMarker
            key={`ctxf-${facility.id}`}
            center={[facility.latitude, facility.longitude]}
            radius={8}
            pathOptions={{ color: "#101018", fillColor: FACILITY_COLOR[facility.kind], fillOpacity: 0.85, weight: 2 }}
          >
            <Popup>
              <strong>{FACILITY_LABEL[facility.kind]}</strong>
              <br />
              {facility.name}
              {facility.distanceMeters !== undefined && (
                <>
                  <br />
                  {(facility.distanceMeters / 1000).toFixed(2)} km from your node
                </>
              )}
              {facility.phone && (
                <>
                  <br />
                  Phone: {facility.phone}
                </>
              )}
            </Popup>
          </CircleMarker>
        ))}

      {userLocation && (
        <>
          <Circle
            center={[userLocation.latitude, userLocation.longitude]}
            radius={Math.max(8, userLocation.accuracy)}
            pathOptions={{ color: "#0ea5e9", fillColor: "#0ea5e9", fillOpacity: 0.08, weight: 1 }}
          />
          <CircleMarker
            center={[userLocation.latitude, userLocation.longitude]}
            radius={7}
            pathOptions={{ color: "#ffffff", fillColor: "#0ea5e9", fillOpacity: 1, weight: 3 }}
          >
            <Popup>
              <strong>Your GPS position</strong>
              <br />
              Accuracy: ±{Math.round(userLocation.accuracy)} m
              {userLocation.accuracy > 500 && (
                <>
                  <br />
                  Approximate (Wi-Fi/IP based). Use a phone with GPS for a precise position.
                </>
              )}
            </Popup>
          </CircleMarker>
        </>
      )}

      {cells.map((cell) => (
        <Rectangle
          key={`${cell.incident_id}-${cell.cell_x}-${cell.cell_y}`}
          bounds={cellToBounds(cell.cell_x, cell.cell_y)}
          pathOptions={{
            color: "#dc474f",
            fillColor: "#dc474f",
            fillOpacity: Math.min(0.55, 0.12 + (cell.risk_level / 100) * 0.45),
            weight: 1,
          }}
        />
      ))}

      {(forecast ?? [])
        .filter((f) => isVisible(f.incidentId))
        .flatMap((f) =>
          f.type === "fire"
            ? f.rings.map((ring, i) => (
                <Polygon
                  key={`${f.incidentId}-ring-${ring.minutes}`}
                  positions={ring.polygon}
                  pathOptions={{ color: "#f97316", weight: 2, dashArray: "6 6", fillColor: "#f97316", fillOpacity: 0.06 + 0.04 * (2 - i) }}
                >
                  <Popup>
                    <strong>Fire forecast: {ring.minutes} min</strong>
                    <br />
                    Hamada urban spread model, live wind {f.wind.speed} m/s
                  </Popup>
                </Polygon>
              ))
            : f.zones
                .filter((z) => z.polygon.length > 2)
                .map((z) => (
                  <Polygon
                    key={`${f.incidentId}-gas-${z.ppm}`}
                    positions={z.polygon}
                    pathOptions={{
                      color: z.ppm >= 2000 ? "#dc474f" : "#7c3aed",
                      weight: 2,
                      dashArray: "4 4",
                      fillColor: z.ppm >= 2000 ? "#dc474f" : "#7c3aed",
                      fillOpacity: 0.18,
                    }}
                  >
                    <Popup>
                      <strong>{z.ppm >= 2000 ? "Explosion-risk zone (10% LEL)" : "Gas zone: no flames / switches (1% LEL)"}</strong>
                      <br />
                      Gaussian plume, reaches ~{z.reachM} m downwind
                    </Popup>
                  </Polygon>
                ))
        )}

      <Pane name="safelink-route-pane" style={{ zIndex: 450 }}>
        {routes.map(({ response, facility }) => (
          <Polyline
            key={`${response.incident_id}-${facility.id}-halo`}
            positions={facility.route!.positions}
            pathOptions={{ color: "#ffffff", weight: responseView === "resident" ? 11 : 9, opacity: 0.9 }}
          />
        ))}
        {routes.map(({ response, facility }) => (
          <Polyline
            key={`${response.incident_id}-${facility.id}-line`}
            positions={facility.route!.positions}
            pathOptions={{
              color: FACILITY_COLOR[facility.kind],
              weight: responseView === "resident" ? 6 : 5,
              opacity: 1,
              dashArray: facility.route!.approximate ? "10 8" : undefined,
            }}
          >
            <Popup>
              <strong>{FACILITY_LABEL[facility.kind]}</strong>
              <br />
              {facility.name}
              <br />
              {facility.route!.approximate
                ? `Straight-line ${(facility.route!.distanceMeters / 1000).toFixed(2)} km (road routing unavailable)`
                : `Road distance ${(facility.route!.distanceMeters / 1000).toFixed(2)} km`}
              {facility.route!.durationSeconds !== undefined && (
                <>
                  <br />
                  Est. drive: {Math.max(1, Math.round(facility.route!.durationSeconds / 60))} min
                </>
              )}
            </Popup>
          </Polyline>
        ))}
      </Pane>

      <ResponseVehicles routes={vehicleRoutes} />

      {facilities.map(({ response, facility }) => (
        <CircleMarker
          key={`${response.incident_id}-${facility.kind}-${facility.id}`}
          center={[facility.latitude, facility.longitude]}
          radius={10}
          pathOptions={{ color: "#101018", fillColor: FACILITY_COLOR[facility.kind], fillOpacity: 0.95, weight: 2 }}
        >
          <Popup>
            <strong>{FACILITY_LABEL[facility.kind]}</strong>
            <br />
            {facility.name}
            <br />
            Distance: {((facility.routeDistanceMeters ?? facility.distanceMeters) / 1000).toFixed(2)} km
            {facility.phone && (
              <>
                <br />
                Phone: {facility.phone}
              </>
            )}
          </Popup>
        </CircleMarker>
      ))}

      {households.map((house) => {
        const isSelected = house.node_id === selectedNodeId;
        const isOrigin = incidents.some((incident) => incident.origin_node_id === house.node_id);
        let color = "#54a399";
        let label = "No active incident";

        if (house.incident_type === "water") {
          color = "#2563eb";
          label = house.confirmed ? "Water leak origin" : "Water leak alert";
        } else if (house.incident_type === "intrusion") {
          color = house.confirmed ? "#7136c7" : "#f0d35f";
          label = house.confirmed ? "Intrusion origin" : "Intrusion alert";
        } else if (house.risk_level !== undefined) {
          if (house.risk_level > 75) {
            color = "#dc474f";
            label = "High environmental risk";
          } else if (house.risk_level > 45) {
            color = "#d9823b";
            label = "Medium environmental risk";
          } else {
            color = "#f0d35f";
            label = "Low environmental risk";
          }
        }

        return (
          <CircleMarker
            key={house.node_id}
            center={[house.latitude, house.longitude]}
            radius={isSelected ? 11 : isOrigin ? 10 : 7}
            pathOptions={{ color: "#101018", fillColor: color, fillOpacity: 0.95, weight: isSelected ? 4 : 2 }}
            eventHandlers={{ click: () => onNodeSelect?.(house.node_id) }}
          >
            <Popup>
              <strong>
                {house.node_number ? `Node ${house.node_number}` : `Node ${house.node_id.slice(0, 8)}`}
              </strong>
              <br />
              {isSelected
                ? responseView === "resident"
                  ? "Your household node."
                  : "Selected node."
                : isOrigin
                  ? "Incident origin."
                  : house.incident_id
                    ? "Nearby affected node."
                    : "Household node."}
              <br />
              Status: <strong>{label}</strong>
              {house.risk_level !== undefined && (
                <>
                  <br />
                  Risk level: <strong>{house.risk_level}</strong>
                </>
              )}
            </Popup>
          </CircleMarker>
        );
      })}
    </MapContainer>
  );
}
