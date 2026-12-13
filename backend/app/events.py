"""Detect activity events by comparing successive normalised states.

The first state after a restart only sets a baseline, so a restart never emits
spurious "unlocked" or "moved" events. A transition is only reported when both
the old and new value are known; None (not reported) never counts as a change.
"""

from __future__ import annotations

import math
from datetime import datetime
from zoneinfo import ZoneInfo
from dataclasses import dataclass, field
from typing import Any

POS_NAMES = {"fl": "front left", "fr": "front right", "rl": "rear left", "rr": "rear right"}


def haversine_m(a_lat: float, a_lon: float, b_lat: float, b_lon: float) -> float:
    r1, r2 = math.radians(a_lat), math.radians(b_lat)
    dlat = r2 - r1
    dlon = math.radians(b_lon - a_lon)
    h = math.sin(dlat / 2) ** 2 + math.cos(r1) * math.cos(r2) * math.sin(dlon / 2) ** 2
    return 2 * 6371008.8 * math.asin(math.sqrt(h))


def match_place(lat: float | None, lon: float | None, places: list[dict], hysteresis_m: float = 0) -> dict | None:
    if lat is None or lon is None:
        return None
    best = None
    best_d = float("inf")
    for p in places:
        d = haversine_m(lat, lon, p["lat"], p["lon"])
        if d <= p["radius_m"] + hysteresis_m and d < best_d:
            best, best_d = p, d
    return best


LOCAL_TZ = ZoneInfo("Australia/Sydney")


def stopped_by_schedule(state: dict) -> bool:
    """True when charging stopped at the end of the car's charging schedule.

    The schedule's end time is local (HH:MM). A stop from 10 minutes before to
    20 minutes after it counts, which covers the poll interval. The car's status
    time is used, not the charging-details time, which can lag behind.
    """
    plan = (state.get("sections", {}).get("schedules") or {}).get("charge_plan") or {}
    end = plan.get("end")
    if not plan.get("active") or not end or ":" not in str(end):
        return False
    try:
        hh, mm = (int(x) for x in str(end).split(":")[:2])
    except ValueError:
        return False
    ts = state.get("reported_at") or state.get("fetched_at")
    if not ts:
        return False
    now = datetime.fromtimestamp(ts, LOCAL_TZ)
    minutes = (now.hour * 60 + now.minute) - (hh * 60 + mm)
    minutes = (minutes + 720) % 1440 - 720  # wrap around midnight
    return -10 <= minutes <= 20


@dataclass
class Event:
    kind: str
    category: str
    title: str
    severity: str = "info"
    detail: dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {"kind": self.kind, "category": self.category, "title": self.title,
                "severity": self.severity, "detail": self.detail}


def _get(state: dict | None, path: str) -> Any:
    cur: Any = state.get("sections") if state else None
    for part in path.split("."):
        if not isinstance(cur, dict):
            return None
        cur = cur.get(part)
    return cur


def _changed(prev: dict, new: dict, path: str) -> tuple[Any, Any] | None:
    a, b = _get(prev, path), _get(new, path)
    if a is None or b is None or a == b:
        return None
    return a, b


def detect(prev: dict | None, new: dict, places: list[dict], prefs: dict | None = None) -> list[Event]:
    prefs = prefs or {}
    if prev is None:
        return []
    out: list[Event] = []

    # Security --------------------------------------------------------------
    if c := _changed(prev, new, "security.locked"):
        out.append(Event("locked" if c[1] else "unlocked", "security", "Car locked" if c[1] else "Car unlocked",
                         "info" if c[1] else "notice"))
    for pos in ("fl", "fr", "rl", "rr"):
        if c := _changed(prev, new, f"security.doors.{pos}.open"):
            out.append(Event("door_opened" if c[1] else "door_closed", "security",
                             f"{POS_NAMES[pos].capitalize()} door {'opened' if c[1] else 'closed'}",
                             detail={"position": pos}))
    if c := _changed(prev, new, "security.boot.open"):
        out.append(Event("boot_opened" if c[1] else "boot_closed", "security", "Boot opened" if c[1] else "Boot closed"))
    if c := _changed(prev, new, "security.frunk.open"):
        out.append(Event("frunk_opened" if c[1] else "frunk_closed", "security", "Frunk opened" if c[1] else "Frunk closed"))
    if c := _changed(prev, new, "modes.sentry"):
        out.append(Event("sentry_on" if c[1] else "sentry_off", "security", "Sentry on" if c[1] else "Sentry off"))

    # Windows -----------------------------------------------------------------
    if c := _changed(prev, new, "windows.any_open"):
        out.append(Event("windows_opened" if c[1] else "windows_closed", "windows",
                         "A window was opened" if c[1] else "All windows closed"))
    if c := _changed(prev, new, "windows.sunshade.open"):
        out.append(Event("sunshade_opened" if c[1] else "sunshade_closed", "windows",
                         "Sunshade opened" if c[1] else "Sunshade closed"))

    # Climate -------------------------------------------------------------------
    if c := _changed(prev, new, "climate.ac_on"):
        temp = _get(new, "climate.interior_temp")
        out.append(Event("climate_on" if c[1] else "climate_off", "climate",
                         "Air conditioning on" if c[1] else "Air conditioning off", detail={"interior_temp": temp}))

    # Charging ------------------------------------------------------------------
    a, b = _get(prev, "charging.state"), _get(new, "charging.state")
    soc = _get(new, "battery.soc")
    limit = _get(new, "charging.limit")
    if a and b and a != b and "unknown" not in (a, b):
        if a == "unplugged" and b in ("plugged", "charging", "complete"):
            out.append(Event("plugged_in", "charging", "Charging cable connected", detail={"soc": soc}))
        if b == "charging":
            out.append(Event("charging_started", "charging", "Charging started", detail={"soc": soc}))
        if a == "charging" and b != "charging":
            if b == "complete" or (soc is not None and limit is not None and soc >= limit - 1):
                out.append(Event("charging_complete", "charging", "Charging complete", detail={"soc": soc, "limit": limit}))
            elif b == "unplugged":
                out.append(Event("charging_stopped", "charging", "Charging stopped (unplugged)", "notice", {"soc": soc}))
            elif stopped_by_schedule(new):
                end = _get(new, "schedules.charge_plan.end")
                out.append(Event("charging_schedule_end", "charging", f"Scheduled charge finished at {end}", "info",
                                 {"soc": soc, "limit": limit, "end": end}))
            else:
                out.append(Event("charging_paused", "charging", "Charging paused before the limit", "warning",
                                 {"soc": soc, "limit": limit}))
        if b == "unplugged" and a in ("plugged", "complete"):
            out.append(Event("unplugged", "charging", "Charging cable disconnected", detail={"soc": soc}))

    # Battery thresholds --------------------------------------------------------
    low = float(prefs.get("battery_low_pct", 20))
    sa, sb = _get(prev, "battery.soc"), _get(new, "battery.soc")
    if sa is not None and sb is not None and sa >= low > sb:
        out.append(Event("battery_low", "battery", f"Battery below {low:.0f}%", "warning", {"soc": sb}))

    # Health --------------------------------------------------------------------
    for pos in ("fl", "fr", "rl", "rr"):
        if (c := _changed(prev, new, f"health.tyres.{pos}.warning")) and c[1]:
            out.append(Event("tyre_warning", "health", f"Tyre pressure warning ({POS_NAMES[pos]})", "warning",
                             {"position": pos, "pressure_kpa": _get(new, f"health.tyres.{pos}.pressure_kpa")}))

    # Driving and location ------------------------------------------------------
    da, db = _get(prev, "driving.state"), _get(new, "driving.state")
    if da == "parked" and db == "driving":
        out.append(Event("drive_started", "driving", "Car started driving", "notice"))
    elif da == "driving" and db == "parked":
        out.append(Event("drive_ended", "driving", "Car parked"))

    pl_a = (_get(prev, "location.lat"), _get(prev, "location.lon"))
    pl_b = (_get(new, "location.lat"), _get(new, "location.lon"))
    trusted = _get(new, "location.trusted") is not False
    # Parked throughout with the odometer unchanged: a different position is GPS drift (100+ m in a garage),
    # not leaving or arriving. A real move of a parked car (towing) still gives "Car position changed".
    oa, ob = _get(prev, "health.odometer"), _get(new, "health.odometer")
    stayed_put = da == "parked" and db == "parked" and oa is not None and oa == ob
    if None not in pl_a and None not in pl_b and trusted:
        moved = haversine_m(pl_a[0], pl_a[1], pl_b[0], pl_b[1])
        if moved > float(prefs.get("move_threshold_m", 150)) and not (da == "parked" and db == "driving"):
            if db != "driving":
                out.append(Event("moved", "driving", "Car position changed", "notice", {"distance_m": round(moved)}))
        hyst = float(prefs.get("geofence_hysteresis_m", 50))
        p_old = match_place(pl_a[0], pl_a[1], places, hysteresis_m=hyst)
        p_new = match_place(pl_b[0], pl_b[1], places)
        p_old_strict = match_place(pl_a[0], pl_a[1], places)
        if not stayed_put and p_old_strict and (p_new is None or p_new["id"] != p_old_strict["id"]):
            # Only count a departure once the car is outside the hysteresis band.
            still_near = match_place(pl_b[0], pl_b[1], [p_old_strict], hysteresis_m=hyst)
            if not still_near:
                out.append(Event("place_left", "location", f"Left {p_old_strict['name']}",
                                 detail={"place_id": p_old_strict["id"], "place": p_old_strict["name"], "kind": p_old_strict["kind"]}))
        if not stayed_put and p_new and (p_old is None or p_old["id"] != p_new["id"]):
            out.append(Event("place_arrived", "location", f"Arrived at {p_new['name']}",
                             detail={"place_id": p_new["id"], "place": p_new["name"], "kind": p_new["kind"]}))
    return out
