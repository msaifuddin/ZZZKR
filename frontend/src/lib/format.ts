// Australian English formatting: dd/mm/yyyy, 24-hour optional, AUD, in the app's saved time zone.
import { msToWall, wallToMs } from './timezone';
import { zone } from './zone.svelte';

const LOCALE = 'en-AU';

/** A formatter for the current zone, built once per zone. */
function zoned(locale: string, options: Intl.DateTimeFormatOptions) {
  let made = '';
  let f: Intl.DateTimeFormat;
  return (ts: number): string => {
    if (made !== zone.name) {
      f = new Intl.DateTimeFormat(locale, { ...options, timeZone: zone.name });
      made = zone.name;
    }
    return f.format(new Date(ts * 1000));
  };
}
const dateFmt = zoned(LOCALE, { day: '2-digit', month: '2-digit', year: 'numeric' });
const timeFmt = zoned(LOCALE, { hour: 'numeric', minute: '2-digit', hour12: true });
const dayFmt = zoned(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });
const keyFmt = zoned('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
const hhmmFmt = zoned(LOCALE, { hour: '2-digit', minute: '2-digit', hour12: false });
const audFmt = new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'AUD' });

export function fmtDate(ts: number | null | undefined): string {
  if (ts == null) return '-';
  return dateFmt(ts);
}

export function fmtTime(ts: number | null | undefined): string {
  if (ts == null) return '-';
  return timeFmt(ts).replace(' ', ' ').toLowerCase();
}

export function dayKey(ts: number): string {
  return keyFmt(ts);
}

/** "Today 3:42 pm", "Yesterday 9:10 am", or "12/11/2026 3:42 pm". */
export function fmtDateTime(ts: number | null | undefined, now: number = Date.now() / 1000): string {
  if (ts == null) return '-';
  const k = dayKey(ts);
  if (k === dayKey(now)) return `Today ${fmtTime(ts)}`;
  if (k === dayKey(now - 86400)) return `Yesterday ${fmtTime(ts)}`;
  return `${fmtDate(ts)} ${fmtTime(ts)}`;
}

export function fmtDay(ts: number): string {
  return dayFmt(ts);
}

export function fmtAge(seconds: number | null | undefined): string {
  if (seconds == null || !isFinite(seconds)) return 'unknown';
  const s = Math.max(0, Math.round(seconds));
  if (s < 45) return 'just now';
  if (s < 90) return '1 min ago';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 5400) return '1 hr ago';
  if (s < 86400) return `${Math.round(s / 3600)} hr ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? '1 day ago' : `${d} days ago`;
}

export function fmtDuration(seconds: number | null | undefined): string {
  if (seconds == null) return '-';
  return fmtMinutes(seconds / 60);
}

// Human duration from a minutes value: 45 -> "45 min", 1395 -> "23 h 15 min".
export function fmtMinutes(minutes: number | null | undefined): string {
  if (minutes == null) return '-';
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h} h ${rem} min` : `${h} h`;
}

export function fmtAUD(v: number | null | undefined): string {
  if (v == null) return '-';
  return audFmt.format(v);
}

export function fmtNum(v: number | null | undefined, digits = 0): string {
  if (v == null || !isFinite(v)) return '-';
  return v.toLocaleString(LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function compact(v: number): string {
  if (Math.abs(v) >= 10000) return `${(v / 1000).toLocaleString(LOCALE, { maximumFractionDigits: 0 })}K`;
  return v.toLocaleString(LOCALE, { maximumFractionDigits: Math.abs(v) < 10 ? 1 : 0 });
}

export function hhmm(ts: number): string {
  return hhmmFmt(ts);
}

/** Seconds since a timestamp, using a server/client clock offset. */
export function ageOf(ts: number | null | undefined, now: number): number | null {
  return ts == null ? null : Math.max(0, now - ts);
}

export function freshnessLevel(age: number | null): 'fresh' | 'aging' | 'stale' | 'unavailable' {
  if (age == null) return 'unavailable';
  if (age <= 15 * 60) return 'fresh';
  if (age <= 6 * 3600) return 'aging';
  return 'stale';
}

// Tyre pressure: the car reports kPa; psi is 1 kPa x 0.145038.
export function toPressure(kpa: number, unit: 'kpa' | 'psi'): number {
  return unit === 'psi' ? kpa * 0.145038 : kpa;
}
export function fmtPressure(kpa: number | null | undefined, unit: 'kpa' | 'psi'): string {
  if (kpa == null) return '--';
  return unit === 'psi' ? toPressure(kpa, 'psi').toFixed(1) : String(Math.round(kpa));
}
export const PRESSURE_UNIT: Record<'kpa' | 'psi', string> = { kpa: 'kPa', psi: 'psi' };

// "as of 7:04 am" when a reading the car reported is older than minAge seconds
// (a sleeping car keeps returning its last report); "" when it is recent.
export function asOf(ts: number | null | undefined, now: number, minAge = 1800): string {
  if (ts == null || now - ts < minAge) return '';
  return dayKey(ts) === dayKey(now) ? `as of ${fmtTime(ts)}` : `as of ${fmtDateTime(ts, now)}`;
}

/** Epoch ms for a "YYYY-MM-DDTHH:MM" wall-clock time in the app's time zone; NaN if the clocks skip it. */
export const localToMs = (wall: string): number => wallToMs(zone.name, wall);
/** "YYYY-MM-DDTHH:MM" in the app's time zone for a datetime-local input. */
export const localInput = (ts: number): string => msToWall(zone.name, ts * 1000);
