"""History analytics: charge sessions, trips, costs, efficiency and trends.

Energy figures here are estimates unless the cloud reports them:
- Charge session energy = change in state of charge x usable battery capacity.
  It is labelled `soc_estimate` and can be overridden by hand.
- Home charging cost uses the configured tariff and a charging efficiency
  factor (energy drawn from the wall is more than energy stored).
- Sampled trips (when the cloud journey log is unavailable) use odometer and
  state-of-charge deltas between polls and are labelled `sampled`.
"""

from __future__ import annotations

import json
import time
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from .db import Database
from .events import haversine_m, match_place, stopped_by_schedule

TZ = ZoneInfo("Australia/Sydney")

DEFAULT_TARIFFS = {
    "currency": "AUD",
    "home": {
        "name": "Home",
        "mode": "tou",
        "flat_rate": 0.30,
        "periods": [
            {"name": "Off-peak", "start": "23:00", "end": "07:00", "rate": 0.12},
            {"name": "Shoulder", "start": "07:00", "end": "17:00", "rate": 0.28},
            {"name": "Peak", "start": "17:00", "end": "21:00", "rate": 0.48},
            {"name": "Shoulder", "start": "21:00", "end": "23:00", "rate": 0.28},
        ],
        "efficiency": 0.90,
    },
    "public_ac_rate": 0.45,
    "public_dc_rate": 0.65,
}


def _minutes(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def rate_at(tariff: dict, ts: float) -> tuple[float, str]:
    """Return (rate per kWh, period name) for a home tariff at a time."""
    if tariff.get("mode") != "tou" or not tariff.get("periods"):
        return float(tariff.get("flat_rate", 0.0)), "Flat"
    lt = datetime.fromtimestamp(ts, TZ)
    minute = lt.hour * 60 + lt.minute
    for p in tariff["periods"]:
        s, e = _minutes(p["start"]), _minutes(p["end"])
        inside = s <= minute < e if s < e else (minute >= s or minute < e)
        if inside:
            return float(p["rate"]), p.get("name", "")
    return float(tariff.get("flat_rate", 0.0)), "Flat"


MAX_SAMPLE_GAP_S = 1800  # do not assume power continued across a longer gap (e.g. server down)


def grid_energy(samples: list[dict], started_at: float | None = None, ended_at: float | None = None) -> float | None:
    """kWh drawn from the supply: the car's reported charging power over time.

    On AC the car reports the power at its charging inlet (mains volts x amps),
    which is what the house meter sees, apart from the cable's own small loss.
    """
    pts = [x for x in samples or [] if x.get("p") is not None]
    if len(pts) < 2:
        return None
    total = 0.0
    covered = 0.0
    for a, b in zip(pts, pts[1:]):
        dt = b["ts"] - a["ts"]
        if dt > MAX_SAMPLE_GAP_S:
            continue  # unknown stretch: neither counted as energy nor as covered time
        total += (a["p"] or 0) * dt / 3600
        covered += dt
    start = started_at if started_at is not None else pts[0]["ts"]
    end = ended_at if ended_at is not None else pts[-1]["ts"]
    span = end - start
    if span <= 0 or covered < 0.9 * span:
        return None  # readings missing for too much of the session: not a whole-session figure
    return round(total, 2) if total > 0 else None


def _priced(tariff: dict, kw: float, t0: float, t1: float) -> float:
    """Cost of drawing kw from t0 to t1, split at tariff period boundaries.

    Steps end on whole minutes, and tariff periods start on whole minutes, so no
    step straddles a rate change.
    """
    cost, t = 0.0, t0
    while t < t1:
        step = min(60.0 - (t % 60.0) or 60.0, t1 - t)
        rate, _ = rate_at(tariff, t + step / 2)
        cost += kw * step / 3600 * rate
        t += step
    return cost


def estimate_cost(session: dict, tariffs: dict, is_home: bool) -> tuple[float | None, str]:
    energy = session.get("energy_kwh")
    samples = session.get("samples") or []
    measured = grid_energy(samples, session.get("started_at"), session.get("ended_at"))
    if is_home and measured is not None:
        # Measured supply energy, priced interval by interval at the time-of-use rate
        # (split at period boundaries). Works even if the battery % did not rise.
        home = tariffs.get("home", DEFAULT_TARIFFS["home"])
        pts = [x for x in samples if x.get("p") is not None]
        cost = sum(_priced(home, a["p"] or 0, a["ts"], b["ts"])
                   for a, b in zip(pts, pts[1:]) if b["ts"] - a["ts"] <= MAX_SAMPLE_GAP_S)
        return round(cost, 2), home.get("name", "Home")
    if not is_home and measured is not None:
        rate = float(tariffs.get("public_dc_rate" if session.get("charge_type") == "DC" else "public_ac_rate", 0))
        return round(measured * rate, 2), "Public DC" if session.get("charge_type") == "DC" else "Public AC"
    if energy is None or energy <= 0:
        return None, ""
    if is_home:
        home = tariffs.get("home", DEFAULT_TARIFFS["home"])
        eff = float(home.get("efficiency", 0.9)) or 0.9
        if len(samples) >= 2 and home.get("mode") == "tou":
            # Spread grid energy across samples in proportion to SoC gained in each interval.
            total_gain = max(1e-6, samples[-1]["soc"] - samples[0]["soc"])
            cost = 0.0
            for a, b in zip(samples, samples[1:]):
                gain = max(0.0, b["soc"] - a["soc"]) / total_gain
                rate, _ = rate_at(home, (a["ts"] + b["ts"]) / 2)
                cost += energy / eff * gain * rate
            return round(cost, 2), home.get("name", "Home")
        rate, period = rate_at(home, session["started_at"])
        return round(energy / eff * rate, 2), f"{home.get('name', 'Home')} ({period})"
    rate = float(tariffs.get("public_dc_rate" if session.get("charge_type") == "DC" else "public_ac_rate", 0))
    return round(energy * rate, 2), "Public DC" if session.get("charge_type") == "DC" else "Public AC"


class ChargeTracker:
    def __init__(self, db: Database):
        self.db = db

    def active(self, vehicle_id: int) -> dict | None:
        row = self.db.one("SELECT * FROM charge_sessions WHERE vehicle_id = ? AND status = 'active' ORDER BY started_at DESC LIMIT 1",
                          (vehicle_id,))
        if row:
            row["samples"] = json.loads(row["samples"] or "[]")
        return row

    def update(self, vehicle_id: int, state: dict, battery_kwh: float, places: list[dict], tariffs: dict,
               keep_location: bool = True, remembered: dict | None = None) -> dict | None:
        """Advance the charge session for a new state. Returns a closed session, if one ended."""
        s = state["sections"]
        cstate = s["charging"]["state"]
        soc = s["battery"]["soc"]
        power = s["charging"]["power_kw"]
        ts = s["charging"]["reported_at"] or state["fetched_at"]
        active = self.active(vehicle_id)
        if cstate == "charging" and soc is not None:
            lat, lon = s["location"]["lat"], s["location"]["lon"]
            place = remembered or match_place(lat, lon, places)
            if active is None:
                if not keep_location:
                    lat = lon = None  # the place match above is kept; the coordinates are not stored
                self.db.insert("charge_sessions", {
                    "vehicle_id": vehicle_id, "status": "active", "started_at": ts,
                    "start_soc": soc, "end_soc": soc, "max_power_kw": power or 0, "lat": lat, "lon": lon,
                    "place_id": place["id"] if place else None, "place_name": place["name"] if place else "",
                    "samples": json.dumps([{"ts": ts, "soc": soc, "p": power}]),
                })
                return None
            if not active.get("place_id") and place and (remembered or s["location"].get("trusted") is True):
                self.db.update("charge_sessions", "id", active["id"], {"place_id": place["id"], "place_name": place["name"]})
            samples = active["samples"]
            if not samples or ts - samples[-1]["ts"] >= 30:
                samples.append({"ts": ts, "soc": soc, "p": power})
                if len(samples) > 600:
                    samples = samples[::2]
            self.db.update("charge_sessions", "id", active["id"], {
                "end_soc": soc, "max_power_kw": max(active["max_power_kw"] or 0, power or 0),
                "samples": json.dumps(samples),
            })
            return None
        if active is not None and cstate in ("plugged", "complete", "unplugged"):
            return self.close(active, state, battery_kwh, places, tariffs)
        return None

    def close(self, active: dict, state: dict, battery_kwh: float, places: list[dict], tariffs: dict) -> dict:
        s = state["sections"]
        soc = s["battery"]["soc"] if s["battery"]["soc"] is not None else active["end_soc"]
        ended = state.get("reported_at") or state["fetched_at"]
        samples = active["samples"]
        if samples and ended > samples[-1]["ts"]:
            # Record the stop so the last stretch of charging is counted in supply energy.
            samples.append({"ts": ended, "soc": soc, "p": 0})
        start_soc = active["start_soc"] if active["start_soc"] is not None else soc
        energy = max(0.0, (soc - start_soc) / 100.0 * battery_kwh)
        hours = max(1e-6, (ended - active["started_at"]) / 3600)
        powers = [x["p"] for x in samples if x.get("p")]
        avg_power = sum(powers) / len(powers) if powers else energy / hours
        max_power = active["max_power_kw"] or 0
        charge_type = "DC" if max_power > 22 else ("AC" if max_power > 0 else "unknown")
        limit = s["charging"]["limit"]
        completed = s["charging"]["state"] == "complete" or (limit is not None and soc >= limit - 1)
        place = None
        if active["place_id"]:
            place = next((p for p in places if p["id"] == active["place_id"]), None)
        elif active.get("lat") is not None:
            # A place saved after the session started still counts.
            place = match_place(active["lat"], active["lon"], places)
            if place:
                active = dict(active, place_id=place["id"], place_name=place["name"])
        session = dict(active, end_soc=soc, ended_at=ended, energy_kwh=round(energy, 2),
                       grid_kwh=grid_energy(samples, active["started_at"], ended),
                       avg_power_kw=round(avg_power, 2), charge_type=charge_type, samples=samples)
        cost, tariff_name = estimate_cost(session, tariffs, bool(place and place["kind"] == "home"))
        if completed:
            status = "completed"
        elif s["charging"]["plugged"] and stopped_by_schedule(state):
            status = "schedule_end"  # the car's charging window ended before the limit
        else:
            status = "interrupted"
        values = {
            "status": status,
            "place_id": active["place_id"], "place_name": active["place_name"],
            "end_soc": soc, "ended_at": ended, "energy_kwh": round(energy, 2), "grid_kwh": session["grid_kwh"],
            "avg_power_kw": round(avg_power, 2), "charge_type": charge_type,
            "cost": cost, "cost_source": "tariff_estimate" if cost is not None else "none",
            "tariff_name": tariff_name, "samples": json.dumps(samples),
        }
        # Keep a cost or energy entered by hand, even one saved while this close was being
        # worked out: the CASE reads the row as it is at the moment of this update.
        manual = {k: values.pop(k) for k in ("cost", "cost_source", "tariff_name", "energy_kwh")}
        self.db.update("charge_sessions", "id", active["id"], values)
        self.db.execute(
            "UPDATE charge_sessions SET "
            "cost = CASE WHEN cost_source = 'manual' THEN cost ELSE ? END, "
            "tariff_name = CASE WHEN cost_source = 'manual' THEN tariff_name ELSE ? END, "
            "cost_source = CASE WHEN cost_source = 'manual' THEN 'manual' ELSE ? END, "
            "energy_kwh = CASE WHEN energy_source = 'manual' THEN energy_kwh ELSE ? END "
            "WHERE id = ?",
            (manual["cost"], manual["tariff_name"], manual["cost_source"], manual["energy_kwh"], active["id"]))
        row = self.db.one("SELECT cost, cost_source, tariff_name, energy_kwh FROM charge_sessions WHERE id = ?", (active["id"],))
        return dict(session, **values, **dict(row))


def reset_cost(db: Database, session_id: int, places: list[dict], tariffs: dict) -> None:
    """Drop a hand-entered cost and go back to the tariff estimate."""
    r = db.one("SELECT * FROM charge_sessions WHERE id = ?", (session_id,))
    if not r:
        return
    place = next((p for p in places if p["id"] == r["place_id"]), None)
    cost, tariff_name = estimate_cost(dict(r, samples=json.loads(r["samples"] or "[]")), tariffs, bool(place and place["kind"] == "home"))
    db.update("charge_sessions", "id", session_id, {"cost": cost, "tariff_name": tariff_name,
                                                    "cost_source": "tariff_estimate" if cost is not None else "none"})


def rematch_places(db: Database, places: list[dict], tariffs: dict) -> int:
    """Give unmatched charge sessions a place saved after they started.

    Estimated costs are recalculated (a home match uses the home tariff); costs
    entered by hand are left alone. Returns the number of sessions updated.
    """
    n = 0
    for r in db.query("SELECT * FROM charge_sessions WHERE place_id IS NULL AND lat IS NOT NULL"):
        place = match_place(r["lat"], r["lon"], places)
        if not place:
            continue
        values: dict[str, Any] = {"place_id": place["id"], "place_name": place["name"]}
        if r["status"] != "active" and r["cost_source"] in ("tariff_estimate", "none"):
            session = dict(r, samples=json.loads(r["samples"] or "[]"))
            cost, tariff_name = estimate_cost(session, tariffs, place["kind"] == "home")
            values.update(cost=cost, tariff_name=tariff_name,
                          cost_source="tariff_estimate" if cost is not None else "none")
        db.update("charge_sessions", "id", r["id"], values)
        n += 1
    return n


# -- trips ---------------------------------------------------------------------

def _num(v: Any) -> float | None:
    try:
        return float(v) if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


def ingest_cloud_trips(db: Database, vehicle_id: int, trips: list[dict], places: list[dict], keep_location: bool = True,
                       location_cutoff: float = 0) -> int:
    """Upsert trips from the cloud journey log. Returns number of new trips."""
    added = 0
    for t in trips:
        tid = t.get("tripId")
        start = _num(t.get("startTime"))
        if tid is None or start is None:
            continue
        end = _num(t.get("endTime"))
        dist = _num(t.get("traveledDistance")) or _num(t.get("distance"))
        cons = _num(t.get("electricConsumption"))
        energy = _num(t.get("energyConsumption"))
        if energy is None and cons is not None and dist:
            energy = dist * cons / 100.0
        if cons is None and energy is not None and dist:
            cons = energy / dist * 100.0
        regen = _num(t.get("electricRegeneration"))
        pts = t.get("trackPoints") or []
        s_lat = _num(t.get("startLatitude")) or (_num(pts[0].get("latitude")) if pts else None)
        s_lon = _num(t.get("startLongitude")) or (_num(pts[0].get("longitude")) if pts else None)
        e_lat = _num(t.get("endLatitude")) or (_num(pts[-1].get("latitude")) if pts else None)
        e_lon = _num(t.get("endLongitude")) or (_num(pts[-1].get("longitude")) if pts else None)
        sp = match_place(s_lat, s_lon, places)
        ep = match_place(e_lat, e_lon, places)
        keep = keep_location and start / 1000 >= location_cutoff
        values = {
            "vehicle_id": vehicle_id, "source": "cloud", "external_id": str(tid),
            "started_at": start / 1000, "ended_at": end / 1000 if end else None,
            "distance_km": dist, "duration_s": (end - start) / 1000 if end else _num(t.get("duration")),
            "avg_speed": _num(t.get("avgSpeed")), "energy_kwh": round(energy, 3) if energy is not None else None,
            "consumption_kwh_100km": round(cons, 2) if cons is not None else None,
            "regen_kwh": round(regen / 1000, 3) if regen is not None else None,
            "start_odometer": _num(t.get("startOdometer")) or _num(t.get("startMileage")),
            "end_odometer": _num(t.get("endOdometer")) or _num(t.get("endMileage")),
            # Coordinates only with location history on and inside the location retention period; the place
            # names (matched above) are always kept.
            "start_lat": s_lat if keep else None, "start_lon": s_lon if keep else None,
            "end_lat": e_lat if keep else None, "end_lon": e_lon if keep else None,
            "start_place": sp["name"] if sp else "", "end_place": ep["name"] if ep else "",
            "report_time": int(_num(t.get("reportTime")) or 0),
        }
        existing = db.one("SELECT id FROM trips WHERE vehicle_id = ? AND source = 'cloud' AND external_id = ?",
                          (vehicle_id, str(tid)))
        if existing:
            db.update("trips", "id", existing["id"], values)
        else:
            db.insert("trips", values)
            added += 1
    return added


class SampledTripTracker:
    """Fallback journey log built from polls, used when the cloud log is refused."""

    def __init__(self, db: Database):
        self.db = db

    def update(self, vehicle_id: int, new: dict, battery_kwh: float, places: list[dict], keep_location: bool = True) -> None:
        s = new["sections"]
        state = s["driving"]["state"]
        if state not in ("driving", "parked") or new["fetched_at"] is None:
            return
        open_trip = self.db.one(
            "SELECT * FROM trips WHERE vehicle_id = ? AND source = 'sampled' AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1",
            (vehicle_id,))
        if state == "driving" and not open_trip:
            self.db.insert("trips", {
                "vehicle_id": vehicle_id, "source": "sampled", "external_id": f"s{int(new['fetched_at'])}",
                "started_at": new["fetched_at"], "start_odometer": s["health"]["odometer"],
                "start_lat": s["location"]["lat"] if keep_location else None, "start_lon": s["location"]["lon"] if keep_location else None,
                "start_place": (sp0["name"] if (sp0 := match_place(s["location"]["lat"], s["location"]["lon"], places)) else ""),
                "energy_kwh": s["battery"]["soc"],  # temporarily holds start SoC until the trip closes
            })
        elif state == "parked" and open_trip:
            odo = s["health"]["odometer"]
            dist = (odo - open_trip["start_odometer"]) if odo is not None and open_trip["start_odometer"] is not None else None
            start_soc = open_trip["energy_kwh"]
            soc = s["battery"]["soc"]
            energy = (start_soc - soc) / 100 * battery_kwh if start_soc is not None and soc is not None else None
            if energy is not None and energy < 0:
                energy = None
            dur = new["fetched_at"] - open_trip["started_at"]
            ep = match_place(s["location"]["lat"], s["location"]["lon"], places)
            sp = match_place(open_trip["start_lat"], open_trip["start_lon"], places)
            self.db.update("trips", "id", open_trip["id"], {
                "ended_at": new["fetched_at"], "end_odometer": odo, "distance_km": dist, "duration_s": dur,
                "avg_speed": (dist / (dur / 3600)) if dist and dur > 0 else None,
                "energy_kwh": round(energy, 2) if energy is not None else None,
                "consumption_kwh_100km": round(energy / dist * 100, 1) if energy and dist else None,
                "end_lat": s["location"]["lat"] if keep_location else None, "end_lon": s["location"]["lon"] if keep_location else None,
                "start_place": sp["name"] if sp else (open_trip.get("start_place") or ""), "end_place": ep["name"] if ep else "",
            })


def trip_rows(db: Database, vehicle_id: int, since: float, until: float, include_location: bool = True) -> list[dict]:
    rows = db.query(
        "SELECT * FROM trips WHERE vehicle_id = ? AND started_at >= ? AND started_at <= ? AND ended_at IS NOT NULL "
        "ORDER BY started_at DESC", (vehicle_id, since, until))
    cloud = [(r["started_at"], r["ended_at"] or r["started_at"]) for r in rows if r["source"] == "cloud"]
    out = []
    for r in rows:
        if r["source"] == "sampled" and any(s - 600 <= r["started_at"] <= e + 600 for s, e in cloud):
            continue  # a cloud record covers this trip
        r = dict(r)
        r["has_track"] = bool(r.get("track")) or r["source"] == "cloud"
        r.pop("track", None)
        if not include_location:
            for k in ("start_lat", "start_lon", "end_lat", "end_lon"):
                r[k] = None
        out.append(r)
    return out


def summarise_trips(rows: list[dict]) -> dict[str, Any]:
    dist = sum(r["distance_km"] or 0 for r in rows)
    energy_rows = [r for r in rows if r["energy_kwh"] is not None and r["distance_km"]]
    energy = sum(r["energy_kwh"] for r in energy_rows)
    e_dist = sum(r["distance_km"] for r in energy_rows)
    dur = sum(r["duration_s"] or 0 for r in rows)
    return {
        "count": len(rows),
        "distance_km": round(dist, 1),
        "energy_kwh": round(energy, 1),
        "efficiency_kwh_100km": round(energy / e_dist * 100, 1) if e_dist > 0 else None,
        "duration_s": dur,
        "regen_kwh": round(sum(r["regen_kwh"] or 0 for r in rows), 1),
        "sampled_count": sum(1 for r in rows if r["source"] == "sampled"),
    }


def summarise_charging(rows: list[dict]) -> dict[str, Any]:
    done = [r for r in rows if r["status"] != "active"]
    return {
        "count": len(done),
        "energy_kwh": round(sum(r["energy_kwh"] or 0 for r in done), 1),
        "cost": round(sum(r["cost"] or 0 for r in done), 2),
        "cost_missing": sum(1 for r in done if r["cost"] is None),
        # Measured: energy drawn from the supply, from the charging power the car reports.
        "grid_kwh": round(sum(r.get("grid_kwh") or 0 for r in done), 1),
        "grid_count": sum(1 for r in done if r.get("grid_kwh")),
        "home_energy_kwh": round(sum(r["energy_kwh"] or 0 for r in done if r.get("place_kind") == "home"), 1),
        "dc_count": sum(1 for r in done if r["charge_type"] == "DC"),
        "interrupted": sum(1 for r in done if r["status"] == "interrupted"),
    }


TREND_FIELDS = ("soc", "range_km", "odometer", "interior_temp", "exterior_temp", "charge_power_kw",
                "battery_12v", "tyre_fl", "tyre_fr", "tyre_rl", "tyre_rr", "speed")


def trend(db: Database, vehicle_id: int, field: str, since: float, until: float, points: int = 240) -> list[list[float]]:
    if field not in TREND_FIELDS:
        raise ValueError("unknown field")
    span = max(60.0, (until - since) / max(10, points))
    agg = "MAX" if field == "odometer" else "AVG"
    rows = db.query(
        f"SELECT CAST(ts / ? AS INTEGER) AS b, MIN(ts) AS t, {agg}({field}) AS v FROM telemetry "
        f"WHERE vehicle_id = ? AND ts >= ? AND ts <= ? AND {field} IS NOT NULL GROUP BY b ORDER BY b",
        (span, vehicle_id, since, until))
    return [[round(r["t"], 0), round(r["v"], 2)] for r in rows]


def daily_energy(db: Database, vehicle_id: int, since: float, until: float) -> list[dict]:
    """Per-day driving distance/energy and charged energy, in local dates."""
    days: dict[str, dict] = {}
    for r in trip_rows(db, vehicle_id, since, until, include_location=False):  # cloud wins over a sampled copy
        d = datetime.fromtimestamp(r["started_at"], TZ).strftime("%Y-%m-%d")
        e = days.setdefault(d, {"date": d, "distance_km": 0.0, "drive_kwh": 0.0, "charge_kwh": 0.0, "cost": 0.0})
        e["distance_km"] += r["distance_km"] or 0
        e["drive_kwh"] += r["energy_kwh"] or 0
    for r in db.query("SELECT started_at, energy_kwh, cost FROM charge_sessions WHERE vehicle_id = ? AND started_at BETWEEN ? AND ? AND status != 'active'",
                      (vehicle_id, since, until)):
        d = datetime.fromtimestamp(r["started_at"], TZ).strftime("%Y-%m-%d")
        e = days.setdefault(d, {"date": d, "distance_km": 0.0, "drive_kwh": 0.0, "charge_kwh": 0.0, "cost": 0.0})
        e["charge_kwh"] += r["energy_kwh"] or 0
        e["cost"] += r["cost"] or 0
    out = sorted(days.values(), key=lambda x: x["date"])
    for e in out:
        for k in ("distance_km", "drive_kwh", "charge_kwh", "cost"):
            e[k] = round(e[k], 2)
    return out


def odometer_distance(db: Database, vehicle_id: int, since: float, until: float) -> dict | None:
    """Distance driven in a period from the car's own odometer readings (first and last in the window).

    Exact, unlike summing sampled trips (which miss short drives) and available on any account.
    """
    # Readings are placed by when the car reported them (a poll can return an older, cached report).
    q = ("SELECT ts, reported_at, odometer FROM telemetry WHERE vehicle_id = ? AND COALESCE(reported_at, ts) BETWEEN ? AND ? "
         "AND odometer IS NOT NULL ORDER BY COALESCE(reported_at, ts) {}, ts {} LIMIT 1")
    first = db.one(q.format("ASC", "ASC"), (vehicle_id, since, until))
    last = db.one(q.format("DESC", "DESC"), (vehicle_id, since, until))
    if not first or not last or last["odometer"] < first["odometer"]:
        return None
    # Two different reports from the car, in order (the same report stored twice is one reading).
    if (last["reported_at"] or last["ts"]) <= (first["reported_at"] or first["ts"]):
        return None
    return {"km": round(last["odometer"] - first["odometer"], 1), "from_ts": first["ts"], "to_ts": last["ts"]}


def apply_retention(db: Database, telemetry_days: int, location_days: int, events_days: int) -> dict[str, int]:
    now = time.time()
    res = {}
    if telemetry_days > 0:
        res["telemetry"] = db.rowcount("DELETE FROM telemetry WHERE ts < ?", (now - telemetry_days * 86400,))
    if location_days > 0:
        cutoff = now - location_days * 86400
        res["locations"] = db.rowcount("UPDATE telemetry SET lat = NULL, lon = NULL WHERE ts < ? AND lat IS NOT NULL", (cutoff,))
        db.execute("UPDATE trips SET track = NULL, start_lat = NULL, start_lon = NULL, end_lat = NULL, end_lon = NULL WHERE started_at < ?", (cutoff,))
        db.execute("UPDATE charge_sessions SET lat = NULL, lon = NULL WHERE started_at < ?", (cutoff,))
    if events_days > 0:
        res["events"] = db.rowcount("DELETE FROM events WHERE ts < ?", (now - events_days * 86400,))
    return res


def nearest_distance_m(lat: float, lon: float, lat2: float, lon2: float) -> float:
    return haversine_m(lat, lon, lat2, lon2)
