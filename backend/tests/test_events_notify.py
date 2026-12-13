import time
from datetime import datetime
from zoneinfo import ZoneInfo

from app.adapters.base import AdapterAuthError, AdapterError
from app.events import detect
from app.normalize import normalise
from app.notify import in_quiet_hours
from tests.conftest import base_status

TZ = ZoneInfo("Australia/Sydney")


def norm(st):
    return normalise({"status": st}, {"status": time.time()})


def kinds(prev, new, places=(), prefs=None):
    return [e.kind for e in detect(prev, new, list(places), prefs)]


def test_first_state_is_silent_baseline():
    assert kinds(None, norm(base_status())) == []


def test_lock_and_door_transitions():
    a = norm(base_status())
    b = norm(base_status(additionalVehicleStatus__drivingSafetyStatus__centralLockingStatus="0"))
    assert kinds(a, b) == ["unlocked"]
    c = norm(base_status(additionalVehicleStatus__drivingSafetyStatus__doorOpenStatusDriver="1"))
    assert "door_opened" in kinds(a, c)


def test_unknown_values_never_create_events():
    a = norm(base_status())
    st = base_status()
    del st["additionalVehicleStatus"]["drivingSafetyStatus"]["centralLockingStatus"]
    assert "unlocked" not in kinds(a, norm(st))


def test_charging_complete_vs_paused():
    def s(code, soc, plugged="1"):
        st = base_status()
        ev = st["additionalVehicleStatus"]["electricVehicleStatus"]
        ev.update({"chargerState": code, "chargeLevel": soc, "statusOfChargerConnection": plugged})
        return normalise({"status": st, "limit": {"soc": "800"}}, {"status": 1, "limit": 1})
    assert "charging_complete" in kinds(s("2", 79), s("25", 80))
    assert "charging_paused" in kinds(s("2", 50), s("25", 52))
    assert "charging_stopped" in kinds(s("2", 50), s("0", 50, "0"))


def test_geofence_with_hysteresis():
    home = {"id": 1, "name": "Home", "kind": "home", "lat": -33.81, "lon": 151.0, "radius_m": 150}

    def at(lat, lon, odo=1000.0):
        st = base_status()
        st["basicVehicleStatus"]["position"] = {"latitude": lat, "longitude": lon}
        st["additionalVehicleStatus"]["maintenanceStatus"]["odometer"] = odo
        return norm(st)
    inside = at(-33.81, 151.0)
    edge = at(-33.81 + 0.0016, 151.0, 1001.0)   # ~178 m: outside radius, inside hysteresis band
    far = at(-33.83, 151.0, 1003.0)             # a real move: the odometer went up
    assert "place_left" not in kinds(inside, edge, [home])
    assert "place_left" in kinds(inside, far, [home])
    assert "place_arrived" in kinds(far, at(-33.81, 151.0, 1005.0), [home])


def test_parked_gps_drift_is_not_leaving_or_arriving():
    # Real 7X on its home charger overnight: 6 m, then 113 m, 134 m and 98 m from Home, odometer unchanged.
    home = {"id": 1, "name": "Home", "kind": "home", "lat": -33.81, "lon": 151.0, "radius_m": 50}

    def at(lat, odo=1000.0):
        st = base_status()
        st["basicVehicleStatus"]["position"] = {"latitude": lat, "longitude": 151.0, "posCanBeTrusted": True}
        st["additionalVehicleStatus"]["maintenanceStatus"]["odometer"] = odo
        return norm(st)
    home_fix, drift = at(-33.81), at(-33.81 + 0.00115)   # ~128 m
    assert not {"place_left", "place_arrived"} & set(kinds(home_fix, drift, [home]))
    assert not {"place_left", "place_arrived"} & set(kinds(drift, home_fix, [home]))
    assert "place_left" in kinds(home_fix, at(-33.81 + 0.00115, 1001.0), [home])   # it did move


def test_low_battery_crossing():
    def s(soc):
        return norm(base_status(**{"additionalVehicleStatus__electricVehicleStatus__chargeLevel": soc}))
    assert "battery_low" in kinds(s(21), s(19), prefs={"battery_low_pct": 20})
    assert "battery_low" not in kinds(s(19), s(18), prefs={"battery_low_pct": 20})


def test_quiet_hours_across_midnight():
    q = {"enabled": True, "start": "22:00", "end": "07:00"}
    assert in_quiet_hours(q, datetime(2026, 11, 20, 23, 0, tzinfo=TZ).timestamp())
    assert in_quiet_hours(q, datetime(2026, 11, 21, 6, 59, tzinfo=TZ).timestamp())
    assert not in_quiet_hours(q, datetime(2026, 11, 21, 12, 0, tzinfo=TZ).timestamp())
    assert not in_quiet_hours({**q, "enabled": False}, datetime(2026, 11, 20, 23, 0, tzinfo=TZ).timestamp())


def test_notification_dedupe_quiet_and_disabled(h, monkeypatch):
    n = h.ctx.notifier
    sent = []
    monkeypatch.setattr(n, "_send_all", lambda t, b: sent.append(t) or {"test": "ok"})
    monkeypatch.setattr("app.notify.in_quiet_hours", lambda q, ts=None: False)
    assert n.notify("charging_complete", "Done", "body", 1, "k") == "sent"
    assert n.notify("charging_complete", "Done", "body", 1, "k") == "duplicate"
    assert n.notify("charging_started", "Start", "body", 1, "k") == "disabled"  # off by default
    monkeypatch.setattr("app.notify.in_quiet_hours", lambda q, ts=None: True)
    assert n.notify("charging_paused", "Paused", "body", 1, "x") == "quiet"
    assert n.notify("tyre_warning", "Tyre", "body", 1, "x") == "sent"  # bypasses quiet hours
    time.sleep(0.2)
    log = h.ctx.db.query("SELECT rule_kind, status FROM notification_log ORDER BY id")
    assert ("charging_paused", "quiet") in [(r["rule_kind"], r["status"]) for r in log]


def test_notification_text_has_no_coordinates(h, monkeypatch):
    captured = []
    monkeypatch.setattr(h.ctx.notifier, "notify", lambda kind, title, body, *a, **k: captured.append(body))
    h.ctx.notifier.on_event(1, {"kind": "moved", "title": "Car position changed", "detail": {"distance_m": 2300}})
    assert captured and "km" in captured[0] and "-33" not in captured[0]


def test_left_unlocked_condition_rule(h, monkeypatch):
    vid = h.vehicle()
    calls = []
    monkeypatch.setattr(h.ctx.notifier, "notify", lambda kind, *a, **k: calls.append(kind))
    h.adapter.status["additionalVehicleStatus"]["drivingSafetyStatus"]["centralLockingStatus"] = "0"
    h.adapter.status["updateTime"] = str(int(time.time() * 1000) + 1)
    h.ctx.service.poll(vid, ["status"])
    now = time.time()
    h.ctx.service.evaluate_conditions(vid, now)
    assert "left_unlocked" not in calls
    h.ctx.service.evaluate_conditions(vid, now + 11 * 60)
    assert "left_unlocked" in calls


def test_poller_backoff_and_cloud_error_event(h):
    h.vehicle()
    svc = h.ctx.service
    h.adapter.fail_fetch = AdapterError("timeout")
    for _ in range(3):
        svc.backoff_until = 0
        svc._due.clear()
        svc.tick()
    assert svc.failures == 3 and svc.backoff_until > time.time()
    assert h.ctx.db.one("SELECT * FROM events WHERE kind = 'cloud_error'")
    h.adapter.fail_fetch = None
    svc.backoff_until = 0
    svc._due.clear()
    svc.tick()
    assert svc.failures == 0
    assert h.ctx.db.one("SELECT * FROM events WHERE kind = 'cloud_restored'")


def test_auth_failure_pauses_polling(h):
    h.vehicle()
    svc = h.ctx.service
    h.adapter.fail_fetch = AdapterAuthError("Token refresh failed")
    svc._due.clear()
    svc.tick()
    assert svc.auth_paused_until > time.time() + 1700
    assert h.ctx.db.one("SELECT * FROM events WHERE kind = 'cloud_auth_failed'")
    fetches = len(h.adapter.sent)
    svc.tick()  # paused: nothing happens
    assert len(h.adapter.sent) == fetches
    svc.resume_after_credentials()
    assert svc.auth_paused_until == 0


def test_adaptive_poll_interval(h):
    vid = h.vehicle()
    svc = h.ctx.service
    assert svc.interval_for(vid) == 600
    h.adapter.status["basicVehicleStatus"]["engineStatus"] = "engine-running"
    svc.poll(vid, ["status"])
    assert svc.interval_for(vid) == 60
