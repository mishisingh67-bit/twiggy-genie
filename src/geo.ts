export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371, toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
/** Urban average of ~22 km/h plus a 3 minute hand-off. ETA = prep + travelMinutes. */
export const travelMinutes = (km: number): number => Math.round((km / 22) * 60) + 3;
export const round1 = (n: number) => Math.round(n * 10) / 10;
