import { expect, it, vi } from "vitest";
import { Automations } from "../src/automations";
import { VehicleService } from "../src/service";
import { Dict, now } from "../src/util";

function setup() {
  const t = now();
  const settings: Dict = { auto_sentry: { enabled: true, min_parked_min: 0 } };
  const places: Dict[] = [{ id: 1, name: "Home", kind: "home", radius_m: 50, lat: 1, lon: 1 }];
  const s: Dict = { location: { lat: 1.03, lon: 1, trusted: true, reported_at: t - 30 },
    health: { odometer: 123 }, driving: { state: "driving" }, modes: { sentry: false, fetched_at: t },
    security: { locked: true }, battery: { soc: 60 }, climate: {}, charging: {} };
  const st = { sections: s, reported_at: t - 30, fetched_at: t - 30 };
  const svc: Dict = { dueFor: () => ({}), state: new Map([[1, st]]), places: () => places, inFlight: () => null,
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
  // Most unit cases start with a settled stop. Arrival tests reset the stop explicitly.
  Object.assign(settings["auto_sentry_state:1"], { parked_report_since: t - 60, parked_since: t, parked_odometer: 123 });
  return { a, svc, st, s, t, settings, places };
}

it("arms on the first confirmed lock despite GPS loss", async () => {
  const { a, svc, st, s, t, settings } = setup();
  settings["auto_sentry_state:1"].parked_since = null;
  s.security.locked = false;
  expect(await a.evaluate(1, t)).toBeNull();
  s.security.locked = true;
  st.reported_at = t + 10;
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
  const { a, st, s, t, settings } = setup();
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
  st.reported_at = s.location.reported_at = t + 120;
  expect(a.decide(1, t + 120)[0]).toBe("on");
  a.noteUserCommand(1, "sentry_off");
  st.reported_at = s.location.reported_at = t + 120;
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
  settings["auto_sentry_state:1"].parked_since = null;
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
  s.modes.fetched_at = st.reported_at = st.fetched_at = t + 240;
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
  e.s.modes.fetched_at = e.t + 840;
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
  // A large jump ends protection. The new stop still needs its own parking evidence.
  Object.assign(s.location, { lat: 1.01, lon: 1 });
  for (const dt of [60, 121]) {
    s.modes.fetched_at = st.fetched_at = st.reported_at = s.location.reported_at = t + dt;
    a.observePosition(1, st);
    expect(await a.evaluate(1, t + dt)).toBe(dt === 60 ? null : "on");
  }
});

it("forgets home once the car drives", async () => {
  const { a, st, s, t } = setup();
  Object.assign(s.location, { lat: 1.00005, lon: 1, trusted: true, reported_at: t });
  a.observePosition(1, st);
  s.driving.state = "driving";
  a.observePosition(1, st);
  await a.evaluate(1, t);
  s.driving.state = "parked";
  s.location.lat = 1.00102; // parked again ~113 m away, after a drive
  for (const dt of [60, 121]) {
    s.modes.fetched_at = st.fetched_at = st.reported_at = s.location.reported_at = t + dt;
    a.observePosition(1, st);
    expect(await a.evaluate(1, t + dt)).toBe(dt === 60 ? null : "on");
  }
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

// Garage arrivals where the car never sends a trusted position (synthetic data, modelled on a real overnight stop).
const HOME_LAT = 1, M = 1 / 111195; // degrees of latitude per metre
/** Parked and locked in the garage at Home: every position so far untrusted, 2 minute wait, odometer 500. */
async function garage() {
  const env = setup();
  const { a, st, s, t, settings } = env;
  settings.auto_sentry.min_parked_min = 2;
  /** One car report `min` minutes after arrival: metres from Home, GPS trust and any other changes. */
  const report = async (min: number, metres: number, trusted: boolean, change: Dict = {}) => {
    const at = t + min * 60;
    s.modes.fetched_at = st.reported_at = st.fetched_at = at;
    s.location = { lat: HOME_LAT + metres * M, lon: 1, trusted, reported_at: at };
    for (const [section, values] of Object.entries(change)) Object.assign(s[section], values);
    a.observePosition(1, st);
    return a.evaluate(1, at);
  };
  await report(-1, 2800, true, { driving: { state: "driving" }, health: { odometer: 499 }, charging: { plugged: false, state: "unplugged" } });
  // Arrives unplugged and unlocked; the cable and the lock follow in later reports.
  await report(0, 5, false, { driving: { state: "parked" }, health: { odometer: 500 }, security: { locked: false } });
  await report(1, 5, false, { charging: { plugged: true, state: "plugged" } });
  await report(2, 5, false, { security: { locked: true } });
  return { ...env, report };
}

it("does not arm in the garage on one trusted 232 m drift after only untrusted positions", async () => {
  const { a, svc, st, t, report } = await garage();
  for (const min of [10, 280, 290]) expect(await report(min, 5, false, { charging: { state: "charging" } })).toBeNull();
  expect(await report(582, 232, true)).toBeNull(); // armed Sentry at home before the fix
  expect(await report(583, 176, true)).toBeNull();
  // Not "away" for the reminder either, should the car then go quiet.
  st.fetched_at = t + 593 * 60;
  expect(a.checkQuiet(1, t + 593 * 60)).toBeNull();
  expect(await report(594, 150, false)).toBeNull(); // untrusted again, outside Home
  expect(svc.submitCommand).not.toHaveBeenCalled();
});

it("keeps the garage protection unplugged and across a restart", async () => {
  const { svc, st, t, report } = await garage();
  expect(await report(60, 5, false, { charging: { plugged: false, state: "unplugged" } })).toBeNull();
  expect(await report(120, 232, true)).toBeNull();
  const again = new Automations(svc as VehicleService);
  again.observePosition(1, st);
  expect(again.decide(1, t + 120 * 60)[0]).toBeNull();
});

it("never disarms on untrusted positions, only on a trusted one inside Home", async () => {
  const { svc, report } = await garage();
  expect(await report(30, 5, false, { modes: { sentry: true } })).toBeNull();
  expect(await report(40, 232, true)).toBeNull(); // protected by untrusted evidence only: still no disarm
  expect(await report(50, 5, false)).toBeNull();
  expect(svc.submitCommand).not.toHaveBeenCalled();
  expect(await report(60, 5, true)).toBe("off");
  expect(svc.submitCommand.mock.calls[0][2]).toBe("sentry_off");
});

it("ends the garage protection more than 500 m past the edge of Home when not plugged in", async () => {
  const unplugged = { charging: { plugged: false, state: "unplugged" } };
  let e = await garage(); // radius 50 m: the limit is 550 m from the centre
  expect(await e.report(60, 540, true, unplugged)).toBeNull();
  e = await garage();
  expect(await e.report(60, 560, true, unplugged)).toBe("on");
});

it("keeps the garage protection at any distance while plugged in at Home the whole time", async () => {
  const { svc, report } = await garage();
  expect(await report(60, 560, true, { charging: { state: "charging" } })).toBeNull();
  expect(await report(70, 3000, true, { charging: { state: "plugged" } })).toBeNull(); // charge ended, cable still in
  expect(svc.submitCommand).not.toHaveBeenCalled();
});

it("does not carry the Home cable over to a cable plugged in elsewhere", async () => {
  const { report } = await garage();
  // Unplugged and seen far away (unlocked, so nothing arms yet), then charging there: odometer not moved on yet.
  expect(await report(60, 800, true, { charging: { plugged: false, state: "unplugged" }, security: { locked: false } })).toBeNull();
  expect(await report(70, 800, true, { charging: { plugged: true, state: "charging" }, security: { locked: true } })).toBe("on");
});

it("does not treat a cable first seen more than 500 m away as the Home cable", async () => {
  const { report } = await garage();
  await report(30, 5, false, { charging: { plugged: false, state: "unplugged" } });
  // The short trip and the plugging in both fell between two reads.
  expect(await report(60, 800, true, { charging: { plugged: true, state: "charging" } })).toBe("on");
});

it("ends the garage protection with a drive, seen or only shown by the odometer", async () => {
  let e = await garage();
  // Seen driving, still with an untrusted position inside Home: passing by must not protect the next stop.
  await e.report(60, 5, false, { driving: { state: "driving" }, charging: { plugged: false, state: "unplugged" } });
  expect(await e.report(61, 232, true, { driving: { state: "parked" } })).toBeNull(); // still settling
  expect(await e.report(64, 232, true)).toBe("on");
  e = await garage();
  // The drive fell between two reads.
  expect(await e.report(60, 232, true, { health: { odometer: 501 }, charging: { plugged: false, state: "unplugged" } })).toBeNull();
  expect(await e.report(63, 232, true)).toBe("on");
  e = await garage();
  // Moved within the garage: protected again as soon as it is parked inside Home.
  await e.report(60, 5, false, { driving: { state: "driving" }, charging: { plugged: false, state: "unplugged" } });
  await e.report(61, 5, false, { driving: { state: "parked" } });
  expect(await e.report(64, 232, true)).toBeNull();
});

it("still arms while charging away from Home, with or without trusted GPS at the charger", async () => {
  for (const trusted of [true, false]) {
    const { svc, report } = await garage();
    await report(60, 4000, true, { driving: { state: "driving" }, health: { odometer: 504 }, charging: { plugged: false, state: "unplugged" } });
    expect(await report(61, 4000, trusted, { driving: { state: "parked" } })).toBeNull(); // still settling
    expect(await report(64, 4000, trusted, { charging: { plugged: true, state: "charging" } })).toBe("on");
    expect(svc.submitCommand.mock.calls.map((c: unknown[]) => c[2])).toEqual(["sentry_on"]);
  }
});

it("holds the current mode if the odometer drops out during garage drift", async () => {
  const { svc, report } = await garage();
  expect(await report(5, 5, true)).toBeNull();
  expect(await report(10, 232, true, { health: { odometer: null } })).toBeNull();
  expect(await report(15, 232, true, { modes: { sentry: true } })).toBeNull();
  expect(svc.submitCommand).not.toHaveBeenCalled();
});

it("does not show Away in Settings when a remembered garage stop blocks arming", async () => {
  const { a, svc, report } = await garage();
  svc.db.one = () => null;
  await report(60, 232, true);
  expect(a.status(1)).toMatchObject({ zone: "unknown", nearest_safe_place: "Home" });
  await report(70, 5, true);
  await report(80, 232, true);
  expect(a.status(1)).toMatchObject({ zone: "inside", nearest_safe_place: "Home" });
});

it("does not arm from a missing report time or GPS timestamp ahead of the car", () => {
  const { a, st, s, t } = setup();
  Object.assign(s.location, { lat: 1.03, lon: 1, trusted: true, reported_at: t + 3600 });
  expect(a.decide(1, t)[0]).toBeNull();
  s.location.reported_at = null;
  expect(a.decide(1, t)[0]).toBeNull();
  Object.assign(st, { reported_at: null });
  expect(a.decide(1, t)[0]).toBeNull();
});

it.each([0, 2])("requires distinct reports even with a %i minute wait", async (wait) => {
  const { a, svc, settings, st, s, t } = setup();
  settings.auto_sentry.min_parked_min = wait;
  settings["auto_sentry_state:1"].parked_since = null;
  for (const dt of [0, 60, 120, 300, 301]) {
    s.modes.fetched_at = st.fetched_at = t + dt;
    expect(await a.evaluate(1, t + dt)).toBeNull();
  }
  expect(svc.submitCommand).not.toHaveBeenCalled();
  st.reported_at = st.fetched_at = t + 302;
  expect(await a.evaluate(1, t + 302)).toBe("on");
});

it("refreshes a stale mode before sending and respects a manual change", async () => {
  const { a, svc, st, s, t } = setup();
  const due = { modes: t + 1200 };
  svc.dueFor = () => due;
  s.modes.fetched_at = t - 600;
  expect(await a.evaluate(1, t)).toBeNull();
  expect(due.modes).toBe(0);
  s.modes.fetched_at = t + 5;
  s.modes.sentry = true;
  a.onStateChange(1, { sections: { modes: { sentry: false } } }, st);
  expect(await a.evaluate(1, t + 5)).toBeNull();
  expect(svc.submitCommand).not.toHaveBeenCalled();
});

it("polls faster on unlock and caps settled away polling while automation is enabled", () => {
  const { svc, s, t, settings } = setup();
  const interval = () => VehicleService.prototype.intervalFor.call(svc as VehicleService, 1);
  svc.rt.parked_at[1] = t - 5000;
  svc.dueFor = () => ({ unlocked_at: t });
  expect(interval()).toBe(300);
  s.security.locked = false;
  expect(interval()).toBe(30);
  settings.auto_sentry.enabled = false;
  expect(interval()).toBe(600);
});

it("starts over after a short trip with unchanged odometer between polls", async () => {
  const { a, s, st, t, svc } = setup();
  s.location = { lat: 1.03, lon: 1, trusted: true, reported_at: t };
  a.observePosition(1, st);
  s.location.lat = 1.037;
  s.location.reported_at = st.reported_at = st.fetched_at = s.modes.fetched_at = t + 300;
  a.observePosition(1, st);
  expect(await a.evaluate(1, t + 300)).toBeNull();
  expect(svc.submitCommand).not.toHaveBeenCalled();
  s.location.reported_at = st.reported_at = st.fetched_at = t + 361;
  a.observePosition(1, st);
  expect(await a.evaluate(1, t + 361)).toBe("on");
});
