"""Settings, notifications, users, cloud account, backups, push, tiles."""

from __future__ import annotations

import json
import os
import tempfile
import time
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, Field, StrictBool
from starlette.background import BackgroundTask

from .. import localtime
from ..adapters.base import AdapterError
from ..adapters.zeekr_cloud import SECRET_KEYS
from ..analytics import DEFAULT_TARIFFS
from ..notify import RULES, list_rules
from ..security import ROLES, hash_password, validate_password_strength
from ..service import DEFAULT_POLLING, DEFAULT_PREFS
from .deps import Ctx, ctx, current_user, require_role

router = APIRouter()


# -- general settings -------------------------------------------------------------

class PrefsBody(BaseModel):
    store_location_history: bool | None = None
    telemetry_retention_days: int | None = Field(default=None, ge=0, le=3650)
    location_retention_days: int | None = Field(default=None, ge=0, le=3650)
    events_retention_days: int | None = Field(default=None, ge=0, le=3650)
    move_threshold_m: int | None = Field(default=None, ge=50, le=5000)
    geofence_hysteresis_m: int | None = Field(default=None, ge=0, le=1000)


class PollingBody(BaseModel):
    parked_s: int | None = Field(default=None, ge=120, le=7200)
    active_s: int | None = Field(default=None, ge=30, le=1800)
    charging_s: int | None = Field(default=None, ge=120, le=3600)
    driving_s: int | None = Field(default=None, ge=30, le=900)
    slow_s: int | None = Field(default=None, ge=600, le=86400)
    modes_s: int | None = Field(default=None, ge=300, le=86400)
    trips_s: int | None = Field(default=None, ge=600, le=86400)


class TimezoneBody(BaseModel):
    timezone: str = Field(max_length=64)


class TariffPeriod(BaseModel):
    name: str = Field(max_length=40)
    start: str = Field(pattern=r"^\d{2}:\d{2}$")
    end: str = Field(pattern=r"^\d{2}:\d{2}$")
    rate: float = Field(ge=0, le=5)


class HomeTariff(BaseModel):
    name: str = Field(default="Home", max_length=40)
    mode: str = Field(default="tou", pattern="^(flat|tou)$")
    flat_rate: float = Field(default=0.30, ge=0, le=5)
    periods: list[TariffPeriod] = Field(default_factory=list, max_length=12)
    efficiency: float = Field(default=0.9, ge=0.5, le=1.0)


class TariffsBody(BaseModel):
    home: HomeTariff
    public_ac_rate: float = Field(ge=0, le=5)
    public_dc_rate: float = Field(ge=0, le=5)


@router.get("/api/settings")
def get_settings(user=Depends(current_user), c: Ctx = Depends(ctx)):
    s = c.service
    ch = c.notifier.channels()
    for name in ("webhook",):
        for secret_key in ("token", "secret"):
            if ch[name].get(secret_key):
                ch[name][secret_key] = "********"
    return {
        "prefs": s.prefs(),
        "polling": s.polling(),
        "polling_defaults": DEFAULT_POLLING,
        "tariffs": s.tariffs(),
        "quiet_hours": c.notifier.quiet(),
        "timezone": localtime.tz().key,
        "channels": ch,
        "rules": list_rules(c.db),
        "mode": c.settings.mode,
        "secret_key_from_file": c.settings.secret_key_generated,
    }


def _merge(c: Ctx, key: str, defaults: dict, body: BaseModel) -> dict:
    cur = {**defaults, **(c.db.get_setting(key, {}) or {})}
    cur.update({k: v for k, v in body.model_dump().items() if v is not None})
    c.db.set_setting(key, cur)
    return cur


@router.put("/api/settings/prefs")
def put_prefs(body: PrefsBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    return _merge(c, "prefs", DEFAULT_PREFS, body)


@router.put("/api/settings/polling")
def put_polling(body: PollingBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    res = _merge(c, "polling", DEFAULT_POLLING, body)
    c.service.wake()
    return res


@router.put("/api/settings/timezone")
def put_timezone(body: TimezoneBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    if localtime.parse(body.timezone) is None:
        raise HTTPException(422, "Unknown time zone.")
    return {"timezone": c.service.set_timezone(body.timezone)}


@router.put("/api/settings/tariffs")
def put_tariffs(body: TariffsBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    data = {"currency": "AUD", **body.model_dump()}
    c.db.set_setting("tariffs", data)
    return data


@router.get("/api/settings/tariffs/default")
def default_tariffs(user=Depends(current_user)):
    return DEFAULT_TARIFFS


# -- per-user UI preferences (dashboard layout, shortcuts) -------------------------

class UiPrefs(BaseModel):
    theme: str = Field(default="system", pattern="^(system|dark|light)$")
    home_cards: list[str] = Field(default_factory=list, max_length=20)
    shortcuts: list[str] = Field(default_factory=list, max_length=8)
    vehicle_id: int | None = None


SAFE_SHORTCUTS = {"lock", "flash", "climate", "windows_close", "sunshade_close", "steering_heat_on", "charge", "none"}  # "none": cleared on purpose


@router.get("/api/ui-prefs")
def get_ui_prefs(user=Depends(current_user), c: Ctx = Depends(ctx)):
    return c.db.get_setting(f"ui:{user.id}", None) or UiPrefs(
        home_cards=["security", "climate", "charging", "location", "health", "activity"],
        shortcuts=["lock", "climate", "flash"]).model_dump()


@router.put("/api/ui-prefs")
def put_ui_prefs(body: UiPrefs, user=Depends(current_user), c: Ctx = Depends(ctx)):
    data = body.model_dump()
    # Shortcuts may only hold low-risk commands; unlock and openings always go through the Controls page.
    legacy = {"charge_start": "charge", "charge_stop": "charge"}  # older separate charging shortcuts
    data["shortcuts"] = list(dict.fromkeys(legacy.get(s, s) for s in data["shortcuts"] if legacy.get(s, s) in SAFE_SHORTCUTS))
    c.db.set_setting(f"ui:{user.id}", data)
    return data


# -- automations ----------------------------------------------------------------------

class AutoSentryBody(BaseModel):
    enabled: bool | None = None
    safe_kinds: list[str] | None = Field(default=None, max_length=4)
    margin_m: int | None = Field(default=None, ge=20, le=500)
    min_parked_min: int | None = Field(default=None, ge=0, le=60)
    override_hours: float | None = Field(default=None, ge=0, le=168)
    min_soc: int | None = Field(default=None, ge=0, le=80)
    disarm_in_safe_place: bool | None = None


@router.get("/api/vehicles/{vid}/automations")
def automations_status(vid: int, user=Depends(current_user), c: Ctx = Depends(ctx)):
    if not c.service.vehicle(vid):
        raise HTTPException(404, "Vehicle not found")
    st = c.service.automations.status(vid)
    if not user.can_view_location:
        # Where the car is (zone, safe place name, decisions that name a place) is location data.
        st = {**st, "zone": "hidden", "nearest_safe_place": None, "last_decision": None}
    return {"auto_sentry": st, "places": len(c.service.places())}


@router.put("/api/automations/auto-sentry")
def put_auto_sentry(body: AutoSentryBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    from ..automations import DEFAULT_AUTO_SENTRY
    if body.safe_kinds is not None and not set(body.safe_kinds) <= {"home", "work", "favourite", "charger"}:
        raise HTTPException(400, "Unknown place type")
    cur = {**DEFAULT_AUTO_SENTRY, **(c.db.get_setting("auto_sentry", {}) or {})}
    cur.update({k: v for k, v in body.model_dump().items() if v is not None})
    if cur["enabled"] and not any(p["kind"] in cur["safe_kinds"] for p in c.service.places()):
        raise HTTPException(400, "Add at least one safe place (for example Home) on the Location page first, "
                                 "otherwise sentry would be armed everywhere, including at home.")
    c.db.set_setting("auto_sentry", cur)
    c.service.wake()
    return cur


@router.post("/api/vehicles/{vid}/automations/auto-sentry/resume")
def resume_auto_sentry(vid: int, user=Depends(require_role("operator")), c: Ctx = Depends(ctx)):
    c.service.automations.clear_override(vid)
    c.service.wake()
    return {"ok": True}


class ScheduleList(BaseModel):
    schedules: list[dict] = Field(default_factory=list, max_length=8)


@router.get("/api/vehicles/{vid}/precondition")
def precondition_status(vid: int, user=Depends(current_user), c: Ctx = Depends(ctx)):
    if not c.service.vehicle(vid):
        raise HTTPException(404, "Vehicle not found")
    return c.service.automations.pre.status(vid)


@router.put("/api/vehicles/{vid}/precondition")
def put_precondition(vid: int, body: ScheduleList, user=Depends(require_role("operator")), c: Ctx = Depends(ctx)):
    from ..precondition import ScheduleError
    if not c.service.vehicle(vid):
        raise HTTPException(404, "Vehicle not found")
    try:
        c.service.automations.pre.save_schedules(vid, body.schedules)
    except ScheduleError as exc:
        raise HTTPException(400, str(exc))
    c.service.wake()
    return c.service.automations.pre.status(vid)


# -- notifications -----------------------------------------------------------------

class RuleBody(BaseModel):
    enabled: bool | None = None
    params: dict[str, Any] | None = None
    cooldown_min: float | None = Field(default=None, ge=0, le=10080)
    bypass_quiet: bool | None = None


class ChannelsBody(BaseModel):
    webhook: dict[str, Any] | None = None
    webpush: dict[str, Any] | None = None


class QuietBody(BaseModel):
    enabled: bool
    start: str = Field(pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")
    end: str = Field(pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")
    morning_summary: StrictBool | None = None


@router.put("/api/notifications/rules/{kind}")
def put_rule(kind: str, body: RuleBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    if kind not in RULES:
        raise HTTPException(404, "Unknown rule")
    values: dict[str, Any] = {}
    if body.enabled is not None:
        values["enabled"] = int(body.enabled)
    if body.params is not None:
        allowed = RULES[kind].get("params", {})
        clean = {}
        for k, v in body.params.items():
            if k not in allowed:
                continue
            if isinstance(allowed[k], list):
                clean[k] = [str(x) for x in v][:5] if isinstance(v, list) else allowed[k]
            else:
                try:
                    clean[k] = float(v)
                except (TypeError, ValueError):
                    raise HTTPException(400, f"{k} must be a number")
        values["params"] = json.dumps(clean)
    if body.cooldown_min is not None:
        values["cooldown_min"] = body.cooldown_min
    if body.bypass_quiet is not None:
        values["bypass_quiet"] = int(body.bypass_quiet)
    c.db.update("notification_rules", "kind", kind, values)
    return {"ok": True}


@router.put("/api/notifications/channels")
def put_channels(body: ChannelsBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    saved = c.db.get_setting("notify_channels", {}) or {}
    secrets = c.store.get("notify_channel_secrets") or {}
    if body.webhook is not None:
        w = {k: body.webhook[k] for k in ("enabled", "url") if k in body.webhook}
        if w.get("url") and not str(w["url"]).startswith(("https://", "http://")):
            raise HTTPException(400, "Webhook must be an http(s) URL")
        saved["webhook"] = {**saved.get("webhook", {}), **w}
        sec = body.webhook.get("secret")
        if sec is not None and sec != "********":
            secrets["webhook_secret"] = sec
    if body.webpush is not None:
        saved["webpush"] = {"enabled": bool(body.webpush.get("enabled", True))}
    c.db.set_setting("notify_channels", saved)
    c.store.set("notify_channel_secrets", secrets)
    return {"ok": True}


@router.put("/api/notifications/quiet")
def put_quiet(body: QuietBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    values = body.model_dump()
    if values["morning_summary"] is None:  # left out (an older page): keep the saved choice
        values["morning_summary"] = c.notifier.quiet()["morning_summary"] is True
    c.db.set_setting("quiet_hours", values)
    return {"ok": True}


@router.post("/api/notifications/test")
def test_notification(user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    results = c.notifier.deliver_sync("Test notification", "Notifications from ZZZKR are working.")
    c.db.insert("notification_log", {"ts": time.time(), "rule_kind": "test", "title": "Test notification",
                                     "body": "Manual test", "status": "sent" if any(v == "ok" for v in results.values()) else "failed",
                                     "channels": json.dumps(results)})
    return {"results": results}


@router.get("/api/notifications/log")
def notification_log(limit: int = 100, user=Depends(current_user), c: Ctx = Depends(ctx)):
    hide: list[str] = []
    if not user.can_view_location:
        # Alerts that name where the car is (arrived at / left a saved place, Auto Sentry) are location data,
        # and so is the quiet hours summary, which repeats their titles.
        from app.notify import RULES
        hide = sorted({k for k, m in RULES.items() if set(m["events"]) & {"place_arrived", "place_left"}} | {"auto_sentry", "quiet_summary"})
    sql = "SELECT * FROM notification_log"
    if hide:
        sql += f" WHERE rule_kind NOT IN ({','.join('?' for _ in hide)})"  # filtered before the limit
    rows = c.db.query(sql + " ORDER BY ts DESC LIMIT ?", (*hide, min(limit, 500)))
    for r in rows:
        r["channels"] = json.loads(r["channels"] or "[]")
    return rows


# -- web push -------------------------------------------------------------------------

class PushSub(BaseModel):
    endpoint: str = Field(max_length=1000)
    keys: dict[str, str]


@router.get("/api/push/vapid")
def vapid(user=Depends(current_user), c: Ctx = Depends(ctx)):
    return {"public_key": c.notifier.vapid()["public_key"]}


@router.post("/api/push/subscribe")
def subscribe(body: PushSub, request: Request, user=Depends(current_user), c: Ctx = Depends(ctx)):
    if not body.endpoint.startswith("https://"):
        raise HTTPException(400, "Invalid push endpoint")
    if not body.keys.get("p256dh") or not body.keys.get("auth"):
        raise HTTPException(400, "Missing push keys")
    c.db.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", (body.endpoint,))
    c.db.insert("push_subscriptions", {"user_id": user.id, "endpoint": body.endpoint, "p256dh": body.keys["p256dh"],
                                       "auth": body.keys["auth"], "user_agent": request.headers.get("user-agent", "")[:200],
                                       "created_at": time.time()})
    return {"ok": True}


@router.post("/api/push/unsubscribe")
def unsubscribe(body: PushSub, user=Depends(current_user), c: Ctx = Depends(ctx)):
    c.db.execute("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?", (body.endpoint, user.id))
    return {"ok": True}


# -- users ------------------------------------------------------------------------------

class UserCreate(BaseModel):
    email: str = Field(max_length=200)
    name: str = Field(default="", max_length=100)
    password: str = Field(max_length=500)
    role: str = Field(default="viewer")
    can_view_location: bool = True


class UserPatch(BaseModel):
    name: str | None = Field(default=None, max_length=100)
    role: str | None = None
    can_view_location: bool | None = None
    disabled: bool | None = None
    password: str | None = Field(default=None, max_length=500)
    reset_two_factor: bool | None = None


@router.get("/api/users")
def users(user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    return c.db.query("SELECT id, email, name, role, can_view_location, disabled, created_at, last_login_at, "
                      "totp_enabled_at IS NOT NULL AS two_factor FROM users ORDER BY id")


@router.post("/api/users")
def create_user(body: UserCreate, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    email = body.email.strip().lower()
    if "@" not in email:
        raise HTTPException(400, "Enter a valid email address.")
    if body.role not in ROLES:
        raise HTTPException(400, "Unknown role")
    if err := validate_password_strength(body.password):
        raise HTTPException(400, err)
    if c.db.one("SELECT id FROM users WHERE email = ?", (email,)):
        raise HTTPException(409, "That email is already in use.")
    uid = c.db.insert("users", {"email": email, "name": body.name or email.split("@")[0], "password_hash": hash_password(body.password),
                                "role": body.role, "can_view_location": int(body.can_view_location), "created_at": time.time()})
    return {"id": uid}


def _admins_left(c: Ctx, excluding: int) -> int:
    return c.db.scalar("SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?", (excluding,)) or 0


@router.patch("/api/users/{uid}")
def patch_user(uid: int, body: UserPatch, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    row = c.db.one("SELECT * FROM users WHERE id = ?", (uid,))
    if not row:
        raise HTTPException(404, "User not found")
    values: dict[str, Any] = {}
    if body.role is not None:
        if body.role not in ROLES:
            raise HTTPException(400, "Unknown role")
        if row["role"] == "admin" and body.role != "admin" and _admins_left(c, uid) == 0:
            raise HTTPException(400, "At least one admin is required.")
        values["role"] = body.role
    if body.disabled is not None:
        if body.disabled and row["role"] == "admin" and _admins_left(c, uid) == 0:
            raise HTTPException(400, "At least one admin is required.")
        values["disabled"] = int(body.disabled)
    if body.name is not None:
        values["name"] = body.name
    if body.can_view_location is not None:
        values["can_view_location"] = int(body.can_view_location)
    if body.password:
        if err := validate_password_strength(body.password):
            raise HTTPException(400, err)
        values["password_hash"] = hash_password(body.password)
    if body.reset_two_factor:
        if uid == user.id:
            raise HTTPException(400, "Turn off your own two-step sign-in from Account.")
        c.twofactor.disable(uid)
    c.db.update("users", "id", uid, values)
    if body.disabled or body.password or body.reset_two_factor:
        c.twofactor.drop_challenges(uid)
    if body.disabled or body.password or body.role or body.reset_two_factor:
        c.sessions.revoke_user(uid, except_hash=user.token_hash if uid == user.id else None)
    return {"ok": True}


@router.delete("/api/users/{uid}")
def delete_user(uid: int, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    if uid == user.id:
        raise HTTPException(400, "You can not delete your own account.")
    row = c.db.one("SELECT role FROM users WHERE id = ?", (uid,))
    if row and row["role"] == "admin" and _admins_left(c, uid) == 0:
        raise HTTPException(400, "At least one admin is required.")
    c.db.execute("DELETE FROM users WHERE id = ?", (uid,))
    return {"ok": True}


# -- cloud account ------------------------------------------------------------------------

class CredentialsBody(BaseModel):
    email: str = Field(max_length=200)
    password: str = Field(max_length=500)
    country_code: str = Field(default="AU", pattern="^[A-Z]{2}$")


class AppSecretsBody(BaseModel):
    secrets_json: str = Field(max_length=20000)


@router.get("/api/cloud")
def cloud(user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    info = c.service.connection()
    app = c.store.get("zeekr_app_secrets") or {}
    info["app_secrets"] = {k: bool(app.get(k)) for k in SECRET_KEYS}
    info["vehicles"] = len(c.service.vehicles())
    return info


@router.put("/api/cloud/credentials")
def put_credentials(body: CredentialsBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    if c.settings.is_demo:
        raise HTTPException(409, "Demo mode does not use a cloud account. Start with APP_MODE=live.")
    c.store.set("zeekr_credentials", {"email": body.email.strip(), "password": body.password, "country_code": body.country_code})
    c.store.delete("zeekr_session")
    c.service.resume_after_credentials()
    return {"ok": True}


@router.put("/api/cloud/app-secrets")
def put_app_secrets(body: AppSecretsBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    if c.settings.is_demo:
        raise HTTPException(409, "Demo mode does not use a cloud account.")
    try:
        data = json.loads(body.secrets_json)
    except json.JSONDecodeError:
        raise HTTPException(400, "That is not valid JSON.")
    missing = [k for k in SECRET_KEYS if not str(data.get(k, "")).strip()]
    if missing:
        raise HTTPException(400, f"Missing keys: {', '.join(missing)}")
    c.store.set("zeekr_app_secrets", {k: str(data[k]).strip() for k in SECRET_KEYS})
    c.store.delete("zeekr_session")
    c.service.resume_after_credentials()
    return {"ok": True}


@router.post("/api/cloud/test")
def test_cloud(user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    # Clear any pause/back-off and drop the old client first, then sign in, so a
    # successful test leaves a live session and the UI shows "signed in: yes"
    # (resume resets the client, so it must run before connect, not after).
    c.service.resume_after_credentials()
    try:
        c.service.adapter.connect()
        vehicles = c.service.sync_vehicles()
    except AdapterError as exc:
        raise HTTPException(502, str(exc))
    return {"ok": True, "vehicles": len(vehicles)}


@router.delete("/api/cloud")
def forget_cloud(user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    for name in ("zeekr_credentials", "zeekr_app_secrets", "zeekr_session"):
        c.store.delete(name)
    c.service.resume_after_credentials()
    return {"ok": True}


# -- admin: backup and diagnostics ---------------------------------------------------------

@router.get("/api/admin/backup")
def backup(user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    fd, tmp = tempfile.mkstemp(suffix=".sqlite3")
    os.close(fd)
    c.db.backup_to(Path(tmp))
    name = f"zzzkr-{'demo-' if c.settings.is_demo else ''}backup-{time.strftime('%Y%m%d-%H%M')}.sqlite3"
    return FileResponse(tmp, filename=name, media_type="application/vnd.sqlite3",
                        background=BackgroundTask(lambda: os.unlink(tmp)))


@router.get("/api/admin/diagnostics")
def diagnostics(user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    counts = {t: c.db.scalar(f"SELECT COUNT(*) FROM {t}") for t in
              ("telemetry", "events", "commands", "charge_sessions", "trips", "places", "users", "push_subscriptions")}
    raw_keys = {}
    for row in c.db.query("SELECT vehicle_id, raw FROM latest_state"):
        raw = json.loads(row["raw"] or "{}")
        raw_keys[row["vehicle_id"]] = {ep: {"fetched_at": v.get("fetched_at"), "fields": _shape(v.get("data"))} for ep, v in raw.items()}
    return {
        "schema_version": c.db.schema_version,
        "mode": c.settings.mode,
        "db_path": Path(c.db.path).name,
        "db_size_bytes": Path(c.db.path).stat().st_size if Path(c.db.path).exists() else None,
        "counts": counts,
        "connection": c.service.connection(),
        "payload_shape": raw_keys,
    }


def _shape(data: Any, depth: int = 0) -> Any:
    """Field names and types only, never values (values can include VIN or GPS)."""
    if isinstance(data, dict) and depth < 4:
        return {k: _shape(v, depth + 1) for k, v in data.items()}
    if isinstance(data, list):
        return [f"list[{len(data)}]"]
    return type(data).__name__


# -- updates ---------------------------------------------------------------------

class UpdatesBody(BaseModel):
    enabled: StrictBool


@router.get("/api/updates")
def get_updates(user=Depends(current_user), c: Ctx = Depends(ctx)):
    return c.updates.check()


@router.post("/api/updates/check")
def check_updates(user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    return c.updates.check(manual=True)


@router.put("/api/updates")
def put_updates(body: UpdatesBody, user=Depends(require_role("admin")), c: Ctx = Depends(ctx)):
    return c.updates.set_enabled(body.enabled)


# -- health and map tiles ----------------------------------------------------------------------

@router.get("/api/health")
def health(c: Ctx = Depends(ctx)):
    try:
        c.db.scalar("SELECT 1")
        db_ok = True
    except Exception:
        db_ok = False
    conn = c.service.connection()
    body = {"ok": db_ok, "mode": c.settings.mode, "poller_running": conn["poller_running"],
            "last_poll_ok_at": conn["last_poll_ok_at"]}
    # 503 when the database is unreadable, so Docker's healthcheck (and Caddy's
    # depends_on: service_healthy) see a broken app as unhealthy.
    return body if db_ok else JSONResponse(body, status_code=503)


@router.get("/tiles/{z}/{x}/{y}.png")
def tile(z: int, x: int, y: int, user=Depends(current_user), c: Ctx = Depends(ctx)):
    if z > 19 or not (0 <= x < 2**z) or not (0 <= y < 2**z):
        raise HTTPException(404, "Tile out of range")
    cached = c.settings.tile_cache_dir / str(z) / str(x) / f"{y}.png"
    if not cached.exists():
        try:
            r = httpx.get(c.settings.tile_url.format(z=z, x=x, y=y), headers={"User-Agent": c.settings.tile_user_agent},
                          timeout=10, follow_redirects=True)
        except httpx.HTTPError:
            raise HTTPException(502, "Tile fetch failed")
        if r.status_code != 200 or not r.headers.get("content-type", "").startswith("image/"):
            raise HTTPException(502, "Tile unavailable")
        cached.parent.mkdir(parents=True, exist_ok=True)
        tmp = cached.with_name(f"{cached.name}.{os.getpid()}.tmp")
        tmp.write_bytes(r.content)
        os.replace(tmp, cached)
    return Response(cached.read_bytes(), media_type="image/png", headers={"Cache-Control": "private, max-age=2592000"})
