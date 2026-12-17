"""Weekly cabin pre-conditioning, run by this server.

Each schedule has weekdays, a "ready at" time, a target temperature and how
many minutes before that to start. At the start time the server sends the
normal climate command (verified like any other command), optionally
followed by steering-wheel heat.

Why server-side: zeekr_ev_api can send a repeating schedule list to the car's
own departure timer, but the format of that list is not public, so this does
not rely on it. The trade-off: the server and the Zeekr cloud must be
reachable at the start time. A run that could not start is logged as missed.

Safety rules:
- Never starts while the car is driving, or below the schedule's minimum battery.
- Never starts late: if the start window (10 minutes) has passed, the run is
  recorded as missed instead of heating or cooling a cabin nobody is waiting for.
- Never runs twice for the same day; "skip next" skips exactly one run.
- Times follow the time zone chosen in Settings, including daylight saving changes.
"""

from __future__ import annotations

import logging
import secrets
import threading
import time
from datetime import datetime, timedelta
from typing import Any

from .localtime import tz
from .security import SessionUser

log = logging.getLogger(__name__)
WINDOW_S = 10 * 60
DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]

PRECONDITION_USER = SessionUser(id=0, email="automation", name="Automation: Air conditioning prestart", role="admin",
                                can_view_location=True, csrf="", token_hash="")

DEFAULT_SCHEDULE: dict[str, Any] = {
    "name": "Weekday mornings",
    "enabled": True,
    "days": ["mon", "tue", "wed", "thu", "fri"],
    "ready_at": "07:30",
    "temp": 22,
    "lead_min": 10,
    "duration_min": 15,
    "steering_heat": False,
    "min_soc": 20,
    "skip_next": False,
}


class ScheduleError(ValueError):
    pass


def validate(raw: dict) -> dict:
    s = {**DEFAULT_SCHEDULE, **{k: v for k, v in raw.items() if k in DEFAULT_SCHEDULE or k == "id"}}
    s["name"] = str(s["name"]).strip()[:40] or "Schedule"
    days = [d for d in DAYS if d in (s.get("days") or [])]
    if not days:
        raise ScheduleError("Pick at least one day.")
    s["days"] = days
    try:
        h, m = (int(x) for x in str(s["ready_at"]).split(":"))
        assert 0 <= h <= 23 and 0 <= m <= 59
    except (ValueError, AssertionError) as exc:
        raise ScheduleError("Ready time must be HH:MM.") from exc
    s["ready_at"] = f"{h:02d}:{m:02d}"
    for key, lo, hi in (("temp", 16, 30), ("lead_min", 0, 30), ("duration_min", 5, 15), ("min_soc", 0, 80)):
        try:
            v = int(round(float(s[key])))
        except (TypeError, ValueError) as exc:
            raise ScheduleError(f"{key} must be a number.") from exc
        if not lo <= v <= hi:
            raise ScheduleError(f"{key} must be between {lo} and {hi}.")
        s[key] = v
    s["enabled"] = bool(s["enabled"])
    s["steering_heat"] = bool(s["steering_heat"])
    s["skip_next"] = bool(s["skip_next"])
    s["id"] = str(s.get("id") or secrets.token_hex(4))
    return s


def start_time(sched: dict, day: datetime) -> float:
    """Epoch seconds the climate should start on a given local date."""
    h, m = (int(x) for x in sched["ready_at"].split(":"))
    ready = datetime(day.year, day.month, day.day, h, m, tzinfo=tz())
    return ready.timestamp() - sched["lead_min"] * 60  # elapsed minutes, so a clock change in between is handled


def next_runs(sched: dict, now: float, count: int = 1) -> list[float]:
    """Upcoming start times (epoch seconds), in order."""
    out = []
    base = datetime.fromtimestamp(now, tz())
    for i in range(-1, 15):
        d = base + timedelta(days=i)
        if DAYS[d.weekday()] not in sched["days"]:
            continue
        t = start_time(sched, d)
        if t + WINDOW_S > now and t >= float(sched.get("active_from", 0)):  # the scheduler skips starts before a save
            out.append(t)
        if len(out) >= count:
            break
    return out


SETTLEMENT_FIELDS = ("settled", "confirmed", "pending", "status", "message")


def _with_settlement(mine: dict, stored: dict) -> dict:
    """The caller's copy of a run with the stored settlement applied (other fields, e.g. wheel_sent, are kept)."""
    out = {**mine, **{k: stored[k] for k in SETTLEMENT_FIELDS if k in stored}}
    out["wheel_sent"] = bool(mine.get("wheel_sent") or stored.get("wheel_sent"))
    return out


class Preconditioner:
    def __init__(self, service):
        self.svc = service
        self.db = service.db
        self._runs_lock = threading.RLock()  # the evaluator and the command-finished hook both write runs

    # -- storage -----------------------------------------------------------------------
    def schedules(self, vid: int) -> list[dict]:
        return self.db.get_setting(f"precondition:{vid}", []) or []

    def save_schedules(self, vid: int, items: list[dict]) -> list[dict]:
        old = {s["id"]: s for s in self.schedules(vid)}
        clean = []
        now = time.time()
        for raw in items[:8]:
            s = validate(raw)
            prev = old.get(s["id"])
            timing = ("days", "ready_at", "lead_min", "enabled")
            if prev is None or any(prev.get(k) != s.get(k) for k in timing):
                # Runs only count from now on: a new or re-timed schedule never reports earlier runs as missed.
                s["active_from"] = now
            else:
                s["active_from"] = prev.get("active_from", now)
            clean.append(s)
        self.db.set_setting(f"precondition:{vid}", clean)
        return clean

    def start_again_from(self, vid: int, now: float) -> None:
        """The time zone changed, so every start moved: starts before now were not missed, they never applied."""
        items = self.schedules(vid)
        if items:
            self.db.set_setting(f"precondition:{vid}", [{**s, "active_from": now} for s in items])

    def _runs(self, vid: int) -> dict:
        return self.db.get_setting(f"precondition_runs:{vid}", {}) or {}

    def _save_runs(self, vid: int, runs: dict) -> None:
        with self._runs_lock:
            # Never overwrite a settled run with an older unsettled copy held by another caller.
            for k, v in self._runs(vid).items():
                mine = runs.get(k)
                if v.get("settled") and mine is not None and not mine.get("settled"):
                    runs[k] = _with_settlement(mine, v)
                elif v.get("settled") and mine is None:
                    runs[k] = v
            self._write_runs(vid, runs)

    def _write_runs(self, vid: int, runs: dict) -> None:
        # Keep the last 60 run records.
        if len(runs) > 60:
            for k in sorted(runs, key=lambda k: runs[k].get("at", 0))[:-60]:
                runs.pop(k)
        self.db.set_setting(f"precondition_runs:{vid}", runs)

    # -- engine --------------------------------------------------------------------------
    def evaluate(self, vid: int, now: float | None = None) -> list[str]:
        now = now or time.time()
        actions = []
        runs = self._runs(vid)
        changed = False
        self._reconcile_all(vid, runs, now)
        for sched in self.schedules(vid):
            if not sched.get("enabled"):
                continue
            today = datetime.fromtimestamp(now, tz())
            # Ready dates around today: a start can fall on the evening before its ready date.
            for d in (today + timedelta(days=1), today, today - timedelta(days=1)):
                if DAYS[d.weekday()] not in sched["days"]:
                    continue
                start = start_time(sched, d)
                if start < float(sched.get("active_from", 0)):
                    continue
                key = f"{sched['id']}:{d.date().isoformat()}"
                run = runs.get(key)
                # Ask for a fresh status shortly before the start so the checks use current data.
                if 60 < start - now <= 180:
                    # One fresh read a minute before the start (not every loop in that minute).
                    due = self.svc._due.setdefault(vid, {})
                    due["status"] = min(due.get("status", start - 60), start - 60)
                if now < start or run and run.get("status") in ("started", "skipped", "missed", "done", "failed"):
                    if run and run.get("pending") and not run.get("settled"):
                        self._reconcile(vid, runs, key, sched, run, now)
                        run = runs[key]
                    if run and run.get("status") == "started" and sched.get("steering_heat") and not run.get("wheel_sent"):
                        if self._send_wheel(vid, runs, run, now, start):
                            changed = True
                    continue
                if now > start + WINDOW_S:
                    runs[key] = {"status": "missed", "at": now, "message": "The start time passed while the server or cloud was unavailable."}
                    self._event(vid, sched, "precondition_missed", "Air conditioning prestart missed", runs[key]["message"], "warning")
                    changed = True
                    continue
                if sched.get("skip_next"):
                    sched["skip_next"] = False
                    self.save_schedules(vid, [sched if s["id"] == sched["id"] else s for s in self.schedules(vid)])
                    runs[key] = {"status": "skipped", "at": now, "message": "Skipped once, as requested."}
                    self._event(vid, sched, "precondition_skipped", "Air conditioning prestart skipped", "Skipped once, as requested.")
                    changed = True
                    continue
                reason = self._blocker(vid, sched)
                if reason == "wait":
                    continue  # retry on the next tick inside the window
                if reason:
                    runs[key] = {"status": "skipped", "at": now, "message": reason}
                    self._event(vid, sched, "precondition_skipped", "Air conditioning prestart skipped", reason)
                    changed = True
                    continue
                # Recorded before sending, so a restart during the send can never send it twice.
                runs[key] = {"status": "started", "at": now, "command_id": None, "wheel_sent": False, "pending": True}
                self._save_runs(vid, runs)
                try:
                    cmd = self.svc.submit_command(vid, PRECONDITION_USER, "climate",
                                                  {"on": True, "temp": sched["temp"], "duration": sched["duration_min"]},
                                                  confirm=True, automation=True)
                except Exception as exc:
                    runs[key] = {"status": "failed", "at": now, "message": str(exc)}
                    self._event(vid, sched, "precondition_failed", "Air conditioning prestart could not start", str(exc), "warning")
                    changed = True
                    continue
                if cmd.get("status") in ("rejected", "error"):
                    runs[key] = {"status": "failed", "at": now, "command_id": cmd.get("id"), "message": cmd.get("message", "")}
                    self._event(vid, sched, "precondition_failed", "Air conditioning prestart could not start",
                                cmd.get("message") or "The cloud did not accept the command.", "warning")
                    changed = True
                    continue
                # "Started" is only announced once the car confirms (on_command_finished).
                runs[key] = {"status": "started", "at": now, "command_id": cmd.get("id"), "wheel_sent": False, "pending": True}
                self._save_runs(vid, runs)  # so on_command_finished can find the run by its command id
                # The check may have finished in between (before the id was stored): settle it now.
                row = self.svc.command(cmd["id"]) if cmd.get("id") else None
                if row and row["status"] in ("verified", "not_verified", "rejected", "error"):
                    cmd = row
                self.svc.record_event(vid, {"kind": "precondition_sent", "category": "climate", "title": "Air conditioning prestart sent",
                                            "detail": {"message": f"{sched['name']}: {sched['temp']}°C, ready at {sched['ready_at']}.",
                                                       "schedule": sched["name"]}}, source="automation")
                if cmd.get("status") in ("verified", "not_verified", "rejected", "error"):  # the check already finished
                    self._settle(vid, runs, key, sched, cmd)
                actions.append(sched["id"])
                changed = True
        if changed:
            self._save_runs(vid, runs)
        return actions

    def _blocker(self, vid: int, sched: dict) -> str | None:
        st = self.svc._state.get(vid)
        if not st:
            return "No vehicle status available."
        if time.time() - (st.get("fetched_at") or 0) > 20 * 60:
            return "wait"  # status is out of date; retry once a fresh read arrives (within the window)
        s = st["sections"]
        if s["driving"]["state"] == "driving":
            return "The car is being driven."
        if s["driving"]["state"] != "parked":
            return "The car is not reported as parked."
        soc = s["battery"]["soc"]
        if soc is None:
            return "The battery level is not reported."
        if soc is not None and soc < sched["min_soc"]:
            return f"Battery {soc:.0f}% is below the {sched['min_soc']}% minimum."
        if s["climate"].get("ac_on") is True:
            return "Air conditioning was already running."
        if self.svc.in_flight(vid):
            return "wait"
        return None

    def _send_wheel(self, vid: int, runs: dict, run: dict, now: float, start: float) -> bool:
        if now > start + WINDOW_S + 5 * 60:
            run["wheel_sent"] = True
            return True
        # Steering heat only follows an air conditioning start the car confirmed.
        climate = self.db.one("SELECT status FROM commands WHERE id = ?", (run.get("command_id"),)) if run.get("command_id") else None
        if not climate or climate["status"] in ("error", "rejected", "not_verified"):
            run["wheel_sent"] = True
            return True
        if climate["status"] not in ("verified", "done"):
            return False
        if self.svc.in_flight(vid):
            return False
        run["wheel_sent"] = True
        self._save_runs(vid, runs)  # recorded before sending: never sent twice, even after a restart
        try:
            self.svc.submit_command(vid, PRECONDITION_USER, "steering_heat_on", {}, confirm=True, automation=True)
        except Exception as exc:
            log.warning("pre-conditioning: steering heat not sent: %s", exc)
        run["wheel_sent"] = True
        return True

    def _event(self, vid: int, sched: dict, kind: str, title: str, message: str, severity: str = "info") -> None:
        self.svc.record_event(vid, {"kind": kind, "category": "climate", "severity": severity, "title": title,
                                    "detail": {"message": message, "schedule": sched["name"]}}, source="automation")
        rule = {"precondition_started": "precondition_started", "precondition_skipped": "precondition_problem",
                "precondition_missed": "precondition_problem", "precondition_failed": "precondition_problem"}.get(kind)
        if rule:
            name = (self.svc.vehicle(vid) or {}).get("display_name", "")
            self.svc.notifier.notify(rule, f"{name}: {title}", f"{sched['name']}: {message}", vid, f"{kind}:{sched['id']}")

    def on_command_finished(self, vid: int, command: dict) -> None:
        """Announce a prestart as started only when the car confirms the air conditioning."""
        if command.get("command") != "climate" or command.get("user_id") is not None:
            return
        runs = self._runs(vid)
        key = next((k for k, r in runs.items() if r.get("command_id") == command.get("id")), None)
        if key is None:
            return  # not recorded yet: evaluate() settles it straight after the send
        sched = next((s for s in self.schedules(vid) if key.startswith(s["id"] + ":")), {"name": "Prestart", "id": key.split(":")[0]})
        self._settle(vid, runs, key, sched, command)

    def _reconcile_all(self, vid: int, runs: dict, now: float) -> None:
        """Every run still waiting (any date, even if its schedule changed since). Database only, so it also
        runs while the cloud is unreachable (status() calls it too)."""
        for key, run in list(runs.items()):
            if run.get("pending") and not run.get("settled"):
                sched = next((s for s in self.schedules(vid) if key.startswith(s["id"] + ":")), {"id": key.split(":")[0], "name": "Prestart"})
                self._reconcile(vid, runs, key, sched, run, now)

    def _reconcile(self, vid: int, runs: dict, key: str, sched: dict, run: dict, now: float) -> None:
        """A run still waiting: pick up a result the hook missed, or close it if the send never completed (e.g. a restart)."""
        row = self.svc.command(run["command_id"]) if run.get("command_id") else None
        if row and row["status"] in ("verified", "not_verified", "rejected", "error"):
            self._settle(vid, runs, key, sched, row)
        elif row is None and now - run.get("at", now) > 300:
            self._settle(vid, runs, key, sched, {"status": "error",
                                                 "message": "The server restarted while sending; the result is unknown."})

    def _settle(self, vid: int, runs: dict, key: str, sched: dict, command: dict) -> None:
        """Record the car's answer for a prestart once, on the stored copy (so two callers can not both announce it)."""
        if command["status"] not in ("verified", "not_verified", "rejected", "error"):
            return
        with self._runs_lock:
            stored = self._runs(vid)
            cur = stored.get(key) or runs.get(key) or {}
            if cur.get("settled"):
                runs[key] = cur
                return  # already announced
            ok = command["status"] == "verified"
            cur = {**cur, "settled": True, "confirmed": ok, "pending": False}
            if not ok:
                cur.update(status="failed", message=command.get("message", ""))
            stored[key] = runs[key] = cur
            self._save_runs(vid, stored)
        if ok:
            self._event(vid, sched, "precondition_started", "Air conditioning prestart running",
                        f"The car confirms the air conditioning is on, ready at {sched.get('ready_at', '')}.")
        else:
            self._event(vid, sched, "precondition_failed", "Air conditioning prestart not confirmed",
                        command.get("message") or "The car did not report the air conditioning on.", "warning")

    # -- status ---------------------------------------------------------------------------
    def status(self, vid: int, now: float | None = None) -> dict:
        now = now or time.time()
        runs = self._runs(vid)
        self._reconcile_all(vid, runs, now)
        items = []
        for s in self.schedules(vid):
            # A run that already happened (or was skipped) today is not shown as "next".
            nxt = [t for t in (next_runs(s, now, 2) if s["enabled"] else [])
                   if f"{s['id']}:{datetime.fromtimestamp(t + s['lead_min'] * 60, tz()).date().isoformat()}" not in runs][:1]
            last = max(((k, v) for k, v in runs.items() if k.startswith(s["id"] + ":")), key=lambda kv: kv[1].get("at", 0), default=None)
            items.append({**s, "next_start": nxt[0] if nxt else None,
                          "next_ready": (nxt[0] + s["lead_min"] * 60) if nxt else None,
                          "last_run": last[1] if last else None})
        return {"schedules": items}
