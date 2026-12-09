import logging
from types import SimpleNamespace

from app.adapters.demo import DemoAdapter, generate_trips
from app.adapters.zeekr_cloud import ZeekrCloudAdapter, _clean, _mask_email, _send_result
from app.crypto import Crypto, SecretStore
from app.db import Database
from app.logging_setup import RedactingFilter, redact


def test_redaction():
    text = redact('authorization: "eyJhbGciOiJIUzI1NiJ9.abc.def" VIN LJ1EFAUU5RG012345 lat=-33.81234 password=hunter22')
    assert "eyJhbGci" not in text
    assert "LJ1EFAUU5RG012345" not in text and "VIN...2345" in text
    assert "-33.81234" not in text
    assert "hunter22" not in text


def test_filter_applies_to_records():
    rec = logging.LogRecord("x", logging.INFO, "", 0, "token=%s", ("abcdef123456",), None)
    RedactingFilter().filter(rec)
    assert "abcdef123456" not in rec.getMessage()


def test_library_logger_pinned_to_warning():
    from app.logging_setup import setup_logging
    setup_logging("DEBUG")
    assert logging.getLogger("zeekr_ev_api").level == logging.WARNING


def test_cloud_adapter_error_helpers():
    assert _clean("Failed to get vehicle status: {'code': 1, 'token': 'x'}") == "Failed to get vehicle status"
    assert _mask_email("someone@example.com") == "so***@example.com"
    r = _send_result({"success": False, "code": "037000", "msg": "参数错误"})
    assert not r.accepted and "owner account" in r.message
    assert _send_result({"success": True, "code": "000000"}).accepted


def test_cloud_adapter_not_configured(tmp_path):
    store = SecretStore(Database(tmp_path / "d.sqlite3"), Crypto("k" * 24))
    a = ZeekrCloudAdapter(store)
    assert not a.configured()
    info = a.connection_info()
    assert info["configured"] is False and info["account"] == ""


def test_cloud_vehicle_list_uses_model_code_when_model_name_is_missing(monkeypatch):
    rows = [
        {"appModelCode": "CX1E-M"},
        {"appModelCode": "BX1E-A2"},
        {"seriesCode": "EF2"},
        {"modelName": "7X Performance AWD", "appModelCode": "CX1E-M"},
        {"appModelCode": "unrecognised"},
    ]
    cloud = ZeekrCloudAdapter(None)
    client = SimpleNamespace(get_vehicle_list=lambda: [SimpleNamespace(vin="test", data=row) for row in rows])
    monkeypatch.setattr(cloud, "_call", lambda fn: fn(client))

    assert [vehicle.model for vehicle in cloud.list_vehicles()] == ["Zeekr 7X", "Zeekr X", "Zeekr 009", "7X Performance AWD", ""]


def test_demo_adapter_is_synthetic_and_deterministic():
    a = DemoAdapter(delay_range=(0, 0))
    assert a.synthetic is True
    assert a.list_vehicles()[0].vin.startswith("DEMO")
    t1 = [t["tripId"] for t in generate_trips(10, 11)]
    t2 = [t["tripId"] for t in generate_trips(10, 11)]
    assert t1 == t2


def test_demo_mode_uses_separate_database(tmp_path):
    from app.config import Settings
    assert Settings(mode="demo", data_dir=tmp_path).db_path.name == "demo.sqlite3"
    assert Settings(mode="live", data_dir=tmp_path).db_path.name == "zzzkr.sqlite3"
    (tmp_path / "companion.sqlite3").touch()  # pre-rename data folder keeps working
    assert Settings(mode="live", data_dir=tmp_path).db_path.name == "companion.sqlite3"


def test_feature_refusal_is_not_a_connection_error(monkeypatch):
    # Real case: the journey log returns 079001 on a shared account while every
    # other call works. It must not show up as the cloud connection's last error.
    import pytest
    from app.adapters.base import AdapterError
    from app.adapters import zeekr_cloud as zc

    cloud = ZeekrCloudAdapter(None)
    monkeypatch.setattr(cloud, "_ensure", lambda: object())

    def refused(_client):
        raise zc._RefusedError("079001", "[SDK]此接口未被授权，无法访问!")

    monkeypatch.setattr(cloud, "_call", lambda fn: ZeekrCloudAdapter._call(cloud, refused))
    with pytest.raises(AdapterError) as exc:
        cloud.journey_log("VIN")
    assert exc.value.code == "079001"
    assert "Trip log refused (079001)" in str(exc.value) and "SDK" not in str(exc.value)
    assert cloud.last_error == "" and cloud.last_error_code == ""
    assert cloud.last_ok_at is not None


def test_poller_stops_asking_for_a_refused_journey_log(h, monkeypatch):
    from app.adapters.base import AdapterError
    calls = []

    def refuse(*a, **k):
        calls.append(1)
        raise AdapterError("Trip log refused (079001).", "079001", retryable=False)

    monkeypatch.setattr(h.adapter, "journey_log", refuse)
    vid = h.vehicle()
    svc = h.ctx.service
    t0 = 2_000_000_000.0
    svc._due.setdefault(vid, {})["trips"] = 0
    svc.tick(t0)
    assert len(calls) == 1
    for days in (1, 2, 7):  # no automatic retries, even across days
        svc.tick(t0 + days * 86400)
    assert len(calls) == 1
    svc.resume_after_credentials()  # account saved or tested: one new try
    svc.tick(t0 + 8 * 86400)
    assert len(calls) == 2


def test_plugged_but_not_charging_does_not_refetch_charging_details(h, monkeypatch):
    # Waiting for a scheduled charge: status already says "plugged, not charging".
    from tests.conftest import base_status
    h.adapter.status = base_status(additionalVehicleStatus__electricVehicleStatus__statusOfChargerConnection="1",
                                   additionalVehicleStatus__electricVehicleStatus__chargerState="25")
    seen = []
    real = h.adapter.fetch
    monkeypatch.setattr(h.adapter, "fetch", lambda vin, ep: (seen.append(ep), real(vin, ep))[1])
    vid = h.vehicle()
    svc = h.ctx.service
    t0 = 2_000_000_000.0
    svc.tick(t0)
    seen.clear()
    for k in (1, 2):  # two more status polls, 10 min apart (before the 30-min refresh)
        svc.tick(t0 + k * 600)
    assert seen.count("status") == 2 and seen.count("charging") == 0


def test_charging_polls_every_10_minutes_not_every_2(h):
    from app.service import DEFAULT_POLLING
    assert DEFAULT_POLLING["charging_s"] == 600 and DEFAULT_POLLING["slow_s"] == 21600
    from tests.conftest import base_status
    h.adapter.status = base_status(additionalVehicleStatus__electricVehicleStatus__statusOfChargerConnection="1",
                                   additionalVehicleStatus__electricVehicleStatus__chargerState="2")
    vid = h.vehicle()
    assert h.ctx.service.interval_for(vid) == 600



def test_failing_optional_endpoint_backs_off_instead_of_hammering(h, monkeypatch):
    # Codex #1: limit keeps failing while status works. The 5-second loop must not
    # re-request it (and both schedules) every time.
    from app.adapters.base import AdapterError
    seen = []
    real = h.adapter.fetch

    def fetch(vin, ep):
        seen.append(ep)
        if ep == "limit":
            raise AdapterError("limit unavailable")
        return real(vin, ep)

    monkeypatch.setattr(h.adapter, "fetch", fetch)
    vid = h.vehicle()
    svc = h.ctx.service
    t0 = 2_000_000_000.0
    svc._due[vid] = {}
    seen.clear()  # count only the poller's own requests
    for k in range(60):  # five minutes of 5-second loops
        svc.tick(t0 + k * 5)
    assert seen.count("limit") == 1 and seen.count("charge_plan") == 1
    svc.tick(t0 + 901)  # 15-minute back-off, then one retry
    assert seen.count("limit") == 2


def test_temporary_error_keeps_the_journey_log_denial(h, monkeypatch):
    # Codex #6: a failed "Check again" must not restart automatic trip-log requests.
    from app.adapters.base import AdapterError
    vid = h.vehicle()
    svc = h.ctx.service
    h.ctx.db.set_setting(f"trips_status:{vid}", {"ok": False, "code": "079001", "at": 1})

    def flaky(*a, **k):
        raise AdapterError("Zeekr cloud request failed: Timeout", "network")

    monkeypatch.setattr(h.adapter, "journey_log", flaky)
    svc.sync_trips(vid)
    assert h.ctx.db.get_setting(f"trips_status:{vid}")["code"] == "079001"


def test_no_vehicle_found_is_rechecked_every_15_minutes_not_every_loop(tmp_path, monkeypatch):
    from tests.conftest import Harness
    h = Harness(tmp_path)
    calls = []
    monkeypatch.setattr(h.adapter, "list_vehicles", lambda: (calls.append(1), [])[1])
    t0 = 2_000_000_000.0
    for k in range(60):  # five minutes of loops
        h.ctx.service.tick(t0 + k * 5)
    assert len(calls) == 1
    h.ctx.service.tick(t0 + 901)
    assert len(calls) == 2
    h.close()


def test_login_headers_avoid_refused_emulator_values():
    # Zeekr refuses sign-in (checkUserV2, code 1001) for the emulator fingerprint since December 2026.
    from zeekr_ev_api import const

    from app.adapters.zeekr_cloud import ACCEPTED_LOGIN_HEADERS, _use_accepted_login_headers

    _use_accepted_login_headers()
    assert const.DEFAULT_HEADERS["device-name"] == ACCEPTED_LOGIN_HEADERS["device-name"] == "SM-A525F"
    assert "sdk_gphone64_x86_64" not in str(const.DEFAULT_HEADERS)
    assert "com.zeekr.global" not in const.DEFAULT_HEADERS["user-agent"]
