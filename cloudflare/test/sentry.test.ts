import { expect, it, vi } from "vitest";
import { Automations } from "../src/automations";
import { VehicleService } from "../src/service";
import { Dict, now } from "../src/util";

function setup() {
  const t = now();
  const settings: Dict = { auto_sentry: { enabled: true, min_parked_min: 0 } };
  const places = [{ kind: "home", radius_m: 50, lat: 1, lon: 1 }];
  const s: Dict = { location: { lat: 1.03, lon: 1, trusted: true, reported_at: t - 30 },
    health: { odometer: 123 }, driving: { state: "driving" }, modes: { sentry: false },
    security: { locked: true }, battery: { soc: 60 }, climate: {}, charging: {} };
  const st = { sections: s, reported_at: t - 30, fetched_at: t - 30 };
  const svc: Dict = { state: new Map([[1, st]]), places: () => places, inFlight: () => null,
    submitCommand: vi.fn(async () => ({ id: 1 })), recordEvent: vi.fn(), vehicle: () => ({ display_name: "7X" }),
    notifier: { notify: vi.fn(() => "sent") },
    db: { getSetting: (key: string) => settings[key], setSetting: (key: string, val: Dict) => { settings[key] = val; } },
    polling: () => ({ driving_s: 60, active_s: 120, parked_s: 600 }), rt: { parked_at: { 1: t } } };
  const a = new Automations(svc as VehicleService);
  svc.automations = a;
  a.observePosition(1, st);
  st.fetched_at = st.reported_at = t;
  s.driving.state = "parked";
  s.location = { trusted: false, lat: null, lon: null, reported_at: t };
  a.observePosition(1, st);
  return { a, svc, st, s, t, settings, places };
}

it("arms on the first confirmed lock despite GPS loss", async () => {
  const { a, svc, s, t } = setup();
  s.security.locked = false;
  expect(await a.evaluate(1, t)).toBeNull();
  s.security.locked = true;
  expect(await a.evaluate(1, t + 10)).toBe("on");
  expect(svc.submitCommand.mock.calls[0][2]).toBe("sentry_on");
});
it("rejects stale evidence and stale car reports even on a new fetch", () => {
  const { a, st, t } = setup();
  expect(a.decide(1, t + 91)[0]).toBeNull();
  st.reported_at = st.fetched_at = t + 280;
  expect(a.decide(1, t + 280)[0]).toBeNull();
});
it("checks travel, rounding, odometer rollback and newly saved places", () => {
  const { a, s, t, places } = setup();
  for (const odo of [null, 122, 126]) {
    s.health.odometer = odo;
    expect(a.decide(1, t)[0]).toBeNull();
  }
  s.health.odometer = 123;
  places.push({ kind: "home", radius_m: 50, lat: 1.025, lon: 1 });
  expect(a.decide(1, t)[0]).toBeNull();
});
it("honours contradictory GPS, manual overrides, battery and saved waits", async () => {
  const { a, s, t, settings } = setup();
  Object.assign(s.location, { lat: 1, lon: 1 });
  expect(a.decide(1, t)[0]).toBeNull();
  s.location.trusted = true;
  s.location.lat = 1.03;
  expect(a.decide(1, t)[0]).toBe("on");
  s.battery.soc = 10;
  expect(a.decide(1, t)[0]).toBeNull();
  s.battery.soc = 80;
  settings.auto_sentry.min_parked_min = 2;
  expect(await a.evaluate(1, t)).toBeNull();
  expect(a.decide(1, t + 120)[0]).toBe("on");
  a.noteUserCommand(1, "sentry_off");
  expect(a.decide(1, t + 120)[0]).toBeNull();
});
it("bounds faster polling to enabled driving and recent stops", () => {
  const { svc, s, settings } = setup();
  const interval = () => VehicleService.prototype.intervalFor.call(svc as VehicleService, 1);
  expect(interval()).toBe(30);
  svc.rt.parked_at[1] -= 190;
  expect(interval()).toBe(120);
  s.driving.state = "driving";
  expect(interval()).toBe(60);
  settings.auto_sentry.enabled = false;
  expect(interval()).toBe(60);
});
it("does not treat the car switching Sentry off in motion as a manual change at the next stop", () => {
  const { a, st, s, t } = setup();
  const prev = { sections: { modes: { sentry: true } } };
  s.driving.state = "driving";
  a.onStateChange(1, prev, st);
  s.driving.state = "parked";
  expect(a.decide(1, t)[0]).toBe("on");
  a.onStateChange(1, prev, st);
  expect(a.decide(1, t)[0]).toBeNull();
});
it("drops the old fix after contradictory GPS and never infers a disarm", () => {
  const { a, st, s, t } = setup();
  s.modes.sentry = true;
  expect(a.decide(1, t)[0]).toBeNull();
  s.modes.sentry = false;
  Object.assign(s.location, { lat: 1, lon: 1 });
  a.observePosition(1, st);
  s.location.lat = null;
  expect(a.decide(1, t)[0]).toBeNull();
});

it("does not arm on a single parked report in traffic with the default wait", async () => {
  const { a, svc, st, s, t, settings } = setup();
  delete settings.auto_sentry.min_parked_min; // default: 2 minutes
  Object.assign(s.location, { lat: 1.03, lon: 1, trusted: true });
  // Real 7X drives: one fresh "parked, speed 0, locked" report at a red light, then driving again.
  expect(await a.evaluate(1, t)).toBeNull();
  st.reported_at = st.fetched_at = t + 60;
  s.driving.state = "driving";
  s.health.odometer = 124;
  expect(await a.evaluate(1, t + 60)).toBeNull();
  st.reported_at = st.fetched_at = t + 120;
  s.driving.state = "parked";
  expect(await a.evaluate(1, t + 120)).toBeNull();
  expect(await a.evaluate(1, t + 200)).toBeNull(); // only 80 s into this stop
  st.reported_at = st.fetched_at = t + 240;
  expect(await a.evaluate(1, t + 240)).toBe("on"); // parked 2 minutes
  expect(svc.submitCommand).toHaveBeenCalledTimes(1);
});
function quiet() {
  const env = setup();
  const { st, s, t } = env;
  Object.assign(s.location, { lat: 1.03, lon: 1, trusted: true });
  s.driving.state = "driving";
  st.reported_at = t - 400; // last report 400 s ago, the same one returned by a fresh read
  st.fetched_at = t - 20;
  return env;
}
it("reminds once when the car goes quiet while driving away from safe places", () => {
  const { a, svc, t } = quiet();
  expect(a.checkQuiet(1, t)).toBe("sent");
  const [kind, title, body, vid, key] = svc.notifier.notify.mock.calls[0];
  expect([kind, vid, key]).toEqual(["sentry_unconfirmed", 1, "sentry_quiet:123"]);
  expect(title).toBe("7X: Sentry not on");
  expect(body).toContain("while driving");
  expect(body).not.toMatch(/1\.03/); // no coordinates in alerts
});
it("does not remind too early, at a safe place, with Sentry on, or when Zeekr is not answering", () => {
  let e = quiet();
  expect(e.a.checkQuiet(1, e.t - 150)).toBeNull(); // quiet for under 5 minutes
  e = quiet(); Object.assign(e.s.location, { lat: 1, lon: 1 });
  expect(e.a.checkQuiet(1, e.t)).toBeNull(); // at home
  e = quiet(); Object.assign(e.s.location, { lat: 1.0008, lon: 1 }); // about 89 m from the centre: 39 m past the edge
  expect(e.a.checkQuiet(1, e.t)).toBeNull(); // inside the margin
  e = quiet(); Object.assign(e.s.location, { lat: null, lon: null });
  expect(e.a.checkQuiet(1, e.t)).toBeNull(); // position unknown
  e = quiet(); e.s.modes.sentry = true;
  expect(e.a.checkQuiet(1, e.t)).toBeNull();
  e = quiet(); e.st.fetched_at = e.t - 25 * 60; e.st.reported_at = e.t - 30 * 60;
  expect(e.a.checkQuiet(1, e.t)).toBeNull(); // our own reads are failing: a cloud problem
  e = quiet(); e.st.reported_at = e.t - 7 * 3600;
  expect(e.a.checkQuiet(1, e.t)).toBeNull(); // an old episode
  e = quiet(); e.settings.auto_sentry.enabled = false;
  expect(e.a.checkQuiet(1, e.t)).toBeNull();
  e = quiet(); e.places.length = 0;
  expect(e.a.checkQuiet(1, e.t)).toBeNull();
});
it("after parking, reminds only where Auto Sentry would still have armed", async () => {
  let e = quiet(); e.s.driving.state = "parked";
  expect(e.a.checkQuiet(1, e.t)).toBe("sent");
  expect(e.svc.notifier.notify.mock.calls[0][2]).toContain("after parking");
  e = quiet(); e.s.driving.state = "parked"; e.s.security.locked = false;
  expect(e.a.checkQuiet(1, e.t)).toBeNull();
  e = quiet(); e.s.driving.state = "parked"; e.s.battery.soc = 10;
  expect(e.a.checkQuiet(1, e.t)).toBeNull();
  e = quiet(); e.s.driving.state = "parked"; e.a.noteUserCommand(1, "sentry_off");
  expect(e.a.checkQuiet(1, e.t)).toBeNull();
  // Auto Sentry already tried at this stop: a failed attempt has its own alert.
  e = quiet(); e.s.driving.state = "parked";
  e.settings["auto_sentry_state:1"] = { parked_since: e.t - 300, last_action: "on", last_action_at: e.t - 200 };
  expect(e.a.checkQuiet(1, e.t)).toBeNull();
  e = quiet(); e.s.driving.state = "unknown";
  expect(e.a.checkQuiet(1, e.t)).toBeNull();
});
