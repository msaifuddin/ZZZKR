"""Seed the demo database with synthetic history.

Only ever runs against the demo database file. All rows are generated from a
fixed random seed so screenshots and tests are repeatable.
"""

from __future__ import annotations

import json
import math
import random
import time
from datetime import datetime

from .adapters.demo import BATTERY_KWH, PLACES, TZ, generate_trips
from .analytics import DEFAULT_TARIFFS, estimate_cost, grid_energy
from .db import Database

PLACE_ROWS = [
    ("Home", "home", "home", 150),
    ("Office", "work", "office", 200),
    ("Shopping centre", "favourite", "shops", 250),
    ("Fast charger (demo)", "charger", "dc_charger", 120),
    ("Beach", "favourite", "beach", 300),
    ("Gym", "favourite", "gym", 150),
]


def seed_demo(db: Database, vehicle_id: int, days: int = 45) -> None:
    if db.scalar("SELECT COUNT(*) FROM telemetry WHERE vehicle_id = ?", (vehicle_id,)):
        return
    rng = random.Random(23)
    now = time.time()
    place_ids = {}
    for name, kind, key, radius in PLACE_ROWS:
        lat, lon = PLACES[key]
        place_ids[key] = db.insert("places", {"name": name, "kind": kind, "lat": lat, "lon": lon, "radius_m": radius,
                                              "private": 1 if kind == "home" else 0, "created_at": now})
    db.set_setting("tariffs", DEFAULT_TARIFFS)

    trips = [t for t in generate_trips(days=60, seed=11) if t["startTime"] / 1000 >= now - days * 86400]
    trips.sort(key=lambda t: t["startTime"])
    start = now - days * 86400
    soc = 78.0
    odo = trips[0]["startOdometer"] if trips else 16800.0
    loc = PLACES["home"]
    loc_key = "home"
    t = start
    step = 20 * 60
    ti = 0
    charging_until = None
    charge_rate = 0.0
    session: dict | None = None
    tel_rows = []
    events = []

    def local(ts: float) -> datetime:
        return datetime.fromtimestamp(ts, TZ)

    while t < now - 300:
        # Drive any trip that starts in this step.
        while ti < len(trips) and trips[ti]["startTime"] / 1000 <= t:
            tr = trips[ti]
            ti += 1
            energy = tr["traveledDistance"] * tr["electricConsumption"] / 100
            soc = max(5.0, soc - energy / BATTERY_KWH * 100)
            odo = tr["endOdometer"]
            ts0 = tr["startTime"] / 1000
            events.append((ts0 - 60, "unlocked", "security", "notice", "Car unlocked", {}))
            events.append((ts0, "drive_started", "driving", "notice", "Car started driving", {}))
            if loc_key in place_ids and loc_key in ("home",):
                events.append((ts0 + 90, "place_left", "location", "info", "Left Home", {"place": "Home", "kind": "home"}))
            loc_key = tr["_to"]
            loc = PLACES[loc_key]
            te = tr["endTime"] / 1000
            events.append((te, "drive_ended", "driving", "info", "Car parked", {}))
            name = next(n for n, k, key, r in PLACE_ROWS if key == loc_key)
            events.append((te + 5, "place_arrived", "location", "info", f"Arrived at {name}", {"place": name, "kind": dict((k2, k) for n, k, k2, r in PLACE_ROWS)[loc_key]}))
            events.append((te + 70, "locked", "security", "info", "Car locked", {}))
            if loc_key == "dc_charger" and soc < 70:  # nobody fast-charges a nearly full battery
                session = {"started_at": te + 180, "start_soc": soc, "place": "Fast charger (demo)", "type": "DC", "samples": []}
                charging_until = te + 180 + 32 * 60
                charge_rate = rng.uniform(95, 140)
                events.append((te + 180, "charging_started", "charging", "info", "Charging started", {"soc": round(soc)}))
        lt = local(t)
        # Overnight home charging when below 65%.
        if session is None and loc_key == "home" and lt.hour == 23 and lt.minute < 20 and soc < 65:
            session = {"started_at": t, "start_soc": soc, "place": "Home", "type": "AC", "samples": []}
            charging_until = t + 10 * 3600
            charge_rate = 7.1
            events.append((t - 600, "plugged_in", "charging", "info", "Charging cable connected", {"soc": round(soc)}))
            events.append((t, "charging_started", "charging", "info", "Charging started", {"soc": round(soc)}))
        power = 0.0
        if session is not None and t >= session["started_at"]:
            # Credit only the time actually spent charging since the last sample.
            elapsed = min(step, t - session.get("last_ts", session["started_at"]))
            session["last_ts"] = t
            target = 90.0 if session["type"] == "AC" else 80.0
            taper = 1.0 if soc < target - 10 or session["type"] == "AC" else 0.45
            power = charge_rate * taper * rng.uniform(0.97, 1.02)
            soc = max(soc, min(target, soc + power * elapsed / 3600 / BATTERY_KWH * 100 * 0.93))  # never drops while charging
            session["samples"].append({"ts": t, "soc": round(soc, 1), "p": round(power, 2)})
            if soc >= target - 0.05 or t >= charging_until:
                energy = (soc - session["start_soc"]) / 100 * BATTERY_KWH
                row = {"started_at": session["started_at"], "energy_kwh": round(energy, 2), "charge_type": session["type"],
                       "samples": session["samples"]}
                cost, tariff = estimate_cost(row, DEFAULT_TARIFFS, session["place"] == "Home")
                # One interrupted session for realism.
                interrupted = session["type"] == "AC" and rng.random() < 0.08
                db.insert("charge_sessions", {
                    "vehicle_id": vehicle_id, "status": "interrupted" if interrupted else "completed",
                    "started_at": session["started_at"], "ended_at": t, "start_soc": round(session["start_soc"], 1),
                    "end_soc": round(soc, 1), "max_power_kw": round(max(s["p"] for s in session["samples"]), 2),
                    "avg_power_kw": round(sum(s["p"] for s in session["samples"]) / len(session["samples"]), 2),
                    "energy_kwh": round(energy, 2), "energy_source": "soc_estimate", "charge_type": session["type"],
                    "grid_kwh": grid_energy(session["samples"]),
                    "place_id": place_ids["home"] if session["place"] == "Home" else place_ids["dc_charger"],
                    "place_name": session["place"], "lat": loc[0], "lon": loc[1], "cost": cost,
                    "cost_source": "tariff_estimate", "tariff_name": tariff, "samples": json.dumps(session["samples"]),
                })
                events.append((t, "charging_paused" if interrupted else "charging_complete", "charging",
                               "warning" if interrupted else "info",
                               "Charging paused before the limit" if interrupted else "Charging complete", {"soc": round(soc)}))
                session = None
        elif session is None:
            soc = max(5.0, soc - 0.02)  # standby drain
        hour = lt.hour + lt.minute / 60
        ambient = 18 + 7 * math.sin((hour - 9) / 24 * 2 * math.pi) + rng.uniform(-0.6, 0.6)
        tel_rows.append((vehicle_id, t, t - rng.uniform(5, 160), round(soc, 1), round(soc * 5.43), round(odo, 1),
                         round(ambient + 3, 1), round(ambient, 1), round(power, 2),
                         "charging" if power else ("plugged" if loc_key == "home" else "unplugged"),
                         1 if loc_key == "home" else 0, "parked", 0.0,
                         round(loc[0] + rng.uniform(-0.00005, 0.00005), 6), round(loc[1] + rng.uniform(-0.00005, 0.00005), 6), 1,
                         248 + rng.uniform(-2, 2), 251 + rng.uniform(-2, 2), 262 + rng.uniform(-2, 2) - (3 if t > now - 9 * 86400 else 0),
                         259 + rng.uniform(-2, 2), round(12.5 + rng.uniform(-0.1, 0.15), 2)))
        t += step

    with db.transaction() as conn:
        conn.executemany(
            "INSERT INTO telemetry (vehicle_id, ts, reported_at, soc, range_km, odometer, interior_temp, exterior_temp, "
            "charge_power_kw, charge_state, plugged, drive_state, speed, lat, lon, locked, tyre_fl, tyre_fr, tyre_rl, tyre_rr, battery_12v) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", tel_rows)
        conn.executemany(
            "INSERT INTO events (vehicle_id, ts, kind, category, severity, title, detail, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'demo')",
            [(vehicle_id, e[0], e[1], e[2], e[3], e[4], json.dumps(e[5])) for e in events if e[0] < now])

    # A few audited commands.
    samples = [
        (6, "climate", {"on": True, "temp": 21, "duration": 15}, "verified", "The car reports the expected state."),
        (5, "lock", {}, "verified", "The car reports the expected state."),
        (4, "flash", {}, "done", "Accepted by the cloud. No state to confirm."),
        (3, "boot_power_open", {}, "rejected", "Parameter rejected. For boot power-open this means the account is not the owner account."),
        (2, "charge_limit", {"limit": 90}, "verified", "The car reports the expected state."),
        (1, "sunshade_close", {}, "not_verified", "Accepted, but the car still reports the previous state."),
    ]
    for days_ago, cmd, params, status, msg in samples:
        ts = now - days_ago * 86400 + rng.uniform(-3600, 3600)
        db.insert("commands", {"vehicle_id": vehicle_id, "user_id": None, "user_label": "Demo owner", "command": cmd,
                               "params": json.dumps(params), "status": status, "message": msg, "requested_at": ts,
                               "accepted_at": ts + 2 if status != "rejected" else None, "finished_at": ts + 25,
                               "verified_at": ts + 25 if status == "verified" else None})
        db.insert("events", {"vehicle_id": vehicle_id, "ts": ts + 25,
                             "kind": "command_ok" if status in ("verified", "done") else "command_failed",
                             "category": "command", "severity": "info" if status in ("verified", "done") else "warning",
                             "title": f"{cmd.replace('_', ' ').capitalize()}: {status.replace('_', ' ')}",
                             "detail": json.dumps({"command": cmd, "status": status, "by": "Demo owner"}), "source": "demo"})
