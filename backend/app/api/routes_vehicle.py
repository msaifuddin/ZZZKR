"""Vehicle state, commands, history, places and exports."""

from __future__ import annotations

import csv
import io
import json
import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field

from .. import analytics
from ..localtime import tz
from ..service import CommandRejected
from .deps import Ctx, ctx, current_user, require_role, vehicle_or_404

router = APIRouter(prefix="/api")

RANGES = {"24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400, "90d": 90 * 86400, "1y": 365 * 86400, "all": 20 * 365 * 86400}


def _window(range_: str | None, frm: float | None, to: float | None) -> tuple[float, float]:
    now = time.time()
    until = to or now
    if frm:
        return frm, until
    return until - RANGES.get(range_ or "30d", RANGES["30d"]), until


class CommandBody(BaseModel):
    command: str = Field(max_length=60)
    params: dict[str, Any] = Field(default_factory=dict)
    confirm: bool = False


class VehiclePatch(BaseModel):
    display_name: str | None = Field(default=None, max_length=60)
    battery_kwh: float | None = Field(default=None, ge=20, le=200)
    artwork_colour: str | None = Field(default=None, max_length=60)
    colour: str | None = Field(default=None, max_length=60)


class SessionPatch(BaseModel):
    cost: float | None = Field(default=None, ge=0, le=10000)
    energy_kwh: float | None = Field(default=None, ge=0, le=500)
    notes: str | None = Field(default=None, max_length=500)
    reset_cost: bool = False  # drop a hand-entered cost and use the tariff estimate again


class PlaceBody(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    kind: str = Field(default="favourite", pattern="^(home|work|favourite|charger)$")
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    radius_m: float = Field(default=150, ge=30, le=5000)
    private: bool = True


# -- vehicles and state ---------------------------------------------------------

@router.get("/vehicles")
def vehicles(user=Depends(current_user), c: Ctx = Depends(ctx)):
    out = []
    for v in c.service.vehicles():
        v = dict(v)
        v["vin_masked"] = "..." + v.pop("vin_last4")
        out.append(v)
    return out


@router.patch("/vehicles/{vid}")
def patch_vehicle(vid: int, body: VehiclePatch, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    values = body.model_dump(exclude_none=True, exclude={"artwork_colour"})
    if values:
        c.db.update("vehicles", "id", vid, values)
    if body.artwork_colour is not None:
        c.db.set_setting(f"artwork_colour:{vid}", body.artwork_colour)
    return {"ok": True}


@router.get("/vehicles/{vid}/state")
def state(vid: int, user=Depends(current_user), c: Ctx = Depends(ctx)):
    v = vehicle_or_404(vid, c)
    st = c.service.state(vid, include_location=user.can_view_location)
    pending = c.service.in_flight(vid)
    return {
        "vehicle": {"id": v["id"], "name": v["display_name"], "model": v["model"], "colour": v["colour"],
                    "artwork_colour": c.db.get_setting(f"artwork_colour:{vid}", ""),
                    "vin_masked": "..." + v["vin_last4"], "battery_kwh": v["battery_kwh"]},
        "state": st,
        "pending_command": c.service.command(pending["id"]) if pending else None,
        "connection": {k: c.service.connection()[k] for k in ("last_poll_ok_at", "last_poll_error", "consecutive_failures",
                                                              "auth_paused_until", "synthetic", "configured")},
        "poll_interval_s": c.service.interval_for(vid),
        "timezone": tz().key,  # so a page left open follows a change made on another device
        # Shown only once the trip log has been read successfully, and hidden while Zeekr refuses it (079001).
        "trips_available": _trips_available(c.db.get_setting(f"trips_status:{vid}", None) or {}),
    }


def _trips_available(st: dict) -> bool:
    return bool(st.get("ok") or st.get("ever_ok")) and st.get("code") != "079001"


@router.post("/vehicles/{vid}/refresh")
def refresh(vid: int, user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    if not c.service.request_refresh(vid, f"u{user.id}"):
        raise HTTPException(429, "Refreshed recently. Wait a minute to avoid waking the car too often.")
    return {"ok": True}


# -- commands -------------------------------------------------------------------

@router.get("/vehicles/{vid}/commands")
def command_catalog(vid: int, user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    return {"commands": c.service.available_commands(vid), "can_control": user.has_role("operator")}


@router.post("/vehicles/{vid}/commands")
def send_command(vid: int, body: CommandBody, user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    try:
        return c.service.submit_command(vid, user, body.command, body.params, body.confirm)
    except CommandRejected as exc:
        raise HTTPException(exc.status, str(exc)) from exc


@router.get("/vehicles/{vid}/commands/history")
def command_history(vid: int, limit: int = Query(50, le=500), before: float | None = None,
                    user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    rows = c.db.query("SELECT id FROM commands WHERE vehicle_id = ? AND requested_at < ? ORDER BY requested_at DESC LIMIT ?",
                      (vid, before or time.time() + 1, limit))
    return [c.service.command(r["id"]) for r in rows]


@router.get("/commands/{cid}")
def command_detail(cid: int, user=Depends(current_user), c: Ctx = Depends(ctx)):
    row = c.service.command(cid)
    if not row:
        raise HTTPException(404, "Command not found")
    return row


# -- history -------------------------------------------------------------------

@router.get("/vehicles/{vid}/trends")
def trends(vid: int, fields: str = "soc", range: str = "7d", frm: float | None = Query(None, alias="from"),
           to: float | None = None, points: int = Query(240, le=1000), user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    since, until = _window(range, frm, to)
    out = {}
    for f in fields.split(","):
        f = f.strip()
        try:
            out[f] = analytics.trend(c.db, vid, f, since, until, points)
        except ValueError:
            raise HTTPException(400, f"Unknown field {f}")
    return {"from": since, "to": until, "series": out}


@router.get("/vehicles/{vid}/trips")
def trips(vid: int, range: str = "30d", frm: float | None = Query(None, alias="from"), to: float | None = None,
          user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    since, until = _window(range, frm, to)
    rows = analytics.trip_rows(c.db, vid, since, until, include_location=user.can_view_location)
    status = c.db.get_setting(f"trips_status:{vid}", None)
    return {"from": since, "to": until, "trips": rows, "summary": analytics.summarise_trips(rows), "cloud_status": status}


@router.post("/vehicles/{vid}/trips/sync")
def trips_sync(vid: int, days: int = Query(30, ge=1, le=90), user=Depends(require_role("operator")), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    if time.time() < c.service.auth_paused_until:
        return {"ok": False, "code": "auth", "message": "Cloud sign-in is paused after a failure. Check Settings > Cloud account."}
    key = f"trips_manual_check:{vid}"  # kept apart from the sync result, which a success overwrites
    with c.service._submit_lock:  # reserve the cooldown before calling, so overlapping taps make one request
        last = c.db.get_setting(key, 0) or 0
        if time.time() - last < 300:
            code = (c.db.get_setting(f"trips_status:{vid}", None) or {}).get("code", "")
            return {"ok": False, "code": code, "message": "Checked a moment ago. Try again in a few minutes."}
        c.db.set_setting(key, time.time())
    return c.service.sync_trips(vid, days)


@router.get("/vehicles/{vid}/trips/{tid}/track")
def trip_track(vid: int, tid: int, user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    if not user.can_view_location:
        raise HTTPException(403, "Location is hidden for your account.")
    try:
        pts = c.service.trip_track(vid, tid)
    except KeyError:
        raise HTTPException(404, "Trip not found")
    except Exception as exc:
        raise HTTPException(502, f"Could not load the route: {exc}")
    return {"points": pts, "synthetic": c.service.adapter.synthetic}


def _sessions(c: Ctx, vid: int, since: float, until: float, user) -> list[dict]:
    rows = c.db.query(
        "SELECT cs.*, p.kind AS place_kind FROM charge_sessions cs LEFT JOIN places p ON p.id = cs.place_id "
        "WHERE cs.vehicle_id = ? AND cs.started_at BETWEEN ? AND ? ORDER BY cs.started_at DESC", (vid, since, until))
    for r in rows:
        r.pop("samples", None)
        if not user.can_view_location:
            r["lat"] = r["lon"] = None
    return rows


@router.get("/vehicles/{vid}/charging/sessions")
def charge_sessions(vid: int, range: str = "30d", frm: float | None = Query(None, alias="from"), to: float | None = None,
                    user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    since, until = _window(range, frm, to)
    rows = _sessions(c, vid, since, until, user)
    return {"from": since, "to": until, "sessions": rows, "summary": analytics.summarise_charging(rows),
            "tariffs": c.service.tariffs()}


@router.get("/charging/sessions/{sid}")
def charge_session(sid: int, user=Depends(current_user), c: Ctx = Depends(ctx)):
    row = c.db.one("SELECT * FROM charge_sessions WHERE id = ?", (sid,))
    if not row:
        raise HTTPException(404, "Session not found")
    row["samples"] = json.loads(row["samples"] or "[]")
    if not user.can_view_location:
        row["lat"] = row["lon"] = None
    return row


@router.patch("/charging/sessions/{sid}")
def patch_session(sid: int, body: SessionPatch, user=Depends(require_role("operator")), c: Ctx = Depends(ctx)):
    row = c.db.one("SELECT id FROM charge_sessions WHERE id = ?", (sid,))
    if not row:
        raise HTTPException(404, "Session not found")
    values: dict[str, Any] = {}
    if body.cost is not None:
        values["cost"], values["cost_source"] = body.cost, "manual"
    if body.energy_kwh is not None:
        values["energy_kwh"], values["energy_source"] = body.energy_kwh, "manual"
    if body.notes is not None:
        values["notes"] = body.notes
    c.db.update("charge_sessions", "id", sid, values)
    if body.reset_cost and body.cost is None:
        analytics.reset_cost(c.db, sid, c.service.places(), c.service.tariffs())
    return {"ok": True}


@router.get("/vehicles/{vid}/energy/daily")
def energy_daily(vid: int, range: str = "30d", frm: float | None = Query(None, alias="from"), to: float | None = None,
                 user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    since, until = _window(range, frm, to)
    return {"from": since, "to": until, "days": analytics.daily_energy(c.db, vid, since, until),
            "odometer": analytics.odometer_distance(c.db, vid, since, until)}


@router.get("/vehicles/{vid}/events")
def events(vid: int, q: str = "", category: str = "", severity: str = "", before: float | None = None,
           limit: int = Query(100, le=1000), user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    sql = "SELECT * FROM events WHERE (vehicle_id = ? OR vehicle_id IS NULL) AND ts < ?"
    params: list[Any] = [vid, before or time.time() + 1]
    if not user.can_view_location:
        sql += f" AND kind NOT IN ({','.join('?' for _ in LOCATION_EVENT_KINDS)})"
        params += list(LOCATION_EVENT_KINDS)
    if category:
        cats = [x for x in category.split(",") if x]
        sql += f" AND category IN ({','.join('?' for _ in cats)})"
        params += cats
    if severity:
        sql += " AND severity = ?"
        params.append(severity)
    if q:
        sql += " AND (title LIKE ? OR kind LIKE ?)"
        params += [f"%{q}%", f"%{q}%"]
    sql += " ORDER BY ts DESC LIMIT ?"
    params.append(limit)
    rows = c.db.query(sql, tuple(params))
    for r in rows:
        r["detail"] = json.loads(r["detail"] or "{}")
        if not user.can_view_location:
            r["detail"].pop("place", None)
    return rows


# Events that name where the car is (a saved place it arrived at or left, an Auto Sentry decision naming
# a safe place). Users without location access do not get them at all.
LOCATION_EVENT_KINDS = ("place_arrived", "place_left", "auto_sentry", "auto_sentry_decision")


@router.get("/vehicles/{vid}/location/history")
def location_history(vid: int, range: str = "7d", frm: float | None = Query(None, alias="from"), to: float | None = None,
                     user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    if not user.can_view_location:
        raise HTTPException(403, "Location is hidden for your account.")
    since, until = _window(range, frm, to)
    rows = c.db.query("SELECT ts, lat, lon FROM telemetry WHERE vehicle_id = ? AND ts BETWEEN ? AND ? AND lat IS NOT NULL ORDER BY ts",
                      (vid, since, until))
    # Collapse consecutive points within ~30 m: parked samples add nothing.
    out: list[list[float]] = []
    for r in rows:
        if out and abs(out[-1][1] - r["lat"]) < 0.0003 and abs(out[-1][2] - r["lon"]) < 0.0003:
            continue
        out.append([r["ts"], r["lat"], r["lon"]])
    return {"points": out}


# -- places ---------------------------------------------------------------------

@router.get("/places")
def places(user=Depends(current_user), c: Ctx = Depends(ctx)):
    rows = c.service.places()
    if not user.can_view_location:
        rows = [dict(r, lat=None, lon=None) for r in rows]
    if not user.has_role("admin"):
        rows = [r for r in rows if not r["private"]]  # private places are for admins only
    return rows


@router.post("/places")
def add_place(body: PlaceBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    if body.kind == "home" and c.db.scalar("SELECT COUNT(*) FROM places WHERE kind = 'home'"):
        raise HTTPException(409, "A home place already exists. Edit it instead.")
    pid = c.db.insert("places", {**body.model_dump(), "private": int(body.private), "created_at": time.time()})
    analytics.rematch_places(c.db, c.service.places(), c.service.tariffs())
    return {"id": pid}


@router.put("/places/{pid}")
def edit_place(pid: int, body: PlaceBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    if not c.db.one("SELECT id FROM places WHERE id = ?", (pid,)):
        raise HTTPException(404, "Place not found")
    c.db.update("places", "id", pid, {**body.model_dump(), "private": int(body.private)})
    analytics.rematch_places(c.db, c.service.places(), c.service.tariffs())
    return {"ok": True}


@router.delete("/places/{pid}")
def delete_place(pid: int, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    c.db.execute("DELETE FROM places WHERE id = ?", (pid,))
    return {"ok": True}


# -- exports ----------------------------------------------------------------------

EXPORTS = {
    "telemetry": ("SELECT ts, reported_at, soc, range_km, odometer, interior_temp, exterior_temp, charge_power_kw, charge_state, "
                  "plugged, drive_state, speed, lat, lon, locked, tyre_fl, tyre_fr, tyre_rl, tyre_rr, battery_12v FROM telemetry "
                  "WHERE vehicle_id = ? AND ts BETWEEN ? AND ? ORDER BY ts", "ts"),
    "trips": ("SELECT source, started_at, ended_at, distance_km, duration_s, avg_speed, energy_kwh, consumption_kwh_100km, regen_kwh, "
              "start_odometer, end_odometer, start_place, end_place, start_lat, start_lon, end_lat, end_lon FROM trips "
              "WHERE vehicle_id = ? AND started_at BETWEEN ? AND ? AND ended_at IS NOT NULL ORDER BY started_at", "started_at"),
    "charging": ("SELECT status, started_at, ended_at, start_soc, end_soc, energy_kwh, energy_source, max_power_kw, avg_power_kw, "
                 "charge_type, place_name, cost, cost_source, tariff_name, notes FROM charge_sessions "
                 "WHERE vehicle_id = ? AND started_at BETWEEN ? AND ? ORDER BY started_at", "started_at"),
    "events": ("SELECT ts, kind, category, severity, title, detail, source FROM events WHERE (vehicle_id = ? OR vehicle_id IS NULL) "
               "AND ts BETWEEN ? AND ? ORDER BY ts", "ts"),
    "commands": ("SELECT requested_at, user_label, command, params, status, message, accepted_at, finished_at, verified_at FROM commands "
                 "WHERE vehicle_id = ? AND requested_at BETWEEN ? AND ? ORDER BY requested_at", "requested_at"),
}
LOCATION_COLS = {"lat", "lon", "start_lat", "start_lon", "end_lat", "end_lon"}
TIME_COLS = {"ts", "reported_at", "started_at", "ended_at", "requested_at", "accepted_at", "finished_at", "verified_at"}


@router.get("/vehicles/{vid}/export/{kind}.{fmt}")
def export(vid: int, kind: str, fmt: str, range: str = "all", include_location: bool = False,
           user=Depends(current_user), c: Ctx = Depends(ctx)):
    vehicle_or_404(vid, c)
    if kind not in EXPORTS or fmt not in ("csv", "json"):
        raise HTTPException(404, "Unknown export")
    since, until = _window(range, None, None)
    rows = c.db.query(EXPORTS[kind][0], (vid, since, until))
    keep_loc = include_location and user.can_view_location
    if kind == "events" and not user.can_view_location:
        rows = [r for r in rows if r["kind"] not in LOCATION_EVENT_KINDS]  # events that say where the car is
    for r in rows:
        for col in list(r):
            if col in LOCATION_COLS and not keep_loc:
                r.pop(col)
        if not user.can_view_location:  # place names are location data too
            for col in ("place_name", "start_place", "end_place"):
                r.pop(col, None)
        for col in TIME_COLS & set(r):
            if r[col] is not None:
                from datetime import datetime
                r[col + "_local"] = datetime.fromtimestamp(r[col], tz()).strftime("%d/%m/%Y %H:%M:%S")
    stamp = time.strftime("%Y%m%d")
    synthetic = "-DEMO" if c.service.adapter.synthetic else ""
    filename = f"{kind}{synthetic}-{stamp}.{fmt}"
    headers = {"Content-Disposition": f'attachment; filename="{filename}"'}
    if fmt == "json":
        return Response(json.dumps({"synthetic": c.service.adapter.synthetic, "rows": rows}, indent=1),
                        media_type="application/json", headers=headers)
    buf = io.StringIO()
    if rows:
        # Columns from every row (a later row can have a time the first row lacks).
        cols: dict[str, None] = {}
        for r in rows:
            cols.update(dict.fromkeys(r))
        w = csv.DictWriter(buf, fieldnames=list(cols), restval="")
        w.writeheader()
        w.writerows(rows)
    return Response(buf.getvalue(), media_type="text/csv", headers=headers)
