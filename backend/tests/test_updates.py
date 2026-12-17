"""The update check. GitHub is always faked here."""

import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest

from app import updates as U
from app.version import VERSION


def rel(version, **extra):
    return {"version": version, "date": "2027-01-02", "summary": f"About {version}", "changes": ["One"], **extra}


@pytest.fixture
def github(monkeypatch):
    """What GitHub answers, how often it was asked, and the clock."""
    class Fake:
        calls, now = 0, 1_800_000_000.0

        def answers(self, body, status=200):
            def handler(request):
                self.calls += 1
                assert str(request.url) == U.URL
                if isinstance(body, Exception):
                    raise body
                return httpx.Response(status, content=body if isinstance(body, bytes) else json.dumps(body).encode())
            client = httpx.Client(transport=httpx.MockTransport(handler))
            monkeypatch.setattr(U.httpx, "stream", lambda method, url, **kw: client.stream(method, url, headers=kw["headers"]))
    f = Fake()
    monkeypatch.setattr(U.time, "time", lambda: f.now)
    monkeypatch.setattr(U, "VERSION", "1.0.0")
    return f


def test_version_matches_the_release_list():
    path = Path(__file__).parents[2] / "frontend/src/releases.json"
    assert json.loads(path.read_text())[0]["version"] == VERSION


def test_versions_sort_by_number_with_a_candidate_before_its_release():
    order = ["0.1.0", "0.9.9", "0.10.0", "1.0.0-rc.1", "1.0.0-rc.2", "1.0.0-rc.10", "1.0.0", "1.0.1", "2.0.0"]
    assert sorted(reversed(order), key=U.version_key) == order


@pytest.mark.parametrize("v", ["", "1.0", "v1.0.0", "1.0.0\n", "1.0.0-beta", "1.0.0/../x", "99999.0.0", "١.0.0", None, 1])
def test_refuses_anything_that_is_not_a_version(v):
    assert U.version_key(v) is None


def test_keeps_only_well_formed_entries_and_shortens_long_text():
    out = U.parse_releases([rel("1.0.0"), rel("bad"), None, 7,
                            rel("1.2.0", date="soon", important="yes", summary="x" * 900, changes=["ok", 5, "y" * 900])])
    assert [r["version"] for r in out] == ["1.2.0", "1.0.0"]
    assert out[0]["date"] == "" and out[0]["important"] is False
    assert (len(out[0]["summary"]), len(out[0]["changes"]), len(out[0]["changes"][1])) == (300, 2, 400)
    for bad in ([], {}, None, "x", [rel("nope")]):
        with pytest.raises(ValueError):
            U.parse_releases(bad)


def test_reports_only_newer_versions(h, github):
    github.answers([rel("1.2.0"), rel("1.1.0", important=True), rel("1.0.0"), rel("0.1.0", important=True)])
    s = h.ctx.updates.check()
    assert s["latest"] == "1.2.0" and s["important"] and s["error"] == "" and s["checked_at"] == github.now
    assert [r["version"] for r in s["releases"]] == ["1.2.0", "1.1.0"]


def test_asks_at_most_once_a_day_by_itself(h, github):
    github.answers([rel("1.0.0")])
    u = h.ctx.updates
    u.check(); u.check(); u.check(manual=True)
    assert github.calls == 1
    github.now += 40
    u.check(manual=True)
    assert github.calls == 2
    github.now += 86390
    u.check()
    assert github.calls == 2
    github.now += 11
    assert u.check()["latest"] is None and github.calls == 3


def test_off_means_off_except_for_the_button(h, github):
    github.answers([rel("1.1.0")])
    u = h.ctx.updates
    assert u.set_enabled(False)["enabled"] is False
    u.check()
    assert github.calls == 0
    assert u.check(manual=True)["latest"] == "1.1.0" and u.status()["enabled"] is False


@pytest.mark.parametrize("body,status", [(b"not json", 200), ([], 200), (b"", 500), (b"x" * 300 * 1024, 200), (httpx.ConnectError("offline"), 0)])
def test_keeps_the_last_good_answer(h, github, body, status):
    h.ctx.db.set_setting("updates", {"releases": [rel("1.1.0")], "checked_at": 5})
    github.answers(body, status)
    s = h.ctx.updates.check()
    assert s["latest"] == "1.1.0" and s["checked_at"] == 5 and s["error"].startswith("Could not read")
    h.ctx.updates.check()  # a failure does not make it ask more than once a day
    assert github.calls == 1


def test_a_second_visitor_waits_for_the_running_check(h, monkeypatch):
    started, release = threading.Event(), threading.Event()
    def slow():
        started.set(); release.wait(5)
        return U.parse_releases([rel("99.0.0")])
    monkeypatch.setattr(U, "download", slow)
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(h.ctx.updates.check); started.wait(5)
        second = pool.submit(h.ctx.updates.check); release.set()
        assert first.result(5)["latest"] == second.result(5)["latest"] == "99.0.0"


def test_nothing_published_yet(h, github):
    github.answers(b"", 404)
    assert h.ctx.updates.check()["error"] == "No published release was found."


def test_only_admins_check_or_change_the_setting(h, github):
    github.answers([rel("1.1.0")])
    assert h.client.get("/api/updates").status_code == 401
    h.user("viewer@example.com", "viewer")
    c = h.login("viewer@example.com")
    assert c.get("/api/updates").json()["current"] == "1.0.0"
    assert c.post("/api/updates/check").status_code == 403
    assert c.put("/api/updates", json={"enabled": False}).status_code == 403
    h.user()
    c = h.login()
    assert c.post("/api/updates/check").json()["latest"] == "1.1.0"
    assert c.put("/api/updates", json={"enabled": "no"}).status_code == 422
    assert c.put("/api/updates", json={"enabled": False}).json()["enabled"] is False
