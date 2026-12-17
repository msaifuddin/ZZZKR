import { afterEach, describe, expect, it } from 'vitest';
import { asOf, fmtAUD, fmtDate, fmtDateTime, fmtAge, fmtDuration, fmtMinutes, freshnessLevel, compact, dayKey, hhmm, localInput, localToMs } from './format';
import { zone } from './zone.svelte';
import { chargeText, lockText, openings } from './labels';

// 20/11/2026 01:30 in Sydney (AEDT, UTC+11) = 19/11/2026 14:30 UTC
const T = Date.UTC(2026, 10, 19, 14, 30) / 1000;

describe('Australian formatting', () => {
  it('formats dates as dd/mm/yyyy in the default zone, Australia/Sydney', () => {
    expect(fmtDate(T)).toBe('20/11/2026');
  });
  it('labels today and yesterday', () => {
    expect(fmtDateTime(T, T + 60)).toMatch(/^Today 1:30/);
    expect(fmtDateTime(T, T + 86400)).toMatch(/^Yesterday/);
    expect(fmtDateTime(T, T + 5 * 86400)).toMatch(/^20\/11\/2026/);
  });
  it('formats AUD', () => {
    expect(fmtAUD(12.5)).toBe('$12.50');
    expect(fmtAUD(null)).toBe('-');
  });
  it('formats ages and durations', () => {
    expect(fmtAge(10)).toBe('just now');
    expect(fmtAge(600)).toBe('10 min ago');
    expect(fmtAge(7200)).toBe('2 hr ago');
    expect(fmtAge(null)).toBe('unknown');
    expect(fmtDuration(3900)).toBe('1 h 5 min');
    // Charging estimate: matches the app's "%s h %s min" format, not raw minutes.
    expect(fmtMinutes(1395)).toBe('23 h 15 min');
    expect(fmtMinutes(45)).toBe('45 min');
    expect(fmtMinutes(120)).toBe('2 h');
    expect(fmtMinutes(null)).toBe('-');
    expect(compact(25000)).toBe('25K');
    // A sleeping car's last report: show when it was taken.
    const t704 = Date.UTC(2026, 10, 28, 20, 4) / 1000; // 29/11 07:04 Sydney
    expect(asOf(t704, t704 + 600)).toBe('');
    expect(asOf(t704, t704 + 3.5 * 3600)).toMatch(/^as of 7:04\sam$/u); // Intl uses a narrow no-break space
  });
});

describe('staleness', () => {
  it('maps ages to levels', () => {
    expect(freshnessLevel(60)).toBe('fresh');
    expect(freshnessLevel(3600)).toBe('aging');
    expect(freshnessLevel(7 * 3600)).toBe('stale');
    expect(freshnessLevel(null)).toBe('unavailable');
  });
});

describe('labels never invent state', () => {
  it('reports unknown lock state honestly', () => {
    expect(lockText(null).text).toBe('Lock state not reported');
    expect(chargeText(null).text).toBe('Charging state not reported');
    expect(openings(null)).toEqual({ list: [], known: false });
  });
});

describe('the time zone', () => {
  afterEach(() => { zone.name = 'Australia/Sydney'; });
  it('reads typed times in summer and winter', () => {
    expect(localToMs('2026-12-01T07:30')).toBe(Date.UTC(2026, 10, 30, 20, 30)); // AEDT +11
    expect(localToMs('2026-07-01T07:30')).toBe(Date.UTC(2026, 5, 30, 21, 30));  // AEST +10
  });
  it('refuses a time skipped when the clocks go forward', () => {
    expect(Number.isNaN(localToMs('2027-10-03T02:30'))).toBe(true);
  });
  it('changes every formatted time, and typed times, at once', () => {
    zone.name = 'Australia/Perth'; // UTC+8
    expect(fmtDate(T)).toBe('19/11/2026');
    expect(hhmm(T)).toBe('22:30');
    expect(dayKey(T)).toBe('2026-11-19');
    expect(localToMs('2026-12-01T07:30')).toBe(Date.UTC(2026, 10, 30, 23, 30));
    expect(localInput(T)).toBe('2026-11-19T22:30');
  });
});
