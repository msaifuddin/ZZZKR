import type { VehicleState } from './types';

type S = VehicleState['sections'];

export const POS_LABEL = { fl: 'Front left', fr: 'Front right', rl: 'Rear left', rr: 'Rear right' } as const;

export function lockText(s: S | null): { text: string; tone: 'good' | 'warn' | 'crit' | '' } {
  const v = s?.security.locked;
  if (v == null) return { text: 'Lock state not reported', tone: '' };
  return v ? { text: 'Locked', tone: 'good' } : { text: 'Unlocked', tone: 'warn' };
}

export function chargeText(s: S | null): { text: string; tone: 'good' | 'info' | 'warn' | '' } {
  const st = s?.charging.state;
  switch (st) {
    case 'charging': {
      const p = s?.charging.power_kw;
      return { text: p ? `Charging at ${p.toFixed(1)} kW` : 'Charging', tone: 'info' };
    }
    case 'complete': return { text: 'Charge complete', tone: 'good' };
    case 'plugged': return { text: 'Plugged in, not charging', tone: '' };
    case 'unplugged': return { text: 'Not plugged in', tone: '' };
    default: return { text: 'Charging state not reported', tone: '' };
  }
}

export function driveText(s: S | null): string {
  switch (s?.driving.state) {
    case 'driving': return s.driving.speed ? `Driving - ${Math.round(s.driving.speed)} km/h` : 'Driving';
    case 'parked': return 'Parked';
    default: return 'Status unknown';
  }
}

/** What is open. known: at least one opening reported; complete: every door, the boot, frunk and every window reported
 *  (only then can "all closed" be claimed). */
export function openings(s: S | null): { list: string[]; known: boolean; complete?: boolean } {
  if (!s) return { list: [], known: false };
  const list: string[] = [];
  const reported: boolean[] = [];
  for (const [p, d] of Object.entries(s.security.doors)) {
    reported.push(d.open != null);
    if (d.open) list.push(`${POS_LABEL[p as keyof typeof POS_LABEL]} door`);
  }
  reported.push(s.security.boot.open != null, s.security.frunk.open != null);
  if (s.security.boot.open) list.push('Boot');
  if (s.security.frunk.open) list.push('Frunk');
  for (const [p, w] of Object.entries(s.windows.windows)) {
    reported.push(w.open != null);
    if (w.open) list.push(`${POS_LABEL[p as keyof typeof POS_LABEL]} window${w.position != null ? ` ${w.position}%` : ''}`);
  }
  if (s.windows.sunshade.open) list.push('Sunshade');
  return { list, known: reported.some(Boolean), complete: reported.length > 0 && reported.every(Boolean) };
}

export function fluidText(v: string | null): { text: string; tone: string } {
  if (v === 'ok') return { text: 'OK', tone: 'good' };
  if (v === 'low') return { text: 'Low', tone: 'warn' };
  if (v === 'critical') return { text: 'Very low', tone: 'crit' };
  return { text: 'Not reported', tone: '' };
}

