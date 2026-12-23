// A tiny clock indirection so tests can pin "now" (opening hours, expiry, simulator).
let offsetMs = 0;
let fixed: number | null = null;
export const now = (): number => (fixed ?? Date.now() + offsetMs);
export const setNow = (ms: number | null) => { fixed = ms; };
export const advanceClock = (ms: number) => { if (fixed !== null) fixed += ms; else offsetMs += ms; };
export const resetClock = () => { fixed = null; offsetMs = 0; };
/** Hour of day (0-23.99) in India Standard Time. */
export function istHour(ms = now()): number {
  const d = new Date(ms + 5.5 * 3600_000);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}
