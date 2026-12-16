"""Cooldowns, quiet hours, the morning summary and the cloud connection alerts (same cases as
cloudflare/test/notifications.test.ts). Nothing is delivered: _send_all is replaced."""

import json
import threading
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from app import notify as notify_mod
from app.notify import Notifier, ensure_rules, list_rules

TZ = ZoneInfo("Australia/Sydney")


def at(day, hour, minute=0, month=7):
    return datetime(2026, month, day, hour, minute, tzinfo=TZ).timestamp()


class Night:
    def __init__(self, h, monkeypatch):
        self.h, self.db, self.n = h, h.ctx.db, h.ctx.notifier
        self.now, self.result, self.sent = at(10, 12), "ok", []
        self._threads = []
        outer = self

        class Clock:
            @staticmethod
            def time():
                return outer.now

        class Held(threading.Thread):
            """A delivery that only runs when the test calls flush()."""
            def start(self):
                outer._threads.append(self)

        class Threading:
            Thread = Held
            Lock = threading.Lock
        monkeypatch.setattr(notify_mod, "time", Clock)
        monkeypatch.setattr(notify_mod, "threading", Threading)
        monkeypatch.setattr(Notifier, "_send_all", self._send_all)
        self.hook(True)
        self.quiet()

    def _send_all(self, title, body):
        if not self.n._has_channel():
            return {}
        self.sent.append((title, body))
        return {"webhook": self.result}

    def hook(self, enabled):
        self.db.set_setting("notify_channels", {"webhook": {"enabled": enabled, "url": "https://hook.example.com/"}})

    def quiet(self, **kw):
        self.db.set_setting("quiet_hours", {"enabled": True, "start": "22:00", "end": "07:00", **kw})

    def flush(self):
        while self._threads:
            self._threads.pop(0).run()

    def log(self, kind):
        return self.db.query("SELECT * FROM notification_log WHERE rule_kind = ? ORDER BY id", (kind,))

    def unlocked(self, ts, vid=1):
        self.now = ts
        return self.n.notify("left_unlocked", "7X: Car left unlocked", "x", vid, "left_unlocked")

    def check(self, ts):
        self.now = ts
        return self.n.check_summary()

    def alerts(self):
        """Three suppressed alerts in one night (one repeated)."""
        assert self.unlocked(at(10, 23, 5)) == "quiet"
        self.now = at(11, 1, 30)
        assert self.n.notify("window_open_parked", "7X: Window open", "x", 1, "window_open") == "quiet"
        assert self.unlocked(at(11, 3)) == "quiet"


@pytest.fixture
def s(h, monkeypatch):
    return Night(h, monkeypatch)


# ---- cooldown
def test_a_sent_alert_holds_back_repeats_for_the_whole_cooldown(s):
    assert s.unlocked(at(10, 12)) == "sent"
    s.flush()
    assert s.unlocked(at(10, 13, 59)) == "duplicate"
    assert s.unlocked(at(10, 14, 1)) == "sent"


def test_cooldown_counts_per_vehicle(s):
    assert [s.unlocked(at(10, 12), v) for v in (1, 2, None)] == ["sent"] * 3
    s.flush()
    assert [s.unlocked(at(10, 12, 30), v) for v in (1, 2, None)] == ["duplicate"] * 3


def test_sends_as_soon_as_quiet_hours_end(s):
    assert s.unlocked(at(11, 6)) == "quiet"
    assert s.unlocked(at(11, 6, 30)) == "duplicate"
    assert s.unlocked(at(11, 7)) == "sent"
    s.flush()
    assert [r["status"] for r in s.log("left_unlocked")] == ["quiet", "sent"]


def test_sends_once_the_rule_may_break_through_quiet_hours(s):
    assert s.unlocked(at(11, 2)) == "quiet"
    s.db.execute("UPDATE notification_rules SET bypass_quiet = 1 WHERE kind = 'left_unlocked'")
    assert s.unlocked(at(11, 2, 1)) == "sent"


def test_sends_as_soon_as_a_channel_is_set_up(s):
    s.hook(False)
    s.unlocked(at(10, 12))
    s.flush()
    assert s.log("left_unlocked")[0]["status"] == "no_channel"
    assert s.unlocked(at(10, 12, 30)) == "duplicate"
    s.hook(True)
    assert s.unlocked(at(10, 12, 30)) == "sent"
    s.flush()
    assert len(s.sent) == 1


def test_failed_condition_alert_retries_after_ten_minutes(s):
    s.result = "http 500"
    s.unlocked(at(10, 12))
    s.flush()
    assert s.unlocked(at(10, 12, 9)) == "duplicate"
    assert s.unlocked(at(10, 12, 11)) == "sent"
    s.flush()
    s.db.execute("UPDATE notification_rules SET cooldown_min = 0")
    assert [s.unlocked(at(10, 23, m)) for m in (0, 9, 11)] == ["quiet", "duplicate", "quiet"]


# ---- cloud connection
def test_cloud_error_breaks_through_quiet_hours_but_recovery_does_not(s):
    s.now = at(11, 2)
    s.n.on_event(None, {"kind": "cloud_error", "title": "Cloud connection failing", "detail": {"message": "No answer"}})
    s.now = at(11, 2, 20)
    s.n.on_event(None, {"kind": "cloud_restored", "title": "Cloud connection restored", "detail": {"down_for_s": 1200}})
    s.flush()
    assert s.sent == [("Cloud connection failing", "No answer")]
    assert [(r["status"], r["body"]) for r in s.log("cloud_restored")] == [("quiet", "Down for about 20 min")]


def test_new_rules_reach_an_existing_install_and_keep_the_owners_choices(s):
    s.db.execute("DELETE FROM notification_rules WHERE kind = 'cloud_restored'")
    s.db.execute("UPDATE notification_rules SET enabled = 0, bypass_quiet = 0 WHERE kind = 'cloud_error'")
    ensure_rules(s.db)
    rules = {r["kind"]: (r["enabled"], r["bypass_quiet"], r["condition"]) for r in list_rules(s.db)}
    assert rules["cloud_error"] == (False, False, False)
    assert rules["cloud_restored"] == (True, False, False)


# ---- morning summary
def test_summary_is_off_by_default(s):
    s.alerts()
    assert s.n.quiet()["morning_summary"] is False
    assert s.check(at(11, 7)) is None and s.log("quiet_summary") == []


def test_one_summary_after_quiet_hours(s):
    s.quiet(morning_summary=True)
    s.alerts()
    assert s.check(at(11, 6, 59)) is None
    assert s.check(at(11, 7)) == "sent"
    assert s.check(at(11, 7)) is None  # still being delivered
    s.flush()
    assert s.sent == [("3 alerts during quiet hours", "23:05 7X: Car left unlocked (2 times)\n01:30 7X: Window open")]
    assert [s.check(t) for t in (at(11, 7, 1), at(11, 7, 30), at(11, 9, 59))] == [None] * 3
    s.n = Notifier(s.db, s.h.ctx.store)  # after a restart
    assert s.check(at(11, 8)) is None
    s.db.execute("DELETE FROM settings WHERE key = 'quiet_summary'")
    assert s.check(at(11, 8)) is None  # the history alone is enough
    assert s.check(at(12, 7)) is None  # nothing new the next night


def test_changed_quiet_hours_do_not_repeat_alerts(s):
    s.quiet(morning_summary=True)
    s.alerts()
    s.check(at(11, 7))
    s.flush()
    s.quiet(morning_summary=True, end="08:00")
    assert s.check(at(11, 8)) is None


def test_earlier_nights_are_left_out_when_first_turned_on(s):
    s.alerts()
    s.quiet(morning_summary=True)
    s.unlocked(at(11, 23))
    assert s.check(at(12, 7)) == "sent"
    s.flush()
    assert s.sent[0][0] == "1 alert during quiet hours"


def test_failed_summary_retries_for_three_hours(s):
    s.quiet(morning_summary=True)
    s.alerts()
    s.result = "http 500"
    s.check(at(11, 7))
    s.flush()
    assert s.check(at(11, 7, 9)) is None
    assert s.check(at(11, 10, 1)) is None  # too late to be a morning summary
    s.result = "ok"
    assert s.check(at(11, 7, 11)) == "sent"
    s.flush()
    assert [r["status"] for r in s.log("quiet_summary")] == ["failed", "sent"]
    assert s.check(at(11, 7, 30)) is None


def test_summary_waits_for_a_channel(s):
    s.quiet(morning_summary=True)
    s.hook(False)
    s.alerts()
    assert s.check(at(11, 7)) is None and s.log("quiet_summary") == []
    s.hook(True)
    assert s.check(at(11, 8)) == "sent"


def test_summary_for_quiet_hours_within_one_day(s):
    s.quiet(start="09:00", end="17:00", morning_summary=True)
    s.unlocked(at(10, 10))
    assert s.check(at(10, 16, 59)) is None
    assert s.check(at(10, 17)) == "sent"


@pytest.mark.parametrize("month,day", [(10, 4), (4, 5)])  # Sydney clocks go forward, and back
def test_summary_across_a_clock_change(s, month, day):
    s.quiet(morning_summary=True)
    assert s.unlocked(at(day - 1, 22, month=month)) == "quiet"
    assert s.check(at(day, 6, 59, month)) is None
    assert s.check(at(day, 7, month=month)) == "sent"


def test_long_summary_stays_short(s):
    s.quiet(morning_summary=True)
    s.now = at(11, 1)
    for i in range(12):
        s.n.notify("command_failed", f"{i} {'x' * 300}", "x", 1, str(i))
    s.check(at(11, 7))
    row = s.log("quiet_summary")[0]
    assert row["title"] == "12 alerts during quiet hours"
    assert len(row["body"].split("\n")) == 9 and row["body"].endswith("and 4 more in Activity")
    assert len(row["body"]) < 1000


def test_service_loop_runs_the_summary_even_when_the_poll_crashes(h, monkeypatch):
    svc, calls = h.ctx.service, []

    def crash():
        raise RuntimeError("poll")

    def summary():
        calls.append(1)
        svc._stop.set()
        svc._wake.set()
        raise RuntimeError("summary")  # must not end the loop either
    monkeypatch.setattr(svc, "tick", crash)
    monkeypatch.setattr(h.ctx.notifier, "check_summary", summary)
    svc._loop()
    assert calls == [1]


# ---- settings
def test_quiet_hours_route_saves_and_keeps_the_summary_choice(h):
    h.user()
    c = h.login()

    def put(**extra):
        return c.put("/api/notifications/quiet", json={"enabled": True, "start": "21:00", "end": "06:00", **extra}).status_code

    def saved():
        return c.get("/api/settings").json()["quiet_hours"]
    assert put() == 200
    assert saved() == {"enabled": True, "start": "21:00", "end": "06:00", "morning_summary": False}
    assert put(morning_summary=True) == 200 and put() == 200
    assert saved()["morning_summary"] is True
    assert put(morning_summary="yes") == 422 and put(morning_summary=1) == 422
    assert put(end="24:00") == 422 and put(start="12:60") == 422
    assert c.put("/api/notifications/quiet", json=saved()).status_code == 200  # what the settings page sends back
    assert put(morning_summary=False) == 200
    assert saved()["morning_summary"] is False


def test_summary_is_hidden_from_users_without_location_access(h):
    h.user("nl@example.com", "viewer")
    h.ctx.db.execute("UPDATE users SET can_view_location = 0")
    h.ctx.db.insert("notification_log", {"ts": 1, "rule_kind": "quiet_summary", "title": "1 alert during quiet hours",
                                         "body": "23:05 7X: Arrived at Home", "status": "sent", "channels": json.dumps({})})
    assert h.login("nl@example.com").get("/api/notifications/log").json() == []
