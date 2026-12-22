"""Critical command flows, all against the fake adapter (never the real cloud)."""

import dataclasses
import time

from app import commands
from app.adapters.base import AdapterError, SendResult


def send(h, vid, command, params=None, confirm=False):
    user = h.ctx.sessions.resolve(h.client.cookies.get("evc_session"))
    return h.ctx.service.submit_command(vid, user, command, params or {}, confirm, run_async=False)


def setup(h, role="operator"):
    vid = h.vehicle()
    h.user("op@example.com", role)
    h.login("op@example.com")
    return vid


def test_lock_verified_when_car_reports_new_state(h):
    h.adapter.status["additionalVehicleStatus"]["drivingSafetyStatus"]["centralLockingStatus"] = "0"
    vid = setup(h)

    def on_send(service_id, command, setting):
        h.adapter.status["additionalVehicleStatus"]["drivingSafetyStatus"]["centralLockingStatus"] = "1"
        h.adapter.status["updateTime"] = str(int(time.time() * 1000) + 1000)
    h.adapter.on_send = on_send
    cmd = send(h, vid, "lock")
    assert cmd["status"] == "verified"
    assert h.adapter.sent[0][0] == "RDL"
    ev = h.ctx.db.one("SELECT * FROM events WHERE kind = 'command_ok'")
    assert ev is not None


def short_timeout(monkeypatch, cid="lock"):
    monkeypatch.setitem(commands.CATALOG, cid, dataclasses.replace(commands.CATALOG[cid], verify_timeout=0.05))


def test_accepted_but_state_unchanged_is_not_verified(h, monkeypatch):
    h.adapter.status["additionalVehicleStatus"]["drivingSafetyStatus"]["centralLockingStatus"] = "0"
    vid = setup(h)
    short_timeout(monkeypatch)
    cmd = send(h, vid, "lock")
    assert cmd["status"] == "not_verified"
    assert "previous state" in cmd["message"]
    assert h.ctx.db.one("SELECT * FROM events WHERE kind = 'command_failed'") is not None


def test_already_matching_state_needs_a_fresh_report(h, monkeypatch):
    # Car already locked and its report predates the request: a match alone is not proof.
    h.adapter.status["updateTime"] = str(int((time.time() - 600) * 1000))
    vid = setup(h)
    short_timeout(monkeypatch)
    cmd = send(h, vid, "lock")
    assert cmd["status"] == "not_verified"


def release_boot(h, monkeypatch, open_status, reported_offset_s):
    vid = setup(h)
    short_timeout(monkeypatch, "boot_open")

    def on_send(service_id, command, setting):
        h.adapter.status["additionalVehicleStatus"]["drivingSafetyStatus"]["trunkOpenStatus"] = open_status
        h.adapter.status["updateTime"] = str(int((time.time() + reported_offset_s) * 1000))
    h.adapter.on_send = on_send
    return send(h, vid, "boot_open", confirm=True)


def test_boot_released_but_not_opened_is_not_a_failure(h, monkeypatch):
    cmd = release_boot(h, monkeypatch, "0", 1)
    assert cmd["status"] == "done" and "locked again" in cmd["message"]
    assert h.ctx.db.one("SELECT * FROM events WHERE kind = 'command_failed'") is None


def test_boot_release_without_a_new_report_is_unknown(h, monkeypatch):
    cmd = release_boot(h, monkeypatch, "0", -600)
    assert cmd["status"] == "not_verified" and "not known" in cmd["message"]


def test_boot_opened_after_release_is_verified(h, monkeypatch):
    assert release_boot(h, monkeypatch, "1", 1)["status"] == "verified"


def test_rejected_command(h):
    vid = setup(h)
    h.adapter.send_result = SendResult(False, "037000", "Parameter rejected.")
    cmd = send(h, vid, "flash")
    assert cmd["status"] == "rejected"
    assert "Parameter rejected" in cmd["message"]


def test_network_error(h):
    vid = setup(h)

    def boom(*a):
        raise AdapterError("Zeekr cloud request failed: ConnectionError")
    h.adapter.send_remote = boom
    cmd = send(h, vid, "flash")
    assert cmd["status"] == "error"


def test_unverifiable_command_reports_done(h):
    vid = setup(h)
    cmd = send(h, vid, "honk")
    assert cmd["status"] == "done"
    assert "No state to confirm" in cmd["message"] or "does not report" in cmd["message"]


def test_sensitive_command_requires_confirmation(h):
    vid = setup(h)
    r = h.client.post(f"/api/vehicles/{vid}/commands", json={"command": "unlock"})
    assert r.status_code == 428
    assert h.adapter.sent == []
    r = h.client.post(f"/api/vehicles/{vid}/commands", json={"command": "unlock", "confirm": True})
    assert r.status_code == 200


def test_disabled_and_hidden_commands_rejected(h):
    vid = setup(h)
    # Commands that can not work on this car or account are not offered at all.
    for gone in ("boot_close", "boot_power_open", "seat_heat_driver", "defrost_on", "panic", "parking_comfort_off"):
        assert h.client.post(f"/api/vehicles/{vid}/commands", json={"command": gone, "confirm": True}).status_code == 404
    assert h.client.post(f"/api/vehicles/{vid}/commands", json={"command": "nope"}).status_code == 404
    assert h.adapter.sent == []


def test_parameter_validation(h):
    vid = setup(h)
    r = h.client.post(f"/api/vehicles/{vid}/commands", json={"command": "charge_limit", "params": {"limit": 30}})
    assert r.status_code == 400
    r = h.client.post(f"/api/vehicles/{vid}/commands", json={"command": "climate", "params": {"on": True, "temp": 45}})
    assert r.status_code == 400
    r = h.client.post(f"/api/vehicles/{vid}/commands", json={"command": "charge_schedule", "params": {"start": "25:00", "end": "06:00"}})
    assert r.status_code == 400


def test_charge_limit_payload_and_rounding(h):
    vid = setup(h)
    send(h, vid, "charge_limit", {"limit": 83})
    sid, command, setting = h.adapter.sent[0]
    assert sid == "RCS"
    assert {"key": "soc", "value": "850"} in setting["serviceParameters"]


def test_one_command_in_flight_per_vehicle(h):
    vid = setup(h)
    h.ctx.db.insert("commands", {"vehicle_id": vid, "command": "lock", "status": "verifying", "requested_at": time.time()})
    r = h.client.post(f"/api/vehicles/{vid}/commands", json={"command": "flash"})
    assert r.status_code == 409


def test_command_rate_limit(h):
    vid = setup(h)
    codes = []
    for _ in range(14):
        codes.append(h.client.post(f"/api/vehicles/{vid}/commands", json={"command": "honk"}).status_code)
        h.ctx.db.execute("UPDATE commands SET status = 'done'")
    assert 429 in codes


def test_audit_records_user(h):
    vid = setup(h)
    send(h, vid, "flash")
    row = h.ctx.db.one("SELECT * FROM commands")
    assert row["user_label"] == "op"
    hist = h.client.get(f"/api/vehicles/{vid}/commands/history").json()
    assert hist[0]["command"] == "flash"


def test_charge_schedule_verified(h):
    vid = setup(h)
    cmd = send(h, vid, "charge_schedule", {"enabled": True, "start": "23:00", "end": "06:00"})
    assert cmd["status"] == "verified"
    assert h.adapter.plan["startTime"] == "23:00"


def test_charge_schedule_is_confirmed_only_with_the_requested_hours():
    # Codex #3: saving 01:00-05:00 must not be confirmed by an unchanged 00:00-06:00 schedule.
    from app.commands import _plan_matches
    state = {"sections": {"schedules": {"charge_plan": {"active": True, "start": "00:00", "end": "06:00"}}}}
    assert _plan_matches(state, {"enabled": True, "start": "01:00", "end": "05:00"}) is False
    assert _plan_matches(state, {"enabled": True, "start": "00:00", "end": "06:00"}) is True
    assert _plan_matches(state, {"enabled": False}) is False
    state["sections"]["schedules"]["charge_plan"]["active"] = False
    assert _plan_matches(state, {"enabled": False}) is True


def test_departure_is_confirmed_only_with_the_requested_time_and_settings():
    # Codex re-check: moving 07:00 -> 08:00 must not be confirmed by the old 07:00 plan.
    from app.commands import _travel_matches
    t7 = 1_800_000_000
    state = {"sections": {"schedules": {"travel_plan": {"active": True, "scheduled_at": t7, "ac": True, "steering_heat": False}}}}
    assert _travel_matches(state, {"enabled": True, "depart_at_ms": (t7 + 3600) * 1000}) is False
    assert _travel_matches(state, {"enabled": True, "depart_at_ms": t7 * 1000, "ac": True, "steering_heat": False}) is True
    assert _travel_matches(state, {"enabled": True, "depart_at_ms": t7 * 1000, "steering_heat": True}) is False


def test_only_one_command_is_reserved_at_a_time(h):
    # Codex re-check: the in-flight check and the reservation are one step.
    vid = h.vehicle()
    h.user()
    svc = h.ctx.service
    from app.security import SessionUser
    user = SessionUser(id=1, email="admin@example.com", name="admin", role="admin", can_view_location=True, csrf="", token_hash="")
    svc.async_commands = True
    import threading
    gate = threading.Event()
    real = svc._run_command
    svc._run_command = lambda *a, **k: gate.wait(2)  # hold the first command "in flight"
    svc.submit_command(vid, user, "flash", {}, confirm=True)
    from app.service import CommandRejected
    try:
        svc.submit_command(vid, user, "flash", {}, confirm=True)
        raise AssertionError("second command should be refused")
    except CommandRejected as exc:
        assert exc.status == 409
    gate.set()
    svc._run_command = real


def test_trips_shown_only_after_a_successful_read(h):
    vid = setup(h)
    state = lambda: h.client.get(f"/api/vehicles/{vid}/state").json()["trips_available"]
    assert state() is False                                     # never checked
    h.ctx.db.set_setting(f"trips_status:{vid}", {"ok": True, "added": 0, "at": 1})
    assert state() is True
    h.ctx.db.set_setting(f"trips_status:{vid}", {"ok": False, "code": "500", "ever_ok": True})
    assert state() is True                                      # a temporary error after a success
    h.ctx.db.set_setting(f"trips_status:{vid}", {"ok": False, "code": "079001", "ever_ok": True})
    assert state() is False                                     # refused for this account


def test_legacy_charging_shortcuts_survive_a_prefs_save(h):
    setup(h)
    r = h.client.put("/api/ui-prefs", json={"theme": "dark", "shortcuts": ["lock", "charge_start", "charge_stop", "defrost_on"]})
    assert r.json()["shortcuts"] == ["lock", "charge"]


def test_restart_closes_commands_whose_check_was_lost(h):
    from app.service import VehicleService
    vid = setup(h)
    cid = h.ctx.db.insert("commands", {"vehicle_id": vid, "command": "lock", "params": "{}", "status": "verifying",
                                       "requested_at": time.time(), "user_label": "x"})
    svc = h.ctx.service
    VehicleService(svc.db, svc.store, svc.crypto, svc.adapter, svc.notifier)   # a fresh start of the server
    row = h.ctx.db.one("SELECT status, message FROM commands WHERE id = ?", (cid,))
    assert row["status"] == "error" and "restarted" in row["message"]


def test_quick_actions_can_be_cleared(h):
    setup(h)
    assert h.client.put("/api/ui-prefs", json={"theme": "dark", "shortcuts": ["none"]}).json()["shortcuts"] == ["none"]
