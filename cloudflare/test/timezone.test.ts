// The saved time zone: which names are accepted, exact local times in every kind of zone,
// and the routes that read and change it.

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextRuns, validateSchedule } from "../src/automations";
import { Database } from "../src/db";
import { inQuietHours, Notifier } from "../src/notify";
import { App } from "../src/routes";
import { VehicleService } from "../src/service";
import { DEFAULT_TZ, Dict, fromLocal, local, now, timeZone, useTimeZone, validTimeZone } from "../src/util";

afterEach(() => { useTimeZone(null); });

const ZONES = ["Australia/Sydney", "Australia/Adelaide", "Australia/Lord_Howe", "Australia/Brisbane", "Australia/Perth",
  "Australia/Eucla", "Pacific/Auckland", "America/New_York", "UTC"];

describe("time zone names", () => {
  it.each(["Australia/Perth", "America/Argentina/Buenos_Aires", "Etc/GMT-10", "UTC", "Asia/Calcutta"])("accepts %s", (n) => expect(validTimeZone(n)).toBe(true));
  it.each(["", "Perth", "Australia/Nowhere", "+10:00", "../etc/passwd", "Australia", null, 5])("refuses %s", (n) => expect(validTimeZone(n)).toBe(false));
  it("falls back to the default", () => { useTimeZone("Australia/Perth"); expect(useTimeZone("Mars/Base")).toBe(DEFAULT_TZ); });
});

describe.each(ZONES)("local time in %s", (name) => {
  const f = new Intl.DateTimeFormat("en-AU", { timeZone: name, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const intl = (t: number) => { const p: Record<string, string> = {}; for (const x of f.formatToParts(new Date(t * 1000))) p[x.type] = x.value; return [+p.year, +p.month, +p.day, +p.hour, +p.minute, +p.second]; };
  it("matches Intl every 7 minutes around each 2027 clock change, and through the year", () => {
    useTimeZone(name);
    const at = (y: number, m: number, d: number) => Date.UTC(y, m, d) / 1000;
    for (const [from, to, step] of [[at(2027, 2, 13), at(2027, 2, 15), 420], [at(2027, 3, 2), at(2027, 3, 5), 420],
      [at(2027, 8, 24), at(2027, 8, 27), 420], [at(2027, 9, 1), at(2027, 9, 4), 420], [at(2027, 10, 6), at(2027, 10, 8), 420], [at(2027, 0, 1), at(2028, 0, 1), 13 * 3600 + 1234]]) {
      for (let t = from; t < to; t += step) {
        const l = local(t);
        expect([l.year, l.month, l.day, l.hour, l.minute, l.second]).toEqual(intl(t));
        const back = fromLocal(l.year, l.month, l.day, l.hour, l.minute);
        expect([0, 1800, 3600]).toContain(t - l.second - back); // a repeated time is its first occurrence
      }
    }
  });
});

it("reads schedules and quiet hours in the chosen zone", () => {
  useTimeZone("Australia/Perth");
  const at = (h: number, m = 0) => Date.UTC(2026, 11, 2, h - 8, m) / 1000;
  expect(nextRuns(validateSchedule({ days: ["wed"], ready_at: "07:30", lead_min: 10 }), at(1))[0]).toBe(at(7, 20));
  const quiet = { enabled: true, start: "22:00", end: "07:00" };
  expect([inQuietHours(quiet, at(6, 59)), inQuietHours(quiet, at(7))]).toEqual([true, false]);
});

function app() {
  const lite = new DatabaseSync(":memory:");
  const sql = { exec(q: string, ...params: any[]) {
    const rows = lite.prepare(q).all(...params) as Dict[];
    return { toArray: () => rows, one: () => rows[0], raw: () => rows.map((r) => Object.values(r)) };
  } };
  const db = new Database(sql as any, { transactionSync: (fn: () => unknown) => fn() } as any);
  const store = { get: async () => null, set: async () => undefined, exists: () => false } as any;
  const notifier = new Notifier(db, store);
  const make = () => new VehicleService(db, store, {} as any, {} as any, notifier);
  const svc = make();
  const startAgainFrom = vi.fn();
  svc.automations = { pre: { startAgainFrom } } as any;
  svc.requestWake = vi.fn();
  const a = new App(db, store, notifier, svc);
  const call = async (method: string, path: string, body?: Dict) => {
    const r = await a.handle(new Request(`https://car.example${path}`, { method, body: body && JSON.stringify(body) }), "me@example.com");
    return { status: r.status, body: await r.json() as Dict };
  };
  const car = () => db.insert("vehicles", { vin_hash: "h", vin_enc: "e", vin_last4: "0000", display_name: "7X", model: "", colour: "", battery_kwh: 100, info: "{}", created_at: now() });
  return { db, svc, make, startAgainFrom, call, car };
}

it("lets the first browser of a new install set the zone, and keeps it after a restart", async () => {
  const { call, make } = app();
  expect((await call("GET", "/api/auth/me")).body).toMatchObject({ timezone: DEFAULT_TZ, timezone_new: true });
  expect(await call("PUT", "/api/settings/timezone", { timezone: "Australia/Adelaide" })).toEqual({ status: 200, body: { timezone: "Australia/Adelaide" } });
  expect((await call("GET", "/api/auth/me")).body).toMatchObject({ timezone: "Australia/Adelaide", timezone_new: false });
  useTimeZone(null);
  make();
  expect(timeZone()).toBe("Australia/Adelaide");
});

it("does not treat an install with a car as new, and refuses unknown zones", async () => {
  const { call, car } = app();
  car();
  expect((await call("GET", "/api/auth/me")).body.timezone_new).toBe(false);
  for (const timezone of ["Australia/Nowhere", "+10:00", 5, undefined]) expect((await call("PUT", "/api/settings/timezone", { timezone })).status).toBe(422);
  expect(timeZone()).toBe(DEFAULT_TZ);
});

it("restarts the schedules only when the zone really changes", async () => {
  const { call, car, svc, startAgainFrom } = app();
  const id = car();
  await call("PUT", "/api/settings/timezone", { timezone: DEFAULT_TZ });
  expect(startAgainFrom).not.toHaveBeenCalled();
  await call("PUT", "/api/settings/timezone", { timezone: "Australia/Perth" });
  expect(startAgainFrom).toHaveBeenCalledExactlyOnceWith(id, expect.any(Number));
  expect(svc.requestWake).toHaveBeenCalledTimes(1);
});
