export const CELL_SIZE_METERS = 50;
export const BASE_LAT = 17.4675;
export const BASE_LNG = 78.3071;

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

export function metersPerDegreeLatitude(latitude: number) {
  const lat = toRadians(latitude);

  return (
    111132.92 -
    559.82 * Math.cos(2 * lat) +
    1.175 * Math.cos(4 * lat) -
    0.0023 * Math.cos(6 * lat)
  );
}

export function metersPerDegreeLongitude(latitude: number) {
  const lat = toRadians(latitude);

  return (
    111412.84 * Math.cos(lat) -
    93.5 * Math.cos(3 * lat) +
    0.118 * Math.cos(5 * lat)
  );
}

export function distanceMeters(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number }
) {
  const averageLatitude = (from.latitude + to.latitude) / 2;
  const dx =
    (to.longitude - from.longitude) * metersPerDegreeLongitude(averageLatitude);
  const dy =
    (to.latitude - from.latitude) * metersPerDegreeLatitude(averageLatitude);

  return Math.sqrt(dx * dx + dy * dy);
}

export function coordinateToCell(latitude: number, longitude: number) {
  const averageLatitude = (latitude + BASE_LAT) / 2;
  const xMeters =
    (longitude - BASE_LNG) * metersPerDegreeLongitude(averageLatitude);
  const yMeters =
    (latitude - BASE_LAT) * metersPerDegreeLatitude(averageLatitude);

  return {
    cellX: Math.floor(xMeters / CELL_SIZE_METERS),
    cellY: Math.floor(yMeters / CELL_SIZE_METERS),
  };
}

export function cellToBounds(
  cellX: number,
  cellY: number
): [[number, number], [number, number]] {
  const lat = BASE_LAT + (cellY * CELL_SIZE_METERS) / metersPerDegreeLatitude(BASE_LAT);
  const lng =
    BASE_LNG +
    (cellX * CELL_SIZE_METERS) / metersPerDegreeLongitude((BASE_LAT + lat) / 2);

  const height = CELL_SIZE_METERS / metersPerDegreeLatitude(lat);
  const width = CELL_SIZE_METERS / metersPerDegreeLongitude(lat);

  return [
    [lat, lng],
    [lat + height, lng + width],
  ];
}
