// Port of app/normalize.py. Same rules: a value the car did not report is null;
// unknown codes keep raw_code and give a null derived value. See the Python file
// and docs/PARITY_MATRIX.md for the field meanings checked on the real AU 7X.

import { Dict, pyRound, pyStr, truthyObj } from "./util";

const SIDES = ["Driver", "Passenger", "DriverRear", "PassengerRear"] as const;
// Australian 7X is right-hand drive: Zeekr's "Driver" fields are the front-right corner.
const SIDE_MAP: Record<string, string> = { Driver: "fr", Passenger: "fl", DriverRear: "rr", PassengerRear: "rl" };

export function num(v: any): number | null {
  if (v === null || v === undefined || v === "" || typeof v === "boolean" || typeof v === "object") return null;
  const f = typeof v === "number" ? v : Number(String(v).trim());
  if (typeof v === "string" && String(v).trim() === "") return null;
  return Number.isFinite(f) ? f : null;
}
/** A group of fields. Anything else in its place (text, a list) counts as not reported. */
const group = (v: any): Dict => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const int = (v: any) => { const f = num(v); return f === null ? null : Math.trunc(f); };
const s = pyStr;
function ts(v: any): number | null {
  const f = num(v);
  if (f === null || f <= 0) return null;
  return f > 1e11 ? f / 1000 : f;
}
function flag(v: any, trueCodes = ["1"], falseCodes = ["0"]): boolean | null {
  if (typeof v === "boolean") return v;
  const x = s(v);
  if (x === null || x === "") return null;
  if (x.toLowerCase() === "true" || trueCodes.includes(x)) return true;
  if (x.toLowerCase() === "false" || falseCodes.includes(x)) return false;
  return null;
}
// 3 normal, 2 low, 1 very low (not used for washer fluid: unknown scale on the AU 7X).
const fluid = (v: any) => ({ "3": "ok", "2": "low", "1": "critical" } as Dict)[s(v) || ""] ?? null;
// Under 6 V is a placeholder (AU 7X sent 5.0 with stateOfHealth "0" going into deep sleep), not a reading.
const volts12v = (v: any) => { const f = num(v); return f !== null && f < 6 ? null : f; };
const lid = (v: any) => ({ "1": "open", "2": "closed" } as Dict)[s(v) || ""] ?? null;

function windowState(status: any, pos: any) {
  const st = s(status);
  const p = int(pos);
  if (st === null && p === null) return { open: null, position: null };
  let isOpen: boolean | null;
  if (st === "2") isOpen = false;
  else if (st === "0" || st === "1") isOpen = p !== null ? p > 0 : true;
  else isOpen = p !== null ? p > 0 : null;
  return { open: isOpen, position: p, raw_code: st };
}
function heatLevel(v: any) { const x = int(v); return x !== null && x >= 0 && x <= 3 ? x : null; }
function ventLevel(sts: any, detail: any) {
  const x = int(sts);
  if (x === null) return null;
  if (x === 2 || x === 0) return 0;
  if (x === 1) { const d = int(detail); return d !== null && d >= 1 && d <= 3 ? d : null; }
  return null;
}

/** vstdModeState is authoritative ("1" on / "0" off); liveDetectionState only when it is absent. */
export function sentryState(modes: Dict): boolean | null {
  if (!truthyObj(modes)) return null;
  const v = (s(modes.vstdModeState) || "").toLowerCase();
  return v === "1" || v === "true" ? true : v === "0" || v === "false" ? false : null;
}

/** statusOfChargerConnection (1/2/3 = connected, 0 = none) decides "plugged"; isPluggedIn only as fallback. */
export function chargeState(ev: Dict, chg: Dict): [string, boolean | null] {
  let plugged = flag(ev.statusOfChargerConnection, ["1", "2", "3"], ["0"]);
  if (plugged === null && typeof ev.isPluggedIn === "boolean") plugged = ev.isPluggedIn;
  if (plugged === false) return ["unplugged", false];
  const isCharging = ev.isCharging;
  const code = s(ev.chargerState);
  const power = num(chg.chargePower) || 0;
  const stopped = (code === "25" || code === "26") && isCharging !== true;
  if (isCharging === true || ["1", "2", "15"].includes(code ?? "") || (power > 0.3 && !stopped) /* plugged is never false here */) {
    return ["charging", plugged === null ? true : plugged];
  }
  if (plugged === true) {
    const soc = num(ev.chargeLevel);
    if ((code === "25" || code === "26") && soc !== null && soc >= 99.5) return ["complete", true];
    return ["plugged", true];
  }
  return ["unknown", null];
}

export function normalise(raw: Dict, fetched: Dict): Dict {
  const status = group(raw.status);
  const add = group(status.additionalVehicleStatus);
  const basic = group(status.basicVehicleStatus);
  const ev = group(add.electricVehicleStatus);
  const maint = group(add.maintenanceStatus);
  const clim = group(add.climateStatus);
  const safety = group(add.drivingSafetyStatus);
  const running = group(add.runningStatus);
  const chg = group(raw.charging);
  const limit = group(raw.limit);
  const modes = group(raw.modes);
  const cplan = group(raw.charge_plan);
  const tplan = group(raw.travel_plan);
  const sm = SIDE_MAP;

  const stFetched = fetched.status ?? null;
  const stReported = ts(status.updateTime) || ts(basic.updateTime) || null;
  const section = (reported: number | null, fetchedAt: number | null, data: Dict): Dict =>
    ({ ...data, reported_at: reported, fetched_at: fetchedAt, available: fetchedAt !== null && fetchedAt !== undefined });

  // Battery
  const mainBatt = group(maint.mainBatteryStatus);
  const battery = section(stReported, stFetched, {
    soc: num(ev.chargeLevel),
    range_km: num(ev.distanceToEmptyOnBatteryOnly),
    avg_consumption: num(ev.averPowerConsumption),
    calibration_needed: ev.hvBatteryOptimizeFlag !== null && ev.hvBatteryOptimizeFlag !== undefined ? s(ev.hvBatteryOptimizeFlag) === "1" : null,
    time_to_full_min: num(ev.timeToFullyCharged),
    battery_12v: volts12v(mainBatt.voltage),
    battery_12v_soc: num(mainBatt.chargeLevel),
  });
  const ttf = battery.time_to_full_min;
  if (ttf !== null && (ttf >= 2046 || ttf > 1440 || ttf < 0)) battery.time_to_full_min = null;

  // Charging: details older than the status must not decide the state.
  const chgFresh = (fetched.charging || 0) >= (fetched.status || 0) - 900;
  const [state, plugged] = chargeState(ev, chgFresh ? chg : {});
  const socLimitRaw = num(limit.soc);
  const socLimit = socLimitRaw === null ? null : socLimitRaw > 100 ? pyRound(socLimitRaw / 10) : pyRound(socLimitRaw);
  const power = num(chg.chargePower);
  const powerKw = state === "charging" && !chgFresh ? null
    : state !== "charging" && power !== null ? 0
    : (power || 0) > 0 ? power : power !== null ? 0 : null;
  const charging = section(ts(chg.updateTime) || stReported, fetched.charging || stFetched, {
    state, plugged, power_kw: powerKw,
    voltage: chgFresh ? num(chg.chargeVoltage) : null, current: chgFresh ? num(chg.chargeCurrent) : null, speed_kmh: num(chg.chargeSpeed),
    limit: socLimit, limit_fetched_at: fetched.limit ?? null,
    charge_type: state === "charging" && power ? ((power || 0) > 22 ? "DC" : "AC") : null,
    lid: lid(ev.chargeLidDcAcStatus), // the official app reads only this field
    raw_code: s(ev.chargerState),
  });

  // Security
  const doors: Dict = {};
  for (const side of SIDES) {
    doors[sm[side]] = { open: flag(safety[`doorOpenStatus${side}`]), locked: flag(safety[`doorLockStatus${side}`], ["1"], ["0", "2"]) };
  }
  const central = flag(safety.centralLockingStatus, ["1"], ["0", "2"]);
  const security = section(stReported, stFetched, {
    locked: central, doors,
    boot: { open: flag(safety.trunkOpenStatus), locked: flag(safety.trunkLockStatus, ["1"], ["0", "2"]) },
    frunk: { open: flag(safety.engineHoodOpenStatus) },
    park_brake: flag(safety.electricParkBrakeStatus),
    alarm: safety.vehicleAlarm && typeof safety.vehicleAlarm === "object" && !Array.isArray(safety.vehicleAlarm) ? s(safety.vehicleAlarm.alrmSt) : null,
    sentry: sentryState(modes),
  });
  const anyDoorOpen = Object.values(doors).map((d: any) => d.open).filter((x) => x !== null);
  security.any_open = anyDoorOpen.length || security.boot.open !== null
    ? anyDoorOpen.some(Boolean) || !!security.boot.open || !!security.frunk.open
    : null;

  // Windows
  const windows: Dict = {};
  for (const side of SIDES) windows[sm[side]] = windowState(clim[`winStatus${side}`], clim[`winPos${side}`]);
  const curtainPos = int(clim.curtainPos);
  const curtainCode = s(clim.curtainOpenStatus);
  let sunshadeOpen: boolean | null = null;
  if (curtainPos !== null) sunshadeOpen = curtainPos > 0;
  else if (curtainCode === "1" || curtainCode === "2") sunshadeOpen = curtainCode === "2";
  const winOpen = Object.values(windows).map((w: any) => w.open).filter((x) => x !== null);
  const windowsSection = section(ts(clim.updateTime) || stReported, stFetched, {
    windows, sunshade: { open: sunshadeOpen, position: curtainPos }, any_open: winOpen.some(Boolean) ? true : winOpen.length === Object.keys(windows).length && winOpen.length ? false : null, // closed only when all report
  });

  // Climate
  const seats = {
    [sm.Driver]: { heat: heatLevel(clim.drvHeatSts), vent: ventLevel(clim.drvVentSts, clim.drvVentDetail) },
    [sm.Passenger]: { heat: heatLevel(clim.passHeatingSts), vent: ventLevel(clim.passVentSts, clim.passVentDetail) },
    rl: { heat: heatLevel(clim.rlHeatingSts), vent: ventLevel(clim.rlVentSts, clim.rlVentDetail) },
    rr: { heat: heatLevel(clim.rrHeatingSts), vent: ventLevel(clim.rrVentSts, clim.rrVentDetail) },
  };
  const steer = s(clim.steerWhlHeatingSts);
  const climate = section(ts(clim.updateTime) || stReported, stFetched, {
    interior_temp: num(clim.interiorTemp), exterior_temp: num(clim.exteriorTemp),
    ac_on: flag(clim.preClimateActive),
    defrost: "defrost" in clim ? flag(clim.defrost) : null,
    steering_heat: steer === "1" ? true : steer === "2" ? false : null, // AU 7X: 1 = on, 2 = off (both seen); other codes unknown
    air_blower: flag(clim.airBlowerActive),
    seats,
  });

  // Driving / location
  const engine = (s(basic.engineStatus) || "").toLowerCase();
  const speed = num(basic.speed);
  let driveState = "unknown";
  if (engine === "engine-running" || (speed || 0) > 3) driveState = "driving";
  else if (["engine-off", "ready", "charging"].includes(engine) || speed === 0) driveState = "parked";
  const driving = section(stReported, stFetched, {
    state: driveState, speed, heading: num(basic.direction), engine_status: engine || null,
    usage_mode: s(basic.usageMode),
    trip_meter_km: running.tripMeter2 !== null && running.tripMeter2 !== undefined ? num(running.tripMeter2) : num(running.tripMeter1),
    avg_speed: num(running.avgSpeed),
  });
  const pos = group(basic.position);
  let lat = num(pos.latitude);
  let lon = num(pos.longitude);
  if (lat !== null && Math.abs(lat) > 90) lat = lat / 3600000;
  if (lon !== null && Math.abs(lon) > 180) lon = lon / 3600000;
  if (lat === 0 && lon === 0) { lat = null; lon = null; }
  const trusted = pos.posCanBeTrusted;
  const location = section(ts(pos.updateTime) || stReported, stFetched, {
    lat, lon, altitude: num(pos.altitude),
    trusted: trusted === null || trusted === undefined ? null : ["1", "true"].includes(String(trusted).toLowerCase()),
  });

  // Health
  const tyres: Dict = {};
  for (const side of SIDES) {
    tyres[sm[side]] = {
      pressure_kpa: num(maint[`tyreStatus${side}`]), temp_c: num(maint[`tyreTemp${side}`]),
      warning: flag(maint[`tyrePreWarning${side}`], ["1", "2", "3"], ["0"]),
      temp_warning: flag(maint[`tyreTempWarning${side}`], ["1", "2", "3"], ["0"]),
    };
  }
  const health = section(stReported, stFetched, {
    odometer: num(maint.odometer),
    brake_fluid: fluid(maint.brakeFluidLevelStatus),
    // The AU 7X sends coolant under runningStatus, not maintenanceStatus.
    coolant: fluid(running.engineCoolantLevelStatus || maint.engineCoolantLevelStatus),
    tyres,
  });

  // Modes. parkingComfortState is a persistent "enabled" flag, so no Parking Comfort on/off is derived.
  const hasModes = truthyObj(modes);
  const mode = (key: string) => (hasModes ? flag(modes[key]) : null);
  const modesSection = section(null, fetched.modes ?? null, {
    parking_comfort: null, camping: mode("campingModeState"), car_wash: mode("washCarModeState"),
    overheat_protection: mode("overheatState"), visitor: mode("visitorModeState"), privacy: mode("privacyMode"),
    journey_log: mode("journalLogState"), gps: mode("gpsstate"), sentry: sentryState(modes),
    sentry_codes: hasModes ? { vstdModeState: s(modes.vstdModeState), liveDetectionState: s(modes.liveDetectionState) } : null,
    panic: mode("panicState"),
  });

  // Schedules
  const hasC = truthyObj(cplan), hasT = truthyObj(tplan);
  const schedules = section(null, fetched.charge_plan || fetched.travel_plan || null, {
    charge_plan: {
      active: hasC ? s(cplan.command) === "start" : null,
      start: s(cplan.startTime) || null,
      end: s(cplan.endTime) || null,
      battery_conditioning: hasC ? (cplan.bcTempActive ?? null) : null,
    },
    travel_plan: {
      active: hasT ? s(tplan.command) === "start" : null,
      scheduled_at: ts(tplan.scheduledTime),
      ac: hasT ? flag(tplan.ac) : null,
      steering_heat: hasT ? flag(tplan.bw) : null,
    },
  });

  return {
    fetched_at: stFetched,
    reported_at: stReported,
    sections: { battery, charging, security, windows: windowsSection, climate, driving, location, health, modes: modesSection, schedules },
  };
}

export function telemetryRow(state: Dict): Dict {
  const sx = state.sections;
  const tyres = sx.health.tyres;
  const loc = sx.location;
  const [lat, lon] = loc.trusted !== false ? [loc.lat, loc.lon] : [null, null];
  const plugged = sx.charging.plugged;
  const locked = sx.security.locked;
  return {
    ts: state.fetched_at, reported_at: state.reported_at, soc: sx.battery.soc, range_km: sx.battery.range_km,
    odometer: sx.health.odometer, interior_temp: sx.climate.interior_temp, exterior_temp: sx.climate.exterior_temp,
    charge_power_kw: sx.charging.power_kw, charge_state: sx.charging.state, plugged: plugged === null ? null : plugged ? 1 : 0,
    drive_state: sx.driving.state, speed: sx.driving.speed, lat, lon, locked: locked === null ? null : locked ? 1 : 0,
    tyre_fl: tyres.fl.pressure_kpa, tyre_fr: tyres.fr.pressure_kpa, tyre_rl: tyres.rl.pressure_kpa, tyre_rr: tyres.rr.pressure_kpa,
    battery_12v: sx.battery.battery_12v,
  };
}
