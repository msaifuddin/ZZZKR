"""Vehicle service: polling, state, history and remote commands.

Polling is adaptive and conservative: a parked car is polled every 10 minutes
by default, a charging or climate-active car every 2 minutes, a driving car
every minute. Slow-changing endpoints (charge limit, schedules, modes, trip
log) are polled far less often. Failures back off exponentially, and an
authentication failure pauses polling instead of hammering the account.

Commands go through three stages that the UI shows separately:
  1. request sent       (status: sending)
  2. cloud accepted it  (status: accepted / rejected / error)
  3. car state confirms (status: verified / not_verified)
A command only counts as verified when the car reports, after the request,
a state matching the expected outcome.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from datetime import datetime, timedelta
from typing import Any

from . import commands as cmdcat
from . import localtime
from .adapters.base import ENDPOINTS, AdapterAuthError, AdapterError, NotConfigured, VehicleAdapter
from .analytics import DEFAULT_TARIFFS, ChargeTracker, SampledTripTracker, apply_retention, ingest_cloud_trips
from .crypto import Crypto, SecretStore
from .db import Database
from .events import detect
from .localtime import tz
from .normalize import normalise, telemetry_row
from .notify import Notifier
from .security import RateLimiter, SessionUser

log = logging.getLogger(__name__)

DEFAULT_POLLING = {
    "parked_s": 600,
    "active_s": 120,     # climate on, or the first 20 min after parking
    "charging_s": 600,   # a home charge changes slowly; 10 min is enough
    "driving_s": 60,
    "slow_s": 21600,     # charge limit and schedules: only change when someone changes them
    "modes_s": 1800,
    "trips_s": 3600,
    "verify_interval_s": 6,
}
DEFAULT_PREFS = {
    "store_location_history": True,
    "telemetry_retention_days": 730,
    "location_retention_days": 365,
    "events_retention_days": 0,
    "move_threshold_m": 150,
    "geofence_hysteresis_m": 50,
}
# Freshness thresholds (seconds since the car reported the data).
FRESH_S = 15 * 60
AGING_S = 6 * 3600

TERMINAL = {"verified", "not_verified", "rejected", "error", "done"}


class CommandRejected(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


class VehicleService:
    def __init__(self, db: Database, store: SecretStore, crypto: Crypto, adapter: VehicleAdapter,
                 notifier: Notifier, sleep=time.sleep):
        self.db = db
        self.store = store
        self.crypto = crypto
        self.adapter = adapter
        self.notifier = notifier
        self.sleep = sleep
        self.charge = ChargeTracker(db)
        self.sampled = SampledTripTracker(db)
        self._lock = threading.RLock()
        self._vehicle_locks: dict[int, threading.Lock] = {}
        self._raw: dict[int, dict[str, dict]] = {}
        self._state: dict[int, dict] = {}
        self._due: dict[int, dict[str, float]] = {}
        self._cond_since: dict[int, dict[str, float]] = {}
        self._parked_at: dict[int, float] = {}
        self.automations = None  # set by the app factory
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: threading.Thread | None = None
        self.failures = 0
        self.backoff_until = 0.0
        self.auth_paused_until = 0.0
        self.last_poll_ok_at: float | None = None
        self.last_poll_error = ""
        self.cloud_down_since: float | None = None
        self.async_commands = True
        self.verify_timeout_override: float | None = None
        self._submit_lock = threading.Lock()
        self._discover_due = 0.0
        self.refresh_limiter = RateLimiter(2, 60)
        self.command_limiter = RateLimiter(12, 60)
        self._restore()
        # A delivery runs in this process: after a restart it is gone, so it no longer counts as "sending".
        self.db.execute("UPDATE notification_log SET status = 'interrupted' WHERE status = 'sending'")
        # A check runs in a thread of this process: after a restart it is gone, so close those commands.
        self.db.execute("UPDATE commands SET status = 'error', finished_at = ?, message = ? "
                        "WHERE status IN ('sending', 'accepted', 'verifying')",
                        (time.time(), "The server restarted before the result was known. Check the car before trying again."))

    # -- settings ---------------------------------------------------------------
    def polling(self) -> dict:
        return {**DEFAULT_POLLING, **(self.db.get_setting("polling", {}) or {})}

    def prefs(self) -> dict:
        return {**DEFAULT_PREFS, **(self.db.get_setting("prefs", {}) or {})}

    def tariffs(self) -> dict:
        return self.db.get_setting("tariffs", None) or DEFAULT_TARIFFS

    def set_timezone(self, name: str) -> str:
        """Save the time zone and use it from now on for schedules, quiet hours, tariffs and dates."""
        before = tz().key
        self.db.set_setting(localtime.SETTING, name)
        after = localtime.use(name)
        if after != before:
            now = time.time()
            for v in self.vehicles():
                self.automations.pre.start_again_from(v["id"], now)
            self.wake()
        return after

    def timezone_new(self) -> bool:
        """A new install (no zone saved, no car yet): the first browser can set the zone without asking."""
        return self.db.get_setting(localtime.SETTING, None) is None and not self.vehicles()

    def places(self) -> list[dict]:
        return self.db.query("SELECT * FROM places ORDER BY id")

    # -- vehicles ---------------------------------------------------------------
    def vehicles(self) -> list[dict]:
        return self.db.query("SELECT id, vin_last4, display_name, model, colour, battery_kwh, active FROM vehicles WHERE active = 1 ORDER BY id")

    def vehicle(self, vid: int) -> dict | None:
        return self.db.one("SELECT id, vin_last4, display_name, model, colour, battery_kwh, active, info FROM vehicles WHERE id = ? AND active = 1", (vid,))

    def vin(self, vid: int) -> str:
        row = self.db.one("SELECT vin_enc FROM vehicles WHERE id = ?", (vid,))
        if not row:
            raise KeyError(vid)
        return self.crypto.decrypt(row["vin_enc"])

    def sync_vehicles(self) -> list[dict]:
        infos = self.adapter.list_vehicles()
        for info in infos:
            h = self.crypto.lookup_hash(info.vin)
            existing = self.db.one("SELECT id FROM vehicles WHERE vin_hash = ?", (h,))
            meta = {"shared": info.shared, **info.extra}
            if existing:
                self.db.update("vehicles", "id", existing["id"], {"model": info.model, "colour": info.colour,
                                                                   "info": json.dumps(meta), "active": 1})
            else:
                self.db.insert("vehicles", {
                    "vin_hash": h, "vin_enc": self.crypto.encrypt(info.vin), "vin_last4": info.vin[-4:],
                    "display_name": info.name or "My 7X", "model": info.model, "colour": info.colour,
                    "battery_kwh": 100.0, "info": json.dumps(meta), "created_at": time.time(),
                })
        return self.vehicles()

    # -- state ------------------------------------------------------------------
    def _restore(self) -> None:
        for row in self.db.query("SELECT * FROM latest_state"):
            try:
                self._state[row["vehicle_id"]] = json.loads(row["state"])
                self._raw[row["vehicle_id"]] = raw = json.loads(row["raw"] or "{}")
                if raw:  # re-read the saved payloads with the current decoding rules
                    try:
                        self._state[row["vehicle_id"]] = normalise({k: v["data"] for k, v in raw.items()},
                                                                   {k: v["fetched_at"] for k, v in raw.items()})
                    except Exception:  # keep the saved state if old payloads can not be read
                        log.warning("could not re-read saved payloads for vehicle %s", row["vehicle_id"])
            except json.JSONDecodeError:
                continue

    def state(self, vid: int, include_location: bool = True) -> dict | None:
        st = self._state.get(vid)
        if st is None:
            return None
        st = json.loads(json.dumps(st))
        now = time.time()
        for name, sec in st["sections"].items():
            sec["freshness"] = freshness(sec, now, self.last_poll_ok_at)
        st["freshness"] = freshness({"reported_at": st.get("reported_at"), "fetched_at": st.get("fetched_at"),
                                     "available": st.get("fetched_at") is not None}, now, self.last_poll_ok_at)
        if not include_location:
            loc = st["sections"]["location"]
            loc["lat"] = loc["lon"] = loc["altitude"] = None
            loc["hidden"] = True
        st["server_time"] = now
        st["synthetic"] = self.adapter.synthetic
        return st

    def _vlock(self, vid: int) -> threading.Lock:
        with self._lock:
            return self._vehicle_locks.setdefault(vid, threading.Lock())

    def poll(self, vid: int, endpoints: list[str] | None = None, reason: str = "scheduled") -> dict:
        """Fetch the given endpoints and process the resulting state."""
        vin = self.vin(vid)
        endpoints = endpoints or ["status"]
        raw = self._raw.setdefault(vid, {})
        errors: dict[str, str] = {}
        got_any = False
        for ep in endpoints:
            try:
                data = self.adapter.fetch(vin, ep)
            except AdapterAuthError:
                if got_any:
                    self._process(vid, raw)  # keep what was read before the sign-in failed
                raise
            except AdapterError as exc:
                errors[ep] = str(exc)
                if ep == "status":
                    raise
                continue
            raw[ep] = {"data": data, "fetched_at": time.time()}
            got_any = True
        if got_any:
            self._process(vid, raw)
        return errors

    def _process(self, vid: int, raw: dict[str, dict]) -> dict:
        prefs = self.prefs()
        payloads = {k: v["data"] for k, v in raw.items()}
        fetched = {k: v["fetched_at"] for k, v in raw.items()}
        new = normalise(payloads, fetched)
        if self.automations is not None:
            try:
                self.automations.observe(vid, new)
            except Exception:
                log.exception("automation position hook failed")
        if new["sections"]["charging"]["state"] == "charging" and fetched.get("status"):
            # Time of the status read that says "charging" (not an older cached charging-details read).
            self.db.set_setting(f"charging_seen:{vid}", {"at": fetched["status"]})
        prev = self._state.get(vid)
        vehicle = self.vehicle(vid) or {}
        places = self.places()
        with self._lock:
            self._state[vid] = new
        self.db.execute(
            "INSERT INTO latest_state (vehicle_id, fetched_at, state, raw) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(vehicle_id) DO UPDATE SET fetched_at = excluded.fetched_at, state = excluded.state, raw = excluded.raw",
            (vid, new["fetched_at"] or time.time(), json.dumps(new), json.dumps(raw)),
        )
        self._record_telemetry(vid, prev, new, prefs)
        low_rule = self.notifier.rule("battery_low")
        ev_prefs = {**prefs, "battery_low_pct": (low_rule or {}).get("params", {}).get("threshold_pct", 20)}
        for ev in detect(prev, new, places, ev_prefs):
            self.record_event(vid, ev.as_dict(), notify_name=vehicle.get("display_name", ""))
        battery = float(vehicle.get("battery_kwh") or 100)
        keep_loc = bool(prefs.get("store_location_history", True))
        remembered = self.automations.remembered_place(vid, new["sections"]) if self.automations else None
        closed = self.charge.update(vid, new, battery, places, self.tariffs(), keep_location=keep_loc, remembered=remembered)
        if closed:
            log.info("charge session %s closed: %.1f kWh", closed["id"], closed.get("energy_kwh") or 0)
        self.sampled.update(vid, new, battery, places, keep_location=keep_loc)
        old = prev["sections"] if prev else None
        cur = new["sections"]
        before = old["health"].get("odometer") if old else None
        after = cur["health"].get("odometer")
        moved = before is not None and after is not None and after - before >= 0.5
        due = self._due.setdefault(vid, {})
        if old and old["security"].get("locked") is True and cur["security"].get("locked") is False:
            due["unlocked_at"] = time.time()
        if old and (old["driving"]["state"] == "driving" or moved) and cur["driving"]["state"] == "parked":
            if self.automations and self.automations.config()["enabled"] and not due.get("fail:modes"):
                due["modes"] = 0
            # Fetch the trip log soon after a drive ends.
            self._due.setdefault(vid, {})["trips"] = time.time() + 300
            self._parked_at[vid] = time.time()
        if prev and prev["sections"]["driving"]["state"] != "driving" and new["sections"]["driving"]["state"] == "driving":
            if self.automations is not None:
                self.automations.reset_after_drive(vid)
        if self.automations is not None and prev is not None:
            try:
                self.automations.on_state_change(vid, prev, new)
            except Exception:
                log.exception("automation state hook failed")
        return new

    def _record_telemetry(self, vid: int, prev: dict | None, new: dict, prefs: dict) -> None:
        if new.get("fetched_at") is None:
            return
        row = telemetry_row(new)
        if not prefs.get("store_location_history", True):
            row["lat"] = row["lon"] = None
        last = self.db.one("SELECT ts, reported_at FROM telemetry WHERE vehicle_id = ? ORDER BY ts DESC LIMIT 1", (vid,))
        if last and last["reported_at"] == row["reported_at"] and row["reported_at"] is not None and row["ts"] - last["ts"] < 1800:
            return  # the car has not reported anything new
        row["vehicle_id"] = vid
        self.db.insert("telemetry", row)

    def record_event(self, vid: int | None, ev: dict, source: str = "cloud", notify_name: str = "",
                     ts: float | None = None) -> int:
        eid = self.db.insert("events", {
            "vehicle_id": vid, "ts": ts or time.time(), "kind": ev["kind"], "category": ev["category"],
            "severity": ev.get("severity", "info"), "title": ev["title"],
            "detail": json.dumps(ev.get("detail", {})), "source": source,
        })
        try:
            self.notifier.on_event(vid, ev, notify_name)
        except Exception:  # notifications must never break polling
            log.exception("notification dispatch failed")
        return eid

    # -- poller -----------------------------------------------------------------
    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="poller", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=5)

    def wake(self) -> None:
        self._wake.set()

    def _loop(self) -> None:
        log.info("poller started (%s)", self.adapter.name)
        last_retention = last_health = 0.0
        while not self._stop.is_set():
            try:
                self.tick()
            except Exception:
                log.exception("poller tick crashed")
            try:
                if time.time() - last_health >= 60:
                    last_health = time.time()
                    self.check_telemetry(last_health)
                self.notifier.check_summary()
            except Exception:
                log.exception("notification check failed")
            if time.time() - last_retention > 86400:
                last_retention = time.time()
                self._retention()
            self._wake.wait(timeout=5)
            self._wake.clear()

    def _retention(self) -> None:
        p = self.prefs()
        try:
            res = apply_retention(self.db, int(p["telemetry_retention_days"]), int(p["location_retention_days"]),
                                  int(p["events_retention_days"]))
            if any(res.values()):
                log.info("retention applied: %s", res)
        except Exception:
            log.exception("retention failed")

    def interval_for(self, vid: int) -> int:
        p = self.polling()
        st = self._state.get(vid)
        if not st:
            return int(p["active_s"])
        s = st["sections"]
        if s["driving"]["state"] == "driving":
            return int(p["driving_s"])
        parked_at = self._parked_at.get(vid, 0)
        enabled = self.automations and self.automations.config()["enabled"]
        unlocked_at = self._due.get(vid, {}).get("unlocked_at", 0)
        if enabled and ((time.time() - parked_at < 180 and s["modes"].get("sentry") is not True)
                        or (time.time() - unlocked_at < 180 and s["security"].get("locked") is False)):
            return min(30, int(p["active_s"]))
        charging = s["charging"]["state"] == "charging"
        if s["climate"].get("ac_on") or (not charging and time.time() - parked_at < 1200):
            return int(p["active_s"])
        base = int(p["charging_s" if charging else "parked_s"])
        if not enabled:
            return base
        hour = datetime.now(tz()).hour
        overnight = (hour >= 22 or hour < 7) and not charging and s["modes"].get("sentry") is not True
        home = overnight and (self.automations.remembered_place(vid, s) or {}).get("kind") == "home"
        return min(base, 600 if home else 300)

    @staticmethod
    def _backoff(due: dict, key: str) -> float:
        n = due.get(f"fail:{key}", 0) + 1
        due[f"fail:{key}"] = n
        return min(900 * 2 ** (n - 1), 6 * 3600)

    @staticmethod
    def _recovered(due: dict, key: str, interval: int) -> float:
        due.pop(f"fail:{key}", None)
        return interval

    def tick(self, now: float | None = None) -> None:
        now = now or time.time()
        if now < self.backoff_until or now < self.auth_paused_until:
            return
        if not self.vehicles():
            # No car yet (or none shared with this account): look again at most every
            # 15 minutes, not on every 5-second loop.
            if now < self._discover_due:
                return
            self._discover_due = now + 900
            try:
                self.adapter.connect()
                self.sync_vehicles()
            except NotConfigured:
                return
            except AdapterAuthError as exc:
                self._on_auth_failure(str(exc))
                return
            except AdapterError as exc:
                self._on_failure(str(exc))
                return
        p = self.polling()
        for v in self.vehicles():
            vid = v["id"]
            due = self._due.setdefault(vid, {})
            eps: list[str] = []
            if now >= due.get("status", 0):
                eps.append("status")
                st = self._state.get(vid)
                # Charging details (power, voltage) only matter while it is actually charging.
                # Plugged in and waiting (e.g. for a scheduled start) is already visible from
                # the status call, so it is not re-fetched every poll.
                charging_now = st and st["sections"]["charging"]["state"] == "charging"
                if now >= due.get("charging", 0):  # a failure's back-off is honoured even while charging
                    eps.append("charging")
                    due["charging"] = now + (0 if charging_now else 1800)
            if now >= due.get("slow", 0):
                eps += ["limit", "charge_plan", "travel_plan"]
            if now >= due.get("modes", 0):
                eps.append("modes")
            if eps:
                status_due = "status" in eps
                with self._vlock(vid):
                    try:
                        errs = self.poll(vid, eps)
                        if status_due:
                            self._on_success()
                            if due.get("modes") == 0 and "modes" not in eps and not due.get("fail:modes"):
                                errs.update(self.poll(vid, ["modes"]))
                                eps.append("modes")
                            due["status"] = now + self.interval_for(vid)
                        # Each optional endpoint gets its own next time. A failure backs
                        # off (15 min, 30 min, 1 h ... up to 6 h) instead of staying due,
                        # which would re-request it on every 5-second loop.
                        if "limit" in eps:
                            failed = any(e in errs for e in ("limit", "charge_plan", "travel_plan"))
                            due["slow"] = now + (self._backoff(due, "slow") if failed else self._recovered(due, "slow", int(p["slow_s"])))
                        if "modes" in eps:
                            due["modes"] = now + (self._backoff(due, "modes") if "modes" in errs else self._recovered(due, "modes", int(p["modes_s"])))
                        if "charging" in eps and "charging" in errs:
                            due["charging"] = now + self._backoff(due, "charging")
                        elif "charging" in eps:
                            due.pop("fail:charging", None)
                        new_st = self._state.get(vid)
                        backing_off = due.get("fail:charging") and now < due.get("charging", 0)
                        if ("charging" not in eps and not backing_off and new_st
                                and new_st["sections"]["charging"]["state"] == "charging"):
                            # A charge just started: read its power now, not at the next 30-minute slot.
                            cerr = self.poll(vid, ["charging"])
                            due["charging"] = now + (self._backoff(due, "charging") if cerr else 0)
                    except AdapterAuthError as exc:
                        self._on_auth_failure(str(exc))
                        return
                    except (AdapterError, KeyError) as exc:
                        self._on_failure(str(exc))
                        return
            if now >= due.get("trips", 0):
                due["trips"] = now + int(p["trips_s"])
                # Once Zeekr has refused the journey log for this account (079001),
                # stop asking. It is asked again only after the cloud account is
                # saved or tested, or when someone taps "Check again" on Trips.
                if (self.db.get_setting(f"trips_status:{vid}", None) or {}).get("code") != "079001":
                    self.sync_trips(vid)
            self.evaluate_conditions(vid, now)

    def _on_success(self) -> None:
        now = time.time()
        if self.cloud_down_since is not None:
            self.record_event(None, {"kind": "cloud_restored", "category": "system", "title": "Cloud connection restored",
                                     "detail": {"down_for_s": round(now - self.cloud_down_since)}})
        self.cloud_down_since = None
        self.failures = 0
        self.backoff_until = 0
        self.last_poll_ok_at = now
        self.last_poll_error = ""

    def _on_failure(self, msg: str) -> None:
        self.failures += 1
        self.last_poll_error = msg
        delay = min(1800, 30 * (2 ** min(self.failures - 1, 6)))
        self.backoff_until = time.time() + delay
        log.warning("poll failed (%d in a row), retry in %ds: %s", self.failures, delay, msg)
        if self.cloud_down_since is None and self.failures >= 3:
            self.cloud_down_since = time.time()
            self.record_event(None, {"kind": "cloud_error", "category": "system", "severity": "warning",
                                     "title": "Cloud connection failing", "detail": {"message": msg}})

    def _on_auth_failure(self, msg: str) -> None:
        self.last_poll_error = msg
        self.auth_paused_until = time.time() + 1800
        log.warning("cloud sign-in failed; polling paused for 30 minutes")
        self.record_event(None, {"kind": "cloud_auth_failed", "category": "system", "severity": "critical",
                                 "title": "Cloud sign-in failed", "detail": {"message": msg}})

    def resume_after_credentials(self) -> None:
        self.auth_paused_until = 0
        self.backoff_until = 0
        self.failures = 0
        # A different or re-saved account may have journey-log access: allow one new try.
        self.db.execute("DELETE FROM settings WHERE key LIKE 'trips_status:%'")
        reset = getattr(self.adapter, "reset", None)
        if reset:
            reset()
        self.wake()

    def request_refresh(self, vid: int, user_key: str) -> bool:
        ok, _ = self.refresh_limiter.check(f"{user_key}:{vid}")
        if not ok:
            return False
        due = self._due.setdefault(vid, {})
        # Everything the owner may have just changed in the official app (rate limited to 2 a minute).
        for k in ("status", "charging", "modes", "slow"):
            due[k] = 0
        self.wake()
        return True

    def sync_trips(self, vid: int, days: int = 30) -> dict:
        key = f"trips_status:{vid}"
        prev = self.db.get_setting(key, None) or {}
        try:
            data = self.adapter.journey_log(self.vin(vid), days=days, page_size=100)
        except AdapterAuthError as exc:
            self._on_auth_failure(str(exc))
            return {"ok": False, "message": str(exc), "code": exc.code}
        except AdapterError as exc:
            if prev.get("code") == "079001" and exc.code != "079001":
                # A temporary error must not replace the known denial (that would
                # restart automatic trip-log requests).
                self.db.set_setting(key, {**prev, "last_check_at": time.time(), "last_check_error": str(exc)})
            else:
                self.db.set_setting(key, {"ok": False, "message": str(exc), "code": exc.code, "at": time.time(),
                                          "last_check_at": time.time(), "ever_ok": bool(prev.get("ok") or prev.get("ever_ok"))})
            return {"ok": False, "message": str(exc), "code": exc.code}
        rows = data.get("data") or data.get("list") or []
        prefs = self.prefs()
        days = int(prefs.get("location_retention_days") or 0)
        added = ingest_cloud_trips(self.db, vid, rows, self.places(), keep_location=bool(prefs.get("store_location_history", True)),
                                   location_cutoff=time.time() - days * 86400 if days > 0 else 0)
        self.db.set_setting(f"trips_status:{vid}", {"ok": True, "added": added, "at": time.time()})
        return {"ok": True, "added": added}

    def trip_track(self, vid: int, trip_id: int) -> list[list[float]]:
        trip = self.db.one("SELECT * FROM trips WHERE id = ? AND vehicle_id = ?", (trip_id, vid))
        if not trip:
            raise KeyError(trip_id)
        if trip["track"]:
            return json.loads(trip["track"])
        if trip["source"] != "cloud":
            pts = [[trip["start_lat"], trip["start_lon"]], [trip["end_lat"], trip["end_lon"]]]
            return [p for p in pts if None not in p]
        raw = self.adapter.trackpoints(self.vin(vid), trip["report_time"] or 0, trip["external_id"])
        pts = []
        for p in raw:
            lat, lon = p.get("latitude"), p.get("longitude")
            try:
                pts.append([round(float(lat), 6), round(float(lon), 6)])
            except (TypeError, ValueError):
                continue
        prefs = self.prefs()
        days = int(prefs.get("location_retention_days") or 0)
        expired = days > 0 and (trip["started_at"] or 0) < time.time() - days * 86400
        # Shown, but not stored again once exact locations for that date have been removed by retention.
        if pts and prefs.get("store_location_history", True) and not expired:
            self.db.update("trips", "id", trip_id, {"track": json.dumps(pts)})
        return pts

    # -- condition rules ----------------------------------------------------------
    def evaluate_conditions(self, vid: int, now: float | None = None) -> None:
        now = now or time.time()
        st = self._state.get(vid)
        if not st:
            return
        if self.automations is not None:
            try:
                self.automations.evaluate(vid, now)
            except Exception:
                log.exception("automation evaluation failed")
            try:
                self.automations.pre.evaluate(vid, now)
            except Exception:
                log.exception("pre-conditioning evaluation failed")
        s = st["sections"]
        since = self._cond_since.setdefault(vid, {})
        name = (self.vehicle(vid) or {}).get("display_name", "")

        def hold(key: str, active: bool) -> float | None:
            if not active:
                since.pop(key, None)
                return None
            since.setdefault(key, now)
            return now - since[key]

        parked = s["driving"]["state"] == "parked"
        rule = self.notifier.rule("left_unlocked")
        held = hold("left_unlocked", parked and s["security"]["locked"] is False)
        if rule and held is not None and held >= float(rule["params"].get("minutes", 10)) * 60:
            self.notifier.notify("left_unlocked", f"{name}: Car left unlocked",
                                 f"Unlocked for {held / 60:.0f} minutes while parked.", vid, "left_unlocked")
        rule = self.notifier.rule("window_open_parked")
        held = hold("window_open", parked and s["windows"]["any_open"] is True)
        if rule and held is not None and held >= float(rule["params"].get("minutes", 10)) * 60:
            self.notifier.notify("window_open_parked", f"{name}: Window open",
                                 "A window has been open for a while with the car parked.", vid, "window_open")
        # Scheduled charge that has not started.
        rule = self.notifier.rule("schedule_not_started")
        plan = s["schedules"]["charge_plan"]
        soc, limit = s["battery"]["soc"], s["charging"]["limit"]
        if (rule and plan.get("active") and plan.get("start") and plan.get("end") and s["charging"]["plugged"] is True
                and s["charging"]["state"] in ("plugged", "complete", "charging") and soc is not None and limit is not None):
            lt = datetime.fromtimestamp(now, tz())
            sh, sm = (int(x) for x in str(plan["start"]).split(":")[:2])  # "HH:MM" or "HH:MM:SS"
            eh, em = (int(x) for x in str(plan["end"]).split(":")[:2])
            grace = int(rule["params"].get("grace_min", 20))
            # The window opened at today's start time if that moment has passed, else at yesterday's
            # (by the clock, not the wall-clock minute, so a repeated hour when clocks go back is handled).
            start_day = lt.date()
            window_start = datetime(start_day.year, start_day.month, start_day.day, sh, sm, tzinfo=tz()).timestamp()
            if window_start > now:
                start_day -= timedelta(days=1)
                window_start = datetime(start_day.year, start_day.month, start_day.day, sh, sm, tzinfo=tz()).timestamp()
            # The window ends at its own wall-clock end time (the next day if it crosses midnight), so a clock
            # change inside the window does not move the end; inside is then judged by real time.
            end_day = start_day + timedelta(days=1) if eh * 60 + em <= sh * 60 + sm else start_day
            window_end = datetime(end_day.year, end_day.month, end_day.day, eh, em, tzinfo=tz()).timestamp()
            inside = window_start + grace * 60 <= now < window_end
            # Charging seen in this window (even if it has paused since) is not "did not start":
            # a start detected in the window, or a charge session that overlaps it.
            seen = (self.db.get_setting(f"charging_seen:{vid}", None) or {}).get("at") or 0
            started = (seen >= window_start
                       or self.db.one("SELECT 1 FROM events WHERE vehicle_id = ? AND kind = 'charging_started' AND ts >= ? LIMIT 1",
                                      (vid, window_start))
                       or self.db.one("SELECT 1 FROM charge_sessions WHERE vehicle_id = ? AND started_at <= ? "
                                      "AND (ended_at IS NULL OR ended_at >= ?) LIMIT 1", (vid, now, window_start)))
            # One alert per window (its date and times), even across midnight or a clock change.
            wkey = f"sched:{start_day.isoformat()}:{sh:02d}{sm:02d}-{eh:02d}{em:02d}"
            # Once delivered (or being delivered) for this window, never again, whatever the cooldown.
            # ("sending" counts while a delivery could still be running; the date-only key is the format used
            # before this version and only counts for the same window times, which its text names.)
            already = self.db.one("SELECT 1 FROM notification_log WHERE vehicle_id = ? AND rule_kind = 'schedule_not_started' "
                                  "AND (dedupe_key = ? OR (dedupe_key = ? AND body LIKE ?)) "
                                  "AND (status = 'sent' OR (status = 'sending' AND ts > ?)) LIMIT 1",
                                  (vid, wkey, f"sched:{start_day.isoformat()}", f"%schedule {plan['start']}-{plan['end']},%", now - 600))
            if inside and not started and not already and s["charging"]["state"] != "charging" and soc < limit - 1:
                self.notifier.notify("schedule_not_started", f"{name}: Scheduled charge has not started",
                                     f"Plugged in, schedule {plan['start']}-{plan['end']}, battery {soc:.0f}%.",
                                     vid, wkey)

    def check_telemetry(self, now: float) -> None:
        """Inspect the last vehicle reports even during a polling backoff."""
        rule = self.notifier.rule("telemetry_unavailable")
        if not rule or not rule["enabled"]:
            return
        for vehicle in self.vehicles():
            vid = vehicle["id"]
            st = self._state.get(vid) or {}
            last = st.get("reported_at") or st.get("fetched_at")
            if not last:
                continue
            name = vehicle.get("display_name") or "Car"
            key = f"telemetry_outage:{vid}"
            alerted = self.db.get_setting(key, False)
            if now - last > float(rule["params"].get("hours", 6)) * 3600:
                if alerted:
                    continue
                if self.db.one("SELECT id FROM notification_log WHERE vehicle_id = ? AND rule_kind = 'telemetry_unavailable' "
                               "AND dedupe_key = 'telemetry' AND ts > ? AND status = 'sent' LIMIT 1", (vid, last)):
                    self.db.set_setting(key, True)
                    continue
                self.notifier.notify("telemetry_unavailable", f"{name}: No fresh data from the car",
                                     f"Last report {fmt_age(now - last)} ago. The car may be asleep or offline.", vid, "telemetry")
            elif alerted:
                self.db.set_setting(key, False)
                self.notifier.notify("telemetry_unavailable", f"{name}: Vehicle reports resumed",
                                     "A fresh vehicle report has arrived.", vid, "telemetry_recovered")

    # -- commands -------------------------------------------------------------------
    def available_commands(self, vid: int) -> list[dict]:
        caps = {r["command"]: r for r in self.db.query("SELECT * FROM capabilities WHERE vehicle_id = ?", (vid,))}
        out = []
        for spec in cmdcat.CATALOG.values():
            item = spec.public()
            item["enabled"] = spec.build is not None
            cap = caps.get(spec.id)
            item["history"] = {"verified_count": cap["verified_count"], "failed_count": cap["failed_count"],
                               "last_status": cap["last_status"], "last_at": cap["last_at"]} if cap else None
            out.append(item)
        return out

    def in_flight(self, vid: int) -> dict | None:
        return self.db.one("SELECT * FROM commands WHERE vehicle_id = ? AND status IN ('sending', 'accepted', 'verifying') "
                           "AND requested_at > ? ORDER BY id DESC LIMIT 1", (vid, time.time() - 300))

    def submit_command(self, vid: int, user: SessionUser, command_id: str, params: dict, confirm: bool,
                       run_async: bool = True, automation: bool = False) -> dict:
        spec = cmdcat.get(command_id)
        if spec is None:
            raise CommandRejected("Unknown command.", 404)
        if not user.has_role(spec.min_role):
            raise CommandRejected("Your account is not allowed to send remote commands.", 403)
        if spec.build is None:
            raise CommandRejected(spec.note or "This command is not available for this vehicle.", 409)
        if spec.sensitive and not confirm:
            raise CommandRejected("This command needs confirmation.", 428)
        ok, wait = self.command_limiter.check(f"user:{user.id}")
        if not ok:
            raise CommandRejected(f"Too many commands. Try again in {int(wait) + 1} s.", 429)
        params = dict(params or {})
        try:
            payload = spec.build(params)
        except cmdcat.CommandError as exc:
            raise CommandRejected(str(exc), 400) from exc
        safe_params = {k: v for k, v in params.items() if k in spec.params}
        # Check and reserve in one step, so two phones (or a phone and an automation)
        # can not both send a command to the car at the same time.
        with self._submit_lock:
            if self.in_flight(vid):
                raise CommandRejected("Another command is still in progress for this car.", 409)
            cid = self.db.insert("commands", {
                "vehicle_id": vid, "user_id": user.id if user.id > 0 else None, "user_label": user.name or user.email, "command": spec.id,
                "params": json.dumps(safe_params), "status": "sending", "requested_at": time.time(),
            })
        if self.automations is not None and not automation:
            self.automations.note_user_command(vid, spec.id)
        if run_async and self.async_commands:
            threading.Thread(target=self._run_command, args=(cid, vid, spec, payload, params), daemon=True,
                             name=f"cmd-{cid}").start()
        else:
            self._run_command(cid, vid, spec, payload, params)
        return self.command(cid)

    def command(self, cid: int) -> dict:
        row = self.db.one("SELECT * FROM commands WHERE id = ?", (cid,))
        if row:
            row["params"] = json.loads(row["params"] or "{}")
            spec = cmdcat.get(row["command"])
            row["label"] = spec.label if spec else row["command"]
            row["verifiable"] = bool(spec and spec.verify)
        return row

    def _set(self, cid: int, **values) -> None:
        self.db.update("commands", "id", cid, values)

    def _run_command(self, cid: int, vid: int, spec: cmdcat.CommandSpec, payload: dict, params: dict) -> None:
        vin = self.vin(vid)
        requested_at = self.db.scalar("SELECT requested_at FROM commands WHERE id = ?", (cid,))
        before = self._state.get(vid)
        pre_match = spec.verify(before, params) if (spec.verify and before) else None
        try:
            if spec.kind == "charge_plan":
                res = self.adapter.set_charge_plan(vin, payload["command"], payload["start_time"], payload["end_time"])
            elif spec.kind == "travel_plan":
                res = self.adapter.set_travel_plan(vin, payload["command"], payload["scheduled_time"], payload["ac"],
                                                   payload["steering_heat"])
            else:
                res = self.adapter.send_remote(vin, spec.service_id, spec.command, payload)
        except AdapterAuthError as exc:
            self._on_auth_failure(str(exc))
            self._finish(cid, vid, spec, "error", str(exc))
            return
        except AdapterError as exc:
            self._finish(cid, vid, spec, "error", str(exc))
            return
        except Exception as exc:  # pragma: no cover - defensive
            log.exception("command %s crashed", spec.id)
            self._finish(cid, vid, spec, "error", type(exc).__name__)
            return
        if not res.accepted:
            self._finish(cid, vid, spec, "rejected", res.message or "The cloud rejected the command.", res.code)
            return
        self._set(cid, status="accepted", accepted_at=time.time())
        if spec.verify is None:
            self._finish(cid, vid, spec, "done", spec.verify_note or "Accepted by the cloud. No state to confirm.")
            self._schedule_followup(vid)
            return
        self._set(cid, status="verifying")
        # Read only what this command's check needs.
        if spec.kind == "charge_plan":
            eps = ["charge_plan"]
        elif spec.kind == "travel_plan":
            eps = ["travel_plan"]
        elif spec.id == "charge_limit":
            eps = ["limit"]
        elif spec.id.startswith("charge_lid"):
            eps = ["status"]  # the charge-port lid comes from the status data
        elif spec.service_id == "RCS" or spec.id.startswith("charge"):
            eps = ["status", "charging"]
        elif spec.service_id == "RSM":
            eps = ["modes", "status"]  # sentry from the modes data; status so the stop (odometer) is current
        else:
            eps = ["status"]
        base = float(self.polling()["verify_interval_s"])
        deadline = time.time() + (self.verify_timeout_override or spec.verify_timeout)
        last_result = None
        reported_since = False
        attempt = 0
        while time.time() < deadline:
            # 6 s for the first few reads, then slower (12 s, 18 s, capped at 20 s).
            self.sleep(min(base * (1 + attempt // 3), 20) if base else 0)
            attempt += 1
            if time.time() >= deadline:
                break
            try:
                with self._vlock(vid):
                    if time.time() >= deadline:
                        break
                    errs = self.poll(vid, eps, reason="verify")
            except AdapterAuthError as exc:
                self._on_auth_failure(str(exc))
                self._finish(cid, vid, spec, "not_verified", "Accepted, but the cloud sign-in failed while checking the car.")
                return
            except AdapterError:
                continue
            if any(e in errs for e in eps):
                continue  # never judge against cached data from before the command
            st = self._state.get(vid)
            if not st:
                continue
            result = spec.verify(st, params)
            last_result = result
            reported = st.get("reported_at") or 0
            reported_since = bool(reported and reported >= requested_at - 2)
            # Evidence that the match is new: either the car reported after the
            # request, or the value changed from non-matching to matching.
            fresh = bool(reported and reported >= requested_at - 2) or pre_match is False
            # Schedule endpoints carry no car timestamp; a matching read after the request is enough.
            if spec.kind in ("charge_plan", "travel_plan") or spec.id == "charge_limit" or spec.service_id == "RSM":
                # These endpoints carry no car timestamp; a matching read after the request is enough.
                fresh = True
            if result is True and fresh:
                self._finish(cid, vid, spec, "verified", "The car reports the expected state.")
                return
        if spec.unused_note and last_result is False and reported_since:
            self._finish(cid, vid, spec, "done", spec.unused_note)
            return
        if spec.stale_note and not reported_since:
            self._finish(cid, vid, spec, "not_verified", spec.stale_note)
            return
        if last_result is None:
            msg = "Accepted, but the car has not reported a state that confirms it."
        else:
            msg = "Accepted, but the car still reports the previous state."
        self._finish(cid, vid, spec, "not_verified", msg)

    def _schedule_followup(self, vid: int) -> None:
        self._due.setdefault(vid, {})["status"] = time.time() + 20

    def _finish(self, cid: int, vid: int, spec: cmdcat.CommandSpec, status: str, message: str, code: str = "") -> None:
        now = time.time()
        values: dict[str, Any] = {"status": status, "message": message[:300], "finished_at": now}
        if status == "verified":
            values["verified_at"] = now
        self._set(cid, **values)
        good = status in ("verified", "done")
        self.db.execute(
            "INSERT INTO capabilities (vehicle_id, command, last_status, last_at, verified_count, failed_count) VALUES (?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(vehicle_id, command) DO UPDATE SET last_status = excluded.last_status, last_at = excluded.last_at, "
            "verified_count = verified_count + excluded.verified_count, failed_count = failed_count + excluded.failed_count",
            (vid, spec.id, status, now, 1 if status == "verified" else 0, 0 if good else 1),
        )
        row = self.command(cid)
        who = row.get("user_label", "") if row else ""
        if self.automations is not None and row:
            try:
                self.automations.on_command_finished(vid, row)
            except Exception:
                log.exception("automation completion hook failed")
        if good:
            self.record_event(vid, {"kind": "command_ok", "category": "command", "title": f"{spec.label}: {'confirmed' if status == 'verified' else 'sent'}",
                                    "detail": {"command": spec.id, "status": status, "by": who, "command_id": cid}}, source="app")
        else:
            sev = "warning" if status == "not_verified" else "critical" if spec.sensitive else "warning"
            title = {"rejected": "rejected", "error": "failed", "not_verified": "not confirmed"}.get(status, status)
            self.record_event(vid, {"kind": "command_failed", "category": "command", "severity": sev,
                                    "title": f"{spec.label}: {title}",
                                    "detail": {"command": spec.id, "status": status, "by": who, "message": message,
                                               "code": code, "command_id": cid}},
                              source="app", notify_name=(self.vehicle(vid) or {}).get("display_name", ""))

    # -- diagnostics ------------------------------------------------------------------
    def connection(self) -> dict:
        info = self.adapter.connection_info()
        now = time.time()
        info.update({
            "last_poll_ok_at": self.last_poll_ok_at,
            "last_poll_error": self.last_poll_error,
            "consecutive_failures": self.failures,
            "backoff_until": self.backoff_until if self.backoff_until > now else None,
            "auth_paused_until": self.auth_paused_until if self.auth_paused_until > now else None,
            "poller_running": bool(self._thread and self._thread.is_alive()),
            "synthetic": self.adapter.synthetic,
        })
        return info


def freshness(sec: dict, now: float, last_ok: float | None) -> dict:
    if not sec.get("available"):
        return {"level": "unavailable", "age_s": None}
    reported = sec.get("reported_at")
    fetched = sec.get("fetched_at")
    ref = reported or fetched
    if ref is None:
        return {"level": "unavailable", "age_s": None}
    age = max(0.0, now - ref)
    if age <= FRESH_S:
        level = "fresh"
    elif age <= AGING_S:
        level = "aging"
    else:
        level = "stale"
    # If this server has not been able to reach the cloud for a while, the data
    # can not be called fresh no matter what the car last said.
    if fetched and now - fetched > 3 * 3600 and level == "fresh":
        level = "aging"
    return {"level": level, "age_s": round(age), "source": "car" if reported else "server"}


def fmt_age(seconds: float) -> str:
    if seconds < 90:
        return f"{int(seconds)} s"
    if seconds < 5400:
        return f"{int(seconds / 60)} min"
    if seconds < 172800:
        return f"{seconds / 3600:.0f} h"
    return f"{seconds / 86400:.0f} days"


__all__ = ["VehicleService", "CommandRejected", "freshness", "ENDPOINTS"]
