import { Buffer } from "node:buffer";

// Small helpers that keep the port faithful to the Python original.

export type Dict = Record<string, any>;

export const now = () => Date.now() / 1000;

/** Python's round(): round half to even. */
export function pyRound(x: number, digits = 0): number {
  const m = 10 ** digits;
  const v = x * m;
  const r = Math.round(v);
  const diff = Math.abs(v % 1);
  if (Math.abs(diff - 0.5) < 1e-9) {
    const f = Math.floor(v);
    return (f % 2 === 0 ? f : f + 1) / m;
  }
  return r / m;
}

/** Python truthiness for dict-like values (an empty dict is falsy). */
export const truthyObj = (o: any) => !!o && typeof o === "object" && Object.keys(o).length > 0;

/** Python str(v).strip() for values from JSON. */
export function pyStr(v: any): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? "True" : "False";
  return String(v).trim();
}

export function deepCopy<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

export function fmt0(v: number): string {
  return pyRound(v).toFixed(0);
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------- local time
// Schedules, quiet hours and tariffs run here with no browser open, so the time zone is a saved
// setting that the browser supplies. Until then it is Australia/Sydney.
export const DEFAULT_TZ = "Australia/Sydney";
const formatter = (timeZone: string) => new Intl.DateTimeFormat("en-AU", {
  timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
});
let zone = DEFAULT_TZ;
let partsFmt = formatter(zone);

/** IANA names only ("Australia/Perth", "UTC"): no bare offsets such as "+10:00". */
export function validTimeZone(name: unknown): name is string {
  if (typeof name !== "string" || name.length > 64 || !/^(UTC|[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)+)$/.test(name)) return false;
  try { formatter(name); return true; } catch { return false; }
}
export const timeZone = () => zone;
/** Work in this zone from now on (the default if the name is not valid). Returns the zone in use. */
export function useTimeZone(name: unknown): string {
  const next = validTimeZone(name) ? name : DEFAULT_TZ;
  if (next !== zone) { zone = next; partsFmt = formatter(zone); offsetCache.clear(); }
  return zone;
}

export interface LocalParts { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number }

function localSlow(ts: number): LocalParts {
  const p: Dict = {};
  for (const x of partsFmt.formatToParts(new Date(ts * 1000))) p[x.type] = x.value;
  const wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday);
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour, minute: +p.minute, second: +p.second, weekday: wd };
}

// The UTC offset is cached for the start of each UTC hour: Intl formatting is slow, and exports and
// charts convert thousands of timestamps. Adelaide changes its clocks on a UTC half hour, so in an
// hour that starts and ends with different offsets the exact time is looked up instead.
const offsetCache = new Map<number, number>();
function slowOffset(ts: number): number {
  const l = localSlow(ts);
  return Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second) / 1000 - ts;
}
function hourOffset(hour: number): number {
  let off = offsetCache.get(hour);
  if (off === undefined) {
    off = slowOffset(hour * 3600);
    if (offsetCache.size > 50000) offsetCache.clear();
    offsetCache.set(hour, off);
  }
  return off;
}
/** Local wall-clock parts for an epoch-seconds timestamp. weekday: 0 = Monday (Python). */
export function local(ts: number): LocalParts {
  const hour = Math.floor(ts / 3600);
  let off = hourOffset(hour);
  if (off !== hourOffset(hour + 1)) off = slowOffset(Math.floor(ts));
  const d = new Date((Math.floor(ts) + off) * 1000);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(), weekday: (d.getUTCDay() + 6) % 7 };
}

/** Epoch seconds for a local date/time (handles daylight saving). */
export function fromLocal(year: number, month: number, day: number, hour: number, minute: number): number {
  // Same choice as Python's zoneinfo (fold=0): a time that occurs twice (clocks go back) is its first
  // occurrence; a time skipped (clocks go forward) uses the offset from before the change.
  const want = Date.UTC(year, month - 1, day, hour, minute) / 1000;
  const offsetAt = (ts: number) => { const l = local(ts); return Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second) / 1000 - Math.floor(ts); };
  // Zones run from UTC-12 to UTC+14, so a day each way is always before and after the real time.
  const before = offsetAt(want - 86400), after = offsetAt(want + 86400);
  const fits = (off: number) => { const l = local(want - off); return Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute) / 1000 === want; };
  const valid = [before, after].filter(fits).map((off) => want - off);
  return valid.length ? Math.min(...valid) : want - before;
}

export const isoDate = (l: LocalParts) => `${l.year}-${String(l.month).padStart(2, "0")}-${String(l.day).padStart(2, "0")}`;

/** Local date `days` after the date of ts (calendar arithmetic, like datetime + timedelta). */
export function addDays(l: LocalParts, days: number): LocalParts {
  const d = new Date(Date.UTC(l.year, l.month - 1, l.day + days, 12));
  return { ...l, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: (d.getUTCDay() + 6) % 7 };
}

export function fmtLocal(ts: number): string {
  const l = local(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(l.day)}/${p(l.month)}/${l.year} ${p(l.hour)}:${p(l.minute)}:${p(l.second)}`;
}

// ---------------------------------------------------------------- geo
export function haversineM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180;
  const r1 = aLat * rad, r2 = bLat * rad;
  const dlat = r2 - r1, dlon = (bLon - aLon) * rad;
  const h = Math.sin(dlat / 2) ** 2 + Math.cos(r1) * Math.cos(r2) * Math.sin(dlon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

export function matchPlace(lat: number | null | undefined, lon: number | null | undefined, places: Dict[], hysteresisM = 0): Dict | null {
  if (lat == null || lon == null) return null;
  let best: Dict | null = null;
  let bestD = Infinity;
  for (const p of places) {
    const d = haversineM(lat, lon, p.lat, p.lon);
    if (d <= p.radius_m + hysteresisM && d < bestD) { best = p; bestD = d; }
  }
  return best;
}

// ---------------------------------------------------------------- bytes
export const enc = new TextEncoder();
export const dec = new TextDecoder();
export function b64(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString("base64");
}
export function unb64(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
}
export const b64url = (bytes: ArrayBuffer | Uint8Array) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}
export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
export function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
