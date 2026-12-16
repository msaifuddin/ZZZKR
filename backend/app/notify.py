"""Notification rules and delivery (Web Push to the installed app, webhook).

Each rule can be switched on/off, has a cooldown for duplicate suppression,
and honours quiet hours unless it is marked to bypass them. Every decision
(sent, suppressed, failed) is written to notification_log so it is auditable.
Notification text never includes exact coordinates or the VIN.
"""

from __future__ import annotations

import base64
import json
import logging
import threading
import time
from datetime import date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import httpx

from .crypto import SecretStore
from .db import Database

log = logging.getLogger(__name__)
TZ = ZoneInfo("Australia/Sydney")

# kind -> metadata. `events` lists activity events that trigger the rule.
# Rules with no events are evaluated by the poller each cycle (condition rules).
RULES: dict[str, dict[str, Any]] = {
    "charging_complete": {"label": "Charging complete", "group": "Charging", "events": ["charging_complete"], "enabled": True, "cooldown": 30},
    "charging_paused": {"label": "Charging paused or interrupted", "group": "Charging", "events": ["charging_paused", "charging_stopped"], "enabled": True, "cooldown": 30},
    "charging_started": {"label": "Charging started", "group": "Charging", "events": ["charging_started"], "enabled": False, "cooldown": 30},
    "schedule_not_started": {"label": "Scheduled charge did not start", "group": "Charging", "events": [], "enabled": True, "cooldown": 360,
                             "params": {"grace_min": 20}},
    "precondition_started": {"label": "Air conditioning prestart started", "group": "Air conditioning", "events": [], "enabled": False, "cooldown": 5},
    "precondition_problem": {"label": "Air conditioning prestart skipped or missed", "group": "Air conditioning", "events": [], "enabled": True, "cooldown": 5},
    "battery_low": {"label": "Battery low", "group": "Battery", "events": ["battery_low"], "enabled": True, "cooldown": 240,
                    "params": {"threshold_pct": 20}},
    "car_moved": {"label": "Car started moving", "group": "Security", "events": ["drive_started", "moved"], "enabled": True, "cooldown": 20},
    "unlocked": {"label": "Car unlocked", "group": "Security", "events": ["unlocked"], "enabled": False, "cooldown": 5},
    "left_unlocked": {"label": "Left unlocked while parked", "group": "Security", "events": [], "enabled": True, "cooldown": 120,
                      "params": {"minutes": 10}},
    "window_open_parked": {"label": "Window open while parked", "group": "Security", "events": [], "enabled": True, "cooldown": 180,
                           "params": {"minutes": 10}},
    "auto_sentry": {"label": "Auto Sentry armed or turned off", "group": "Security", "events": [], "enabled": True, "cooldown": 30},
    "sentry_changed": {"label": "Sentry switched on/off", "group": "Security", "events": ["sentry_on", "sentry_off"], "enabled": False, "cooldown": 5},
    "place_arrived": {"label": "Arrived at a saved place", "group": "Location", "events": ["place_arrived"], "enabled": True, "cooldown": 15,
                      "params": {"kinds": ["home"]}},
    "place_left": {"label": "Left a saved place", "group": "Location", "events": ["place_left"], "enabled": False, "cooldown": 15,
                   "params": {"kinds": ["home"]}},
    "trip_finished": {"label": "Car parked after driving", "group": "Location", "events": ["drive_ended"], "enabled": False, "cooldown": 10},
    "tyre_warning": {"label": "Tyre pressure warning", "group": "Health", "events": ["tyre_warning"], "enabled": True, "cooldown": 720, "bypass_quiet": True},
    "telemetry_unavailable": {"label": "Telemetry unavailable", "group": "System", "events": [], "enabled": True, "cooldown": 360,
                              "params": {"hours": 6}},
    "cloud_auth_failed": {"label": "Cloud sign-in failed", "group": "System", "events": ["cloud_auth_failed"], "enabled": True, "cooldown": 360},
    "cloud_error": {"label": "Cloud connection failing", "group": "System", "events": ["cloud_error"], "enabled": True, "cooldown": 60, "bypass_quiet": True},
    "cloud_restored": {"label": "Cloud connection restored", "group": "System", "events": ["cloud_restored"], "enabled": True, "cooldown": 60},
    "command_failed": {"label": "Remote command failed or not confirmed", "group": "System", "events": ["command_failed"], "enabled": True, "cooldown": 1},
}

DEFAULT_CHANNELS = {
    "webhook": {"enabled": False, "url": "", "secret": ""},
    "webpush": {"enabled": True},
}
DEFAULT_QUIET = {"enabled": True, "start": "22:00", "end": "07:00", "morning_summary": False}

# The quiet-hours summary is sent (or retried) for this long after quiet hours end, then skipped.
SUMMARY_GRACE_S = 3 * 3600
SUMMARY_RETRY_S = 600
SUMMARY_LINES = 8


def ensure_rules(db: Database) -> None:
    for kind, meta in RULES.items():
        db.execute(
            "INSERT OR IGNORE INTO notification_rules (kind, enabled, params, cooldown_min, bypass_quiet) VALUES (?, ?, ?, ?, ?)",
            (kind, int(meta.get("enabled", True)), json.dumps(meta.get("params", {})), meta.get("cooldown", 30),
             int(meta.get("bypass_quiet", False))),
        )


def list_rules(db: Database) -> list[dict]:
    rows = {r["kind"]: r for r in db.query("SELECT * FROM notification_rules")}
    out = []
    for kind, meta in RULES.items():
        r = rows.get(kind)
        if not r:
            continue
        out.append({
            "kind": kind, "label": meta["label"], "group": meta["group"], "enabled": bool(r["enabled"]),
            "params": json.loads(r["params"] or "{}"), "cooldown_min": r["cooldown_min"],
            "bypass_quiet": bool(r["bypass_quiet"]), "condition": not meta["events"],
        })
    return out


def in_quiet_hours(quiet: dict, ts: float | None = None) -> bool:
    if not quiet.get("enabled"):
        return False
    lt = datetime.fromtimestamp(ts or time.time(), TZ)
    m = lt.hour * 60 + lt.minute
    sh, sm = (int(x) for x in quiet.get("start", "22:00").split(":"))
    eh, em = (int(x) for x in quiet.get("end", "07:00").split(":"))
    s, e = sh * 60 + sm, eh * 60 + em
    if s == e:
        return False
    return s <= m < e if s < e else (m >= s or m < e)


def _last_quiet_end(quiet: dict, ts: float) -> tuple[float, float]:
    """The last time quiet hours ended, and the time they ended the day before."""
    h, m = (int(x) for x in quiet.get("end", "07:00").split(":"))

    def at(d: date) -> float:
        return datetime(d.year, d.month, d.day, h, m, tzinfo=TZ).timestamp()
    day = datetime.fromtimestamp(ts, TZ).date()
    if at(day) > ts:
        day -= timedelta(days=1)
    return at(day), at(day - timedelta(days=1))


def _summary_body(rows: list[dict]) -> str:
    """One line per different alert (repeats are counted), in the order they first happened."""
    seen: dict[tuple, list] = {}  # (vehicle, title) -> [first time, count]
    for r in rows:
        seen.setdefault((r["vehicle_id"], r["title"]), [r["ts"], 0])[1] += 1
    lines = []
    for (_, title), (first, n) in list(seen.items())[:SUMMARY_LINES]:
        short = f"{title[:97]}..." if len(title) > 100 else title
        lines.append(f"{datetime.fromtimestamp(first, TZ):%H:%M} {short}" + (f" ({n} times)" if n > 1 else ""))
    if len(seen) > SUMMARY_LINES:
        lines.append(f"and {len(seen) - SUMMARY_LINES} more in Activity")
    return "\n".join(lines)


class Notifier:
    def __init__(self, db: Database, store: SecretStore, public_url: str = "", synthetic: bool = False):
        self.db = db
        self.store = store
        self.public_url = public_url
        self.synthetic = synthetic
        self._lock = threading.Lock()
        ensure_rules(db)

    # -- config ---------------------------------------------------------------
    def _channel_settings(self) -> dict:
        saved = self.db.get_setting("notify_channels", {}) or {}
        out = json.loads(json.dumps(DEFAULT_CHANNELS))
        for k, v in saved.items():
            if k in out and isinstance(v, dict):
                out[k].update(v)
        return out

    def _has_channel(self) -> bool:
        """Is there anything to send to right now?"""
        ch = self._channel_settings()
        return bool((ch["webhook"].get("enabled") and ch["webhook"].get("url"))
                    or (ch["webpush"].get("enabled") and self.db.one("SELECT id FROM push_subscriptions LIMIT 1")))

    def channels(self) -> dict:
        out = self._channel_settings()
        secret = self.store.get("notify_channel_secrets") or {}
        if secret.get("webhook_secret"):
            out["webhook"]["secret"] = secret["webhook_secret"]
        return out

    def quiet(self) -> dict:
        return {**DEFAULT_QUIET, **(self.db.get_setting("quiet_hours", {}) or {})}

    def rule(self, kind: str) -> dict | None:
        r = self.db.one("SELECT * FROM notification_rules WHERE kind = ?", (kind,))
        if not r:
            return None
        r["params"] = json.loads(r["params"] or "{}")
        return r

    # -- vapid ----------------------------------------------------------------
    def vapid(self) -> dict:
        keys = self.store.get("vapid")
        if keys:
            return keys
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import ec

        priv = ec.generate_private_key(ec.SECP256R1())
        pem = priv.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                 serialization.NoEncryption()).decode()
        pub = priv.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        keys = {"private_pem": pem, "public_key": base64.urlsafe_b64encode(pub).decode().rstrip("=")}
        self.store.set("vapid", keys)
        return keys

    # -- entry points -----------------------------------------------------------
    def on_event(self, vehicle_id: int | None, event: dict, vehicle_name: str = "") -> None:
        for kind, meta in RULES.items():
            if event["kind"] not in meta["events"]:
                continue
            rule = self.rule(kind)
            if not rule or not rule["enabled"]:
                continue
            if kind in ("place_arrived", "place_left"):
                kinds = rule["params"].get("kinds") or []
                if kinds and event.get("detail", {}).get("kind") not in kinds:
                    continue
            body = _event_body(event)
            key = f"{event['kind']}:{event.get('detail', {}).get('place_id', '')}{event.get('detail', {}).get('position', '')}"
            self.notify(kind, _title(vehicle_name, event["title"]), body, vehicle_id, key)

    def notify(self, kind: str, title: str, body: str, vehicle_id: int | None = None, dedupe_key: str = "",
               force: bool = False) -> str:
        rule = self.rule(kind) if kind != "test" else {"enabled": 1, "cooldown_min": 0, "bypass_quiet": 1}
        if not rule or (not rule["enabled"] and not force):
            return "disabled"
        now = time.time()
        if self.synthetic:
            title = "[Demo] " + title
        with self._lock:
            quiet = not force and not rule["bypass_quiet"] and in_quiet_hours(self.quiet(), now)
            if not force:
                # The cooldown counts per vehicle. An alert that was sent holds back repeats for the whole cooldown.
                # One that never reached anyone only holds back another that would not reach anyone either (so the
                # history is not flooded): "quiet" while quiet hours last, "no_channel" while there is none.
                # Condition rules (re-checked on every poll) also wait 10 minutes after a failed or unfinished
                # attempt, and between history entries when the cooldown is 0. Event rules (each alert is a new
                # event) are not held back by that.
                unreached = ["quiet"] if quiet else [] if self._has_channel() else ["no_channel"]
                held, retry = ["sent", *unreached], ["sending", "failed", *unreached]
                cooldown_cut = now - rule["cooldown_min"] * 60 if rule["cooldown_min"] > 0 else now + 1
                condition = kind in RULES and not RULES[kind]["events"]
                recent = self.db.one(
                    "SELECT id FROM notification_log WHERE rule_kind = ? AND dedupe_key = ? AND vehicle_id IS ? AND "
                    f"((ts > ? AND status IN ({_marks(held)})) OR (ts > ? AND status IN ({_marks(retry)})))",
                    (kind, dedupe_key, vehicle_id, cooldown_cut, *held, now - 600 if condition else now + 1, *retry))
                if recent:
                    return "duplicate"
            if quiet:
                self.db.insert("notification_log", {"ts": now, "vehicle_id": vehicle_id, "rule_kind": kind,
                                                    "dedupe_key": dedupe_key, "title": title, "body": body, "status": "quiet"})
                return "quiet"
            log_id = self.db.insert("notification_log", {"ts": now, "vehicle_id": vehicle_id, "rule_kind": kind,
                                                         "dedupe_key": dedupe_key, "title": title, "body": body,
                                                         "status": "sending"})
        threading.Thread(target=self._deliver, args=(log_id, title, body), daemon=True).start()
        return "sent"

    def check_summary(self, now: float | None = None) -> str | None:
        """Once after quiet hours end: one message listing the alerts they held back (quiet_hours.morning_summary,
        off by default). The service loop calls it on every pass; it does nothing unless a summary is due.
        Returns "sent" when a delivery was started, else None."""
        now = now or time.time()
        quiet = self.quiet()
        if not quiet["enabled"] or quiet["morning_summary"] is not True or in_quiet_hours(quiet, now):
            return None
        end, previous_end = _last_quiet_end(quiet, now)
        if not end <= now <= end + SUMMARY_GRACE_S:
            return None
        with self._lock:
            if (self.db.get_setting("quiet_summary", None) or {}).get("done") == end:
                return None
            key = f"summary:{end:.0f}"
            last = self.db.one("SELECT ts, status FROM notification_log WHERE rule_kind = 'quiet_summary' AND dedupe_key = ? "
                               "ORDER BY ts DESC LIMIT 1", (key,))
            if last and last["status"] == "sent":
                self.db.set_setting("quiet_summary", {"done": end})
                return None
            if last and last["ts"] > now - SUMMARY_RETRY_S:
                return None  # being delivered, or failed a moment ago
            if not self._has_channel():
                return None
            # Alerts older than the last delivered summary were in it (matters when the quiet hours are changed).
            after = self.db.scalar("SELECT MAX(id) FROM notification_log WHERE rule_kind = 'quiet_summary' AND status = 'sent'") or 0
            rows = self.db.query("SELECT ts, vehicle_id, title FROM notification_log WHERE id > ? AND ts >= ? AND ts <= ? "
                                 "AND status = 'quiet' ORDER BY ts, id", (after, previous_end, now))
            if not rows:
                self.db.set_setting("quiet_summary", {"done": end})
                return None
            title = f"{'[Demo] ' if self.synthetic else ''}{len(rows)} alert{'' if len(rows) == 1 else 's'} during quiet hours"
            body = _summary_body(rows)
            log_id = self.db.insert("notification_log", {"ts": now, "rule_kind": "quiet_summary", "dedupe_key": key,
                                                         "title": title, "body": body, "status": "sending"})
        threading.Thread(target=self._deliver, args=(log_id, title, body), daemon=True).start()
        return "sent"

    def deliver_sync(self, title: str, body: str) -> dict[str, str]:
        return self._send_all(title, body)

    # -- delivery ---------------------------------------------------------------
    def _deliver(self, log_id: int, title: str, body: str) -> None:
        results = self._send_all(title, body)
        ok = any(v == "ok" for v in results.values())
        status = "sent" if ok else ("no_channel" if not results else "failed")
        self.db.update("notification_log", "id", log_id, {"status": status, "channels": json.dumps(results)})

    def _send_all(self, title: str, body: str) -> dict[str, str]:
        ch = self.channels()
        results: dict[str, str] = {}
        if ch["webhook"].get("enabled") and ch["webhook"].get("url"):
            results["webhook"] = self._webhook(ch["webhook"], title, body)
        if ch["webpush"].get("enabled"):
            subs = self.db.query("SELECT * FROM push_subscriptions")
            if subs:
                results["webpush"] = self._webpush(subs, title, body)
        return results

    def _webhook(self, cfg: dict, title: str, body: str) -> str:
        try:
            headers = {"Content-Type": "application/json"}
            if cfg.get("secret"):
                headers["X-ZZZKR-Secret"] = cfg["secret"]
            r = httpx.post(cfg["url"], json={"title": title, "message": body, "ts": time.time()}, headers=headers, timeout=10)
            return "ok" if r.status_code < 300 else f"http {r.status_code}"
        except httpx.HTTPError as exc:
            return type(exc).__name__

    def _webpush(self, subs: list[dict], title: str, body: str) -> str:
        try:
            from pywebpush import WebPushException, webpush
        except ImportError:  # pragma: no cover
            return "pywebpush missing"
        keys = self.vapid()
        sub_claim = self.public_url if self.public_url.startswith("https://") else "mailto:noreply@example.com"
        ok = 0
        for s in subs:
            info = {"endpoint": s["endpoint"], "keys": {"p256dh": s["p256dh"], "auth": s["auth"]}}
            try:
                webpush(info, json.dumps({"title": title, "body": body, "url": "/activity"}),
                        vapid_private_key=_pem_to_der_b64(keys["private_pem"]), vapid_claims={"sub": sub_claim}, timeout=10)
                ok += 1
            except WebPushException as exc:
                status = getattr(getattr(exc, "response", None), "status_code", None)
                if status in (404, 410):
                    self.db.execute("DELETE FROM push_subscriptions WHERE id = ?", (s["id"],))
            except Exception:
                continue
        return "ok" if ok else "failed"


def _pem_to_der_b64(pem: str) -> str:
    """pywebpush accepts a base64 DER private key string."""
    from cryptography.hazmat.primitives import serialization

    key = serialization.load_pem_private_key(pem.encode(), password=None)
    der = key.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    return base64.urlsafe_b64encode(der).decode().rstrip("=")


def _marks(values: list[str]) -> str:
    return ", ".join("?" for _ in values)


def _title(vehicle_name: str, text: str) -> str:
    return f"{vehicle_name}: {text}" if vehicle_name else text


def _event_body(event: dict) -> str:
    d = event.get("detail", {})
    parts = []
    if d.get("soc") is not None:
        parts.append(f"Battery {d['soc']:.0f}%")
    if d.get("limit") is not None:
        parts.append(f"limit {d['limit']:.0f}%")
    if d.get("pressure_kpa") is not None:
        parts.append(f"{d['pressure_kpa']:.0f} kPa")
    if d.get("voltage") is not None:
        parts.append(f"{d['voltage']:.1f} V")
    if d.get("distance_m") is not None:
        parts.append(f"moved about {d['distance_m'] / 1000:.1f} km" if d["distance_m"] >= 1000 else f"moved about {d['distance_m']} m")
    if d.get("down_for_s") is not None:
        parts.append(f"Down for about {max(1, round(d['down_for_s'] / 60))} min")
    if d.get("message"):
        parts.append(str(d["message"]))
    return ", ".join(parts) or event["title"]
