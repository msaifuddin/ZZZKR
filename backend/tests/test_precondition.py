"""Weekly pre-conditioning (fake adapter; nothing reaches a car)."""

import time
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from app.precondition import ScheduleError, next_runs, start_time, validate

TZ = ZoneInfo("Australia/Sydney")
MONDAY_START = datetime(2030, 12, 2, 7, 20, tzinfo=TZ).timestamp()  # ready 07:30, lead 10


@pytest.fixture
def car(h):
    vid = h.vehicle()
    pre = h.ctx.service.automations.pre
    pre.save_schedules(vid, [{"id": "wk", "name": "Work", "days": ["mon", "tue", "wed", "thu", "fri"],
                              "ready_at": "07:30", "temp": 21, "lead_min": 10, "duration_min": 15}])
    return vid


def pre(h):
    return h.ctx.service.automations.pre


def climate_sent(h):
    return [s for s in h.adapter.sent if s[0] == "ZAF" and any(p["key"] == "AC" for p in s[2]["serviceParameters"])]


def events(h, kind):
    return h.ctx.db.query("SELECT * FROM events WHERE kind = ?", (kind,))


def test_validation():
    with pytest.raises(ScheduleError):
        validate({"days": []})
    with pytest.raises(ScheduleError):
        validate({"days": ["mon"], "ready_at": "25:00"})
    with pytest.raises(ScheduleError):
        validate({"days": ["mon"], "temp": 40})
    s = validate({"days": ["sun", "mon", "xyz"], "ready_at": "7:05"})
    assert s["days"] == ["mon", "sun"] and s["ready_at"] == "07:05"


def test_fires_once_at_start_on_scheduled_day(h, car):
    assert pre(h).evaluate(car, now=MONDAY_START - 60) == []
    assert pre(h).evaluate(car, now=MONDAY_START + 5) == ["wk"]
    sent = climate_sent(h)
    assert len(sent) == 1
    params = {p["key"]: p["value"] for p in sent[0][2]["serviceParameters"]}
    assert params == {"AC": "true", "AC.temp": "21", "AC.duration": "15"}
    assert pre(h).evaluate(car, now=MONDAY_START + 60) == []
    assert len(climate_sent(h)) == 1
    cmd = h.ctx.db.one("SELECT * FROM commands WHERE command = 'climate'")
    assert cmd["user_label"] == "Automation: Air conditioning prestart"


def test_not_on_other_days(h, car):
    saturday = datetime(2026, 12, 5, 7, 21, tzinfo=TZ).timestamp()
    assert pre(h).evaluate(car, now=saturday) == []
    assert climate_sent(h) == []


def test_late_start_is_recorded_as_missed(h, car):
    assert pre(h).evaluate(car, now=MONDAY_START + 11 * 60) == []
    assert climate_sent(h) == []
    assert events(h, "precondition_missed")


def test_skipped_while_driving_or_low_battery(h, car):
    h.adapter.status["basicVehicleStatus"]["engineStatus"] = "engine-running"
    h.ctx.service.poll(car, ["status"])
    assert pre(h).evaluate(car, now=MONDAY_START + 5) == []
    assert "driven" in events(h, "precondition_skipped")[0]["detail"]
    h.adapter.status["basicVehicleStatus"]["engineStatus"] = "engine-off"
    h.adapter.status["additionalVehicleStatus"]["electricVehicleStatus"]["chargeLevel"] = 10
    h.ctx.service.poll(car, ["status"])
    tuesday = MONDAY_START + 86400
    assert pre(h).evaluate(car, now=tuesday + 5) == []
    assert "below" in events(h, "precondition_skipped")[-1]["detail"]
    assert climate_sent(h) == []


def test_skip_next_skips_exactly_one(h, car):
    s = pre(h).schedules(car)[0]
    pre(h).save_schedules(car, [{**s, "skip_next": True}])
    assert pre(h).evaluate(car, now=MONDAY_START + 5) == []
    assert pre(h).schedules(car)[0]["skip_next"] is False
    assert pre(h).evaluate(car, now=MONDAY_START + 86400 + 5) == ["wk"]


def test_already_running_is_skipped(h, car):
    h.adapter.status["additionalVehicleStatus"]["climateStatus"]["preClimateActive"] = True
    h.ctx.service.poll(car, ["status"])
    assert pre(h).evaluate(car, now=MONDAY_START + 5) == []
    assert "already running" in events(h, "precondition_skipped")[0]["detail"]


def _wheel_sent(h):
    return any(x[0] == "ZAF" and any(p["key"] == "SW" for p in x[2]["serviceParameters"]) for x in h.adapter.sent)


def test_steering_heat_follows_a_confirmed_climate_start(h, car):
    def on_send(service_id, command, setting):
        if service_id == "ZAF":  # the car reports the air conditioning on
            h.adapter.status["additionalVehicleStatus"]["climateStatus"]["preClimateActive"] = True
            h.adapter.status["updateTime"] = str(int(time.time() * 1000) + 5000)
    h.adapter.on_send = on_send
    s = pre(h).schedules(car)[0]
    pre(h).save_schedules(car, [{**s, "steering_heat": True}])
    pre(h).evaluate(car, now=MONDAY_START + 5)
    pre(h).evaluate(car, now=MONDAY_START + 20)
    assert _wheel_sent(h)
    assert len(events(h, "precondition_started")) == 1  # announced once, after the car confirmed
    run = pre(h).status(car, now=MONDAY_START + 20)["schedules"][0]["last_run"]
    assert run["confirmed"] is True


def test_no_steering_heat_after_an_unconfirmed_climate_start(h, car):
    s = pre(h).schedules(car)[0]
    pre(h).save_schedules(car, [{**s, "steering_heat": True}])
    pre(h).evaluate(car, now=MONDAY_START + 5)
    pre(h).evaluate(car, now=MONDAY_START + 20)
    assert not _wheel_sent(h)
    assert events(h, "precondition_started") == [] and events(h, "precondition_failed")


def test_new_schedule_does_not_report_past_runs_missed(h):
    vid = h.vehicle()
    pre(h).save_schedules(vid, [{"id": "x", "days": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "ready_at": "00:30"}])
    pre(h).evaluate(vid, now=time.time())
    assert events(h, "precondition_missed") == []


def test_disabled_schedule_does_nothing(h, car):
    s = pre(h).schedules(car)[0]
    pre(h).save_schedules(car, [{**s, "enabled": False}])
    assert pre(h).evaluate(car, now=MONDAY_START + 5) == []


def test_daylight_saving_changeover():
    s = validate({"days": ["sun"], "ready_at": "07:30", "lead_min": 10})
    # Daylight saving starts in Sydney on Sunday 04/10/2026.
    t = next_runs(s, datetime(2026, 10, 3, 12, 0, tzinfo=TZ).timestamp())[0]
    assert datetime.fromtimestamp(t, TZ).strftime("%Y-%m-%d %H:%M %Z") == "2026-10-04 07:20 AEDT"
    assert start_time(s, datetime(2026, 7, 5, tzinfo=TZ)) == datetime(2026, 7, 5, 7, 20, tzinfo=TZ).timestamp()


def test_api(h):
    vid = h.vehicle()
    h.user("op@example.com", "operator")
    c = h.login("op@example.com")
    r = c.put(f"/api/vehicles/{vid}/precondition", json={"schedules": [{"days": [], "ready_at": "07:30"}]})
    assert r.status_code == 400
    r = c.put(f"/api/vehicles/{vid}/precondition", json={"schedules": [{"days": ["mon"], "ready_at": "07:30", "temp": 20}]})
    assert r.status_code == 200
    item = r.json()["schedules"][0]
    assert item["next_ready"] - item["next_start"] == 600
    h.user("viewer@example.com", "viewer")
    v = h.login("viewer@example.com")
    assert v.put(f"/api/vehicles/{vid}/precondition", json={"schedules": []}).status_code == 403
    assert v.get(f"/api/vehicles/{vid}/precondition").status_code == 200



def test_one_status_read_before_the_start_not_one_per_loop(h, car):
    # Codex final pass: in the minute before the start, the 5-second loop must not
    # keep pulling the status read forward.
    due = h.ctx.service._due.setdefault(car, {})
    p = pre(h)
    due["status"] = MONDAY_START + 3600
    p.evaluate(car, MONDAY_START - 150)          # 2.5 min before: ask for one read at start - 60 s
    assert due["status"] == MONDAY_START - 60
    due["status"] = MONDAY_START - 60 + 600      # that read happened; the poller scheduled the next one
    for k in range(12):                          # the last minute, every 5 s
        p.evaluate(car, MONDAY_START - 55 + k * 5)
    assert due["status"] == MONDAY_START - 60 + 600


def test_unknown_battery_level_skips(h, car):
    h.adapter.status["additionalVehicleStatus"]["electricVehicleStatus"].pop("chargeLevel", None)
    h.ctx.service.poll(car, ["status"])
    s = pre(h).schedules(car)[0]
    pre(h).save_schedules(car, [{**s, "min_soc": 0}])
    pre(h).evaluate(car, now=MONDAY_START + 5)
    assert not [x for x in h.adapter.sent if x[0] == "ZAF"]
    assert "battery level" in events(h, "precondition_skipped")[0]["detail"]


def test_start_before_midnight_for_a_ready_time_after_midnight(h):
    vid = h.vehicle()
    every = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
    pre(h).save_schedules(vid, [{"id": "late", "days": every, "ready_at": "00:05", "lead_min": 20, "temp": 22}])
    from app.precondition import start_time
    d = datetime(2026, 12, 2, tzinfo=TZ)
    start = start_time(pre(h).schedules(vid)[0], d)          # 23:45 on 1 December
    # Saving stamps active_from with today's clock, so store one from before the start: the test then does not
    # depend on the day it runs.
    h.ctx.db.set_setting(f"precondition:{vid}", [{**pre(h).schedules(vid)[0], "active_from": start - 3600}])
    pre(h).evaluate(vid, now=start + 5)
    assert [x for x in h.adapter.sent if x[0] == "ZAF"]


def test_a_run_is_announced_once_even_with_two_callers(h, car):
    pre(h).evaluate(car, now=MONDAY_START + 5)
    key, run = next(iter(pre(h)._runs(car).items()))
    stale_a, stale_b = {key: dict(run, settled=False)}, {key: dict(run, settled=False)}
    cmd = {"id": run.get("command_id"), "command": "climate", "status": "verified", "user_id": None}
    sched = pre(h).schedules(car)[0]
    before = len(events(h, "precondition_started"))
    pre(h)._settle(car, stale_a, key, sched, cmd)
    pre(h)._settle(car, stale_b, key, sched, cmd)
    assert len(events(h, "precondition_started")) - before <= 1
    pre(h)._save_runs(car, {key: dict(run, settled=False)})   # an older unsettled copy
    assert pre(h)._runs(car)[key]["settled"] is True           # does not undo the settlement


def test_next_run_includes_a_start_late_last_night():
    every = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
    s = validate({"id": "x", "days": ["tue"], "ready_at": "00:05", "lead_min": 10, "temp": 22})
    tue_ready = datetime(2026, 12, 1, 0, 5, tzinfo=TZ).timestamp()
    assert next_runs(s, tue_ready - 8 * 60)[0] == tue_ready - 10 * 60   # 23:55 Monday, still inside its window


def test_a_settled_copy_never_resets_wheel_sent(h, car):
    pre(h).evaluate(car, now=MONDAY_START + 5)
    key, run = next(iter(pre(h)._runs(car).items()))
    pre(h)._write_runs(car, {key: dict(run, settled=True, confirmed=True, pending=False, wheel_sent=False)})
    pre(h)._save_runs(car, {key: dict(run, settled=False, wheel_sent=True)})   # evaluator sent the wheel meanwhile
    saved = pre(h)._runs(car)[key]
    assert saved["wheel_sent"] is True and saved["settled"] is True


def test_a_run_left_waiting_by_a_restart_is_closed(h, car):
    s = pre(h).schedules(car)[0]
    key = f"{s['id']}:2030-12-02"
    pre(h)._write_runs(car, {key: {"status": "started", "at": MONDAY_START + 1, "command_id": None, "wheel_sent": False, "pending": True}})
    pre(h).evaluate(car, now=MONDAY_START + 400)
    run = pre(h)._runs(car)[key]
    assert run["settled"] is True and run["status"] == "failed" and run["pending"] is False
    assert not [x for x in h.adapter.sent if x[0] == "ZAF"]   # never sent twice


def test_wheel_is_recorded_as_sent_before_it_is_sent(h, car):
    def on_send(service_id, command, setting):
        if service_id == "ZAF" and not any(p["key"] == "SW" for p in setting["serviceParameters"]):
            h.adapter.status["additionalVehicleStatus"]["climateStatus"]["preClimateActive"] = True
            h.adapter.status["updateTime"] = str(int(time.time() * 1000) + 5000)
        if service_id == "ZAF" and any(p["key"] == "SW" for p in setting["serviceParameters"]):
            key = next(iter(pre(h)._runs(car)))
            assert pre(h)._runs(car)[key]["wheel_sent"] is True     # already stored when the command goes out
    h.adapter.on_send = on_send
    s = pre(h).schedules(car)[0]
    pre(h).save_schedules(car, [{**s, "steering_heat": True}])
    pre(h).evaluate(car, now=MONDAY_START + 5)
    pre(h).evaluate(car, now=MONDAY_START + 20)
    assert _wheel_sent(h)


def test_next_run_skips_a_start_from_before_the_save():
    s = validate({"id": "x", "days": ["mon"], "ready_at": "07:30", "lead_min": 10, "temp": 22})
    saved_at = datetime(2030, 12, 2, 7, 25, tzinfo=TZ).timestamp()            # Monday 07:25, start was 07:20
    s["active_from"] = saved_at
    assert next_runs(s, saved_at)[0] > saved_at + 6 * 86400                      # next Monday, not today
