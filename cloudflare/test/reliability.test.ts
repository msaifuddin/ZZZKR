import { it, expect, vi } from "vitest";
import { BackupWriter, backupId } from "../src/backup";
import { ChargeTracker, DEFAULT_TARIFFS } from "../src/analytics";
import { VehicleService } from "../src/service";
import type { Database } from "../src/db";
import type { Dict } from "../src/util";

it("isolates backup parts even for simultaneous timestamps", () => {
  const t = new Date("2030-01-01T01:02:03.456Z");
  expect(backupId(t)).toMatch(/^zzzkr-20300101-010203456-[0-9a-f]{32}$/);
  expect(backupId(t)).not.toEqual(backupId(t));
});

it("serialises manual and scheduled writers and unlocks after an interrupted upload", async () => {
  const writer = new BackupWriter();
  const bucket = new Map<string,string>();
  const prior = backupId();
  bucket.set(prior + "/manifest.json", "good");
  const nested = vi.fn(async () => "duplicate");
  await expect(writer.run(async () => {
    bucket.set(backupId() + "/part-0001.enc", "partial");
    expect(await writer.run(nested)).toBeUndefined();
    throw Error("interrupted");
  })).rejects.toThrow("interrupted");
  expect(nested).not.toHaveBeenCalled();
  expect(bucket.get(prior + "/manifest.json")).toBe("good");
  expect(await writer.run(async () => 42)).toBe(42);
});

it("keeps a garage charge at Home during GPS drift without retaining coordinates", () => {
  const home = { id: 2, name: "Home", kind: "home", lat: 1, lon: 1, radius_m: 50 };
  const db = { one: () => null, insert: vi.fn() };
  const tracker = new ChargeTracker(db as unknown as Database);
  tracker.update(1, { fetched_at: 123, sections: { battery: { soc: 42 },
    charging: { state: "charging", power_kw: 7 }, location: { lat: 1.0021, lon: 1, trusted: true } } },
    100, [home], DEFAULT_TARIFFS, false, home);
  expect(db.insert.mock.calls[0][1]).toMatchObject({ place_id: 2, place_name: "Home", lat: null, lon: null });
});

it("checks cached telemetry during backoff and reports recovery once", () => {
  const store: Dict = {};
  const notify = vi.fn(() => "sent");
  const svc = { vehicles: () => [{ id: 1, display_name: "Car" }], state: new Map([[1, { reported_at: 100 }]]),
    rt: { backoff_until: 99999 }, notifier: { rule: () => ({ enabled: true, params: { hours: 1 } }), notify },
    db: { one: () => notify.mock.calls.length ? { id: 1 } : null, getRuntime: (k: string) => store[k], setRuntime: (k: string, v: unknown) => store[k] = v } };
  const run = (t: number) => VehicleService.prototype.checkTelemetry.call(svc as unknown as VehicleService, t);
  run(3800); run(3900);
  expect(notify).toHaveBeenCalledTimes(1);
  svc.state.set(1, { reported_at: 3999 });
  run(4000); run(4100);
  expect(notify).toHaveBeenCalledTimes(2);
});
