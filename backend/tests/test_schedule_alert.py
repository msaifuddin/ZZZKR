"""'Scheduled charge has not started' alert (fake adapter; nothing reaches a car)."""

import copy
from datetime import datetime
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Australia/Sydney")


def _setup(h):
    vid = h.vehicle()
    st = copy.deepcopy(h.ctx.service._state[vid])
    s = st["sections"]
    s["schedules"]["charge_plan"].update(active=True, start="00:00", end="06:00")
    s["charging"].update(plugged=True, state="plugged", limit=90)
    s["battery"]["soc"] = 50
    h.ctx.service._state[vid] = st
    return vid


def _alerts(h):
    return h.ctx.db.query("SELECT * FROM notification_log WHERE rule_kind = 'schedule_not_started'")


def test_alerts_when_the_schedule_did_not_start(h):
    vid = _setup(h)
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 1, 0, tzinfo=TZ).timestamp())
    assert len(_alerts(h)) == 1


def test_no_alert_when_a_charge_started_in_the_window_and_paused(h):
    vid = _setup(h)
    h.ctx.service.record_event(vid, {"kind": "charging_started", "category": "charging", "title": "Charging started", "detail": {}},
                               ts=datetime(2026, 12, 2, 0, 10, tzinfo=TZ).timestamp())
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 1, 0, tzinfo=TZ).timestamp())
    assert _alerts(h) == []


def test_no_alert_when_battery_or_limit_unknown(h):
    vid = _setup(h)
    h.ctx.service._state[vid]["sections"]["battery"]["soc"] = None
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 1, 0, tzinfo=TZ).timestamp())
    assert _alerts(h) == []


def test_no_alert_when_a_charge_session_overlaps_the_window(h):
    vid = _setup(h)
    h.ctx.db.insert("charge_sessions", {"vehicle_id": vid, "status": "interrupted", "samples": "[]",
                                        "started_at": datetime(2026, 12, 1, 23, 50, tzinfo=TZ).timestamp(),
                                        "ended_at": datetime(2026, 12, 2, 0, 40, tzinfo=TZ).timestamp()})
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 1, 0, tzinfo=TZ).timestamp())
    assert _alerts(h) == []


def test_spring_forward_night_does_not_alert_before_the_window_really_opens(h):
    vid = _setup(h)
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="02:30", end="05:00")
    t = datetime(2027, 10, 3, 3, 10, tzinfo=TZ).timestamp()   # 02:30 does not exist that night
    h.ctx.service.evaluate_conditions(vid, t)
    assert _alerts(h) == []


def test_repeated_hour_when_clocks_go_back_keeps_the_window(h):
    vid = _setup(h)
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="02:30", end="05:00")
    first_0230 = datetime(2027, 4, 4, 2, 30, tzinfo=TZ).timestamp()        # first 02:30 (daylight time)
    h.ctx.service.evaluate_conditions(vid, first_0230 + 40 * 60)           # second 02:10 on the wall clock
    assert len(_alerts(h)) == 1


def test_charging_seen_with_unknown_battery_counts_as_started(h):
    vid = _setup(h)
    h.ctx.db.set_setting(f"charging_seen:{vid}", {"at": datetime(2026, 12, 2, 0, 15, tzinfo=TZ).timestamp()})
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 1, 0, tzinfo=TZ).timestamp())
    assert _alerts(h) == []


def test_window_end_is_the_wall_clock_end_on_clock_change_nights(h):
    vid = _setup(h)
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="00:00", end="06:00")
    # Clocks go back on 4 April 2027: 05:30 is still inside the 00:00-06:00 window.
    h.ctx.service.evaluate_conditions(vid, datetime(2027, 4, 4, 5, 30, tzinfo=TZ).timestamp())
    assert len(_alerts(h)) == 1


def test_no_alert_after_the_window_on_spring_forward_night(h):
    vid = _setup(h)
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="00:00", end="06:00")
    # Clocks go forward on 3 October 2027: 06:30 is after the window.
    h.ctx.service.evaluate_conditions(vid, datetime(2027, 10, 3, 6, 30, tzinfo=TZ).timestamp())
    assert _alerts(h) == []


def test_one_alert_per_window_even_after_the_cooldown(h):
    vid = _setup(h)
    h.ctx.db.set_setting("quiet_hours", {"enabled": False, "start": "22:00", "end": "07:00"})
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="08:00", end="17:00")
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 8, 30, tzinfo=TZ).timestamp())
    h.ctx.db.execute("UPDATE notification_log SET status = 'sent' WHERE rule_kind = 'schedule_not_started'")
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 14, 40, tzinfo=TZ).timestamp())
    assert len(_alerts(h)) == 1


def test_a_moved_window_can_alert_again_the_same_day(h):
    vid = _setup(h)
    h.ctx.db.set_setting("quiet_hours", {"enabled": False, "start": "22:00", "end": "07:00"})
    plan = h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"]
    plan.update(start="08:00", end="17:00")
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 8, 30, tzinfo=TZ).timestamp())
    h.ctx.db.execute("UPDATE notification_log SET status = 'sent' WHERE rule_kind = 'schedule_not_started'")
    plan.update(start="18:00", end="21:00")
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 18, 30, tzinfo=TZ).timestamp())
    assert len(_alerts(h)) == 2


def test_a_delivery_in_progress_blocks_a_second_alert(h):
    vid = _setup(h)
    h.ctx.db.set_setting("quiet_hours", {"enabled": False, "start": "22:00", "end": "07:00"})
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="08:00", end="17:00")
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 8, 30, tzinfo=TZ).timestamp())
    h.ctx.db.execute("UPDATE notification_log SET status = 'sending' WHERE rule_kind = 'schedule_not_started'")
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 8, 30, 5, tzinfo=TZ).timestamp())
    assert len(_alerts(h)) == 1


def test_a_delivery_left_unfinished_by_a_restart_does_not_block_the_window(h):
    vid = _setup(h)
    h.ctx.db.set_setting("quiet_hours", {"enabled": False, "start": "22:00", "end": "07:00"})
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="08:00", end="17:00")
    # An alert for this window left at "sending" by a restart (the notifier stamps rows with the real clock).
    import time as _time
    rid = h.ctx.db.insert("notification_log", {"ts": _time.time() - 3600, "vehicle_id": vid, "rule_kind": "schedule_not_started",
                                               "dedupe_key": "sched:2026-12-02:0800-1700", "title": "t", "body": "b", "status": "sending"})
    from app.service import VehicleService
    svc = h.ctx.service
    VehicleService(svc.db, svc.store, svc.crypto, svc.adapter, svc.notifier)   # the restart closes it
    assert h.ctx.db.one("SELECT status FROM notification_log WHERE id = ?", (rid,))["status"] == "interrupted"
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 15, 0, tzinfo=TZ).timestamp())
    assert len(_alerts(h)) == 2                                     # the window can still alert


def test_an_alert_sent_before_the_upgrade_still_counts(h):
    vid = _setup(h)
    h.ctx.db.set_setting("quiet_hours", {"enabled": False, "start": "22:00", "end": "07:00"})
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="08:00", end="17:00")
    h.ctx.db.insert("notification_log", {"ts": datetime(2026, 12, 2, 8, 25, tzinfo=TZ).timestamp(), "vehicle_id": vid,
                                         "rule_kind": "schedule_not_started", "dedupe_key": "sched:2026-12-02",
                                         "title": "t", "body": "Plugged in, schedule 08:00-17:00, battery 50%.", "status": "sent"})
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 15, 0, tzinfo=TZ).timestamp())
    assert len(_alerts(h)) == 1


def test_an_old_format_alert_does_not_block_a_moved_window(h):
    vid = _setup(h)
    h.ctx.db.set_setting("quiet_hours", {"enabled": False, "start": "22:00", "end": "07:00"})
    h.ctx.db.insert("notification_log", {"ts": datetime(2026, 12, 2, 8, 25, tzinfo=TZ).timestamp(), "vehicle_id": vid,
                                         "rule_kind": "schedule_not_started", "dedupe_key": "sched:2026-12-02",
                                         "title": "t", "body": "Plugged in, schedule 08:00-17:00, battery 50%.", "status": "sent"})
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="18:00", end="21:00")
    h.ctx.service.evaluate_conditions(vid, datetime(2026, 12, 2, 18, 30, tzinfo=TZ).timestamp())
    assert len(_alerts(h)) == 2


def test_an_undeliverable_alert_is_logged_once_not_every_check(h):
    vid = _setup(h)
    h.ctx.db.set_setting("quiet_hours", {"enabled": False, "start": "22:00", "end": "07:00"})
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="08:00", end="17:00")
    t = datetime(2026, 12, 2, 8, 30, tzinfo=TZ).timestamp()
    for i in range(20):                                     # a poll every 5 s with no alert channel set up
        h.ctx.service.evaluate_conditions(vid, t + i * 5)
    assert len(_alerts(h)) == 1 and _alerts(h)[0]["status"] == "no_channel"


def test_a_zero_cooldown_still_does_not_flood(h):
    vid = _setup(h)
    h.ctx.db.set_setting("quiet_hours", {"enabled": False, "start": "22:00", "end": "07:00"})
    h.ctx.db.execute("UPDATE notification_rules SET cooldown_min = 0 WHERE kind = 'schedule_not_started'")
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="08:00", end="17:00")
    t = datetime(2026, 12, 2, 8, 30, tzinfo=TZ).timestamp()
    for i in range(20):
        h.ctx.service.evaluate_conditions(vid, t + i * 5)
    assert len(_alerts(h)) == 1


def test_a_zero_cooldown_in_quiet_hours_does_not_flood(h):
    vid = _setup(h)
    h.ctx.db.set_setting("quiet_hours", {"enabled": True, "start": "00:00", "end": "23:59"})
    h.ctx.db.execute("UPDATE notification_rules SET cooldown_min = 0 WHERE kind = 'schedule_not_started'")
    h.ctx.service._state[vid]["sections"]["schedules"]["charge_plan"].update(start="08:00", end="17:00")
    t = datetime(2026, 12, 2, 8, 30, tzinfo=TZ).timestamp()
    for i in range(20):
        h.ctx.service.evaluate_conditions(vid, t + i * 5)
    assert len(_alerts(h)) == 1 and _alerts(h)[0]["status"] == "quiet"


def test_event_alerts_are_not_held_back_by_the_condition_limit(h):
    import time as _t
    h.vehicle()
    h.ctx.db.set_setting("quiet_hours", {"enabled": False, "start": "22:00", "end": "07:00"})
    n = h.ctx.service.notifier
    n.notify("command_failed", "Lock failed", "x", None, "cmdfail")
    h.ctx.db.execute("UPDATE notification_log SET ts = ts - 240")   # four minutes ago; cooldown is one minute
    n.notify("command_failed", "Flash lights failed", "y", None, "cmdfail")
    assert len(h.ctx.db.query("SELECT * FROM notification_log WHERE rule_kind = 'command_failed'")) == 2
