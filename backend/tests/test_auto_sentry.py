"""Auto Sentry decisions and safeguards (fake adapter; nothing reaches a car)."""

import time

import pytest

from app.adapters.base import SendResult
from app.normalize import sentry_state

HOME = (-33.81, 151.0)
AWAY = (-33.90, 151.2)


def place(h, lat, lon, kind="home", radius=150):
    h.ctx.db.insert("places", {"name": kind.capitalize(), "kind": kind, "lat": lat, "lon": lon, "radius_m": radius, "created_at": 0})


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    """time.time() that only these tests move forward, so the car's reports can be minutes apart."""
    real, ahead = time.time, [0.0]
    monkeypatch.setattr(time, "time", lambda: real() + ahead[0])

    def advance(seconds):
        ahead[0] += seconds
    return advance


@pytest.fixture(autouse=True)
def _clock_on_harness(h, clock):
    h.advance = clock


def move(h, vid, lat, lon, locked=True, sentry="0", soc=60, reports=2):
    """The car reports from a place: by default twice, 61 s apart, which is enough to prove a stop."""
    st = h.adapter.status
    st["basicVehicleStatus"]["position"] = {"latitude": lat, "longitude": lon, "posCanBeTrusted": True}
    st["additionalVehicleStatus"]["drivingSafetyStatus"]["centralLockingStatus"] = "1" if locked else "0"
    st["additionalVehicleStatus"]["electricVehicleStatus"]["chargeLevel"] = soc
    h.adapter.modes = {"vstdModeState": sentry}
    for _ in range(reports):
        h.advance(61)
        st["updateTime"] = str(int(time.time() * 1000))
        h.ctx.service.poll(vid, ["status", "modes"])


@pytest.fixture
def car(h):
    place(h, *HOME)
    h.ctx.db.set_setting("auto_sentry", {"enabled": True, "min_parked_min": 0})
    vid = h.vehicle()

    def on_send(service_id, command, setting):
        if service_id == "RSM":
            h.adapter.modes = {"vstdModeState": "1" if command == "start" else "0"}
            h.adapter.status["updateTime"] = str(int(time.time() * 1000))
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
    # ~178 m from home: outside the 150 m radius, inside the 50 m margin. Driven there: without a drive it
    # would be GPS drift of the car still parked at home.
    h.adapter.status["additionalVehicleStatus"]["maintenanceStatus"]["odometer"] = 1012.0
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
    assert auto(h).evaluate(car) is None
    assert auto(h).evaluate(car, now=time.time() + 180) is None      # only re-reading the same report
    move(h, car, *AWAY)
    assert auto(h).evaluate(car) == "on"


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
    move(h, car, AWAY[0] + 0.05, AWAY[1], sentry="0", reports=3)
    assert auto(h).evaluate(car) == "on"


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


# -- proof of a real stop before arming ------------------------------------------------------------------

M = 1 / 111195  # degrees of latitude per metre


def report(h, vid, after, metres=5000.0, trusted=True, repeat=False, **change):
    """`after` seconds later, one status read and one decision. Position: metres north of Home.
    repeat: the cloud returns the car's previous report again (same report time)."""
    h.advance(after)
    st = h.adapter.status
    add = st["additionalVehicleStatus"]
    if not repeat:
        st["updateTime"] = str(int(time.time() * 1000))
    st["basicVehicleStatus"]["position"] = {"latitude": HOME[0] + metres * M, "longitude": HOME[1]}
    if trusted is not None:
        st["basicVehicleStatus"]["position"]["posCanBeTrusted"] = trusted
    for key, value in change.items():
        if key == "driving":
            st["basicVehicleStatus"]["engineStatus"] = "engine-running" if value else "engine-off"
        elif key == "speed":
            st["basicVehicleStatus"]["speed"] = value
        elif key == "locked":
            add["drivingSafetyStatus"]["centralLockingStatus"] = "1" if value else "0"
        elif key == "plugged":
            add["electricVehicleStatus"]["statusOfChargerConnection"] = "1" if value else "0"
        elif key == "odometer":
            add["maintenanceStatus"]["odometer"] = value
        elif key == "sentry":
            h.adapter.modes = {"vstdModeState": "1" if value else "0"}
        else:
            raise AssertionError(key)
    h.ctx.service.poll(vid, ["status", "modes"])
    return auto(h).evaluate(vid)


def sent(h):
    return [s[1] for s in h.adapter.sent if s[0] == "RSM"]


def wait_min(h, minutes):
    h.ctx.db.set_setting("auto_sentry", {"enabled": True, "min_parked_min": minutes})


def drive(h, vid, **kw):
    assert report(h, vid, 60, driving=True, odometer=1010.0, **kw) is None


def test_one_parked_report_does_not_arm_but_a_second_a_minute_later_does(h, car):
    drive(h, car)
    assert report(h, car, 30, driving=False) is None                # parked and locked, seen once
    assert report(h, car, 59) is None
    assert "another parked report" in auto(h).decide(car)[1]
    assert report(h, car, 2) == "on"                                 # 61 s after the first


def test_seeing_the_car_lock_arms_without_a_minute_between_reports(h, car):
    drive(h, car, locked=False)
    assert report(h, car, 30, driving=False) is None
    assert report(h, car, 10, locked=True) == "on"


def test_an_unlocked_report_while_driving_is_not_a_lock_at_the_stop(h, car):
    drive(h, car, locked=False)
    assert report(h, car, 30, driving=False, locked=True) is None


def test_the_same_report_read_again_is_no_proof(h, car):
    drive(h, car)
    assert report(h, car, 30, driving=False) is None
    for _ in range(4):
        assert report(h, car, 60, repeat=True) is None
    assert auto(h)._track(car)["stop"]["first"] == auto(h)._track(car)["stop"]["last"]
    # A lock state that changes under the same report time is not a new report either.
    drive(h, car, locked=False)
    assert report(h, car, 30, driving=False) is None
    assert report(h, car, 5, repeat=True, locked=True) is None
    assert sent(h) == []


def test_an_older_report_arriving_late_is_no_proof(h, car):
    assert report(h, car, 60, driving=False) is None
    old = h.adapter.status["updateTime"]
    drive(h, car)
    h.adapter.status["updateTime"] = old                             # the report from before the drive comes back
    assert report(h, car, 5, repeat=True, driving=False) is None
    assert report(h, car, 10) is None                                # first real report at this stop
    assert report(h, car, 61) == "on"


def test_the_configured_wait_applies_to_both_kinds_of_proof(h, car):
    wait_min(h, 3)
    drive(h, car, locked=False)
    assert report(h, car, 30, driving=False) is None
    assert report(h, car, 10, locked=True) is None                   # lock seen, but 3 minutes not over
    assert "settle" in auto(h).decide(car)[1]
    assert report(h, car, 100) is None
    assert report(h, car, 75) == "on"


def test_proof_survives_a_restart_and_ends_with_a_missed_drive(h, car):
    from app.automations import Automations
    wait_min(h, 1)
    drive(h, car)
    assert report(h, car, 30, driving=False) is None
    h.ctx.service.automations = Automations(h.ctx.service)
    # The drive to the next stop fell between two reads: that stop needs its own proof.
    assert report(h, car, 61, odometer=1012.0) is None
    assert report(h, car, 61) == "on"


def test_a_quiet_car_arms_only_after_a_settled_stop(h, car):
    drive(h, car)
    assert report(h, car, 30, driving=False) is None
    assert report(h, car, 400, repeat=True) is None
    assert "quiet too soon" in auto(h).decide(car)[1]
    wait_min(h, 10)
    drive(h, car)
    assert report(h, car, 30, driving=False) is None
    assert report(h, car, 601 - 30) is None
    assert report(h, car, 31) == "on"


def test_a_settled_car_that_went_quiet_is_still_armed_but_not_on_an_old_report(h, car):
    h.ctx.db.set_setting("auto_sentry", {"enabled": True, "min_parked_min": 0, "min_soc": 0})
    h.ctx.db.set_setting(f"auto_sentry_state:{car}", {})
    drive(h, car, locked=False)
    report(h, car, 30, driving=False)
    report(h, car, 130)                                              # still unlocked
    h.advance(1)
    h.adapter.status["updateTime"] = str(int(time.time() * 1000))
    h.adapter.status["additionalVehicleStatus"]["drivingSafetyStatus"]["centralLockingStatus"] = "1"
    h.ctx.service.poll(car, ["status"])                              # its last report; then it goes to sleep
    h.advance(600)
    h.ctx.service.poll(car, ["status"])
    action, reason = auto(h).decide(car)
    assert action == "on" and "gone quiet" in reason
    h.advance(6 * 3600)
    h.ctx.service.poll(car, ["status"])
    assert "too old" in auto(h).decide(car)[1]


def test_a_short_missed_drive_the_odometer_does_not_show_needs_its_own_proof(h, car):
    assert report(h, car, 600, 5000) is None                         # last seen parked at Home, same odometer
    assert report(h, car, 61, 5000) == "on"


def test_rolling_slowly_is_not_parked(h, car):
    drive(h, car)
    assert report(h, car, 30, driving=False, speed=2) is None        # below the 3 km/h that counts as driving
    assert report(h, car, 61) is None
    assert report(h, car, 61, speed=0) is None
    assert report(h, car, 61) == "on"


def test_missing_or_future_times_never_arm(h, car):
    drive(h, car)
    assert report(h, car, 30, driving=False) is None
    h.adapter.status.pop("updateTime")
    for _ in range(3):
        assert report(h, car, 61, repeat=True) is None
    assert "current vehicle report" in auto(h).decide(car)[1]
    h.adapter.status["updateTime"] = str(int((time.time() + 3600) * 1000))
    assert report(h, car, 1, repeat=True) is None
    assert "current vehicle report" in auto(h).decide(car)[1]
    # A wrong clock must not block the correct reports that follow.
    assert report(h, car, 61) == "on"


def test_a_gps_time_missing_or_ahead_of_the_report_never_arms(h, car):
    move(h, car, *AWAY)
    loc = h.ctx.service._state[car]["sections"]["location"]
    assert auto(h).decide(car)[0] == "on"
    for at in (None, time.time() + 3600):
        loc["reported_at"] = at
        assert auto(h).decide(car) == (None, "Waiting for a current GPS report.")


# -- garage protection (synthetic data; Home radius 150 m) ---------------------------------------------------

@pytest.fixture
def garage(h, car):
    """Parked and locked in the garage at Home with the cable in; every position there so far untrusted."""
    wait_min(h, 2)
    report(h, car, 60, 2800, driving=True, odometer=1010.0)
    report(h, car, 60, 5, trusted=False, driving=False, locked=False, odometer=1011.0)
    report(h, car, 60, 5, trusted=False, plugged=True)
    report(h, car, 60, 5, trusted=False, locked=True)
    assert sent(h) == []
    return car


def test_garage_drift_after_only_untrusted_positions_does_not_arm(h, garage):
    for _ in range(3):
        assert report(h, garage, 600, 5, trusted=False) is None
    assert report(h, garage, 600, 400) is None                       # one trusted position 400 m away
    assert report(h, garage, 600, 390) is None
    assert "Possibly at Home" in auto(h).decide(garage)[1]
    assert report(h, garage, 600, 380, trusted=False) is None
    assert sent(h) == []


def test_garage_protection_holds_unplugged_and_across_a_restart(h, garage):
    from app.automations import Automations
    assert report(h, garage, 600, 5, trusted=False, plugged=False) is None
    h.ctx.service.automations = Automations(h.ctx.service)
    assert report(h, garage, 600, 400) is None
    assert report(h, garage, 600, 400) is None
    assert sent(h) == []


def test_an_uncertain_home_never_disarms_but_a_trusted_one_does(h, garage):
    auto(h).clear_override(garage)
    assert report(h, garage, 600, 5, trusted=False, sentry=True) is None
    auto(h).clear_override(garage)                                   # not held back by the manual change
    assert report(h, garage, 600, 400) is None
    assert report(h, garage, 600, 5, trusted=False) is None
    assert sent(h) == []
    assert report(h, garage, 600, 5) == "off"


def test_a_confirmed_home_still_disarms_during_drift(h, garage):
    assert report(h, garage, 600, 5) is None
    report(h, garage, 600, 400, sentry=True)
    auto(h).clear_override(garage)
    assert auto(h).decide(garage) == ("off", "Parked at Home.")


def test_garage_protection_ends_500_m_past_the_edge_when_unplugged(h, garage):
    assert report(h, garage, 600, 640, plugged=False) is None
    assert report(h, garage, 600, 660) == "on"


def test_garage_protection_holds_at_any_distance_while_plugged_in(h, garage):
    assert report(h, garage, 600, 660) is None
    assert report(h, garage, 600, 3000) is None
    assert sent(h) == []


def test_a_cable_elsewhere_is_not_the_home_cable(h, garage):
    assert report(h, garage, 600, 800, plugged=False, locked=False) is None
    assert report(h, garage, 600, 800, plugged=True, locked=True) == "on"


def test_a_cable_first_seen_far_away_is_not_the_home_cable(h, garage):
    assert report(h, garage, 600, 5, trusted=False, plugged=False) is None
    assert report(h, garage, 600, 800, plugged=True) == "on"         # trip and plugging in both missed


@pytest.mark.parametrize("seen", [True, False])
def test_garage_protection_ends_with_a_drive(h, garage, seen):
    if seen:
        report(h, garage, 600, 5, trusted=False, driving=True, plugged=False)
        assert report(h, garage, 60, 400, driving=False) is None
    else:
        assert report(h, garage, 600, 400, odometer=1012.0, plugged=False) is None
    assert report(h, garage, 130, 400) == "on"


def test_a_missing_odometer_at_home_keeps_the_current_state(h, garage):
    assert report(h, garage, 600, 5) is None
    assert report(h, garage, 600, 400, odometer=None) is None
    assert "Possibly at Home" in auto(h).decide(garage)[1]
    report(h, garage, 600, 400, sentry=True)
    auto(h).clear_override(garage)
    assert auto(h).decide(garage)[0] is None


def test_untrusted_position_arms_only_with_a_fix_and_odometer_that_prove_away(h, car):
    report(h, car, 60, 5000, driving=True, odometer=1010.0)
    report(h, car, 60, 5000, trusted=False, driving=False)
    assert report(h, car, 61, 5000, trusted=False) == "on"           # underground car park
    report(h, car, 60, 5000, driving=True, odometer=1020.0, sentry=False)
    report(h, car, 60, 5000, trusted=False, driving=False, odometer=1025.0)
    assert report(h, car, 61, 5000, trusted=False) is None           # drove 5 km since the last fix
    assert "No reliable position" in auto(h).decide(car)[1]


def test_a_position_without_a_trust_flag_is_not_trusted(h, car):
    report(h, car, 60, 5000, trusted=None, driving=True, odometer=1010.0)
    report(h, car, 60, 5000, trusted=None, driving=False)
    assert report(h, car, 61, 5000, trusted=None) is None


def test_status_does_not_show_away_while_protected(h, garage):
    report(h, garage, 600, 400)
    st = auto(h).status(garage)
    assert st["zone"] == "unknown" and st["nearest_safe_place"] == "Home"
    report(h, garage, 600, 5)
    report(h, garage, 600, 400)
    st = auto(h).status(garage)
    assert st["zone"] == "inside" and st["nearest_safe_place"] == "Home"


def test_turning_auto_sentry_off_forgets_the_positions(h, garage):
    assert auto(h)._track(garage)["safe"]
    h.ctx.db.set_setting("auto_sentry", {"enabled": False})
    report(h, garage, 600, 5)
    track = auto(h)._track(garage)
    assert track["safe"] is None and track["fix"] is None


def test_decision_history_includes_evidence_without_coordinates(h, garage):
    import json
    rows = h.ctx.db.query("SELECT detail FROM events WHERE kind = 'auto_sentry_decision' AND vehicle_id = ?", (garage,))
    assert rows
    evidence = json.loads(rows[0]["detail"])
    assert evidence["uncertain_arrival"] is True
    assert evidence["gps_trusted"] is False
    assert "plugged" in evidence and "lat" not in evidence and "lon" not in evidence


def test_refreshes_old_mode_before_sending(h, car):
    move(h, car, *AWAY)
    h.advance(150)
    assert auto(h).evaluate(car) is None
    assert h.ctx.service._due[car]["modes"] == 0
    assert sent(h) == []
