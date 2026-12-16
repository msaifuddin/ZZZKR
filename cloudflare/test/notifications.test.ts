// Cooldowns, quiet hours, the morning summary and the cloud connection alerts, on a real
// (in-memory) SQLite database. Nothing leaves the machine: fetch is replaced.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Database } from "../src/db";
import { ensureRules, listRules, Notifier } from "../src/notify";
import { App } from "../src/routes";
import { Dict, fromLocal, now } from "../src/util";

function database(): Database {
  const lite = new DatabaseSync(":memory:");
  const sql = { exec(q: string, ...params: any[]) {
    const rows = lite.prepare(q).all(...params) as Dict[];
    return { toArray: () => rows, one: () => rows[0], raw: () => rows.map((r) => Object.values(r)) };
  } };
  return new Database(sql as any, { transactionSync: (fn: () => unknown) => fn() } as any);
}

let fetched: Dict[];
let httpStatus: number;
const at = (day: number, hour: number, minute = 0) => fromLocal(2026, 7, day, hour, minute);
const setTime = (ts: number) => vi.setSystemTime(ts * 1000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  fetched = [];
  httpStatus = 200;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: Dict) => {
    fetched.push(JSON.parse(init.body));
    return new Response("", { status: httpStatus });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup(quiet: Dict = {}, channel = true) {
  const db = database();
  const store = { get: async () => null, set: async () => undefined } as any;
  const n = new Notifier(db, store);
  const hook = (enabled: boolean) => db.setSetting("notify_channels", { webhook: { enabled, url: "https://hook.example.com/" } });
  hook(channel);
  db.setSetting("quiet_hours", { enabled: true, start: "22:00", end: "07:00", ...quiet });
  const flush = () => Promise.all(n.pending.splice(0));
  const log = (kind: string) => db.query("SELECT * FROM notification_log WHERE rule_kind = ? ORDER BY id", kind);
  const unlocked = (vid: number | null = 1) => n.notify("left_unlocked", "7X: Car left unlocked", "x", vid, "left_unlocked");
  return { db, store, n, hook, flush, log, unlocked };
}

// ---- cooldown
it("holds back a repeat of a sent alert for the whole cooldown", async () => {
  const { flush, unlocked } = setup();
  setTime(at(10, 12)); expect(unlocked()).toBe("sent"); await flush();
  setTime(at(10, 13, 59)); expect(unlocked()).toBe("duplicate");
  setTime(at(10, 14, 1)); expect(unlocked()).toBe("sent");
});
it("counts the cooldown per vehicle, and for alerts without one", async () => {
  const { flush, unlocked } = setup();
  setTime(at(10, 12));
  for (const vid of [1, 2, null]) expect(unlocked(vid)).toBe("sent");
  await flush();
  setTime(at(10, 12, 30));
  for (const vid of [1, 2, null]) expect(unlocked(vid)).toBe("duplicate");
});
it("sends as soon as quiet hours end, without flooding the history before that", async () => {
  const { flush, log, unlocked } = setup();
  setTime(at(11, 6, 0)); expect(unlocked()).toBe("quiet");
  setTime(at(11, 6, 30)); expect(unlocked()).toBe("duplicate");
  setTime(at(11, 7, 0)); expect(unlocked()).toBe("sent"); await flush();
  expect(log("left_unlocked").map((r) => r.status)).toEqual(["quiet", "sent"]);
});
it("sends a suppressed alert when its rule is then set to break through quiet hours", () => {
  const { db, unlocked } = setup();
  setTime(at(11, 2)); expect(unlocked()).toBe("quiet");
  db.run("UPDATE notification_rules SET bypass_quiet = 1 WHERE kind = 'left_unlocked'");
  setTime(at(11, 2, 1)); expect(unlocked()).toBe("sent");
});
it("sends as soon as a channel is set up, without flooding the history before that", async () => {
  const { hook, flush, log, unlocked } = setup({}, false);
  setTime(at(10, 12)); unlocked(); await flush();
  expect(log("left_unlocked")[0].status).toBe("no_channel");
  setTime(at(10, 12, 30)); expect(unlocked()).toBe("duplicate");
  hook(true); expect(unlocked()).toBe("sent"); await flush();
  expect(fetched).toHaveLength(1);
});
it("retries a failed condition alert after 10 minutes, and with cooldown 0 logs at most that often", async () => {
  const { db, flush, unlocked } = setup();
  httpStatus = 500;
  setTime(at(10, 12)); unlocked(); await flush();
  setTime(at(10, 12, 9)); expect(unlocked()).toBe("duplicate");
  setTime(at(10, 12, 11)); expect(unlocked()).toBe("sent"); await flush();
  db.run("UPDATE notification_rules SET cooldown_min = 0");
  setTime(at(10, 23)); expect(unlocked()).toBe("quiet");
  setTime(at(10, 23, 9)); expect(unlocked()).toBe("duplicate");
  setTime(at(10, 23, 11)); expect(unlocked()).toBe("quiet");
});

// ---- cloud connection
it("alerts on a cloud error during quiet hours but holds back the recovery", async () => {
  const { n, flush, log } = setup();
  setTime(at(11, 2));
  n.onEvent(null, { kind: "cloud_error", title: "Cloud connection failing", detail: { message: "Could not reach the Zeekr cloud" } });
  setTime(at(11, 2, 20));
  n.onEvent(null, { kind: "cloud_restored", title: "Cloud connection restored", detail: { down_for_s: 1200 } });
  await flush();
  expect(fetched.map((f) => [f.title, f.message])).toEqual([["Cloud connection failing", "Could not reach the Zeekr cloud"]]);
  expect(log("cloud_restored").map((r) => [r.status, r.body])).toEqual([["quiet", "Down for about 20 min"]]);
});
it("adds the new rules to an existing install and keeps the owner's choices", () => {
  const { db } = setup();
  db.run("DELETE FROM notification_rules WHERE kind = 'cloud_restored'");
  db.run("UPDATE notification_rules SET enabled = 0, bypass_quiet = 0 WHERE kind = 'cloud_error'");
  ensureRules(db);
  const rules = Object.fromEntries(listRules(db).map((r) => [r.kind, r]));
  expect(rules.cloud_error).toMatchObject({ enabled: false, bypass_quiet: false, condition: false });
  expect(rules.cloud_restored).toMatchObject({ enabled: true, bypass_quiet: false, condition: false });
});

// ---- morning summary
/** A night with three suppressed alerts (one repeated). */
function night(quiet: Dict = { morning_summary: true }, channel = true) {
  const s = setup(quiet, channel);
  setTime(at(10, 23, 5)); s.unlocked();
  setTime(at(11, 1, 30)); s.n.notify("window_open_parked", "7X: Window open", "x", 1, "window_open");
  setTime(at(11, 3)); s.unlocked();
  return s;
}
const check = (n: Notifier, ts: number) => { setTime(ts); return n.checkSummary(); };

it("is off by default", () => {
  const { n, log } = night({});
  expect(n.quiet().morning_summary).toBe(false);
  expect(check(n, at(11, 7))).toBeNull();
  expect(log("quiet_summary")).toEqual([]);
});
it("sends one summary after quiet hours, not before and not again", async () => {
  const { db, store, n, flush } = night();
  expect(check(n, at(11, 6, 59))).toBeNull();
  expect(check(n, at(11, 7))).toBe("sent");
  expect(check(n, at(11, 7))).toBeNull(); // still being delivered
  await flush();
  expect(fetched).toHaveLength(1);
  expect(fetched[0]).toMatchObject({ title: "3 alerts during quiet hours",
    message: "23:05 7X: Car left unlocked (2 times)\n01:30 7X: Window open" });
  for (const ts of [at(11, 7, 1), at(11, 7, 30), at(11, 9, 59)]) expect(check(n, ts)).toBeNull();
  expect(check(new Notifier(db, store), at(11, 8))).toBeNull(); // after a restart
  db.run("DELETE FROM runtime"); // a restored backup has no runtime table
  expect(check(n, at(11, 8))).toBeNull();
  expect(check(n, at(12, 7))).toBeNull(); // nothing new the next night
});
it("does not repeat alerts when the quiet hours are changed after the summary", async () => {
  const { db, n, flush } = night();
  check(n, at(11, 7)); await flush();
  db.setSetting("quiet_hours", { enabled: true, start: "22:00", end: "08:00", morning_summary: true });
  expect(check(n, at(11, 8))).toBeNull();
});
it("leaves out earlier nights when it is first turned on", async () => {
  const { db, n, flush, unlocked } = night({});
  db.setSetting("quiet_hours", { enabled: true, start: "22:00", end: "07:00", morning_summary: true });
  setTime(at(11, 23)); unlocked();
  expect(check(n, at(12, 7))).toBe("sent"); await flush();
  expect(fetched[0].title).toBe("1 alert during quiet hours");
});
it("retries a failed summary every 10 minutes, for 3 hours", async () => {
  const { n, flush, log } = night();
  httpStatus = 500;
  check(n, at(11, 7)); await flush();
  expect(check(n, at(11, 7, 9))).toBeNull();
  expect(check(n, at(11, 10, 1))).toBeNull(); // too late to be a morning summary
  httpStatus = 200;
  expect(check(n, at(11, 7, 11))).toBe("sent"); await flush();
  expect(log("quiet_summary").map((r) => r.status)).toEqual(["failed", "sent"]);
  expect(check(n, at(11, 7, 30))).toBeNull();
});
it("waits for a channel", () => {
  const { n, hook, log } = night({ morning_summary: true }, false);
  expect(check(n, at(11, 7))).toBeNull();
  expect(log("quiet_summary")).toEqual([]);
  hook(true);
  expect(check(n, at(11, 8))).toBe("sent");
});
it("handles quiet hours within one day and across a clock change", () => {
  let s = setup({ start: "09:00", end: "17:00", morning_summary: true });
  setTime(at(10, 10)); s.unlocked();
  expect(check(s.n, at(10, 16, 59))).toBeNull();
  expect(check(s.n, at(10, 17))).toBe("sent");
  for (const [month, day] of [[10, 4], [4, 5]]) { // Sydney clocks go forward, and back
    s = setup({ morning_summary: true });
    setTime(fromLocal(2026, month, day - 1, 22, 0)); s.unlocked();
    expect(check(s.n, fromLocal(2026, month, day, 6, 59))).toBeNull();
    expect(check(s.n, fromLocal(2026, month, day, 7, 0))).toBe("sent");
  }
});
it("keeps a long summary short enough for a push message", () => {
  const { n, log } = setup({ morning_summary: true });
  setTime(at(11, 1));
  for (let i = 0; i < 12; i++) n.notify("command_failed", `${i} ${"x".repeat(300)}`, "x", 1, String(i));
  check(n, at(11, 7));
  const [row] = log("quiet_summary");
  expect(row.title).toBe("12 alerts during quiet hours");
  expect(row.body.split("\n")).toHaveLength(9);
  expect(row.body).toMatch(/and 4 more in Activity$/);
  expect(row.body.length).toBeLessThan(1000);
});

// ---- settings route
it("saves the summary choice, keeps it when left out and refuses anything but true or false", async () => {
  const { db, store, n } = setup();
  setTime(now());
  const app = new App(db, store, n, {} as any);
  const put = (extra: Dict) => app.handle(new Request("https://car.example.com/api/notifications/quiet", { method: "PUT",
    body: JSON.stringify({ enabled: true, start: "21:00", end: "06:00", ...extra }) }), "owner@example.com");
  expect((await put({})).status).toBe(200);
  expect(n.quiet()).toEqual({ enabled: true, start: "21:00", end: "06:00", morning_summary: false });
  expect((await put({ morning_summary: true })).status).toBe(200);
  expect((await put({})).status).toBe(200);
  expect(n.quiet().morning_summary).toBe(true);
  expect((await put({ morning_summary: "yes" })).status).toBe(422);
  expect((await put({ morning_summary: false })).status).toBe(200);
  expect(n.quiet().morning_summary).toBe(false);
});
