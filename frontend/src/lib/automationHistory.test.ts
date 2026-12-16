import { describe, expect, it } from 'vitest';
import { describeDecision, type Fact } from './automationHistory';
import type { EventRow } from './types';

const event = (reason: string, detail: Record<string, any>) =>
  ({ id: 1, ts: 0, kind: 'auto_sentry_decision', category: 'security', severity: 'info', title: `Auto Sentry: ${reason}`, detail, source: 'automation' }) as EventRow;
const pick = (facts: Fact[], label: string) => facts.find((f) => f.label === label)!;

const garage = {
  report_age_s: 30, fetch_age_s: 200, drive_state: 'parked', locked: true, sentry: false, odometer: 12345, gps_trusted: false, zone: 'outside',
  place: 'Home', still_at: 'Home', uncertain_arrival: true, plugged: true, fix_age_s: 7200, fix_odometer: 12343, parked_for_s: 3900,
};

describe('automation history', () => {
  it('explains a garage stop in plain English', () => {
    const d = describeDecision(event('Possibly at Home; keeping Sentry unchanged.', garage), true);
    expect(d.reason).toBe('Possibly at Home; keeping Sentry unchanged.');
    expect(pick(d.main, 'GPS')).toMatchObject({ text: 'Not trusted', note: 'Last trusted position: 2 h before.' });
    expect(pick(d.main, 'Zone').text).toBe('Away from safe places');
    expect(pick(d.main, 'Zone').note).toMatch(/^Possibly still at Home/);
    expect(pick(d.main, 'Charging cable').text).toBe('Plugged in');
    expect(pick(d.main, 'Odometer')).toMatchObject({ text: '12,345 km', note: '2 km more than at the last trusted position.' });
    expect(pick(d.more, 'Car').note).toBe('Seen parked for 1 h 5 min.');
    expect(pick(d.more, 'Last report from the car').text).toBe('Less than a minute before');
  });

  it('never shows a place name to an account that may not see locations', () => {
    for (const reason of ['At Home.', 'Parked at Home.', 'Near Home (inside the margin); keeping the current state.', 'Possibly at Home; keeping Sentry unchanged.'])
      for (const zone of ['inside', 'grey', 'outside'])
        expect(JSON.stringify(describeDecision(event(reason, { ...garage, zone }), false))).not.toContain('Home');
    expect(describeDecision(event('Parked and locked away from safe places.', garage), false).reason).toBe('Parked and locked away from safe places.');
  });

  it('flags a zone that comes from an untrusted position', () => {
    const zone = (gps_trusted: boolean) => pick(describeDecision(event('x', { zone: 'outside', gps_trusted }), true).main, 'Zone').note;
    expect(zone(false)).toBe('From a position that was not confirmed as trusted.');
    expect(zone(true)).toBeUndefined();
  });

  it('says what is missing instead of guessing', () => {
    const old = describeDecision(event('Waiting for GPS.', {}), true); // an event from before these fields existed
    expect(old.main.map((f) => f.text)).toEqual(['Trust not reported', 'Not recorded', 'Not recorded', 'Not reported']);
    const nulls = describeDecision(event('Waiting for GPS.', { plugged: null, zone: 'unknown', gps_trusted: null, odometer: null }), true);
    expect(nulls.main.map((f) => f.text)).toEqual(['Trust not reported', 'No position reported', 'Not reported', 'Not reported']);
    expect(describeDecision({ ...event('x', {}), detail: null as any }, true).reason).toBe('x');
  });
});
