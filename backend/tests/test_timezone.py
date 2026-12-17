"""The saved time zone drives schedules, quiet hours, tariffs, the charging schedule check and dates."""

import time
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from app import localtime
from app.analytics import rate_at
from app.events import stopped_by_schedule
from app.notify import in_quiet_hours
from app.precondition import next_runs, validate

PERTH, ADELAIDE = ZoneInfo("Australia/Perth"), ZoneInfo("Australia/Adelaide")


@pytest.fixture(autouse=True)
def restore_zone():
    yield
    localtime.use(localtime.DEFAULT)


@pytest.mark.parametrize("name", ["Australia/Perth", "Australia/Lord_Howe", "America/Argentina/Buenos_Aires", "Etc/GMT-10", "UTC", "Asia/Calcutta"])
def test_accepts_iana_names(name):
    assert localtime.parse(name).key == name


@pytest.mark.parametrize("name", ["", "Perth", "Australia/Nowhere", "+10:00", "../etc/passwd", "/etc/localtime", "Australia", "America/Argentina",
                                  "Australia/Perth\n", None, 5, "A/" + "b" * 80])
def test_refuses_anything_else(name):
    assert localtime.parse(name) is None


def test_an_unusable_saved_zone_falls_back_to_the_default():
    assert localtime.use("Mars/Base") == "Australia/Sydney"


def test_times_are_read_in_the_chosen_zone():
    localtime.use("Australia/Perth")
    at = lambda h, m=0: datetime(2026, 12, 2, h, m, tzinfo=PERTH).timestamp()
    sched = validate({"days": ["wed"], "ready_at": "07:30", "lead_min": 10})
    assert next_runs(sched, at(1))[0] == at(7, 20)
    quiet = {"enabled": True, "start": "22:00", "end": "07:00"}
    assert in_quiet_hours(quiet, at(6, 59)) and not in_quiet_hours(quiet, at(7))
    tariff = {"mode": "tou", "flat_rate": 0.3, "periods": [{"name": "Night", "start": "23:00", "end": "06:00", "rate": 0.1}]}
    assert rate_at(tariff, at(5, 59)) == (0.1, "Night") and rate_at(tariff, at(6)) == (0.3, "Flat")
    state = {"reported_at": at(6, 5), "sections": {"schedules": {"charge_plan": {"active": True, "end": "06:00"}}}}
    assert stopped_by_schedule(state)
    localtime.use("Australia/Sydney")
    assert not stopped_by_schedule(state)


def test_half_hour_zone_across_both_clock_changes():
    localtime.use("Australia/Adelaide")
    sched = validate({"days": ["sun"], "ready_at": "07:30", "lead_min": 10})
    for y, mo, d in ((2027, 4, 4), (2027, 10, 3)):  # back, and forward
        day = datetime(y, mo, d, 0, 5, tzinfo=ADELAIDE).timestamp()
        assert next_runs(sched, day)[0] == datetime(y, mo, d, 7, 20, tzinfo=ADELAIDE).timestamp()


def test_new_install_takes_the_browser_zone_once(h):
    h.user(); h.login()
    me = h.client.get("/api/auth/me").json()
    assert (me["timezone"], me["timezone_new"]) == ("Australia/Sydney", True)
    assert h.client.put("/api/settings/timezone", json={"timezone": "Australia/Perth"}).json() == {"timezone": "Australia/Perth"}
    me = h.client.get("/api/auth/me").json()
    assert (me["timezone"], me["timezone_new"]) == ("Australia/Perth", False)
    assert h.client.get("/api/settings").json()["timezone"] == "Australia/Perth"
    assert localtime.load(h.ctx.db) == "Australia/Perth"  # what a restart does


def test_existing_install_is_not_new(h):
    h.user(); h.login()
    vid = h.vehicle()
    assert h.client.get("/api/auth/me").json()["timezone_new"] is False
    assert h.client.get(f"/api/vehicles/{vid}/state").json()["timezone"] == "Australia/Sydney"


def test_only_an_admin_sets_a_valid_zone(h):
    h.user(); h.login()
    assert h.client.put("/api/settings/timezone", json={"timezone": "Australia/Nowhere"}).status_code == 422
    h.user("op@example.com", role="operator"); h.login("op@example.com")
    assert h.client.put("/api/settings/timezone", json={"timezone": "Australia/Perth"}).status_code == 403
    assert localtime.tz().key == "Australia/Sydney"


def test_changing_zone_does_not_report_a_start_as_missed(h):
    """07:30 not reached yet in Perth, but hours ago in Sydney: the move is not a missed run."""
    h.user(); h.login()
    vid = h.vehicle()
    pre = h.ctx.service.automations.pre
    localtime.use("Australia/Perth")
    ready = datetime.fromtimestamp(time.time() - 2 * 3600, ZoneInfo("Australia/Sydney")).strftime("%H:%M")
    h.ctx.db.set_setting(f"precondition:{vid}", [{**validate({"days": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "ready_at": ready}),
                                                  "active_from": time.time() - 30 * 86400}])
    h.ctx.db.set_setting(f"precondition_runs:{vid}", {})
    before = pre.schedules(vid)[0]["active_from"]
    h.ctx.service.set_timezone("Australia/Perth")  # no change of zone: the schedule is left alone
    assert pre.schedules(vid)[0]["active_from"] == before
    h.ctx.service.set_timezone("Australia/Sydney")
    pre.evaluate(vid)
    assert pre._runs(vid) == {}
    assert pre.status(vid)["schedules"][0]["next_start"] > time.time()


def test_exports_use_the_zone(h):
    h.user(); h.login()
    vid = h.vehicle()
    ts = datetime(2026, 12, 2, 6, 0, tzinfo=PERTH).timestamp()
    h.ctx.db.insert("events", {"vehicle_id": vid, "ts": ts, "kind": "locked", "category": "security", "title": "Locked"})
    h.client.put("/api/settings/timezone", json={"timezone": "Australia/Perth"})
    rows = h.client.get(f"/api/vehicles/{vid}/export/events.json?range=all").json()["rows"]
    assert "02/12/2026 06:00:00" in [r.get("ts_local") for r in rows]
