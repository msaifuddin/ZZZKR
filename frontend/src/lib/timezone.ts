// Time zone helpers that do not depend on the app's state.

const formatters = new Map<string, Intl.DateTimeFormat>();
function parts(zone: string, ms: number): Record<string, string> {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(zone, f);
  }
  return Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
}
function offsetMs(zone: string, ms: number): number {
  const p = parts(zone, ms);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}

/** Epoch ms for a "YYYY-MM-DDTHH:MM" wall-clock time in a zone (whatever the browser's own zone). */
export function wallToMs(zone: string, wall: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(wall);
  if (!m) return NaN;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const first = guess - offsetMs(zone, guess);
  const ms = guess - offsetMs(zone, first);
  // A time skipped when the clocks go forward does not exist: refuse it instead of moving it.
  return ms + offsetMs(zone, ms) === guess ? ms : NaN;
}

/** "YYYY-MM-DDTHH:MM" in a zone, for a datetime-local input. */
export function msToWall(zone: string, ms: number): string {
  const p = parts(zone, ms);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

export function validZone(zone: string): boolean {
  try { offsetMs(zone, 0); return !!zone; } catch { return false; }
}

/** The zone this device is set to, or '' when the browser hides it (privacy modes report UTC or Reykjavik). */
export function deviceZone(): string {
  const z = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  return z.includes('/') && !z.startsWith('Etc/') && z !== 'Atlantic/Reykjavik' && validZone(z) ? z : '';
}

/** True when two zones show the same time all year (e.g. Sydney and Melbourne), so there is nothing to ask. */
export function sameClock(a: string, b: string, from = Date.now()): boolean {
  if (a === b) return true;
  if (!validZone(a) || !validZone(b)) return false;
  for (let week = 0; week <= 53; week++) {
    const t = from + week * 7 * 86_400_000;
    if (offsetMs(a, t) !== offsetMs(b, t)) return false;
  }
  return true;
}

/** "Australia/Lord_Howe" -> "Lord Howe". */
export const zoneCity = (zone: string) => (zone.split('/').pop() ?? zone).replace(/_/g, ' ');

const AUSTRALIA = ['Adelaide', 'Brisbane', 'Broken_Hill', 'Darwin', 'Eucla', 'Hobart', 'Lord_Howe', 'Melbourne', 'Perth', 'Sydney'].map((c) => `Australia/${c}`);
/** Zones for the picker. `include` (the saved and the device's zone) are always in it, even under an older name. */
export function zoneChoices(include: string[] = []): { australia: string[]; other: string[] } {
  let all: string[] = [];
  try { all = Intl.supportedValuesOf('timeZone'); } catch { /* older browser: Australia plus the zones in use */ }
  const names = new Set([...AUSTRALIA, ...all, ...include.filter(Boolean)]);
  const sorted = [...names].sort();
  return { australia: sorted.filter((z) => z.startsWith('Australia/')), other: sorted.filter((z) => !z.startsWith('Australia/')) };
}
