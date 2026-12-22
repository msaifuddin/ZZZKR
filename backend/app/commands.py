"""Catalogue of remote commands.

Each command declares:
- how it maps onto the Zeekr cloud call (serviceId / command / parameters),
- who may run it and whether it needs explicit confirmation,
- how to verify it against later vehicle state, if it can be verified at all,
- the support level ("reported": known to work on the AU 7X; only these are kept).

Commands that can not work on this car or on a shared (non-owner) account, or
whose result can not be confirmed, are not in the catalogue at all.

Service IDs, parameter keys and payload shapes are adapted from zeekr-dash
(server.py, BSD-2-Clause) and zeekr_homeassistant (MIT). See THIRD_PARTY_NOTICES.md.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable


class CommandError(ValueError):
    """Invalid parameters for a command."""


def _sp(*pairs: tuple[str, str]) -> dict[str, Any]:
    return {"serviceParameters": [{"key": k, "value": v} for k, v in pairs]}


def _sec(state: dict) -> dict:
    return state.get("sections", {})


Verify = Callable[[dict, dict], "bool | None"]


@dataclass(frozen=True)
class CommandSpec:
    id: str
    label: str
    group: str
    support: str  # "reported": confirmed working on the AU 7X
    kind: str = "remote"  # remote | charge_plan | travel_plan
    service_id: str = ""
    command: str = "start"
    build: Callable[[dict], dict] | None = None
    params: dict[str, dict] = field(default_factory=dict)
    sensitive: bool = False
    min_role: str = "operator"
    verify: Verify | None = None
    verify_note: str = ""
    note: str = ""
    verify_timeout: int = 90
    # For a latch that locks itself again: the result when the car reported afterwards and nobody opened it.
    unused_note: str = ""
    stale_note: str = ""

    def public(self) -> dict:
        return {
            "id": self.id,
            "label": self.label,
            "group": self.group,
            "support": self.support,
            "sensitive": self.sensitive,
            "min_role": self.min_role,
            "params": self.params,
            "verifiable": self.verify is not None,
            "verify_note": self.verify_note,
            "note": self.note,
        }


def _clamp_int(params: dict, key: str, lo: int, hi: int, default: int | None = None, step: int = 1) -> int:
    raw = params.get(key, default)
    if raw is None:
        raise CommandError(f"{key} is required")
    try:
        v = int(round(float(raw)))
    except (TypeError, ValueError) as exc:
        raise CommandError(f"{key} must be a number") from exc
    if v < lo or v > hi:
        raise CommandError(f"{key} must be between {lo} and {hi}")
    if step > 1:
        v = int(round(v / step) * step)
    return v


def _hhmm(params: dict, key: str) -> str:
    raw = str(params.get(key, "")).strip()
    parts = raw.split(":")
    if len(parts) != 2 or not all(p.isdigit() for p in parts):
        raise CommandError(f"{key} must be HH:MM")
    h, m = int(parts[0]), int(parts[1])
    if not (0 <= h <= 23 and 0 <= m <= 59):
        raise CommandError(f"{key} must be a valid time")
    return f"{h:02d}:{m:02d}"


# -- verification predicates ---------------------------------------------

def _locked(want: bool) -> Verify:
    def f(state: dict, _p: dict) -> bool | None:
        v = _sec(state).get("security", {}).get("locked")
        return None if v is None else v == want
    return f


def _climate(state: dict, p: dict) -> bool | None:
    v = _sec(state).get("climate", {}).get("ac_on")
    return None if v is None else v == bool(p.get("on"))


def _steer(want: bool) -> Verify:
    def f(state: dict, _p: dict) -> bool | None:
        v = _sec(state).get("climate", {}).get("steering_heat")
        return None if v is None else v == want
    return f


def _windows(want_open: bool) -> Verify:
    def f(state: dict, _p: dict) -> bool | None:
        v = _sec(state).get("windows", {}).get("any_open")
        return None if v is None else v == want_open
    return f


def _sunshade(want_open: bool) -> Verify:
    def f(state: dict, _p: dict) -> bool | None:
        v = _sec(state).get("windows", {}).get("sunshade", {}).get("open")
        return None if v is None else v == want_open
    return f


def _charging(want: bool) -> Verify:
    def f(state: dict, _p: dict) -> bool | None:
        st = _sec(state).get("charging", {}).get("state")
        if st in (None, "unknown"):
            return None
        return (st == "charging") == want
    return f


def _limit(state: dict, p: dict) -> bool | None:
    v = _sec(state).get("charging", {}).get("limit")
    return None if v is None else int(v) == int(p["limit"])


def _boot_open(state: dict, _p: dict) -> bool | None:
    # Only a boot the car reports as *open* counts. A merely-unlocked boot
    # (locked == False) is not proof the command opened anything, and gave
    # false "done" confirmations when the boot was already unlocked.
    v = _sec(state).get("security", {}).get("boot", {}).get("open")
    return None if v is None else v is True


def _frunk_open(state: dict, _p: dict) -> bool | None:
    v = _sec(state).get("security", {}).get("frunk", {}).get("open")
    return None if v is None else v is True


def _lid(want: str) -> Verify:
    def f(state: dict, _p: dict) -> bool | None:
        v = _sec(state).get("charging", {}).get("lid")
        return None if v is None else v == want
    return f


def _sentry(want: bool) -> Verify:
    def f(state: dict, _p: dict) -> bool | None:
        v = _sec(state).get("modes", {}).get("sentry")
        return None if v is None else v == want
    return f



def _plan_matches(state: dict, p: dict) -> bool | None:
    """The schedule is on/off as requested and, when on, has the requested hours."""
    plan = _sec(state).get("schedules", {}).get("charge_plan", {})
    active = plan.get("active")
    if active is None:
        return None
    want = bool(p.get("enabled", True))
    if active != want:
        return False
    if not want:
        return True
    start, end = plan.get("start"), plan.get("end")
    if not start or not end:
        return None
    norm = lambda t: ":".join(f"{int(x):02d}" for x in str(t).split(":")[:2])
    try:
        return norm(start) == _hhmm(p, "start") and norm(end) == _hhmm(p, "end")
    except (ValueError, CommandError):
        return None


def _travel_matches(state: dict, p: dict) -> bool | None:
    """Departure is on/off as requested and, when on, has the requested time and settings."""
    plan = _sec(state).get("schedules", {}).get("travel_plan", {})
    active = plan.get("active")
    if active is None:
        return None
    want = bool(p.get("enabled", True))
    if active != want:
        return False
    if not want:
        return True
    at = plan.get("scheduled_at")
    if at is None:
        return None
    try:
        if abs(float(at) - int(p.get("depart_at_ms")) / 1000) > 60:
            return False
    except (TypeError, ValueError):
        return None
    for key, default in (("ac", True), ("steering_heat", False)):
        reported = plan.get(key)
        if reported is None:
            return None  # can not confirm a setting the car did not report
        if bool(reported) != bool(p.get(key, default)):
            return False
    return True



# -- builders --------------------------------------------------------------

def _build_climate(p: dict) -> dict:
    if p.get("on"):
        temp = _clamp_int(p, "temp", 16, 30, default=22)
        dur = _clamp_int(p, "duration", 1, 15, default=15)
        return _sp(("AC", "true"), ("AC.temp", str(temp)), ("AC.duration", str(dur)))
    return _sp(("AC", "false"))


def _build_limit(p: dict) -> dict:
    limit = _clamp_int(p, "limit", 50, 100, step=5)
    p["limit"] = limit
    return _sp(("soc", str(limit * 10)), ("rcs.setting", "1"), ("altCurrent", "1"))


def _build_charge_plan(p: dict) -> dict:
    if p.get("enabled", True):
        return {"command": "start", "start_time": _hhmm(p, "start"), "end_time": _hhmm(p, "end")}
    return {"command": "stop", "start_time": str(p.get("start", "")), "end_time": str(p.get("end", ""))}


def _build_travel_plan(p: dict) -> dict:
    if not p.get("enabled", True):
        return {"command": "stop", "scheduled_time": "", "ac": True, "steering_heat": False}
    try:
        ts = int(p.get("depart_at_ms"))
    except (TypeError, ValueError) as exc:
        raise CommandError("depart_at_ms is required") from exc
    return {
        "command": "start",
        "scheduled_time": str(ts),
        "ac": bool(p.get("ac", True)),
        "steering_heat": bool(p.get("steering_heat", False)),
    }


def _static(*pairs: tuple[str, str]) -> Callable[[dict], dict]:
    payload = _sp(*pairs)
    return lambda _p: payload


NO_VERIFY = "The cloud does not report a state for this action, so only the request result is shown."

CATALOG: dict[str, CommandSpec] = {}


def _add(spec: CommandSpec) -> None:
    CATALOG[spec.id] = spec


# Security
_add(CommandSpec("lock", "Lock", "security", "reported", service_id="RDL", command="start",
                 build=_static(("door", "all")), verify=_locked(True)))
_add(CommandSpec("unlock", "Unlock", "security", "reported", service_id="RDU", command="stop",
                 build=_static(("door", "all")), verify=_locked(False), sensitive=True,
                 note="Unlocks all doors. Requires confirmation and is recorded in the audit log."))
_add(CommandSpec("flash", "Flash lights", "security", "reported", service_id="RHL",
                 build=_static(("rhl", "light-flash")), verify_note=NO_VERIFY))
_add(CommandSpec("honk", "Horn and lights", "security", "reported", service_id="RHL",
                 build=_static(("rhl", "horn-light-flash")), verify_note=NO_VERIFY))
_add(CommandSpec("sentry_on", "Sentry on", "security", "reported", service_id="RSM",
                 build=_static(("rsm", "6")), verify=_sentry(True)))
_add(CommandSpec("sentry_off", "Sentry off", "security", "reported", service_id="RSM", command="stop",
                 build=_static(("rsm", "6")), verify=_sentry(False)))

# Openings
_add(CommandSpec("boot_open", "Release boot latch", "openings", "reported", service_id="RDU",
                 build=_static(("target", "trunk")), verify=_boot_open, sensitive=True,
                 note="Unlocks the boot only. Press the button on the boot to open it. It locks again after about 45 seconds if left untouched. Close it by hand.",
                 unused_note="Release sent. The boot was not opened, so it should have locked again.",
                 stale_note="Release sent, but the car has not reported since, so it is not known whether the boot was opened."))
_add(CommandSpec("frunk_open", "Release frunk", "openings", "reported", service_id="RDU",
                 build=_static(("target", "hood")), verify=_frunk_open, sensitive=True,
                 note="Unlocks the frunk latch only; lift by hand, and close it firmly by hand. Confirmed when the car reports the frunk open."))
_add(CommandSpec("charge_lid_open", "Open charge port", "openings", "reported", service_id="RDO",
                 build=_static(("target", "front-charge-lid")), verify=_lid("open"),
                 note="Reported to work intermittently. The result is checked against the car's reported lid state."))
_add(CommandSpec("charge_lid_close", "Close charge port", "openings", "reported", service_id="RDC", command="stop",
                 build=_static(("target", "front-charge-lid")), verify=_lid("closed")))

# Windows
_add(CommandSpec("windows_open", "Open windows", "windows", "reported", service_id="RWS",
                 build=_static(("target", "window")), verify=_windows(True), sensitive=True))
_add(CommandSpec("windows_close", "Close windows", "windows", "reported", service_id="RWS", command="stop",
                 build=_static(("target", "window")), verify=_windows(False)))
_add(CommandSpec("sunshade_open", "Open sunshade", "windows", "reported", service_id="RWS",
                 build=_static(("target", "sunshade")), verify=_sunshade(True)))
_add(CommandSpec("sunshade_close", "Close sunshade", "windows", "reported", service_id="RWS", command="stop",
                 build=_static(("target", "sunshade")), verify=_sunshade(False)))

# Climate
_add(CommandSpec("climate", "Air Conditioner", "climate", "reported", service_id="ZAF", build=_build_climate,
                 params={"on": {"type": "bool"}, "temp": {"type": "int", "min": 16, "max": 30, "default": 22},
                         "duration": {"type": "int", "min": 1, "max": 15, "default": 15, "unit": "min"}},
                 verify=_climate))
_add(CommandSpec("steering_heat_on", "Steering wheel heat on", "climate", "reported", service_id="ZAF",
                 build=_static(("SW", "true"), ("SW.level", "3"), ("SW.duration", "15")), verify=_steer(True)))
_add(CommandSpec("steering_heat_off", "Steering wheel heat off", "climate", "reported", service_id="ZAF",
                 build=_static(("SW", "false")), verify=_steer(False)))
# Charging
_add(CommandSpec("charge_start", "Start charging", "charging", "reported", service_id="RCS",
                 build=_static(("rcs.restart", "1")), verify=_charging(True)))
_add(CommandSpec("charge_stop", "Stop charging", "charging", "reported", service_id="RCS", command="stop",
                 build=_static(("rcs.terminate", "1")), verify=_charging(False)))
_add(CommandSpec("charge_limit", "Charge limit", "charging", "reported", service_id="RCS", build=_build_limit,
                 params={"limit": {"type": "int", "min": 50, "max": 100, "step": 5, "unit": "%"}}, verify=_limit))
_add(CommandSpec("charge_schedule", "Charging schedule", "charging", "reported", kind="charge_plan",
                 build=_build_charge_plan,
                 params={"enabled": {"type": "bool"}, "start": {"type": "time"}, "end": {"type": "time"}},
                 verify=_plan_matches))
_add(CommandSpec("depart_at", "Departure air conditioning", "climate", "reported", kind="travel_plan",
                 build=_build_travel_plan,
                 params={"enabled": {"type": "bool"}, "depart_at_ms": {"type": "datetime"},
                         "ac": {"type": "bool", "default": True}, "steering_heat": {"type": "bool", "default": False}},
                 verify=_travel_matches))

def get(command_id: str) -> CommandSpec | None:
    return CATALOG.get(command_id)
