"""Automations that send commands without a person pressing a button.

Auto Sentry (modelled on MyZeekr's feature, written from its public description):
- Arms sentry when the car is parked, locked, and further than the safety
  margin outside every safe place.
- Disarms it again when the car is parked inside a safe place.
- Between a place's radius and radius + margin (the grey band) nothing
  changes, so a car parked near the boundary does not flip back and forth.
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

import logging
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
        if s["driving"]["state"] != "parked":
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
        loc = s["location"]
        if loc.get("trusted") is False:
            return None, "Position is flagged as low accuracy."
        if not any(p["kind"] in (cfg.get("safe_kinds") or []) for p in self.svc.places()):
            return None, "No safe places are saved, so Auto Sentry is paused (it would arm everywhere)."
        where, place = self.zone(loc.get("lat"), loc.get("lon"), cfg)
        if where == "unknown":
            return None, "Position not reported."
        if sentry is None:
            return None, "Sentry state not reported, so it can not be checked."
        if where == "outside":
            if sentry:
                return None, "Away from safe places; sentry already on."
            if s["security"]["locked"] is not True:
                return None, "Away from safe places but the car is not reported locked."
            parked_since = mem.get("parked_since") or now
            if now - parked_since < float(cfg["min_parked_min"]) * 60:
                return None, "Waiting for the car to settle after parking."
            soc = s["battery"]["soc"]
            if soc is None and float(cfg["min_soc"]) > 0:
                return None, "Battery level not reported, so the minimum can not be checked; waiting."
            if soc is not None and soc < float(cfg["min_soc"]):
                return None, f"Battery {soc:.0f}% is below the {cfg['min_soc']}% minimum for sentry."
            return "on", "Parked and locked away from safe places."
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
        mem = {**self._mem(vid), "parked_since": mem.get("parked_since")}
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
        if st and st["sections"]["location"].get("trusted") is not False:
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

