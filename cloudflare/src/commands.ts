// Port of app/commands.py: remote command catalogue, payload builders and the
// checks that confirm a command against the car's reported state.

import { Dict, pyRound } from "./util";

export class CommandError extends Error {}

type Verify = (state: Dict, p: Dict) => boolean | null;
export interface CommandSpec {
  id: string; label: string; group: string; support: string; kind: string; service_id: string; command: string;
  build: ((p: Dict) => Dict) | null; params: Dict; sensitive: boolean; min_role: string; verify: Verify | null;
  verify_note: string; note: string; verify_timeout: number;
  /** For a latch that locks itself again: the result when the car reported afterwards and nobody opened it. Not a failure. */
  unused_note: string; stale_note: string;
}

const sp = (...pairs: [string, string][]) => ({ serviceParameters: pairs.map(([key, value]) => ({ key, value })) });
const sec = (state: Dict) => state?.sections ?? {};
/** Python dict.get(key, default): a key present with null stays null. */
const getd = (p: Dict, key: string, def: any) => (key in p ? p[key] : def);
const g = (o: any, ...path: string[]) => path.reduce((c, k) => (c && typeof c === "object" ? c[k] : undefined), o) ?? null;

function clampInt(p: Dict, key: string, lo: number, hi: number, def: number | null = null, step = 1): number {
  const raw = getd(p, key, def);
  if (raw === null || raw === undefined) throw new CommandError(`${key} is required`);
  const f = Number(raw);
  if (typeof raw === "boolean" || !Number.isFinite(f) || (typeof raw === "string" && raw.trim() === "")) throw new CommandError(`${key} must be a number`);
  let v = Math.trunc(pyRound(f));
  if (v < lo || v > hi) throw new CommandError(`${key} must be between ${lo} and ${hi}`);
  if (step > 1) v = Math.trunc(pyRound(v / step) * step);
  return v;
}

export function hhmm(p: Dict, key: string): string {
  const parts = String(p[key] ?? "").trim().split(":");
  if (parts.length !== 2 || !parts.every((x) => /^\d+$/.test(x))) throw new CommandError(`${key} must be HH:MM`);
  const h = parseInt(parts[0], 10), m = parseInt(parts[1], 10);
  if (!(h >= 0 && h <= 23 && m >= 0 && m <= 59)) throw new CommandError(`${key} must be a valid time`);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const eq = (path: string[], want: any): Verify => (state) => { const v = g(sec(state), ...path); return v === null ? null : v === want; };
const climateCheck: Verify = (state, p) => { const v = g(sec(state), "climate", "ac_on"); return v === null ? null : v === !!p.on; };
const chargingCheck = (want: boolean): Verify => (state) => {
  const st = g(sec(state), "charging", "state");
  if (st === null || st === "unknown") return null;
  return (st === "charging") === want;
};
const limitCheck: Verify = (state, p) => { const v = g(sec(state), "charging", "limit"); return v === null ? null : Math.trunc(v) === Math.trunc(Number(p.limit)); };
// Only a boot/frunk the car reports as *open* counts (an unlocked latch is not proof).
const openCheck = (part: string): Verify => (state) => { const v = g(sec(state), "security", part, "open"); return v === null ? null : v === true; };

function planMatches(state: Dict, p: Dict): boolean | null {
  const plan = g(sec(state), "schedules", "charge_plan") || {};
  const active = plan.active ?? null;
  if (active === null) return null;
  const want = !!getd(p, "enabled", true);
  if (active !== want) return false;
  if (!want) return true;
  if (!plan.start || !plan.end) return null;
  const norm = (t: string) => String(t).split(":").slice(0, 2).map((x) => String(parseInt(x, 10)).padStart(2, "0")).join(":");
  try {
    return norm(plan.start) === hhmm(p, "start") && norm(plan.end) === hhmm(p, "end");
  } catch {
    return null;
  }
}

function travelMatches(state: Dict, p: Dict): boolean | null {
  const plan = g(sec(state), "schedules", "travel_plan") || {};
  const active = plan.active ?? null;
  if (active === null) return null;
  const want = !!getd(p, "enabled", true);
  if (active !== want) return false;
  if (!want) return true;
  const at = plan.scheduled_at;
  if (at === null || at === undefined) return null;
  const dep = Number(p.depart_at_ms);
  if (!Number.isFinite(dep)) return null;
  if (Math.abs(Number(at) - Math.trunc(dep) / 1000) > 60) return false;
  for (const [key, def] of [["ac", true], ["steering_heat", false]] as const) {
    const reported = plan[key];
    if (reported === null || reported === undefined) return null;
    if (!!reported !== !!getd(p, key, def)) return false;
  }
  return true;
}


function buildClimate(p: Dict): Dict {
  if (p.on) {
    const temp = clampInt(p, "temp", 16, 30, 22);
    const dur = clampInt(p, "duration", 1, 15, 15);
    return sp(["AC", "true"], ["AC.temp", String(temp)], ["AC.duration", String(dur)]);
  }
  return sp(["AC", "false"]);
}
function buildLimit(p: Dict): Dict {
  const limit = clampInt(p, "limit", 50, 100, null, 5);
  p.limit = limit;
  return sp(["soc", String(limit * 10)], ["rcs.setting", "1"], ["altCurrent", "1"]);
}
function buildChargePlan(p: Dict): Dict {
  if (getd(p, "enabled", true)) return { command: "start", start_time: hhmm(p, "start"), end_time: hhmm(p, "end") };
  return { command: "stop", start_time: String(getd(p, "start", "")), end_time: String(getd(p, "end", "")) };
}
function buildTravelPlan(p: Dict): Dict {
  if (!getd(p, "enabled", true)) return { command: "stop", scheduled_time: "", ac: true, steering_heat: false };
  const ts = Number(p.depart_at_ms);
  if (p.depart_at_ms === null || p.depart_at_ms === undefined || !Number.isFinite(ts)) throw new CommandError("depart_at_ms is required");
  return { command: "start", scheduled_time: String(Math.trunc(ts)), ac: !!getd(p, "ac", true), steering_heat: !!getd(p, "steering_heat", false) };
}
const fixed = (...pairs: [string, string][]) => { const payload = sp(...pairs); return () => payload; };

const NO_VERIFY = "The cloud does not report a state for this action, so only the request result is shown.";
export const CATALOG: Record<string, CommandSpec> = {};
function add(id: string, label: string, group: string, support: string, o: Partial<CommandSpec> = {}) {
  CATALOG[id] = { id, label, group, support, kind: "remote", service_id: "", command: "start", build: null, params: {},
    sensitive: false, min_role: "operator", verify: null, verify_note: "", note: "", verify_timeout: 90, unused_note: "", stale_note: "", ...o };
}

add("lock", "Lock", "security", "reported", { service_id: "RDL", build: fixed(["door", "all"]), verify: eq(["security", "locked"], true) });
add("unlock", "Unlock", "security", "reported", { service_id: "RDU", command: "stop", build: fixed(["door", "all"]), verify: eq(["security", "locked"], false), sensitive: true,
  note: "Unlocks all doors. Requires confirmation and is recorded in the audit log." });
add("flash", "Flash lights", "security", "reported", { service_id: "RHL", build: fixed(["rhl", "light-flash"]), verify_note: NO_VERIFY });
add("honk", "Horn and lights", "security", "reported", { service_id: "RHL", build: fixed(["rhl", "horn-light-flash"]), verify_note: NO_VERIFY });
add("sentry_on", "Sentry on", "security", "reported", { service_id: "RSM", build: fixed(["rsm", "6"]), verify: eq(["modes", "sentry"], true) });
add("sentry_off", "Sentry off", "security", "reported", { service_id: "RSM", command: "stop", build: fixed(["rsm", "6"]), verify: eq(["modes", "sentry"], false) });

add("boot_open", "Release boot latch", "openings", "reported", { service_id: "RDU", build: fixed(["target", "trunk"]), verify: openCheck("boot"), sensitive: true,
  note: "Unlocks the boot only. Press the button on the boot to open it. It locks again after about 45 seconds if left untouched. Close it by hand.",
  unused_note: "Release sent. The boot was not opened, so it should have locked again.",
  stale_note: "Release sent, but the car has not reported since, so it is not known whether the boot was opened." });
add("frunk_open", "Release frunk", "openings", "reported", { service_id: "RDU", build: fixed(["target", "hood"]), verify: openCheck("frunk"), sensitive: true,
  note: "Unlocks the frunk latch only; lift by hand, and close it firmly by hand. Confirmed when the car reports the frunk open." });
add("charge_lid_open", "Open charge port", "openings", "reported", { service_id: "RDO", build: fixed(["target", "front-charge-lid"]), verify: eq(["charging", "lid"], "open"),
  note: "Reported to work intermittently. The result is checked against the car's reported lid state." });
add("charge_lid_close", "Close charge port", "openings", "reported", { service_id: "RDC", command: "stop", build: fixed(["target", "front-charge-lid"]), verify: eq(["charging", "lid"], "closed") });

add("windows_open", "Open windows", "windows", "reported", { service_id: "RWS", build: fixed(["target", "window"]), verify: eq(["windows", "any_open"], true), sensitive: true });
add("windows_close", "Close windows", "windows", "reported", { service_id: "RWS", command: "stop", build: fixed(["target", "window"]), verify: eq(["windows", "any_open"], false) });
add("sunshade_open", "Open sunshade", "windows", "reported", { service_id: "RWS", build: fixed(["target", "sunshade"]), verify: eq(["windows", "sunshade", "open"], true) });
add("sunshade_close", "Close sunshade", "windows", "reported", { service_id: "RWS", command: "stop", build: fixed(["target", "sunshade"]), verify: eq(["windows", "sunshade", "open"], false) });

add("climate", "Air Conditioner", "climate", "reported", { service_id: "ZAF", build: buildClimate, verify: climateCheck,
  params: { on: { type: "bool" }, temp: { type: "int", min: 16, max: 30, default: 22 }, duration: { type: "int", min: 1, max: 15, default: 15, unit: "min" } } });
add("steering_heat_on", "Steering wheel heat on", "climate", "reported", { service_id: "ZAF", build: fixed(["SW", "true"], ["SW.level", "3"], ["SW.duration", "15"]),
  verify: eq(["climate", "steering_heat"], true) });
add("steering_heat_off", "Steering wheel heat off", "climate", "reported", { service_id: "ZAF", build: fixed(["SW", "false"]), verify: eq(["climate", "steering_heat"], false) });

add("charge_start", "Start charging", "charging", "reported", { service_id: "RCS", build: fixed(["rcs.restart", "1"]), verify: chargingCheck(true) });
add("charge_stop", "Stop charging", "charging", "reported", { service_id: "RCS", command: "stop", build: fixed(["rcs.terminate", "1"]), verify: chargingCheck(false) });
add("charge_limit", "Charge limit", "charging", "reported", { service_id: "RCS", build: buildLimit, verify: limitCheck,
  params: { limit: { type: "int", min: 50, max: 100, step: 5, unit: "%" } } });
add("charge_schedule", "Charging schedule", "charging", "reported", { kind: "charge_plan", build: buildChargePlan, verify: planMatches,
  params: { enabled: { type: "bool" }, start: { type: "time" }, end: { type: "time" } } });
add("depart_at", "Departure air conditioning", "climate", "reported", { kind: "travel_plan", build: buildTravelPlan, verify: travelMatches,
  params: { enabled: { type: "bool" }, depart_at_ms: { type: "datetime" }, ac: { type: "bool", default: true }, steering_heat: { type: "bool", default: false } } });

export const getSpec = (id: string): CommandSpec | null => CATALOG[id] ?? null;

export function publicSpec(s: CommandSpec): Dict {
  return { id: s.id, label: s.label, group: s.group, support: s.support, sensitive: s.sensitive, min_role: s.min_role,
    params: s.params, verifiable: s.verify !== null, verify_note: s.verify_note, note: s.note };
}
