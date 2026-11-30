"""Test fixtures. No test ever talks to the real Zeekr cloud: dangerous actions
go to an in-memory fake adapter whose responses each test controls."""

from __future__ import annotations

import copy
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.adapters.base import AdapterAuthError, AdapterError, SendResult, VehicleInfo
from app.config import Settings
from app.main import create_app
from app.security import hash_password

FAKE_VIN = "TESTVIN0000000042"


def base_status(**over) -> dict:
    now_ms = str(int(time.time() * 1000))
    st = {
        "updateTime": now_ms,
        "basicVehicleStatus": {"engineStatus": "engine-off", "speed": 0,
                               "position": {"latitude": -33.81, "longitude": 151.0, "posCanBeTrusted": True}},
        "additionalVehicleStatus": {
            "electricVehicleStatus": {"chargeLevel": 60, "distanceToEmptyOnBatteryOnly": 320, "chargerState": "0",
                                      "statusOfChargerConnection": "0", "chargeLidDcAcStatus": "2"},
            "maintenanceStatus": {"odometer": 1000.0, "distanceToService": 5000, "daysToService": 100,
                                  "mainBatteryStatus": {"voltage": 12.6},
                                  "tyreStatusDriver": 250, "tyreStatusPassenger": 251, "tyreStatusDriverRear": 260,
                                  "tyreStatusPassengerRear": 261, "tyrePreWarningDriver": "0"},
            "climateStatus": {"interiorTemp": 21.5, "preClimateActive": False, "steerWhlHeatingSts": "2",
                              "winStatusDriver": "2", "winStatusPassenger": "2", "winStatusDriverRear": "2",
                              "winStatusPassengerRear": "2", "curtainPos": 0},
            "drivingSafetyStatus": {"centralLockingStatus": "1", "doorOpenStatusDriver": "0", "doorOpenStatusPassenger": "0",
                                    "doorOpenStatusDriverRear": "0", "doorOpenStatusPassengerRear": "0",
                                    "trunkOpenStatus": "0", "engineHoodOpenStatus": "0"},
        },
    }
    for path, value in over.items():
        cur = st
        parts = path.split("__")
        for p in parts[:-1]:
            cur = cur[p]
        cur[parts[-1]] = value
    return st


class FakeAdapter:
    name = "fake"
    synthetic = False

    def __init__(self):
        self.status = base_status()
        self.charging = {"chargePower": 0}
        self.limit = {"soc": "800"}
        self.plan = {"command": "stop", "startTime": "", "endTime": ""}
        self.travel = {}
        self.modes = {"vstdModeState": "0"}
        self.sent: list[tuple] = []
        self.send_result = SendResult(True, "000000", "")
        self.on_send = None  # callable(service_id, command, setting) -> None
        self.fail_fetch: Exception | None = None
        self.trips: list[dict] = []
        self.connected = 0
        self._logged_in = True

    def connect(self):
        self.connected += 1
        self._logged_in = True

    def reset(self):
        self._logged_in = False

    def list_vehicles(self):
        if isinstance(self.fail_fetch, AdapterAuthError):
            raise self.fail_fetch
        return [VehicleInfo(vin=FAKE_VIN, model="7X", name="Test car")]

    def fetch(self, vin, endpoint):
        if self.fail_fetch:
            raise self.fail_fetch
        return copy.deepcopy({"status": self.status, "charging": self.charging, "limit": self.limit,
                              "charge_plan": self.plan, "travel_plan": self.travel, "modes": self.modes}[endpoint])

    def send_remote(self, vin, service_id, command, setting):
        self.sent.append((service_id, command, setting))
        if self.on_send and self.send_result.accepted:
            self.on_send(service_id, command, setting)
        return self.send_result

    def set_charge_plan(self, vin, command, start_time, end_time):
        self.sent.append(("plan", command, start_time, end_time))
        self.plan = {"command": command, "startTime": start_time, "endTime": end_time}
        return SendResult(True)

    def set_travel_plan(self, vin, command, scheduled_time, ac, steering_heat):
        self.travel = {"command": command, "scheduledTime": scheduled_time}
        return SendResult(True)

    def journey_log(self, vin, days=30, page_size=50, end_time_ms=0):
        if isinstance(self.fail_fetch, AdapterError):
            raise self.fail_fetch
        return {"data": self.trips}

    def trackpoints(self, vin, report_time, trip_id):
        return [{"latitude": -33.8, "longitude": 151.0}, {"latitude": -33.7, "longitude": 151.1}]

    def connection_info(self):
        return {"adapter": "fake", "configured": True, "logged_in": self._logged_in, "last_error": ""}


def make_settings(tmp_path: Path, mode: str = "live") -> Settings:
    return Settings(mode=mode, data_dir=tmp_path, secret_key="test-secret-key-0123456789", setup_token="setup-token",
                    disable_poller=True, static_dir=tmp_path / "nostatic")


class Harness:
    def __init__(self, tmp_path: Path, adapter=None):
        self.tmp = tmp_path
        self.adapter = adapter or FakeAdapter()
        self.app = create_app(make_settings(tmp_path), adapter=self.adapter, start_poller=False)
        self.ctx = self.app.state.ctx
        self.ctx.service.sleep = lambda s: None
        self.ctx.service.async_commands = False
        self.ctx.service.verify_timeout_override = 0.3
        self.ctx.service.polling = lambda: {"parked_s": 600, "active_s": 120, "charging_s": 600, "driving_s": 60, "slow_s": 3600,
                                            "modes_s": 1800, "trips_s": 3600, "verify_interval_s": 0}
        self.client = TestClient(self.app)
        self.client.__enter__()

    def user(self, email="admin@example.com", role="admin", password="correct-horse-9") -> dict:
        self.ctx.db.insert("users", {"email": email, "name": email.split("@")[0], "password_hash": hash_password(password),
                                     "role": role, "created_at": time.time()})
        return {"email": email, "password": password}

    def login(self, email="admin@example.com", password="correct-horse-9") -> TestClient:
        r = self.client.post("/api/auth/login", json={"email": email, "password": password})
        assert r.status_code == 200, r.text
        self.client.headers["x-csrf-token"] = r.json()["csrf"]
        return self.client

    def vehicle(self) -> int:
        self.ctx.service.sync_vehicles()
        vid = self.ctx.service.vehicles()[0]["id"]
        self.ctx.service.poll(vid, ["status", "charging", "limit", "charge_plan", "modes"])
        return vid

    def close(self):
        self.client.__exit__(None, None, None)
        self.ctx.db.close()


@pytest.fixture
def h(tmp_path):
    harness = Harness(tmp_path)
    yield harness
    harness.close()
