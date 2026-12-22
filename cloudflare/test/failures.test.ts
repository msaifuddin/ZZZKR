// What happens when something goes wrong: no flood of requests, and an alert.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdapterError } from "../src/adapter";
import { Database } from "../src/db";
import { normalise } from "../src/normalize";
import { Notifier } from "../src/notify";
import { VehicleService } from "../src/service";

const START = Date.UTC(2026, 11, 22, 2, 0, 0); // 13:00 in Sydney
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: START }); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function database(d = new DatabaseSync(":memory:")): Database {
  const sql = { databaseSize: 0, exec(q: string, ...p: any[]) {
    const st = d.prepare(q);
    const rows = st.columns().length ? (st.all(...p) as any[]) : (st.run(...p), []);
    return { toArray: () => rows, one: () => rows[0], raw: () => rows.map((r) => Object.values(r)) };
  } };
  return new Database(sql as any, { transactionSync: (f: any) => f() } as any);
}
function service(fetch: (ep: string) => any) {
  const db = database(), store: any = { get: async () => null, set: async () => {} };
  const notifier = new Notifier(db, store);
  const calls = { n: 0 };
  const adapter: any = { rt: {}, fetch: async (_: string, ep: string) => { calls.n++; return fetch(ep); }, journeyLog: async () => { throw new AdapterError("refused", "079001"); } };
  const svc = new VehicleService(db, store, { decrypt: async () => "VIN" } as any, adapter, notifier);
  db.insert("vehicles", { vin_hash: "h", vin_enc: "x", vin_last4: "0000", display_name: "Car", model: "7X", colour: "", battery_kwh: 100, info: "{}", active: 1, created_at: 1 });
  return { db, svc, notifier, calls };
}
const report = (climate: unknown) => ({ updateTime: Date.now(), basicVehicleStatus: { engineStatus: "engine-off", speed: "0" },
  additionalVehicleStatus: { climateStatus: climate, electricVehicleStatus: { chargeLevel: "70" }, maintenanceStatus: { odometer: "1000" } } });
/** The Durable Object's alarm: work, then sleep until the next thing is due. */
async function run(svc: VehicleService, minutes: number) {
  const end = Date.now() + minutes * 60_000;
  while (Date.now() < end) { await svc.tick(); vi.setSystemTime(Math.max(svc.nextWake() * 1000, Date.now() + 1000)); }
}

it("waits longer each time and alerts when a report crashes the app, instead of asking every second", async () => {
  const { db, svc, calls } = service((ep) => (ep === "status" ? report({}) : {}));
  svc.process = async () => { throw new TypeError("bug"); };
  await run(svc, 60);
  expect(calls.n).toBeLessThan(50);
  expect(db.scalar("SELECT COUNT(*) FROM events WHERE kind = 'cloud_error'")).toBe(1);
  expect(svc.rt.last_poll_error).toContain("could not be processed");
});

it("recovers by itself after a crash", async () => {
  const { db, svc } = service((ep) => (ep === "status" ? report({}) : {}));
  const process = svc.process.bind(svc);
  svc.process = async () => { throw new TypeError("bug"); };
  await run(svc, 20);
  svc.process = process;
  await run(svc, 40);
  expect(svc.rt.failures).toBe(0);
  expect(db.scalar("SELECT COUNT(*) FROM events WHERE kind = 'cloud_restored'")).toBe(1);
});

it("reads the rest of a report when one group arrives in an unexpected form", async () => {
  for (const odd of ["unavailable", 5, true, ["x"], null]) {
    const s = normalise({ status: report(odd), modes: odd, limit: odd, charging: odd, charge_plan: odd, travel_plan: odd }, { status: 1 }).sections;
    expect(s.battery.soc).toBe(70);
    expect(s.climate.interior_temp).toBeNull();
  }
  expect(normalise({ status: "down" }, { status: 1 }).sections.battery.soc).toBeNull();
});

it("a crash while checking a command does not repeat every second or stop the polling", async () => {
  const { db, svc, calls } = service((ep) => (ep === "status" ? report({}) : {}));
  const id = db.insert("commands", { vehicle_id: 1, user_label: "x", command: "lock", params: "{}", status: "verifying", requested_at: Date.now() / 1000,
    verify_state: JSON.stringify({ eps: ["status"], deadline: Date.now() / 1000 + 90, attempt: 0, base: 6, next_at: 0, params: {}, last_result: null }) });
  svc.process = async () => { throw new TypeError("bug"); };
  for (let i = 0; i < 120; i++) { await svc.runVerifications(); vi.setSystemTime(Date.now() + 1000); }
  expect(calls.n).toBeLessThan(15);
  expect(db.scalar("SELECT status FROM commands WHERE id = ?", id)).toBe("not_verified");
});

it("alerts when the daily backup stops, once a day, and not on a new install", async () => {
  const { db, svc, notifier } = service(() => ({}));
  const alerts = () => db.scalar("SELECT COUNT(*) FROM notification_log WHERE rule_kind = 'backup_failed'");
  const day = 86400, t = START / 1000;
  svc.checkBackup(t + 90 * day);
  expect(alerts()).toBe(0); // R2 backups are not set up
  svc.backupsOn = true;
  svc.checkBackup(t); svc.checkBackup(t + day);
  expect(alerts()).toBe(0);
  svc.rt.last_backup = t;
  const at = async (s: number) => { vi.setSystemTime(s * 1000); svc.checkBackup(s); await Promise.all(notifier.pending.splice(0)); };
  await at(t + 1.5 * day); expect(alerts()).toBe(0);
  await at(t + 2.1 * day); await at(t + 2.2 * day); expect(alerts()).toBe(1);
  await at(t + 3.2 * day); expect(alerts()).toBe(2);
  svc.rt.last_backup = t + 3.3 * day;
  await at(t + 5 * day); expect(alerts()).toBe(2);
});

it("'Car started moving' is sent in quiet hours; other alerts still wait", () => {
  const { db, notifier } = service(() => ({}));
  vi.setSystemTime(Date.UTC(2026, 11, 22, 15, 0, 0)); // 02:00 in Sydney
  notifier.onEvent(1, { kind: "drive_started", title: "Car started moving" });
  notifier.onEvent(1, { kind: "charging_complete", title: "Charging complete" });
  expect(db.query("SELECT rule_kind, status FROM notification_log ORDER BY id").map((r) => [r.rule_kind, r.status]))
    .toEqual([["car_moved", "sending"], ["charging_complete", "quiet"]]);
});

it("an expired device is removed and shown in Activity", async () => {
  const { db, notifier } = service(() => ({}));
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const b64 = (b: ArrayBuffer | Uint8Array) => Buffer.from(b as ArrayBuffer).toString("base64url");
  db.insert("users", { email: "a@b.c", name: "", password_hash: "access", role: "admin", created_at: 1 });
  db.insert("push_subscriptions", { user_id: 1, endpoint: "https://fcm.googleapis.com/x", p256dh: b64((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer), auth: b64(new Uint8Array(16)), created_at: 1 });
  vi.stubGlobal("fetch", async () => new Response(null, { status: 410 }));
  await notifier.deliverSync("t", "b");
  vi.unstubAllGlobals();
  expect(db.scalar("SELECT COUNT(*) FROM push_subscriptions")).toBe(0);
  expect(db.scalar("SELECT title FROM events WHERE kind = 'push_expired'")).toBe("Alerts stopped on one device");
});

it("an install from before this version gets the quiet-hours change once, and keeps a later choice", () => {
  const file = new DatabaseSync(":memory:");
  const old = database(file);
  new Notifier(old, {} as any);
  const latest = old.schemaVersion;
  old.run("UPDATE notification_rules SET bypass_quiet = 0");
  old.run("UPDATE schema_version SET version = ?", latest - 1);
  const db = database(file);
  const on = () => db.query("SELECT kind FROM notification_rules WHERE bypass_quiet = 1").map((r) => r.kind);
  expect(db.schemaVersion).toBe(latest);
  expect(on()).toEqual(["car_moved"]);
  db.run("UPDATE notification_rules SET bypass_quiet = 0 WHERE kind = 'car_moved'"); // unticked by the person
  new Notifier(database(file), {} as any);
  expect(on()).toEqual([]);
});
