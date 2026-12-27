const EARTH_RADIUS_KM = 6371;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Estimate ETA in seconds based on remaining distance and average urban speed (default 24 km/h).
 */
export function estimateEtaSeconds(distanceKm: number, speedKmh = 24): number {
  if (distanceKm <= 0.03) return 15;
  const travelSeconds = Math.round((distanceKm / speedKmh) * 3600);
  return Math.max(30, travelSeconds);
}

/**
 * Surge multiplier based on local demand-to-supply ratio.
 */
export function computeSurgeMultiplier(pendingOrders: number, availableRiders: number): number {
  if (pendingOrders <= 0) return 1.0;
  if (availableRiders <= 0) return 1.75;
  const ratio = pendingOrders / availableRiders;
  if (ratio <= 1.0) return 1.0;
  if (ratio <= 1.5) return 1.2;
  if (ratio <= 2.5) return 1.4;
  return 1.75;
}
