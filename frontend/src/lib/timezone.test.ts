import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceZone, msToWall, sameClock, wallToMs, zoneChoices, zoneCity } from './timezone';

afterEach(() => vi.restoreAllMocks());
const device = (timeZone: string) => vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions);

describe('typed times', () => {
  it.each(['Australia/Sydney', 'Australia/Adelaide', 'Australia/Lord_Howe', 'Australia/Perth', 'Pacific/Auckland', 'America/New_York'])('round-trip through 2027 in %s', (z) => {
    for (let t = Date.UTC(2027, 0, 1); t < Date.UTC(2028, 0, 1); t += 37 * 60_000) {
      const wall = msToWall(z, t);
      expect(msToWall(z, wallToMs(z, wall))).toBe(wall); // a repeated time may be either occurrence
    }
  });
  it('refuses a skipped time', () => expect(wallToMs('Australia/Adelaide', '2027-10-03T02:15')).toBeNaN());
});

describe('comparing zones', () => {
  const summer = Date.UTC(2026, 11, 17);
  it('treats zones with the same clock all year as equal', () => {
    expect(sameClock('Australia/Sydney', 'Australia/Melbourne', summer)).toBe(true);
    expect(sameClock('Australia/Sydney', 'Australia/Hobart', summer)).toBe(true);
    expect(sameClock('Asia/Kolkata', 'Asia/Calcutta', summer)).toBe(true);
  });
  it('notices a difference that only exists in summer', () => {
    expect(sameClock('Australia/Sydney', 'Australia/Brisbane', Date.UTC(2026, 6, 1))).toBe(false);
  });
  it('is false for an unknown zone', () => expect(sameClock('Mars/Base', 'Australia/Perth')).toBe(false));
});

describe('the device zone', () => {
  it('is what the browser reports', () => { device('Australia/Perth'); expect(deviceZone()).toBe('Australia/Perth'); });
  it.each(['UTC', 'Etc/Unknown', 'Atlantic/Reykjavik', ''])('is unknown when the browser hides it (%s)', (z) => { device(z); expect(deviceZone()).toBe(''); });
});

it('lists Australia first and always includes the zones in use', () => {
  const { australia, other } = zoneChoices(['Asia/Calcutta', '']);
  expect(australia).toContain('Australia/Perth');
  expect(other).toEqual(expect.arrayContaining(['Pacific/Auckland', 'Asia/Calcutta']));
  expect(other).not.toContain('');
  expect(zoneCity('Australia/Lord_Howe')).toBe('Lord Howe');
});
