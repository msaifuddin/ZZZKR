import { expect, it, vi } from "vitest";
import { Automations } from "../src/automations";
import { VehicleService } from "../src/service";
import { Dict, now } from "../src/util";

function setup() {
  const t = now();
  const settings: Dict = { auto_sentry: { enabled: true, min_parked_min: 0 } };
  const places: Dict[] = [{ id: 1, name: "Home", kind: "home", radius_m: 50, lat: 1, lon: 1 }];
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
it("keeps an old fix while the odometer has not moved, and drops it once the car drove on", () => {
  const { a, st, s, t } = setup();
  // Underground the car keeps reporting with an untrusted position: the drive's last fix still counts.
  st.reported_at = st.fetched_at = t + 280;
  expect(a.decide(1, t + 280)[0]).toBe("on");
  s.health.odometer = 125; // over a kilometre further: the fix no longer says where the car is
  expect(a.decide(1, t + 280)[0]).toBeNull();
});
it("keeps the fix across a restart", () => {
  const { a, svc, t } = setup();
  const again = new Automations(svc as VehicleService);
  expect(again.decide(1, t)[0]).toBe("on");
  expect(a.decide(1, t)[0]).toBe("on");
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

it("arms a car that went quiet after a settled stop (asleep in a car park), not one quiet after one parked report", async () => {
  // Real 13/12 basement stop: parked 14:37:38, locked 14:40:22, reports every 1-2 min, asleep after 14:46:08.
  let e = setup();
  e.settings.auto_sentry.min_parked_min = 2;
  e.s.security.locked = false;
  await e.a.evaluate(1, e.t); // first parked report (unlocked): the stop starts
  e.s.security.locked = true;
  e.st.reported_at = e.st.fetched_at = e.t + 510; // last report, 8.5 min into the stop
  e.st.fetched_at = e.t + 900; // Zeekr still answers, with the same old report
  e.settings["auto_sentry_state:1"].retry_after = 0;
  e.svc.inFlight = () => null;
  // Without the quiet rule this was "Waiting for a current vehicle report".
  expect(await e.a.evaluate(1, e.t + 840)).toBe("on");
  expect(e.svc.recordEvent.mock.calls.at(-1)[1].detail.message).toContain("gone quiet");

  e = setup(); // quiet right after one parked report: could be a red light before a tunnel
  e.settings.auto_sentry.min_parked_min = 2;
  await e.a.evaluate(1, e.t);
  e.st.fetched_at = e.t + 400;
  expect(await e.a.evaluate(1, e.t + 400)).toBeNull();
  expect(e.settings["auto_sentry_state:1"].last_decision).toContain("too soon after parking");

  e = setup(); // a report too old to trust
  await e.a.evaluate(1, e.t);
  e.st.reported_at = e.t + 600; e.st.fetched_at = e.t + 7 * 3600;
  expect(e.a.decide(1, e.t + 7 * 3600)[0]).toBeNull();
});

it("does not arm at home when garage GPS drifts while parked", async () => {
  // Real 12-13/12: parked 6 m from Home at 18:37, then 113 m at 00:17 (radius 50 + margin 50), odometer unchanged.
  const e = setup();
  const { a, svc, st, s, t } = e;
  Object.assign(s.location, { lat: 1.00005, lon: 1, trusted: true, reported_at: t });
  a.observePosition(1, st); // seen parked inside Home
  s.modes.sentry = false;
  Object.assign(s.location, { lat: 1.00102, lon: 1 }); // ~113 m
  a.observePosition(1, st);
  expect(a.decide(1, t)[0]).toBeNull();
  expect(a.decide(1, t)[1]).toBe("At Home.");
  expect(await a.evaluate(1, t)).toBeNull();
  expect(svc.submitCommand).not.toHaveBeenCalled();
  // No reminder either: the car is home, not away.
  st.reported_at = t - 400; st.fetched_at = t - 20;
  expect(a.checkQuiet(1, t)).toBeNull();
  st.reported_at = st.fetched_at = t;
  // A trusted position far past any drift means it really moved, odometer or not.
  Object.assign(s.location, { lat: 1.01, lon: 1 }); // ~1.1 km
  a.observePosition(1, st);
  expect(a.decide(1, t)[0]).toBe("on");
});

it("forgets home once the car drives", () => {
  const { a, st, s, t } = setup();
  Object.assign(s.location, { lat: 1.00005, lon: 1, trusted: true, reported_at: t });
  a.observePosition(1, st);
  s.driving.state = "driving";
  a.observePosition(1, st);
  s.driving.state = "parked";
  Object.assign(s.location, { lat: 1.00102, lon: 1 }); // parked again ~113 m away, after a drive: away
  a.observePosition(1, st);
  expect(a.decide(1, t)[0]).toBe("on");
});

it("logs each change of decision once, with its evidence and no coordinates", async () => {
  const { a, svc, s, t } = setup();
  s.security.locked = false;
  await a.evaluate(1, t);
  await a.evaluate(1, t + 30);
  const logged = svc.recordEvent.mock.calls.filter((c: Dict[]) => c[1].kind === "auto_sentry_decision");
  expect(logged.length).toBe(1);
  expect(logged[0][1].title).toBe("Auto Sentry: Away from safe places but the car is not reported locked.");
  expect(logged[0][1].detail).toMatchObject({ gps_trusted: false, odometer: 123, fix_odometer: 123, drive_state: "parked" });
  expect(JSON.stringify(logged[0][1].detail)).not.toMatch(/1\.03/);
  s.driving.state = "driving";
  await a.evaluate(1, t + 60); // "Car is not parked." is not logged
  expect(svc.recordEvent.mock.calls.filter((c: Dict[]) => c[1].kind === "auto_sentry_decision").length).toBe(1);
});

it("explains in the reminder why Auto Sentry did not arm, without claiming no signal", async () => {
  const e = quiet();
  e.s.driving.state = "parked";
  e.settings["auto_sentry_state:1"] = { last_decision: "The car went quiet too soon after parking to be sure it has stopped." };
  expect(e.a.checkQuiet(1, e.t)).toBe("sent");
  const body = e.svc.notifier.notify.mock.calls[0][2];
  expect(body).toContain("did not arm it: The car went quiet too soon after parking");
  expect(body).not.toMatch(/signal/);
});
