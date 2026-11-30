"""Auto Sentry decisions and safeguards (fake adapter; nothing reaches a car)."""

import time

import pytest

from app.adapters.base import SendResult
from app.normalize import sentry_state

HOME = (-33.81, 151.0)
AWAY = (-33.90, 151.2)


def place(h, lat, lon, kind="home", radius=150):
    h.ctx.db.insert("places", {"name": kind.capitalize(), "kind": kind, "lat": lat, "lon": lon, "radius_m": radius, "created_at": 0})


def move(h, vid, lat, lon, locked=True, sentry="0", soc=60):
    st = h.adapter.status
    st["basicVehicleStatus"]["position"] = {"latitude": lat, "longitude": lon, "posCanBeTrusted": True}
    st["additionalVehicleStatus"]["drivingSafetyStatus"]["centralLockingStatus"] = "1" if locked else "0"
    st["additionalVehicleStatus"]["electricVehicleStatus"]["chargeLevel"] = soc
    st["updateTime"] = str(int(time.time() * 1000) + 1000)
    h.adapter.modes = {"vstdModeState": sentry}
    h.ctx.service.poll(vid, ["status", "modes"])


@pytest.fixture
def car(h):
    place(h, *HOME)
    vid = h.vehicle()
    h.ctx.db.set_setting("auto_sentry", {"enabled": True, "min_parked_min": 0})

    def on_send(service_id, command, setting):
        if service_id == "RSM":
            h.adapter.modes = {"vstdModeState": "1" if command == "start" else "0"}
            h.adapter.status["updateTime"] = str(int(time.time() * 1000) + 5000)
    h.adapter.on_send = on_send
    return vid


def auto(h):
    return h.ctx.service.automations


def test_sentry_state_uses_only_vstd_mode():
    assert sentry_state({"vstdModeState": "1"}) is True
    assert sentry_state({"liveDetectionState": "2"}) is None  # no guessing from the sub-state field
    assert sentry_state({"vstdModeState": "0", "liveDetectionState": "0"}) is False
    # vstdModeState is authoritative: guard mode off even though liveDetectionState
    # reports a non-zero sub-state (real AU 7X reports '3' at home with sentry off).
    assert sentry_state({"vstdModeState": "0", "liveDetectionState": "1"}) is False
    assert sentry_state({"vstdModeState": "0", "liveDetectionState": "3"}) is False
    assert sentry_state({"panicState": "0"}) is None
    assert sentry_state({}) is None


def test_arms_when_parked_locked_away(h, car):
    move(h, car, *AWAY)
    assert auto(h).evaluate(car) == "on"
    sent = [s for s in h.adapter.sent if s[0] == "RSM"]
    assert sent and sent[0][1] == "start"
    cmd = h.ctx.db.one("SELECT * FROM commands WHERE command = 'sentry_on'")
    assert cmd["status"] == "verified" and cmd["user_label"] == "Automation: Auto Sentry" and cmd["user_id"] is None


def test_does_nothing_at_home_or_unlocked_or_driving(h, car):
    move(h, car, *HOME)
    assert auto(h).evaluate(car) is None
    move(h, car, *AWAY, locked=False)
    assert auto(h).evaluate(car) is None
    h.adapter.status["basicVehicleStatus"]["engineStatus"] = "engine-running"
    move(h, car, *AWAY)
    assert auto(h).evaluate(car) is None
    assert not [s for s in h.adapter.sent if s[0] == "RSM"]


def test_grey_band_keeps_state(h, car):
    # ~178 m from home: outside the 150 m radius, inside the 50 m margin.
    move(h, car, HOME[0] + 0.0016, HOME[1])
    action, reason = auto(h).decide(car)
    assert action is None and "margin" in reason


def test_disarms_when_back_home(h, car):
    move(h, car, *AWAY)
    assert auto(h).evaluate(car) == "on"          # armed away by the automation
    st = h.adapter.status
    st["basicVehicleStatus"]["engineStatus"] = "engine-running"
    move(h, car, *AWAY, sentry="1")
    st["basicVehicleStatus"]["engineStatus"] = "engine-off"
    move(h, car, *HOME, sentry="1")
    assert auto(h).evaluate(car) == "off"
    assert h.ctx.db.one("SELECT status FROM commands WHERE command = 'sentry_off'")["status"] == "verified"


def test_low_battery_blocks_arming(h, car):
    move(h, car, *AWAY, soc=12)
    action, reason = auto(h).decide(car)
    assert action is None and "below" in reason


def test_waits_after_parking(h, car):
    h.ctx.db.set_setting("auto_sentry", {"enabled": True, "min_parked_min": 2})
    move(h, car, *AWAY)
    assert auto(h).evaluate(car, now=time.time()) is None
    assert auto(h).evaluate(car, now=time.time() + 180) == "on"


def test_manual_change_pauses_automation(h, car):
    move(h, car, *AWAY, sentry="0")
    auto(h).evaluate(car)                      # arms
    move(h, car, *AWAY, sentry="0")            # someone switched it off in the car
    action, reason = auto(h).decide(car)
    assert action is None and "by hand" in reason
    auto(h).clear_override(car)
    assert auto(h).decide(car)[0] == "on"


def test_drive_clears_manual_override(h, car):
    # Override at one parking stop...
    move(h, car, *AWAY, sentry="0")
    auto(h).evaluate(car)                       # automation arms
    move(h, car, *AWAY, sentry="0")            # switched off by hand -> override
    assert "by hand" in auto(h).decide(car)[1]
    # ...then drive away and park somewhere new: the override should not follow.
    st = h.adapter.status
    st["basicVehicleStatus"]["engineStatus"] = "engine-running"
    move(h, car, *AWAY, sentry="0")            # driving -> reset_after_drive
    st["basicVehicleStatus"]["engineStatus"] = "engine-off"
    move(h, car, *AWAY, sentry="0")            # parked again
    assert auto(h).decide(car)[0] == "on"


def test_user_command_counts_as_manual(h, car):
    h.user("op@example.com", "operator")
    h.login("op@example.com")
    move(h, car, *AWAY)
    h.client.post(f"/api/vehicles/{car}/commands", json={"command": "sentry_off"})
    assert "by hand" in auto(h).decide(car)[1]


def test_failure_backs_off_and_alerts(h, car):
    h.adapter.send_result = SendResult(False, "999", "nope")
    move(h, car, *AWAY)
    auto(h).evaluate(car)
    assert h.ctx.db.one("SELECT * FROM events WHERE kind = 'auto_sentry_failed'")
    action, reason = auto(h).decide(car)
    assert action is None and "retrying" in reason


def test_unknown_sentry_state_never_acts(h, car):
    move(h, car, *AWAY)
    h.adapter.modes = {}
    h.ctx.service.poll(car, ["modes"])
    assert auto(h).decide(car)[0] is None


def test_disabled_by_default(h):
    place(h, *HOME)
    vid = h.vehicle()
    move(h, vid, *AWAY)
    assert h.ctx.service.automations.evaluate(vid) is None


def test_api_requires_safe_place_and_admin(h):
    vid = h.vehicle()
    h.user()
    c = h.login()
    r = c.put("/api/automations/auto-sentry", json={"enabled": True})
    assert r.status_code == 400 and "safe place" in r.json()["detail"]
    place(h, *HOME)
    assert c.put("/api/automations/auto-sentry", json={"enabled": True}).status_code == 200
    st = c.get(f"/api/vehicles/{vid}/automations").json()["auto_sentry"]
    assert st["config"]["enabled"] is True and st["command_confirmed_on_this_car"] is False


def test_a_rejected_command_is_not_shown_as_armed(h, car):
    h.adapter.send_result = SendResult(False, "999", "nope")
    move(h, car, *AWAY)
    auto(h).evaluate(car)
    st = auto(h).status(car)
    assert st["last_action"] == "on" and st["last_result"] == "failed"


def test_a_drive_missed_between_two_reads_still_ends_the_manual_pause(h, car):
    move(h, car, *AWAY, sentry="0")
    auto(h).evaluate(car)                       # automation arms
    move(h, car, *AWAY, sentry="0")            # switched off by hand -> pause
    assert "by hand" in auto(h).decide(car)[1]
    # Drove to another stop between two status reads: no "driving" report seen, but the odometer moved.
    odo = h.adapter.status["additionalVehicleStatus"]["maintenanceStatus"]
    odo["odometer"] = float(odo.get("odometer") or 1000) + 12
    move(h, car, AWAY[0] + 0.05, AWAY[1], sentry="0")
    assert auto(h).decide(car)[0] == "on"


def test_a_missed_drive_starts_a_new_stop_and_clears_the_pause_status(h, car):
    h.ctx.db.set_setting("auto_sentry", {"enabled": True, "min_parked_min": 2})
    t0 = time.time()
    move(h, car, *AWAY, sentry="0")
    auto(h).evaluate(car, now=t0)
    auto(h).note_user_command(car, "sentry_off")                    # paused by hand at this stop
    odo = h.adapter.status["additionalVehicleStatus"]["maintenanceStatus"]
    odo["odometer"] = float(odo["odometer"]) + 12                    # drove on between two status reads
    move(h, car, AWAY[0] + 0.05, AWAY[1], sentry="0")              # this status read starts the new stop (real time)
    assert auto(h).evaluate(car, now=time.time() + 30) is None       # new stop: waits its own 2 minutes first
    assert auto(h).status(car)["override_until"] is None             # and the pause is no longer shown
    assert auto(h).evaluate(car, now=time.time() + 180) == "on"


def test_a_manual_change_at_the_new_stop_is_kept(h, car):
    move(h, car, *AWAY, sentry="0")
    odo = h.adapter.status["additionalVehicleStatus"]["maintenanceStatus"]
    odo["odometer"] = float(odo["odometer"]) + 12                    # short drive home, missed between reads...
    move(h, car, *HOME, sentry="1")                                  # ...and sentry turned on by hand there
    action, reason = auto(h).decide(car)
    assert action is None and "by hand" in reason


def test_a_sentry_change_in_zzzkr_right_after_an_unseen_drive_is_kept(h, car):
    h.user("op@example.com", "operator")
    h.login("op@example.com")
    move(h, car, *AWAY, sentry="0")
    st = h.adapter.status
    st["additionalVehicleStatus"]["maintenanceStatus"]["odometer"] = float(st["additionalVehicleStatus"]["maintenanceStatus"]["odometer"]) + 12
    st["basicVehicleStatus"]["position"] = {"latitude": HOME[0], "longitude": HOME[1], "posCanBeTrusted": True}
    # Drove home, not seen by any status read yet; the owner turns sentry on in ZZZKR.
    r = h.client.post(f"/api/vehicles/{car}/commands", json={"command": "sentry_on"})
    assert r.status_code == 200
    move(h, car, *HOME, sentry="1")                                   # the next status read sees the new stop
    action, reason = auto(h).decide(car)
    assert action is None and "by hand" in reason                     # not switched back off


def test_a_new_stop_found_by_a_manual_change_clears_old_failures(h, car):
    h.user("op@example.com", "operator")
    h.login("op@example.com")
    move(h, car, *AWAY, sentry="0")
    auto(h).evaluate(car)                                              # the old stop is recorded (every poll does this)
    mem = auto(h)._mem(car)
    mem.update(failures=3, retry_after=time.time() + 7 * 86400)       # gave up at the old stop
    auto(h)._save(car, mem)
    st = h.adapter.status
    st["additionalVehicleStatus"]["maintenanceStatus"]["odometer"] = float(st["additionalVehicleStatus"]["maintenanceStatus"]["odometer"]) + 12
    h.client.post(f"/api/vehicles/{car}/commands", json={"command": "sentry_on"})
    mem = auto(h)._mem(car)
    assert mem["failures"] == 0 and mem["retry_after"] == 0


def test_a_change_after_a_failed_attempt_counts_as_manual(h, car):
    h.adapter.send_result = SendResult(False, "999", "nope")
    move(h, car, *AWAY, sentry="0")
    auto(h).evaluate(car)                                  # tries to arm; the cloud rejects it
    assert auto(h).status(car)["last_result"] == "failed"
    h.adapter.send_result = SendResult(True, "0", "")
    move(h, car, *AWAY, sentry="1")                        # the owner turns sentry on in the official app
    assert auto(h)._mem(car)["manual_at"]                  # recorded as the owner's change, not ours


def test_unknown_battery_level_does_not_arm(h, car):
    h.ctx.db.set_setting("auto_sentry", {"enabled": True, "min_parked_min": 0, "min_soc": 50})
    move(h, car, *AWAY)
    h.ctx.service._state[car]["sections"]["battery"]["soc"] = None
    action, reason = auto(h).decide(car)
    assert action is None and "not reported" in reason


def test_automation_status_hides_location_without_location_access(h, car):
    u = h.user("viewer@example.com", "viewer")
    h.ctx.db.execute("UPDATE users SET can_view_location = 0 WHERE email = 'viewer@example.com'")
    c = h.login("viewer@example.com")
    move(h, car, *HOME)
    auto(h).evaluate(car)
    st = c.get(f"/api/vehicles/{car}/automations").json()["auto_sentry"]
    assert st["zone"] == "hidden" and st["nearest_safe_place"] is None and st["last_decision"] is None
