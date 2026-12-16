// Turns an auto_sentry_decision event into plain English: the reason, and the evidence it was based on.
// Values the server did not record are said to be missing, never guessed.
import { fmtMinutes, fmtNum } from './format';
import type { EventRow } from './types';

export const DECISION_KIND = 'auto_sentry_decision';

export type Fact = { label: string; text: string; note?: string; tone?: 'good' | 'warn' };
export type Decision = { reason: string; main: Fact[]; more: Fact[] };

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const name = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const km = (v: number) => `${fmtNum(v, Number.isInteger(v) ? 0 : 1)} km`;

/** An age recorded at the time of the decision. */
function ago(v: unknown): string {
  const s = num(v);
  if (s === null) return 'Not recorded';
  return s < 60 ? 'Less than a minute before' : `${fmtMinutes(s / 60)} before`;
}

function yesNo(v: unknown, yes: string, no: string): string {
  return v === true ? yes : v === false ? no : 'Not reported';
}

/** The server writes place names into the reason; hide them from accounts that may not see locations. */
function withoutPlace(reason: string): string {
  if (/^Possibly at /.test(reason)) return 'Possibly at a saved place; keeping Sentry unchanged.';
  if (/^Near /.test(reason)) return 'Near a saved place (inside the margin); keeping the current state.';
  if (/^Parked at /.test(reason)) return 'Parked at a saved place.';
  if (/^At /.test(reason)) return 'At a saved place.';
  return reason;
}

function zoneFact(d: Record<string, any>, showPlaces: boolean): Fact {
  const place = (showPlaces && name(d.place)) || 'a safe place';
  const text = ({ inside: `Inside ${place}`, grey: `Near ${place}, inside the margin`, outside: 'Away from safe places' } as Record<string, string>)[d.zone]
    ?? (d.zone === 'unknown' ? 'No position reported' : 'Not recorded');
  // still_at is the place the car was parked at before, if it has not driven since (GPS can drift in a garage).
  if (!name(d.still_at)) {
    const shaky = ['inside', 'grey', 'outside'].includes(d.zone) && d.gps_trusted !== true;
    return { label: 'Zone', text, note: shaky ? 'From a position that was not confirmed as trusted.' : undefined };
  }
  const still = showPlaces ? name(d.still_at) : 'a safe place';
  return { label: 'Zone', text, note: d.uncertain_arrival === true
    ? `Possibly still at ${still}: it parked there without a trusted position and no drive was seen since.`
    : `Treated as still at ${still}: no drive was seen since it parked there.` };
}

function gpsFact(d: Record<string, any>): Fact {
  const age = num(d.fix_age_s);
  const note = d.gps_trusted === true || age === null ? undefined : `Last trusted position: ${ago(age).toLowerCase()}.`;
  if (d.gps_trusted === true) return { label: 'GPS', text: 'Trusted', tone: 'good' };
  if (d.gps_trusted === false) return { label: 'GPS', text: 'Not trusted', tone: 'warn', note };
  return { label: 'GPS', text: 'Trust not reported', tone: 'warn', note };
}

function odometerFact(d: Record<string, any>): Fact {
  const odo = num(d.odometer), fix = num(d.fix_odometer);
  if (odo === null) return { label: 'Odometer', text: 'Not reported' };
  const moved = fix === null ? null : odo - fix;
  return { label: 'Odometer', text: km(odo), note: moved === null || moved < 0 ? undefined
    : moved === 0 ? 'Same as at the last trusted position.' : `${km(moved)} more than at the last trusted position.` };
}

export function describeDecision(e: EventRow, showPlaces: boolean): Decision {
  const d = e.detail ?? {};
  const reason = e.title.replace(/^Auto Sentry:\s*/, '') || 'No reason recorded.';
  return {
    reason: showPlaces ? reason : withoutPlace(reason),
    main: [
      gpsFact(d),
      zoneFact(d, showPlaces),
      // Events from before the cable was logged have no such field at all.
      { label: 'Charging cable', text: 'plugged' in d ? yesNo(d.plugged, 'Plugged in', 'Not plugged in') : 'Not recorded' },
      odometerFact(d),
    ],
    more: [
      { label: 'Car', text: ({ parked: 'Parked', driving: 'Driving' } as Record<string, string>)[d.drive_state] ?? 'Not reported',
        note: d.drive_state === 'parked' && num(d.parked_for_s) !== null ? `Seen parked for ${d.parked_for_s < 60 ? 'less than a minute' : fmtMinutes(d.parked_for_s / 60)}.` : undefined },
      { label: 'Locks', text: yesNo(d.locked, 'Locked', 'Unlocked') },
      { label: 'Sentry', text: yesNo(d.sentry, 'On', 'Off') },
      { label: 'Last report from the car', text: ago(d.report_age_s) },
      { label: 'Last check with the cloud', text: ago(d.fetch_age_s) },
    ],
  };
}
