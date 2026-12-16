"""Automations that send commands without a person pressing a button.

Auto Sentry (modelled on MyZeekr's feature, written from its public description):
- Arms sentry when the car is parked, locked, and further than the safety
  margin outside every safe place.
- Disarms it again when the car is parked inside a safe place.
- Between a place's radius and radius + margin (the grey band) nothing
  changes, so a car parked near the boundary does not flip back and forth.
- A car seen parked inside a safe place stays "there" until it drives, so GPS
  drift in a garage does not arm it. If only untrusted positions put it there,
  Sentry is left as it is: neither armed nor disarmed.
- Arming needs proof of a real stop from the car's own reports: it was seen
  parked and unlocked and then locked, or two different reports at least 60
  seconds apart show it parked. The same report read twice counts once, and
  the reports must also cover the configured wait.
- If someone changes sentry by hand (in the car, the official app, or this
  app), the automation stands back for `override_hours`.
- It never arms below `min_soc` (sentry uses the cameras and drains the
  battery while parked).
- Every action goes through the normal command path: it is verified against
  the car's reported state and written to the audit log as
  "Automation: Auto Sentry". Failures back off and raise an alert instead of
  retrying forever.

The sentry command itself (RSM rsm=6) is not yet confirmed on an Australian
7X by any public project; until it has verified once on this car the UI
says so.
"""

from __future__ import annotations

import json
import logging
import math
import time
from typing import Any

from .events import haversine_m
from .security import SessionUser

log = logging.getLogger(__name__)

DEFAULT_AUTO_SENTRY: dict[str, Any] = {
    "enabled": False,
    "safe_kinds": ["home", "work", "favourite"],
    "margin_m": 50,
    "min_parked_min": 2,
    "override_hours": 24,
    "min_soc": 20,
    "disarm_in_safe_place": True,
}

AUTOMATION_USER = SessionUser(id=0, email="automation", name="Automation: Auto Sentry", role="admin",
                              can_view_location=True, csrf="", token_hash="")

FAIL_BACKOFF_S = (15 * 60, 60 * 60, 4 * 3600)
# A sleeping car can take a long time to report back the sentry change this
# automation just made, so the window for attributing a change to ourselves is
# generous. Shorter and the car's own delayed confirmation looks like a manual
# override and pauses the automation for `override_hours`.
SELF_CHANGE_WINDOW_S = 2 * 3600
# The car sent no new report for this long: asleep, or no mobile signal. A sleeping car still takes commands.
QUIET_S = 5 * 60
QUIET_MIN_PARKED_S = 2 * 60  # its reports must then show it parked for at least this long
MAX_REPORT_AGE_S = 6 * 3600
# Without a lock seen at this stop, two parked reports must be at least this far apart before arming.
MIN_PARKED_SPAN_S = 60
# GPS drift tolerated for a car that has not driven since it was seen inside a safe place.
SAFE_DRIFT_M = 500
CLOCK_SLACK_S = 10


def _finite(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _moving(driving: dict) -> bool:
    return driving["state"] == "driving" or abs(driving.get("speed") or 0) > 0


def _stationary(driving: dict) -> bool:
    return driving["state"] == "parked" and not _moving(driving)


class Automations:
    def __init__(self, service):
        from .precondition import Preconditioner

        self.svc = service
        self.db = service.db
        self.pre = Preconditioner(service)

    # -- config -----------------------------------------------------------------
    def config(self) -> dict:
        return {**DEFAULT_AUTO_SENTRY, **(self.db.get_setting("auto_sentry", {}) or {})}

    def _mem(self, vid: int) -> dict:
        return self.db.get_setting(f"auto_sentry_state:{vid}", None) or {
            "last_action": None, "last_action_at": 0, "manual_at": 0, "failures": 0, "retry_after": 0,
            "parked_since": None, "last_decision": "", "last_decision_at": 0}

    def _save(self, vid: int, mem: dict) -> None:
        self.db.set_setting(f"auto_sentry_state:{vid}", mem)

    # What the car's own reports say about where it stands. Kept apart from _mem, because status reads (which
    # write this) and evaluate() (which writes _mem) can run in different threads.
    def _track(self, vid: int) -> dict:
        return self.db.get_setting(f"auto_sentry_track:{vid}", None) or {}

    # -- zone logic ----------------------------------------------------------------
    def zone(self, lat: float | None, lon: float | None, cfg: dict) -> tuple[str, dict | None]:
        """Return ("inside" | "grey" | "outside" | "unknown", nearest safe place)."""
        if lat is None or lon is None:
            return "unknown", None
        kinds = set(cfg.get("safe_kinds") or [])
        places = [p for p in self.svc.places() if p["kind"] in kinds]
        margin = float(cfg.get("margin_m", 50))
        best = None
        best_excess = float("inf")
        for p in places:
            d = haversine_m(lat, lon, p["lat"], p["lon"])
            excess = d - p["radius_m"]
            if excess < best_excess:
                best, best_excess = p, excess
        if best is None:
            return "outside", None
        if best_excess <= 0:
            return "inside", best
        if best_excess <= margin:
            return "grey", best
        return "outside", best

    def observe(self, vid: int, st: dict) -> None:
        """Remember, across restarts, what a new status read shows. Called for every read.

        - fix: the last trusted GPS position with its odometer. Underground the position is untrusted; with the
          odometer unchanged the car is still within about a kilometre of the fix.
        - safe: the safe place the car was last seen parked inside. "uncertain" means only untrusted positions
          put it there: that blocks arming but never justifies disarming.
        - stop / seen: the parked reports at this stop, used as proof that it is a real stop.
        """
        track = self._track(vid)
        before = json.dumps(track, sort_keys=True)
        self._observe_stop(track, st, self._jumped(track, st))
        self._observe_position(track, st)
        if json.dumps(track, sort_keys=True) != before:
            self.db.set_setting(f"auto_sentry_track:{vid}", track)

    @staticmethod
    def _jumped(track: dict, st: dict) -> bool:
        """Trusted GPS moved further than drift explains: a short drive between two reads, which the
        whole-kilometre odometer may not show."""
        loc, fix = st["sections"]["location"], track.get("fix")
        return bool(fix and loc.get("trusted") is True and _finite(loc.get("lat")) and _finite(loc.get("lon"))
                    and st["sections"]["charging"].get("plugged") is not True
                    and haversine_m(loc["lat"], loc["lon"], fix["lat"], fix["lon"]) > SAFE_DRIFT_M)

    @staticmethod
    def _observe_stop(track: dict, st: dict, jumped: bool) -> None:
        s = st["sections"]
        reported, seen = st.get("reported_at"), track.get("seen")
        usable = _finite(reported) and reported <= (st.get("fetched_at") or time.time()) + CLOCK_SLACK_S
        if not _stationary(s["driving"]):
            track["stop"] = None
            if usable:
                track["seen"] = max(seen or 0, reported)
            return
        if not usable or (seen is not None and reported <= seen):
            return  # no time, a wrong clock, or a report already counted
        track["seen"] = reported
        odo = s["health"].get("odometer")
        stop = track.get("stop")
        if not stop or jumped or (odo is not None and stop["odo"] is not None and abs(odo - stop["odo"]) >= 0.5):
            stop = {"first": reported, "odo": odo, "unlocked": False, "lock_seen": False}
        if stop["odo"] is None:
            stop["odo"] = odo
        locked = s["security"].get("locked")
        if locked is False:
            stop["unlocked"], stop["lock_seen"] = True, False
        elif locked is True and stop["unlocked"]:
            stop["unlocked"], stop["lock_seen"] = False, True
        stop["last"] = reported
        track["stop"] = stop

    def _observe_position(self, track: dict, st: dict) -> None:
        cfg = self.config()
        if not cfg["enabled"]:
            track["fix"] = track["safe"] = None
            return
        s = st["sections"]
        loc, driving = s["location"], s["driving"]
        lat, lon, at = loc.get("lat"), loc.get("lon"), loc.get("reported_at")
        odo = s["health"].get("odometer")
        plugged = s["charging"].get("plugged") is True
        trusted = loc.get("trusted") is True
        safe = track.get("safe")
        if safe and (_moving(driving) or (odo is not None and not 0 <= odo - safe["odo"] < 0.5)):
            safe = None
        if safe and not plugged:
            safe["plugged"] = False
        valid = _finite(lat) and _finite(lon) and abs(lat) <= 90 and abs(lon) <= 180 and (lat != 0 or lon != 0)
        current = (valid and _finite(at) and _finite(st.get("reported_at"))
                   and abs(st["reported_at"] - at) <= CLOCK_SLACK_S)
        where, place = self.zone(lat, lon, cfg) if valid else ("unknown", None)
        if trusted and valid:
            track["fix"] = {"lat": lat, "lon": lon, "at": at, "odo": odo} if current and odo is not None else None
        elif valid and where != "outside":
            track["fix"] = None  # a position near a safe place contradicts the previous away fix

        if current and odo is not None and _stationary(driving) and where == "inside":
            confirmed = trusted or bool(safe and safe["place_id"] == place["id"] and not safe["uncertain"])
            safe = {"place_id": place["id"], "odo": odo, "uncertain": not confirmed, "plugged": False}
        if safe and current and trusted and not safe["plugged"]:
            # A short trip may not change the whole-kilometre odometer. A cable connected at the safe place
            # ever since rules a trip out, however far the GPS drifts.
            home = next((p for p in self.svc.places() if p["id"] == safe["place_id"]), None)
            if not home or haversine_m(lat, lon, home["lat"], home["lon"]) - home["radius_m"] > SAFE_DRIFT_M:
                safe = None
        if safe and plugged:
            safe["plugged"] = True
        track["safe"] = safe

    def _clearly_away(self, track: dict, st: dict, cfg: dict) -> bool:
        """The last trusted fix and the odometer prove the car is outside every safe place."""
        fix, odo = track.get("fix"), st["sections"]["health"].get("odometer")
        if not fix or odo is None or not 0 <= odo - fix["odo"] <= 1 or st["reported_at"] < fix["at"]:
            return False
        # Whole-kilometre odometer readings can hide almost a kilometre of travel. Checked against today's
        # places, including any added since the fix.
        uncertainty = (odo - fix["odo"]) * 1000 + 1100
        return self.zone(fix["lat"], fix["lon"], {**cfg, "margin_m": float(cfg["margin_m"]) + uncertainty})[0] == "outside"

    def remembered_place(self, vid: int, sections: dict) -> dict | None:
        cfg = self.config()
        return self._still_at(self._track(vid), sections, cfg) if cfg["enabled"] else None

    def _still_at(self, track: dict, s: dict, cfg: dict) -> dict | None:
        """The safe place the car was seen parked inside, if it has not driven since (GPS drift is ignored)."""
        safe, odo = track.get("safe"), s["health"].get("odometer")
        if not safe or s["driving"]["state"] != "parked" or (odo is not None and not 0 <= odo - safe["odo"] < 0.5):
            return None
        kinds = cfg.get("safe_kinds") or []
        return next((p for p in self.svc.places() if p["id"] == safe["place_id"] and p["kind"] in kinds), None)

    @staticmethod
    def _unsettled(track: dict, st: dict, cfg: dict, parked_since: float, now: float) -> str | None:
        """Why the car's own reports do not yet prove a real, settled stop, or None when they do."""
        stop = track.get("stop")
        if not stop or stop["last"] != st["reported_at"]:
            return "Waiting for a current vehicle report."
        span, wait = stop["last"] - stop["first"], float(cfg["min_parked_min"]) * 60
        # Nothing new can show that a quiet car drove on, for example into a tunnel after a red light.
        if now - st["reported_at"] > QUIET_S and span < max(wait, QUIET_MIN_PARKED_S):
            return "The car went quiet too soon after parking to be sure it has stopped."
        if not stop["lock_seen"] and span < MIN_PARKED_SPAN_S:
            return "Waiting for a lock transition or another parked report from the car."
        # The wait must be covered by the reports too, not only by this server's clock re-reading an old one.
        if min(now - parked_since, span) < wait:
            return "Waiting for the car to settle after parking."
        return None

    # -- hooks ---------------------------------------------------------------------------
    def on_state_change(self, vid: int, prev: dict, new: dict) -> None:
        """Spot sentry changes this automation did not make (manual override)."""
        a = prev["sections"]["modes"].get("sentry")
        b = new["sections"]["modes"].get("sentry")
        if a is None or b is None or a == b:
            return
        mem = self._mem(vid)
        # Ours only if Auto Sentry's own attempt could have caused it (a failed attempt did not change anything).
        ours = (mem.get("last_action") == ("on" if b else "off") and time.time() - (mem.get("last_action_at") or 0) < SELF_CHANGE_WINDOW_S
                and mem.get("last_result") != "failed")
        if not ours:
            mem["manual_at"] = time.time()
            mem["manual_odometer"] = new["sections"]["health"].get("odometer")  # a later drive ends the pause
            self._save(vid, mem)
            log.info("auto sentry: manual sentry change detected, standing back")

    def note_user_command(self, vid: int, command_id: str) -> None:
        if command_id in ("sentry_on", "sentry_off"):
            mem = self._mem(vid)
            mem["manual_at"] = time.time()
            st = self.svc._state.get(vid)
            mem["manual_odometer"] = st["sections"]["health"].get("odometer") if st else None
            self._save(vid, mem)

    # -- main decision -------------------------------------------------------------------
    def decide(self, vid: int, now: float | None = None) -> tuple[str | None, str]:
        """Return (action, reason). action is "on", "off" or None."""
        now = now or time.time()
        cfg = self.config()
        if not cfg["enabled"]:
            return None, "Auto Sentry is off."
        st = self.svc._state.get(vid)
        if not st:
            return None, "No vehicle state yet."
        if now - (st.get("fetched_at") or 0) > 20 * 60:
            return None, "Status is out of date; waiting for a fresh read before acting."
        s = st["sections"]
        mem = self._mem(vid)
        sentry = s["modes"].get("sentry")
        if not _stationary(s["driving"]):
            return None, "Car is not parked."
        # A manual change holds Auto Sentry back for this stop only: the car having driven since (odometer
        # moved, even if no "driving" report was seen between two status reads) ends the pause.
        odo, odo_then = s["health"].get("odometer"), mem.get("manual_odometer")
        drove_since = odo is not None and odo_then is not None and odo - odo_then >= 0.5
        if mem.get("manual_at") and not drove_since and now - mem["manual_at"] < float(cfg["override_hours"]) * 3600:
            return None, "Sentry was changed by hand recently; waiting before acting again."
        if now < (mem.get("retry_after") or 0):
            return None, "Last attempt was not confirmed; waiting before retrying."
        if self.svc.in_flight(vid):
            return None, "Another command is in progress."
        reported = st.get("reported_at")
        if not _finite(reported) or reported > now + CLOCK_SLACK_S:
            return None, "Waiting for a current vehicle report."
        if now - reported > MAX_REPORT_AGE_S:
            return None, "The last vehicle report is too old to act on."
        if not any(p["kind"] in (cfg.get("safe_kinds") or []) for p in self.svc.places()):
            return None, "No safe places are saved, so Auto Sentry is paused (it would arm everywhere)."
        loc, track = s["location"], self._track(vid)
        loc_at = loc.get("reported_at")
        where, place = self.zone(loc.get("lat"), loc.get("lon"), cfg)
        stayed = self._still_at(track, s, cfg)
        fallback = False
        if stayed:
            if track["safe"]["uncertain"] or odo is None:
                return None, f"Possibly at {stayed['name']}; keeping Sentry unchanged."
            where, place = "inside", stayed
        else:
            if loc.get("trusted") is True and where != "unknown" and (not _finite(loc_at) or loc_at > reported + CLOCK_SLACK_S):
                return None, "Waiting for a current GPS report."
            fallback = loc.get("trusted") is not True or where == "unknown" or reported - loc_at > 30
            if fallback:
                if where in ("inside", "grey") or not self._clearly_away(track, st, cfg):
                    return None, "No reliable position confirming the car is away. Waiting for GPS."
                where = "outside"
        if sentry is None:
            return None, "Sentry state not reported, so it can not be checked."
        if where == "outside":
            if sentry:
                return None, "Away from safe places; sentry already on."
            if s["security"]["locked"] is not True:
                return None, "Away from safe places but the car is not reported locked."
            unsettled = self._unsettled(track, st, cfg, mem.get("parked_since") or now, now)
            if unsettled:
                return None, unsettled
            soc = s["battery"]["soc"]
            if soc is None and float(cfg["min_soc"]) > 0:
                return None, "Battery level not reported, so the minimum can not be checked; waiting."
            if soc is not None and soc < float(cfg["min_soc"]):
                return None, f"Battery {soc:.0f}% is below the {cfg['min_soc']}% minimum for sentry."
            how = ("Parked and locked. The last trusted GPS and the odometer confirm the car is away." if fallback
                   else "Parked and locked away from safe places.")
            if now - reported > QUIET_S:
                how += " The car has gone quiet (asleep or no signal); sending anyway."
            return "on", how
        if where == "inside":
            if sentry and cfg["disarm_in_safe_place"]:
                return "off", f"Parked at {place['name'] if place else 'a safe place'}."
            return None, f"At {place['name'] if place else 'a safe place'}."
        return None, f"Near {place['name'] if place else 'a safe place'} (inside the margin); keeping the current state."

    def evaluate(self, vid: int, now: float | None = None) -> str | None:
        now = now or time.time()
        cfg = self.config()
        mem = self._mem(vid)
        st = self.svc._state.get(vid)
        if st:
            parked = st["sections"]["driving"]["state"] == "parked"
            odo = st["sections"]["health"].get("odometer")
            # A new stop: first parked report, or the odometer moved since (a drive between two status reads).
            moved = odo is not None and mem.get("parked_odometer") is not None and odo - mem["parked_odometer"] >= 0.5
            if parked and (not mem.get("parked_since") or moved):
                mem["parked_since"], mem["parked_odometer"] = now, odo
                if moved:
                    # Like after a seen drive: a failed attempt at the old stop does not delay this one, and a
                    # manual change holds Auto Sentry back for its own stop only (one made here is kept).
                    mem["retry_after"], mem["failures"] = 0, 0
                    m_odo = mem.get("manual_odometer")
                    if mem.get("manual_at") and (m_odo is None or odo - m_odo >= 0.5):
                        mem["manual_at"] = 0
            elif parked and mem.get("parked_odometer") is None:
                mem["parked_odometer"] = odo
            elif not parked:
                mem["parked_since"] = mem["parked_odometer"] = None
        if not cfg["enabled"]:
            self._save(vid, mem)
            return None
        self._save(vid, mem)  # the stop tracking above (new stop, pause ended) is what decide() reads
        action, reason = self.decide(vid, now)
        if action and st and (st["sections"]["modes"].get("fetched_at") or 0) < max(now - 120, (mem.get("parked_since") or 0) - 10):
            due = self.svc._due.setdefault(vid, {})
            if not due.get("fail:modes"):
                due["modes"] = 0
            action, reason = None, "Refreshing Sentry state before sending a command."
        mem = {**self._mem(vid), "parked_since": mem.get("parked_since")}
        if st and reason != mem.get("last_decision") and st["sections"]["driving"]["state"] == "parked":
            sections = st["sections"]
            loc = sections["location"]
            zone, place = self.zone(loc.get("lat"), loc.get("lon"), cfg)
            track = self._track(vid)
            stayed = self._still_at(track, sections, cfg)
            fix = track.get("fix") or {}
            def age(ts):
                return round(now - ts) if _finite(ts) else None
            self.svc.record_event(vid, {
                "kind": "auto_sentry_decision", "category": "security", "title": f"Auto Sentry: {reason}",
                "detail": {"zone": zone, "place": (place or {}).get("name"), "still_at": (stayed or {}).get("name"),
                           "uncertain_arrival": (track.get("safe") or {}).get("uncertain", False),
                           "gps_trusted": loc.get("trusted"), "odometer": sections["health"].get("odometer"),
                           "plugged": sections["charging"].get("plugged"), "locked": sections["security"].get("locked"),
                           "sentry": sections["modes"].get("sentry"), "drive_state": sections["driving"]["state"],
                           "report_age_s": age(st.get("reported_at")), "fetch_age_s": age(st.get("fetched_at")),
                           "fix_age_s": age(fix.get("at")), "fix_odometer": fix.get("odo"),
                           "parked_for_s": age(mem.get("parked_since"))}}, source="automation")
        mem["last_decision"], mem["last_decision_at"] = reason, now
        if action is None:
            self._save(vid, mem)
            return None
        mem["last_action"], mem["last_action_at"] = action, now
        mem["last_result"] = "pending"  # becomes "confirmed" or "failed" when the car answers
        self._save(vid, mem)
        cmd = None
        try:
            cmd = self.svc.submit_command(vid, AUTOMATION_USER, "sentry_on" if action == "on" else "sentry_off", {},
                                          confirm=True, automation=True)
        except Exception as exc:  # CommandRejected or adapter failure
            log.warning("auto sentry could not send: %s", exc)
            self._failed(vid, str(exc))
            return None
        self.svc.record_event(vid, {"kind": "auto_sentry", "category": "security",
                                    "title": f"Auto Sentry: {'arming' if action == 'on' else 'disarming'}",
                                    "detail": {"message": reason, "command_id": cmd.get("id") if cmd else None}},
                              source="automation")
        return action

    def on_command_finished(self, vid: int, command: dict) -> None:
        """Called by the service when an automation command ends."""
        self.pre.on_command_finished(vid, command)
        if command.get("command") in ("sentry_on", "sentry_off") and command.get("user_id") is not None:
            if command["status"] == "verified":
                # A change made by hand in ZZZKR: hold back at the stop where the car really is now (the check
                # re-read the status), so a drive the server had not seen yet can not undo it.
                mem = self._mem(vid)
                st = self.svc._state.get(vid)
                mem["manual_at"] = time.time()
                mem["manual_odometer"] = st["sections"]["health"].get("odometer") if st else None
                if st and st["sections"]["driving"]["state"] == "parked" and mem.get("parked_odometer") is not None \
                        and mem["manual_odometer"] is not None and mem["manual_odometer"] - mem["parked_odometer"] >= 0.5:
                    mem["parked_since"], mem["parked_odometer"] = time.time(), mem["manual_odometer"]  # a new stop:
                    mem["retry_after"], mem["failures"] = 0, 0  # the old stop's failed attempts do not carry over
                self._save(vid, mem)
            return
        if command.get("command") not in ("sentry_on", "sentry_off") or command.get("user_id") is not None:
            return
        if command["status"] == "verified":
            mem = self._mem(vid)
            mem["failures"], mem["retry_after"] = 0, 0
            mem["last_result"] = "confirmed"
            self._save(vid, mem)
            name = (self.svc.vehicle(vid) or {}).get("display_name", "")
            on = command["command"] == "sentry_on"
            self.svc.notifier.notify("auto_sentry", f"{name}: Sentry {'armed' if on else 'turned off'}",
                                     "Auto Sentry " + ("armed sentry: parked and locked away from your safe places."
                                                       if on else "turned sentry off at a safe place."),
                                     vid, f"auto_sentry:{command['command']}")
        elif command["status"] in ("not_verified", "rejected", "error"):
            self._failed(vid, command.get("message", ""))

    def _failed(self, vid: int, message: str) -> None:
        mem = self._mem(vid)
        mem["last_result"] = "failed"
        mem["failures"] = int(mem.get("failures") or 0) + 1
        mem["retry_after"] = time.time() + FAIL_BACKOFF_S[min(mem["failures"], len(FAIL_BACKOFF_S)) - 1]
        self._save(vid, mem)
        if mem["failures"] >= len(FAIL_BACKOFF_S):
            # Give up for this parking stop; it resets when the car next drives.
            mem["retry_after"] = time.time() + 7 * 86400
            self._save(vid, mem)
        self.svc.record_event(vid, {"kind": "auto_sentry_failed", "category": "security", "severity": "warning",
                                    "title": "Auto Sentry could not change sentry",
                                    "detail": {"message": message, "failures": mem["failures"]}}, source="automation")

    def reset_after_drive(self, vid: int) -> None:
        """The car has started driving, so the previous parking stop is over.

        A manual sentry override only applies to the stop where it happened:
        once the car drives away, the next place it parks deserves a fresh
        decision. Without this, touching sentry once pauses Auto Sentry for the
        full `override_hours` even after parking somewhere new.
        """
        mem = self._mem(vid)
        changed = False
        if mem.get("failures"):
            mem["failures"], mem["retry_after"] = 0, 0
            changed = True
        if mem.get("manual_at"):
            mem["manual_at"] = 0
            changed = True
        if changed:
            self._save(vid, mem)

    def status(self, vid: int) -> dict:
        cfg = self.config()
        mem = self._mem(vid)
        st = self.svc._state.get(vid)
        where = "unknown"
        place = None
        track = self._track(vid)
        stayed = self._still_at(track, st["sections"], cfg) if st and cfg["enabled"] else None
        if stayed:
            unsure = track["safe"]["uncertain"] or st["sections"]["health"].get("odometer") is None
            where, place = "unknown" if unsure else "inside", stayed["name"]
        elif st and st["sections"]["location"].get("trusted") is True:
            where, p = self.zone(st["sections"]["location"].get("lat"), st["sections"]["location"].get("lon"), cfg)
            place = p["name"] if p else None
        cap = self.db.one("SELECT verified_count, failed_count, last_status FROM capabilities WHERE vehicle_id = ? AND command = 'sentry_on'", (vid,))
        override_until = (mem.get("manual_at") or 0) + float(cfg["override_hours"]) * 3600
        return {
            "config": cfg,
            "zone": where,
            "nearest_safe_place": place,
            "sentry": st["sections"]["modes"].get("sentry") if st else None,
            "last_decision": mem.get("last_decision"),
            "last_decision_at": mem.get("last_decision_at"),
            "last_action": mem.get("last_action"),
            "last_action_at": mem.get("last_action_at"),
            "last_result": mem.get("last_result"),
            "override_until": override_until if override_until > time.time() else None,
            "retry_after": mem.get("retry_after") if (mem.get("retry_after") or 0) > time.time() else None,
            "failures": mem.get("failures", 0),
            "command_confirmed_on_this_car": bool(cap and cap["verified_count"]),
            "command_history": cap,
        }

    def clear_override(self, vid: int) -> None:
        mem = self._mem(vid)
        mem["manual_at"] = 0
        mem["retry_after"] = 0
        mem["failures"] = 0
        self._save(vid, mem)

