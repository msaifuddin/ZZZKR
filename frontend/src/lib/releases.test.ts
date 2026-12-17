import { expect, it } from 'vitest';
import releases from '../releases.json';

it('lists the current version first, with notes the app can show in full', () => {
  expect(releases.length).toBeGreaterThan(0);
  expect(new Set(releases.map((r) => r.version)).size).toBe(releases.length);
  const key = (v: string) => v.replace('-rc.', '.').split('.').concat(v.includes('-rc.') ? [] : ['1000']).map(Number);
  const older = (a: number[], b: number[]) => { const i = a.findIndex((n, j) => n !== b[j]); return i >= 0 && a[i] < b[i]; };
  releases.slice(1).forEach((r, i) => expect(older(key(r.version), key(releases[i].version))).toBe(true));
  for (const r of releases) {
    expect(r.version).toMatch(/^\d+\.\d+\.\d+(-rc\.\d+)?$/);
    expect(r.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.summary.length).toBeLessThanOrEqual(300);
    for (const c of r.changes) expect(c.length).toBeLessThanOrEqual(400);
  }
});
