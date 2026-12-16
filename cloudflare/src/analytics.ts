// Port of app/analytics.py: charge sessions, costs, trips, trends, retention.

import { Database } from "./db";
import { stoppedBySchedule } from "./events";
import { Dict, isoDate, local, matchPlace, now, pyRound } from "./util";

export const DEFAULT_TARIFFS: Dict = {
  currency: "AUD",
  home: {
    name: "Home", mode: "tou", flat_rate: 0.3,
    periods: [
      { name: "Off-peak", start: "23:00", end: "07:00", rate: 0.12 },
      { name: "Shoulder", start: "07:00", end: "17:00", rate: 0.28 },
      { name: "Peak", start: "17:00", end: "21:00", rate: 0.48 },
      { name: "Shoulder", start: "21:00", end: "23:00", rate: 0.28 },
    ],
    efficiency: 0.9,
  },
  public_ac_rate: 0.45,
  public_dc_rate: 0.65,
};

const minutes = (hhmm: string) => { const [h, m] = hhmm.split(":"); return parseInt(h, 10) * 60 + parseInt(m, 10); };

export function rateAt(tariff: Dict, ts: number): [number, string] {
  if (tariff.mode !== "tou" || !tariff.periods?.length) return [Number(tariff.flat_rate ?? 0), "Flat"];
  const l = local(ts);
  const minute = l.hour * 60 + l.minute;
  for (const p of tariff.periods) {
    const s = minutes(p.start), e = minutes(p.end);
    const inside = s < e ? s <= minute && minute < e : minute >= s || minute < e;
    if (inside) return [Number(p.rate), p.name ?? ""];
  }
  return [Number(tariff.flat_rate ?? 0), "Flat"];
}

const MAX_SAMPLE_GAP_S = 1800;

export function gridEnergy(samples: Dict[], startedAt?: number | null, endedAt?: number | null): number | null {
  const pts = (samples || []).filter((x) => x.p !== null && x.p !== undefined);
  if (pts.length < 2) return null;
  let total = 0, covered = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const dt = pts[i + 1].ts - pts[i].ts;
    if (dt > MAX_SAMPLE_GAP_S) continue;
    total += (pts[i].p || 0) * dt / 3600;
    covered += dt;
  }
  const start = startedAt ?? pts[0].ts;
  const end = endedAt ?? pts[pts.length - 1].ts;
  const span = end - start;
  if (span <= 0 || covered < 0.9 * span) return null;
  return total > 0 ? pyRound(total, 2) : null;
}

function priced(tariff: Dict, kw: number, t0: number, t1: number): number {
  let cost = 0, t = t0;
  while (t < t1) {
    const step = Math.min(60 - (t % 60) || 60, t1 - t);
    const [rate] = rateAt(tariff, t + step / 2);
    cost += kw * step / 3600 * rate;
    t += step;
  }
  return cost;
}

export function estimateCost(session: Dict, tariffs: Dict, isHome: boolean): [number | null, string] {
  const energy = session.energy_kwh;
  const samples: Dict[] = session.samples || [];
  const measured = gridEnergy(samples, session.started_at, session.ended_at);
  const dc = session.charge_type === "DC";
  if (isHome && measured !== null) {
    const home = tariffs.home ?? DEFAULT_TARIFFS.home;
    const pts = samples.filter((x) => x.p !== null && x.p !== undefined);
    let cost = 0;
    for (let i = 0; i + 1 < pts.length; i++) if (pts[i + 1].ts - pts[i].ts <= MAX_SAMPLE_GAP_S) cost += priced(home, pts[i].p || 0, pts[i].ts, pts[i + 1].ts);
    return [pyRound(cost, 2), home.name ?? "Home"];
  }
  if (!isHome && measured !== null) {
    const rate = Number(tariffs[dc ? "public_dc_rate" : "public_ac_rate"] ?? 0);
    return [pyRound(measured * rate, 2), dc ? "Public DC" : "Public AC"];
  }
  if (energy === null || energy === undefined || energy <= 0) return [null, ""];
  if (isHome) {
    const home = tariffs.home ?? DEFAULT_TARIFFS.home;
    const eff = Number(home.efficiency ?? 0.9) || 0.9;
    if (samples.length >= 2 && home.mode === "tou") {
      const totalGain = Math.max(1e-6, samples[samples.length - 1].soc - samples[0].soc);
      let cost = 0;
      for (let i = 0; i + 1 < samples.length; i++) {
        const gain = Math.max(0, samples[i + 1].soc - samples[i].soc) / totalGain;
        const [rate] = rateAt(home, (samples[i].ts + samples[i + 1].ts) / 2);
        cost += energy / eff * gain * rate;
      }
      return [pyRound(cost, 2), home.name ?? "Home"];
    }
    const [rate, period] = rateAt(home, session.started_at);
    return [pyRound(energy / eff * rate, 2), `${home.name ?? "Home"} (${period})`];
  }
  const rate = Number(tariffs[dc ? "public_dc_rate" : "public_ac_rate"] ?? 0);
  return [pyRound(energy * rate, 2), dc ? "Public DC" : "Public AC"];
}

export class ChargeTracker {
  constructor(private db: Database) {}

  active(vid: number): Dict | null {
    const row = this.db.one("SELECT * FROM charge_sessions WHERE vehicle_id = ? AND status = 'active' ORDER BY started_at DESC LIMIT 1", vid);
    if (row) row.samples = JSON.parse(row.samples || "[]");
    return row;
  }

  update(vid: number, state: Dict, batteryKwh: number, places: Dict[], tariffs: Dict, keepLocation = true, remembered?: Dict | null): Dict | null {
    const s = state.sections;
    const cstate = s.charging.state;
    const soc = s.battery.soc;
    const power = s.charging.power_kw;
    const ts = s.charging.reported_at || state.fetched_at;
    const active = this.active(vid);
    if (cstate === "charging" && soc !== null) {
      // Keep the original charging site throughout the session. Resolve an unknown arrival
      // if later readings at the same stop identify a saved place, even with history disabled.
      const place = remembered ?? matchPlace(s.location.lat, s.location.lon, places);
      if (!active) {
        // The place match is kept; the coordinates are only stored when location history is on.
        const lat = keepLocation ? s.location.lat : null, lon = keepLocation ? s.location.lon : null;
        this.db.insert("charge_sessions", {
          vehicle_id: vid, status: "active", started_at: ts, start_soc: soc, end_soc: soc, max_power_kw: power || 0, lat, lon,
          place_id: place ? place.id : null, place_name: place ? place.name : "", samples: JSON.stringify([{ ts, soc, p: power }]),
        });
        return null;
      }
      let samples: Dict[] = active.samples;
      if (!samples.length || ts - samples[samples.length - 1].ts >= 30) {
        samples.push({ ts, soc, p: power });
        if (samples.length > 600) samples = samples.filter((_, i) => i % 2 === 0);
      }
      this.db.update("charge_sessions", "id", active.id, {
        ...(!active.place_id && place && (remembered || s.location.trusted === true)
          ? { place_id: place.id, place_name: place.name } : {}),
        end_soc: soc, max_power_kw: Math.max(active.max_power_kw || 0, power || 0), samples: JSON.stringify(samples),
      });
      return null;
    }
    if (active && ["plugged", "complete", "unplugged"].includes(cstate)) return this.close(active, state, batteryKwh, places, tariffs);
    return null;
  }

  close(active: Dict, state: Dict, batteryKwh: number, places: Dict[], tariffs: Dict): Dict {
    const s = state.sections;
    const soc = s.battery.soc !== null ? s.battery.soc : active.end_soc;
    const ended = state.reported_at || state.fetched_at;
    const samples: Dict[] = active.samples;
    if (samples.length && ended > samples[samples.length - 1].ts) samples.push({ ts: ended, soc, p: 0 });
    const startSoc = active.start_soc !== null && active.start_soc !== undefined ? active.start_soc : soc;
    const energy = Math.max(0, (soc - startSoc) / 100 * batteryKwh);
    const hours = Math.max(1e-6, (ended - active.started_at) / 3600);
    const powers = samples.map((x) => x.p).filter((p) => p);
    const avgPower = powers.length ? powers.reduce((a, b) => a + b, 0) / powers.length : energy / hours;
    const maxPower = active.max_power_kw || 0;
    const chargeType = maxPower > 22 ? "DC" : maxPower > 0 ? "AC" : "unknown";
    const limit = s.charging.limit;
    const completed = s.charging.state === "complete" || (limit !== null && soc >= limit - 1);
    let place: Dict | null = null;
    if (active.place_id) place = places.find((p) => p.id === active.place_id) ?? null;
    else if (active.lat !== null && active.lat !== undefined) {
      place = matchPlace(active.lat, active.lon, places);
      if (place) active = { ...active, place_id: place.id, place_name: place.name };
    }
    const session: Dict = { ...active, end_soc: soc, ended_at: ended, energy_kwh: pyRound(energy, 2),
      grid_kwh: gridEnergy(samples, active.started_at, ended), avg_power_kw: pyRound(avgPower, 2), charge_type: chargeType, samples };
    const [cost, tariffName] = estimateCost(session, tariffs, !!(place && place.kind === "home"));
    const status = completed ? "completed" : s.charging.plugged && stoppedBySchedule(state) ? "schedule_end" : "interrupted";
    const values: Dict = {
      status, place_id: active.place_id, place_name: active.place_name, end_soc: soc, ended_at: ended, grid_kwh: session.grid_kwh,
      avg_power_kw: pyRound(avgPower, 2), charge_type: chargeType, samples: JSON.stringify(samples),
    };
    this.db.update("charge_sessions", "id", active.id, values);
    // Keep a cost or energy entered by hand.
    this.db.run(
      "UPDATE charge_sessions SET cost = CASE WHEN cost_source = 'manual' THEN cost ELSE ? END, " +
      "tariff_name = CASE WHEN cost_source = 'manual' THEN tariff_name ELSE ? END, " +
      "cost_source = CASE WHEN cost_source = 'manual' THEN 'manual' ELSE ? END, " +
      "energy_kwh = CASE WHEN energy_source = 'manual' THEN energy_kwh ELSE ? END WHERE id = ?",
      cost, tariffName, cost !== null ? "tariff_estimate" : "none", pyRound(energy, 2), active.id);
    const row = this.db.one("SELECT cost, cost_source, tariff_name, energy_kwh FROM charge_sessions WHERE id = ?", active.id) || {};
    return { ...session, ...values, ...row };
  }
}

/** Drop a hand-entered cost and go back to the tariff estimate. */
export function resetCost(db: Database, sessionId: number, places: Dict[], tariffs: Dict) {
  const r = db.one("SELECT * FROM charge_sessions WHERE id = ?", sessionId);
  if (!r) return;
  const place = places.find((p) => p.id === r.place_id);
  const [cost, tariffName] = estimateCost({ ...r, samples: JSON.parse(r.samples || "[]") }, tariffs, !!(place && place.kind === "home"));
  db.update("charge_sessions", "id", sessionId, { cost, tariff_name: tariffName, cost_source: cost !== null ? "tariff_estimate" : "none" });
}

export function rematchPlaces(db: Database, places: Dict[], tariffs: Dict): number {
  let n = 0;
  for (const r of db.query("SELECT * FROM charge_sessions WHERE place_id IS NULL AND lat IS NOT NULL")) {
    const place = matchPlace(r.lat, r.lon, places);
    if (!place) continue;
    const values: Dict = { place_id: place.id, place_name: place.name };
    if (r.status !== "active" && ["tariff_estimate", "none"].includes(r.cost_source)) {
      const [cost, tariffName] = estimateCost({ ...r, samples: JSON.parse(r.samples || "[]") }, tariffs, place.kind === "home");
      Object.assign(values, { cost, tariff_name: tariffName, cost_source: cost !== null ? "tariff_estimate" : "none" });
    }
    db.update("charge_sessions", "id", r.id, values);
    n++;
  }
  return n;
}

const n = (v: any): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const f = Number(v);
  return Number.isFinite(f) ? f : null;
};

export function ingestCloudTrips(db: Database, vid: number, trips: Dict[], places: Dict[], keepLocation = true, locationCutoff = 0): number {
  let added = 0;
  for (const t of trips) {
    const tid = t.tripId;
    const start = n(t.startTime);
    if (tid === null || tid === undefined || start === null) continue;
    const end = n(t.endTime);
    const dist = n(t.traveledDistance) || n(t.distance);
    let cons = n(t.electricConsumption);
    let energy = n(t.energyConsumption);
    if (energy === null && cons !== null && dist) energy = dist * cons / 100;
    if (cons === null && energy !== null && dist) cons = energy / dist * 100;
    const regen = n(t.electricRegeneration);
    const pts: Dict[] = t.trackPoints || [];
    const sLat = n(t.startLatitude) || (pts.length ? n(pts[0].latitude) : null);
    const sLon = n(t.startLongitude) || (pts.length ? n(pts[0].longitude) : null);
    const eLat = n(t.endLatitude) || (pts.length ? n(pts[pts.length - 1].latitude) : null);
    const eLon = n(t.endLongitude) || (pts.length ? n(pts[pts.length - 1].longitude) : null);
    const sp = matchPlace(sLat, sLon, places), ep = matchPlace(eLat, eLon, places);
    const keep = keepLocation && start / 1000 >= locationCutoff;
    const values = {
      vehicle_id: vid, source: "cloud", external_id: String(tid), started_at: start / 1000, ended_at: end ? end / 1000 : null,
      distance_km: dist, duration_s: end ? (end - start) / 1000 : n(t.duration), avg_speed: n(t.avgSpeed),
      energy_kwh: energy !== null ? pyRound(energy, 3) : null, consumption_kwh_100km: cons !== null ? pyRound(cons, 2) : null,
      regen_kwh: regen !== null ? pyRound(regen / 1000, 3) : null,
      start_odometer: n(t.startOdometer) || n(t.startMileage), end_odometer: n(t.endOdometer) || n(t.endMileage),
      // Coordinates only with location history on and inside the location retention period; the place
      // names (matched above) are always kept.
      start_lat: keep ? sLat : null, start_lon: keep ? sLon : null, end_lat: keep ? eLat : null, end_lon: keep ? eLon : null,
      start_place: sp ? sp.name : "", end_place: ep ? ep.name : "", report_time: Math.trunc(n(t.reportTime) || 0),
    };
    const existing = db.one("SELECT id FROM trips WHERE vehicle_id = ? AND source = 'cloud' AND external_id = ?", vid, String(tid));
    if (existing) db.update("trips", "id", existing.id, values);
    else { db.insert("trips", values); added++; }
  }
  return added;
}

export class SampledTripTracker {
  constructor(private db: Database) {}

  update(vid: number, next: Dict, batteryKwh: number, places: Dict[], keepLocation = true) {
    const s = next.sections;
    const state = s.driving.state;
    if (!["driving", "parked"].includes(state) || next.fetched_at === null) return;
    const open = this.db.one("SELECT * FROM trips WHERE vehicle_id = ? AND source = 'sampled' AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1", vid);
    if (state === "driving" && !open) {
      this.db.insert("trips", {
        vehicle_id: vid, source: "sampled", external_id: `s${Math.trunc(next.fetched_at)}`, started_at: next.fetched_at,
        start_odometer: s.health.odometer, start_lat: keepLocation ? s.location.lat : null, start_lon: keepLocation ? s.location.lon : null,
        start_place: matchPlace(s.location.lat, s.location.lon, places)?.name ?? "",
        energy_kwh: s.battery.soc, // temporarily holds start SoC until the trip closes
      });
    } else if (state === "parked" && open) {
      const odo = s.health.odometer;
      const dist = odo !== null && open.start_odometer !== null ? odo - open.start_odometer : null;
      const startSoc = open.energy_kwh;
      const soc = s.battery.soc;
      let energy = startSoc !== null && soc !== null ? (startSoc - soc) / 100 * batteryKwh : null;
      if (energy !== null && energy < 0) energy = null;
      const dur = next.fetched_at - open.started_at;
      const ep = matchPlace(s.location.lat, s.location.lon, places);
      const sp = matchPlace(open.start_lat, open.start_lon, places);
      this.db.update("trips", "id", open.id, {
        ended_at: next.fetched_at, end_odometer: odo, distance_km: dist, duration_s: dur,
        avg_speed: dist && dur > 0 ? dist / (dur / 3600) : null,
        energy_kwh: energy !== null ? pyRound(energy, 2) : null,
        consumption_kwh_100km: energy && dist ? pyRound(energy / dist * 100, 1) : null,
        end_lat: keepLocation ? s.location.lat : null, end_lon: keepLocation ? s.location.lon : null, start_place: sp ? sp.name : open.start_place || "", end_place: ep ? ep.name : "",
      });
    }
  }
}

export function tripRows(db: Database, vid: number, since: number, until: number, includeLocation = true): Dict[] {
  const rows = db.query("SELECT * FROM trips WHERE vehicle_id = ? AND started_at >= ? AND started_at <= ? AND ended_at IS NOT NULL ORDER BY started_at DESC", vid, since, until);
  const cloud = rows.filter((r) => r.source === "cloud").map((r) => [r.started_at, r.ended_at || r.started_at]);
  const out: Dict[] = [];
  for (const r0 of rows) {
    if (r0.source === "sampled" && cloud.some(([s, e]) => s - 600 <= r0.started_at && r0.started_at <= e + 600)) continue;
    const r = { ...r0 };
    r.has_track = !!r.track || r.source === "cloud";
    delete r.track;
    if (!includeLocation) for (const k of ["start_lat", "start_lon", "end_lat", "end_lon"]) r[k] = null;
    out.push(r);
  }
  return out;
}

export function summariseTrips(rows: Dict[]): Dict {
  const dist = rows.reduce((a, r) => a + (r.distance_km || 0), 0);
  const er = rows.filter((r) => r.energy_kwh !== null && r.distance_km);
  const energy = er.reduce((a, r) => a + r.energy_kwh, 0);
  const eDist = er.reduce((a, r) => a + r.distance_km, 0);
  return {
    count: rows.length, distance_km: pyRound(dist, 1), energy_kwh: pyRound(energy, 1),
    efficiency_kwh_100km: eDist > 0 ? pyRound(energy / eDist * 100, 1) : null,
    duration_s: rows.reduce((a, r) => a + (r.duration_s || 0), 0),
    regen_kwh: pyRound(rows.reduce((a, r) => a + (r.regen_kwh || 0), 0), 1),
    sampled_count: rows.filter((r) => r.source === "sampled").length,
  };
}

export function summariseCharging(rows: Dict[]): Dict {
  const done = rows.filter((r) => r.status !== "active");
  const sum = (f: (r: Dict) => number) => done.reduce((a, r) => a + f(r), 0);
  return {
    count: done.length, energy_kwh: pyRound(sum((r) => r.energy_kwh || 0), 1), cost: pyRound(sum((r) => r.cost || 0), 2),
    cost_missing: done.filter((r) => r.cost === null || r.cost === undefined).length,
    // Measured: energy drawn from the supply, from the charging power the car reports.
    grid_kwh: pyRound(sum((r) => r.grid_kwh || 0), 1), grid_count: done.filter((r) => r.grid_kwh).length,
    home_energy_kwh: pyRound(sum((r) => (r.place_kind === "home" ? r.energy_kwh || 0 : 0)), 1),
    dc_count: done.filter((r) => r.charge_type === "DC").length, interrupted: done.filter((r) => r.status === "interrupted").length,
  };
}

export const TREND_FIELDS = ["soc", "range_km", "odometer", "interior_temp", "exterior_temp", "charge_power_kw", "battery_12v",
  "tyre_fl", "tyre_fr", "tyre_rl", "tyre_rr", "speed"];

export function trend(db: Database, vid: number, field: string, since: number, until: number, points = 240): number[][] {
  if (!TREND_FIELDS.includes(field)) throw new Error("unknown field");
  const span = Math.max(60, (until - since) / Math.max(10, points));
  const agg = field === "odometer" ? "MAX" : "AVG";
  const rows = db.query(`SELECT CAST(ts / ? AS INTEGER) AS b, MIN(ts) AS t, ${agg}(${field}) AS v FROM telemetry WHERE vehicle_id = ? AND ts >= ? AND ts <= ? AND ${field} IS NOT NULL GROUP BY b ORDER BY b`,
    span, vid, since, until);
  return rows.map((r) => [pyRound(r.t, 0), pyRound(r.v, 2)]);
}

export function dailyEnergy(db: Database, vid: number, since: number, until: number): Dict[] {
  const days: Record<string, Dict> = {};
  const day = (d: string) => (days[d] ??= { date: d, distance_km: 0, drive_kwh: 0, charge_kwh: 0, cost: 0 });
  for (const r of tripRows(db, vid, since, until, false)) {
    const e = day(isoDate(local(r.started_at)));
    e.distance_km += r.distance_km || 0;
    e.drive_kwh += r.energy_kwh || 0;
  }
  for (const r of db.query("SELECT started_at, energy_kwh, cost FROM charge_sessions WHERE vehicle_id = ? AND started_at BETWEEN ? AND ? AND status != 'active'", vid, since, until)) {
    const e = day(isoDate(local(r.started_at)));
    e.charge_kwh += r.energy_kwh || 0;
    e.cost += r.cost || 0;
  }
  return Object.values(days).sort((a, b) => (a.date < b.date ? -1 : 1)).map((e) => {
    for (const k of ["distance_km", "drive_kwh", "charge_kwh", "cost"]) e[k] = pyRound(e[k], 2);
    return e;
  });
}

/** Distance driven in a period from the car's own odometer (first and last reading in the window). */
export function odometerDistance(db: Database, vid: number, since: number, until: number): Dict | null {
  // Readings are placed by when the car reported them (a poll can return an older, cached report).
  const q = (dir: string) => db.one(`SELECT ts, reported_at, odometer FROM telemetry WHERE vehicle_id = ? AND COALESCE(reported_at, ts) BETWEEN ? AND ? AND odometer IS NOT NULL ORDER BY COALESCE(reported_at, ts) ${dir}, ts ${dir} LIMIT 1`, vid, since, until);
  const first = q("ASC"), last = q("DESC");
  if (!first || !last || last.odometer < first.odometer) return null;
  // Two different reports from the car, in order (the same report stored twice is one reading).
  if ((last.reported_at || last.ts) <= (first.reported_at || first.ts)) return null;
  return { km: pyRound(last.odometer - first.odometer, 1), from_ts: first.ts, to_ts: last.ts };
}

export function applyRetention(db: Database, telemetryDays: number, locationDays: number, eventsDays: number): Dict {
  const t = now();
  const res: Dict = {};
  if (telemetryDays > 0) res.telemetry = db.run("DELETE FROM telemetry WHERE ts < ?", t - telemetryDays * 86400);
  if (locationDays > 0) {
    const cutoff = t - locationDays * 86400;
    res.locations = db.run("UPDATE telemetry SET lat = NULL, lon = NULL WHERE ts < ? AND lat IS NOT NULL", cutoff);
    db.run("UPDATE trips SET track = NULL, start_lat = NULL, start_lon = NULL, end_lat = NULL, end_lon = NULL WHERE started_at < ?", cutoff);
    db.run("UPDATE charge_sessions SET lat = NULL, lon = NULL WHERE started_at < ?", cutoff);
  }
  if (eventsDays > 0) res.events = db.run("DELETE FROM events WHERE ts < ?", t - eventsDays * 86400);
  return res;
}
