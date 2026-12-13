// Port of app/events.py: activity events from successive states. The first
// state only sets a baseline; null never counts as a change.

import { Dict, fmt0, haversineM, local, matchPlace } from "./util";

const POS_NAMES: Record<string, string> = { fl: "front left", fr: "front right", rl: "rear left", rr: "rear right" };
const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);

export interface Ev { kind: string; category: string; title: string; severity: string; detail: Dict }
const E = (kind: string, category: string, title: string, severity = "info", detail: Dict = {}): Ev => ({ kind, category, title, severity, detail });

/** True when charging stopped within -10..+20 min of the schedule's (local) end time. */
export function stoppedBySchedule(state: Dict): boolean {
  const plan = state?.sections?.schedules?.charge_plan || {};
  const end = plan.end;
  if (!plan.active || !end || !String(end).includes(":")) return false;
  const [hh, mm] = String(end).split(":").slice(0, 2).map((x) => parseInt(x, 10));
  if (Number.isNaN(hh) || Number.isNaN(mm)) return false;
  const t = state.reported_at || state.fetched_at;
  if (!t) return false;
  const l = local(t);
  let minutes = l.hour * 60 + l.minute - (hh * 60 + mm);
  minutes = ((((minutes + 720) % 1440) + 1440) % 1440) - 720;
  return minutes >= -10 && minutes <= 20;
}

export function get(state: Dict | null, path: string): any {
  let cur: any = state ? state.sections : null;
  for (const part of path.split(".")) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
    cur = cur[part];
  }
  return cur ?? null;
}

function changed(prev: Dict, next: Dict, path: string): [any, any] | null {
  const a = get(prev, path), b = get(next, path);
  if (a === null || b === null || a === b) return null;
  return [a, b];
}

export function detect(prev: Dict | null, next: Dict, places: Dict[], prefs: Dict = {}): Ev[] {
  if (!prev) return [];
  const out: Ev[] = [];
  let c: [any, any] | null;

  if ((c = changed(prev, next, "security.locked"))) out.push(E(c[1] ? "locked" : "unlocked", "security", c[1] ? "Car locked" : "Car unlocked", c[1] ? "info" : "notice"));
  for (const pos of ["fl", "fr", "rl", "rr"]) {
    if ((c = changed(prev, next, `security.doors.${pos}.open`)))
      out.push(E(c[1] ? "door_opened" : "door_closed", "security", `${cap(POS_NAMES[pos])} door ${c[1] ? "opened" : "closed"}`, "info", { position: pos }));
  }
  if ((c = changed(prev, next, "security.boot.open"))) out.push(E(c[1] ? "boot_opened" : "boot_closed", "security", c[1] ? "Boot opened" : "Boot closed"));
  if ((c = changed(prev, next, "security.frunk.open"))) out.push(E(c[1] ? "frunk_opened" : "frunk_closed", "security", c[1] ? "Frunk opened" : "Frunk closed"));
  if ((c = changed(prev, next, "modes.sentry"))) out.push(E(c[1] ? "sentry_on" : "sentry_off", "security", c[1] ? "Sentry on" : "Sentry off"));

  if ((c = changed(prev, next, "windows.any_open"))) out.push(E(c[1] ? "windows_opened" : "windows_closed", "windows", c[1] ? "A window was opened" : "All windows closed"));
  if ((c = changed(prev, next, "windows.sunshade.open"))) out.push(E(c[1] ? "sunshade_opened" : "sunshade_closed", "windows", c[1] ? "Sunshade opened" : "Sunshade closed"));

  if ((c = changed(prev, next, "climate.ac_on"))) {
    out.push(E(c[1] ? "climate_on" : "climate_off", "climate", c[1] ? "Air conditioning on" : "Air conditioning off", "info", { interior_temp: get(next, "climate.interior_temp") }));
  }

  const a = get(prev, "charging.state"), b = get(next, "charging.state");
  const soc = get(next, "battery.soc");
  const limit = get(next, "charging.limit");
  if (a && b && a !== b && a !== "unknown" && b !== "unknown") {
    if (a === "unplugged" && ["plugged", "charging", "complete"].includes(b)) out.push(E("plugged_in", "charging", "Charging cable connected", "info", { soc }));
    if (b === "charging") out.push(E("charging_started", "charging", "Charging started", "info", { soc }));
    if (a === "charging" && b !== "charging") {
      if (b === "complete" || (soc !== null && limit !== null && soc >= limit - 1)) out.push(E("charging_complete", "charging", "Charging complete", "info", { soc, limit }));
      else if (b === "unplugged") out.push(E("charging_stopped", "charging", "Charging stopped (unplugged)", "notice", { soc }));
      else if (stoppedBySchedule(next)) {
        const end = get(next, "schedules.charge_plan.end");
        out.push(E("charging_schedule_end", "charging", `Scheduled charge finished at ${end}`, "info", { soc, limit, end }));
      } else out.push(E("charging_paused", "charging", "Charging paused before the limit", "warning", { soc, limit }));
    }
    if (b === "unplugged" && (a === "plugged" || a === "complete")) out.push(E("unplugged", "charging", "Charging cable disconnected", "info", { soc }));
  }

  const low = Number(prefs.battery_low_pct ?? 20);
  const sa = get(prev, "battery.soc"), sb = get(next, "battery.soc");
  if (sa !== null && sb !== null && sa >= low && low > sb) out.push(E("battery_low", "battery", `Battery below ${fmt0(low)}%`, "warning", { soc: sb }));

  for (const pos of ["fl", "fr", "rl", "rr"]) {
    if ((c = changed(prev, next, `health.tyres.${pos}.warning`)) && c[1]) {
      out.push(E("tyre_warning", "health", `Tyre pressure warning (${POS_NAMES[pos]})`, "warning", { position: pos, pressure_kpa: get(next, `health.tyres.${pos}.pressure_kpa`) }));
    }
  }

  const da = get(prev, "driving.state"), db = get(next, "driving.state");
  if (da === "parked" && db === "driving") out.push(E("drive_started", "driving", "Car started driving", "notice"));
  else if (da === "driving" && db === "parked") out.push(E("drive_ended", "driving", "Car parked"));

  const plA = [get(prev, "location.lat"), get(prev, "location.lon")];
  const plB = [get(next, "location.lat"), get(next, "location.lon")];
  const trusted = get(next, "location.trusted") !== false;
  // Parked throughout with the odometer unchanged: a different position is GPS drift (100+ m in a garage),
  // not leaving or arriving. A real move of a parked car (towing) still gives "Car position changed".
  const oa = get(prev, "health.odometer"), ob = get(next, "health.odometer");
  const stayedPut = da === "parked" && db === "parked" && oa !== null && oa === ob;
  if (!plA.includes(null) && !plB.includes(null) && trusted) {
    const moved = haversineM(plA[0], plA[1], plB[0], plB[1]);
    if (moved > Number(prefs.move_threshold_m ?? 150) && !(da === "parked" && db === "driving")) {
      if (db !== "driving") out.push(E("moved", "driving", "Car position changed", "notice", { distance_m: Math.round(moved) }));
    }
    const hyst = Number(prefs.geofence_hysteresis_m ?? 50);
    const pOld = matchPlace(plA[0], plA[1], places, hyst);
    const pNew = matchPlace(plB[0], plB[1], places);
    const pOldStrict = matchPlace(plA[0], plA[1], places);
    if (!stayedPut && pOldStrict && (pNew === null || pNew.id !== pOldStrict.id)) {
      const stillNear = matchPlace(plB[0], plB[1], [pOldStrict], hyst);
      if (!stillNear) out.push(E("place_left", "location", `Left ${pOldStrict.name}`, "info", { place_id: pOldStrict.id, place: pOldStrict.name, kind: pOldStrict.kind }));
    }
    if (!stayedPut && pNew && (pOld === null || pOld.id !== pNew.id)) {
      out.push(E("place_arrived", "location", `Arrived at ${pNew.name}`, "info", { place_id: pNew.id, place: pNew.name, kind: pNew.kind }));
    }
  }
  return out;
}
