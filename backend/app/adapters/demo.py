"""Demo adapter: a simulated 7X that speaks the same raw payload shapes as the
Zeekr cloud, so demo mode exercises the real normaliser, poller, command and
verification code. Every value here is synthetic.

Demo mode uses its own database file, so none of this can mix with real data.
"""

from __future__ import annotations

import math
import random
import threading
import time
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from .base import AdapterError, SendResult, VehicleInfo

TZ = ZoneInfo("Australia/Sydney")
DEMO_VIN = "DEMO0SYNTHETIC007"  # 17 chars, clearly not a real VIN

# Synthetic places around Sydney (not anyone's real address).
HOME = (-33.8121, 151.0035)
PLACES = {
    "home": HOME,
    "office": (-33.8688, 151.2070),
    "shops": (-33.7969, 151.1832),
    "dc_charger": (-33.8830, 151.2060),
    "beach": (-33.8915, 151.2767),
    "gym": (-33.8290, 151.0810),
}
BATTERY_KWH = 100.0


def _ms(ts: float) -> str:
    return str(int(ts * 1000))


class SimulatedCar:
    def __init__(self, seed: int = 7):
        self.rng = random.Random(seed)
        self.lock = threading.RLock()
        now = time.time()
        self.soc = 72.0
        self.limit = 90
        self.odometer = 18432.0
        self.locked = True
        self.doors = {k: False for k in ("Driver", "Passenger", "DriverRear", "PassengerRear")}
        self.trunk_open = False
        self.trunk_locked = True
        self.hood_open = False
        self.windows = {k: 0 for k in ("Driver", "Passenger", "DriverRear", "PassengerRear")}
        self.curtain = 0
        self.ac_on = False
        self.ac_temp = 22
        self.ac_until = 0.0
        self.steer_heat = False
        self.seat_heat = {"drv": 0, "pass": 0, "rl": 0, "rr": 0}
        self.plugged = True
        self.charging = False
        self.charge_power = 0.0
        self.lid_ac_open = False
        self.sentry = False
        self.parking_comfort = False
        self.interior = 21.0
        self.position = HOME
        self.last_tick = now
        self.update_time = now - 240
        self.pending: list[tuple[float, Any]] = []
        self.charge_plan = {"command": "start", "startTime": "23:00", "endTime": "06:00", "bcCycleActive": False, "bcTempActive": False}
        self.travel_plan = {"command": "stop", "scheduledTime": "", "ac": "true", "bw": "0"}
        self.tyres = {"Driver": 248.0, "Passenger": 251.0, "DriverRear": 262.0, "PassengerRear": 259.0}

    # -- physics ----------------------------------------------------------
    def tick(self) -> None:
        with self.lock:
            now = time.time()
            dt = max(0.0, now - self.last_tick)
            self.last_tick = now
            for apply_at, fn in list(self.pending):
                if apply_at <= now:
                    fn()
                    self.pending.remove((apply_at, fn))
                    self.update_time = now  # cars push a fresh status after acting
            if self.ac_on and now > self.ac_until:
                self.ac_on = False
            hour = datetime.fromtimestamp(now, TZ).hour + datetime.fromtimestamp(now, TZ).minute / 60
            ambient = 19 + 7 * math.sin((hour - 9) / 24 * 2 * math.pi)
            target = self.ac_temp if self.ac_on else ambient + (6 if 10 <= hour <= 16 and self.curtain > 0 else 2)
            self.interior += (target - self.interior) * min(1.0, dt / (300 if self.ac_on else 1800))
            if self.charging:
                self.charge_power = 7.2 + self.rng.uniform(-0.15, 0.1)
                self.soc = min(100.0, self.soc + self.charge_power * dt / 3600 / BATTERY_KWH * 100 * 0.92)
                if self.soc >= self.limit:
                    self.charging = False
                    self.charge_power = 0.0
            else:
                self.charge_power = 0.0
            # The car reports every few minutes while parked, more often when busy.
            interval = 20 if (self.charging or self.ac_on) else 180
            if now - self.update_time > interval:
                self.update_time = now - self.rng.uniform(0, 8)

    def later(self, seconds: float, fn) -> None:
        self.pending.append((time.time() + seconds, fn))

    # -- payloads -----------------------------------------------------------
    def status(self) -> dict[str, Any]:
        self.tick()
        with self.lock:
            ut = self.update_time
            safety = {
                "centralLockingStatus": "1" if self.locked else "0",
                "trunkOpenStatus": "1" if self.trunk_open else "0",
                "trunkLockStatus": "1" if self.trunk_locked else "0",
                "engineHoodOpenStatus": "1" if self.hood_open else "0",
                "electricParkBrakeStatus": "1",
            }
            for k, v in self.doors.items():
                safety[f"doorOpenStatus{k}"] = "1" if v else "0"
                safety[f"doorLockStatus{k}"] = "1" if self.locked else "0"
            climate = {
                "interiorTemp": round(self.interior, 1),
                "exteriorTemp": round(19 + 7 * math.sin((datetime.now(TZ).hour - 9) / 24 * 2 * math.pi), 1),
                "preClimateActive": self.ac_on,
                "steerWhlHeatingSts": "1" if self.steer_heat else "2",
                "curtainPos": self.curtain,
                "curtainOpenStatus": "2" if self.curtain > 0 else "1",
                "drvHeatSts": str(self.seat_heat["drv"]),
                "passHeatingSts": str(self.seat_heat["pass"]),
                "rlHeatingSts": str(self.seat_heat["rl"]),
                "rrHeatingSts": str(self.seat_heat["rr"]),
                "drvVentSts": "2", "passVentSts": "2",
                "updateTime": _ms(ut),
            }
            for k, pos in self.windows.items():
                climate[f"winStatus{k}"] = "2" if pos == 0 else "0"
                climate[f"winPos{k}"] = pos
            maint = {
                "odometer": round(self.odometer, 1),
                "distanceToService": 11568,
                "daysToService": 214,
                "brakeFluidLevelStatus": "3",
                "engineCoolantLevelStatus": "3",
                "washerFluidLevelStatus": "3",
                "mainBatteryStatus": {"voltage": 12.6 if not self.charging else 14.1, "chargeLevel": 88},
            }
            for k, p in self.tyres.items():
                maint[f"tyreStatus{k}"] = round(p + self.rng.uniform(-1, 1), 0)
                maint[f"tyreTemp{k}"] = round(self.interior - 1 + self.rng.uniform(-1, 1), 0)
                maint[f"tyrePreWarning{k}"] = "0"
                maint[f"tyreTempWarning{k}"] = "0"
            ev = {
                "chargeLevel": round(self.soc, 1),
                "distanceToEmptyOnBatteryOnly": round(self.soc * 5.43),
                "distanceToEmptyOnBattery100Soc": 543,
                "distanceToEmptyOnBattery20Soc": 109,
                "averPowerConsumption": 18.4,
                "chargerState": "2" if self.charging else ("25" if self.plugged else "0"),
                "statusOfChargerConnection": "1" if self.plugged else "0",
                "timeToFullyCharged": round((self.limit - self.soc) / 100 * BATTERY_KWH / 6.6 * 60) if self.charging else 2047,
                "chargeLidDcAcStatus": "1" if self.lid_ac_open else "2",
                "chargeLidDcAcStatus": "1" if self.lid_ac_open else "2",
            }
            return {
                "updateTime": _ms(ut),
                "basicVehicleStatus": {
                    "engineStatus": "engine-off",
                    "usageMode": "0",
                    "speed": 0,
                    "direction": 87,
                    "position": {
                        "latitude": self.position[0], "longitude": self.position[1], "altitude": 41,
                        "posCanBeTrusted": True, "updateTime": _ms(ut),
                    },
                },
                "additionalVehicleStatus": {
                    "electricVehicleStatus": ev,
                    "maintenanceStatus": maint,
                    "climateStatus": climate,
                    "drivingSafetyStatus": safety,
                    "runningStatus": {"avgSpeed": 38, "tripMeter2": 412.6},
                },
            }

    def charging_status(self) -> dict[str, Any]:
        self.tick()
        with self.lock:
            p = self.charge_power
            return {
                "chargePower": round(p, 2),
                "chargeVoltage": 238.0 if p else 0,
                "chargeCurrent": round(p * 1000 / 238 / 1, 1) if p else 0,
                "chargeSpeed": round(p * 5.4) if p else 0,
                "updateTime": _ms(self.update_time),
            }

    def modes(self) -> dict[str, Any]:
        with self.lock:
            return {
                "liveDetectionState": "1" if self.sentry else "0",
                "vstdModeState": "1" if self.sentry else "0",
                "parkingComfortState": "1" if self.parking_comfort else "0",
                "campingModeState": "0", "washCarModeState": "0", "overheatState": "0",
                "visitorModeState": "0", "privacyMode": "0", "journalLogState": "1", "gpsstate": "1",
                "panicState": "0",
            }


class DemoAdapter:
    name = "demo"
    synthetic = True

    def __init__(self, seed: int = 7, delay_range: tuple[float, float] = (3.0, 7.0)):
        self.car = SimulatedCar(seed)
        self.delay_range = delay_range
        self.rng = random.Random(seed + 1)
        self._trips = None
        self.last_ok_at: float | None = None

    def connect(self) -> None:
        return None

    def list_vehicles(self) -> list[VehicleInfo]:
        return [VehicleInfo(vin=DEMO_VIN, model="7X Performance (demo)", colour="Synthetic Aurora Green", name="Demo 7X", shared=True)]

    def fetch(self, vin: str, endpoint: str) -> dict[str, Any]:
        self.last_ok_at = time.time()
        c = self.car
        if endpoint == "status":
            return c.status()
        if endpoint == "charging":
            return c.charging_status()
        if endpoint == "limit":
            return {"soc": str(c.limit * 10)}
        if endpoint == "charge_plan":
            return dict(c.charge_plan)
        if endpoint == "travel_plan":
            return dict(c.travel_plan)
        if endpoint == "modes":
            return c.modes()
        raise AdapterError(f"unknown endpoint {endpoint}", retryable=False)

    def _delay(self) -> float:
        return self.rng.uniform(*self.delay_range)

    def send_remote(self, vin: str, service_id: str, command: str, setting: dict) -> SendResult:
        c = self.car
        params = {p["key"]: p["value"] for p in setting.get("serviceParameters", [])}
        d = self._delay()
        with c.lock:
            if service_id == "RDL":
                c.later(d, lambda: setattr(c, "locked", True))
            elif service_id == "RDU" and params.get("door") == "all":
                c.later(d, lambda: setattr(c, "locked", False))
                # Real cars relock after a while if no door opens.
                c.later(d + 120, lambda: setattr(c, "locked", True))
            elif service_id == "RDU" and params.get("target") == "trunk":
                c.later(d, lambda: (setattr(c, "trunk_locked", False), setattr(c, "trunk_open", True)))
                c.later(d + 60, lambda: (setattr(c, "trunk_open", False), setattr(c, "trunk_locked", True)))
            elif service_id == "RDU" and params.get("target") == "hood":
                c.later(d, lambda: setattr(c, "hood_open", True))
                c.later(d + 60, lambda: setattr(c, "hood_open", False))
            elif service_id == "RDU_2":
                return SendResult(False, "037000", "Parameter rejected. For boot power-open this means the account is not the owner account.")
            elif service_id == "RHL":
                pass  # nothing observable
            elif service_id == "RWS":
                target = params.get("target")
                pos = 100 if command == "start" else 0
                if target == "window":
                    c.later(d + 4, lambda: c.windows.update({k: pos for k in c.windows}))
                else:
                    c.later(d + 6, lambda: setattr(c, "curtain", pos))
            elif service_id == "ZAF":
                if "AC" in params:
                    on = params["AC"] == "true"
                    temp = int(params.get("AC.temp", c.ac_temp))
                    dur = int(params.get("AC.duration", 15))

                    def apply_ac():
                        c.ac_on = on
                        c.ac_temp = temp
                        c.ac_until = time.time() + dur * 60
                    c.later(d, apply_ac)
                if "SW" in params:
                    on = params["SW"] == "true"
                    c.later(d, lambda: setattr(c, "steer_heat", on))
                for code, key in (("SH.11", "drv"), ("SH.19", "pass"), ("SH.21", "rl"), ("SH.29", "rr")):
                    if code in params:
                        lvl = int(params.get(f"{code}.level", 0)) if params[code] == "true" else 0
                        c.later(d, lambda key=key, lvl=lvl: c.seat_heat.__setitem__(key, lvl))
            elif service_id == "RCS":
                if "soc" in params:
                    lim = int(int(params["soc"]) / 10)
                    c.later(1.5, lambda: setattr(c, "limit", lim))
                elif command == "start":
                    if not c.plugged:
                        return SendResult(True, "", "")  # accepted but will not verify
                    c.later(d + 5, lambda: setattr(c, "charging", c.soc < c.limit))
                else:
                    c.later(d, lambda: setattr(c, "charging", False))
            elif service_id in ("RDO", "RDC"):
                c.later(d, lambda: setattr(c, "lid_ac_open", service_id == "RDO"))
            elif service_id == "RSM":
                c.later(d, lambda: setattr(c, "sentry", command == "start"))
            elif service_id == "PCM":
                def _pcm_off(c=c):
                    c.parking_comfort = False
                    c.ac_on = False  # Parking Comfort stopping stops remote climate (ac_on verifies this)
                c.later(d, _pcm_off)
            else:
                return SendResult(False, "unsupported", "The demo car does not simulate this command.")
        return SendResult(True, "000000", "")

    def set_charge_plan(self, vin: str, command: str, start_time: str, end_time: str) -> SendResult:
        c = self.car
        with c.lock:
            c.charge_plan.update({"command": command, "startTime": start_time or c.charge_plan["startTime"],
                                  "endTime": end_time or c.charge_plan["endTime"]})
        return SendResult(True)

    def set_travel_plan(self, vin: str, command: str, scheduled_time: str, ac: bool, steering_heat: bool) -> SendResult:
        c = self.car
        with c.lock:
            c.travel_plan = {"command": command, "scheduledTime": scheduled_time, "ac": "true" if ac else "false",
                             "bw": "1" if steering_heat else "0"}
        return SendResult(True)

    # -- trips ---------------------------------------------------------------
    def _all_trips(self) -> list[dict[str, Any]]:
        if self._trips is None:
            self._trips = generate_trips(days=60, seed=11)
        return self._trips

    def journey_log(self, vin: str, days: int = 30, page_size: int = 50, end_time_ms: int = 0) -> dict[str, Any]:
        end = end_time_ms or int(time.time() * 1000)
        start = end - days * 86_400_000
        rows = [t for t in self._all_trips() if start <= t["startTime"] <= end]
        rows.sort(key=lambda t: t["startTime"], reverse=True)
        return {"total": len(rows), "data": [{k: v for k, v in t.items() if k != "_track"} for t in rows[:page_size]]}

    def trackpoints(self, vin: str, report_time: int, trip_id: str) -> list[dict[str, Any]]:
        for t in self._all_trips():
            if str(t["tripId"]) == str(trip_id):
                return t["_track"]
        return []

    def connection_info(self) -> dict[str, Any]:
        return {"adapter": self.name, "configured": True, "logged_in": True, "region": "DEMO",
                "country_code": "AU", "account": "demo@example.invalid", "last_ok_at": self.last_ok_at,
                "last_error": "", "last_error_code": "", "session_saved_at": None}


def _route(a: tuple[float, float], b: tuple[float, float], rng: random.Random, n: int = 40) -> list[dict[str, float]]:
    """A smooth wiggly synthetic path between two points. Not a real road."""
    pts = []
    perp = (-(b[1] - a[1]), b[0] - a[0])
    amp1, amp2 = rng.uniform(-0.12, 0.12), rng.uniform(-0.05, 0.05)
    for i in range(n + 1):
        t = i / n
        bend = amp1 * math.sin(math.pi * t) + amp2 * math.sin(3 * math.pi * t)
        pts.append({"latitude": round(a[0] + (b[0] - a[0]) * t + perp[0] * bend, 6),
                    "longitude": round(a[1] + (b[1] - a[1]) * t + perp[1] * bend, 6)})
    return pts


def _dist_km(a: tuple[float, float], b: tuple[float, float]) -> float:
    dlat = math.radians(b[0] - a[0])
    dlon = math.radians(b[1] - a[1])
    h = math.sin(dlat / 2) ** 2 + math.cos(math.radians(a[0])) * math.cos(math.radians(b[0])) * math.sin(dlon / 2) ** 2
    return 2 * 6371 * math.asin(math.sqrt(h))


def generate_trips(days: int = 60, seed: int = 11) -> list[dict[str, Any]]:
    """Deterministic synthetic journey log, shaped like the cloud's trip records."""
    rng = random.Random(seed)
    today = datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    trips: list[dict[str, Any]] = []
    odo = 18432.0 - 1600
    tid = 900000
    # Today is left empty so the simulated car (parked at home) matches the history.
    for day in range(days, 0, -1):
        date = today - timedelta(days=day)
        weekday = date.weekday() < 5
        legs: list[tuple[str, str, float]] = []
        if weekday:
            legs += [("home", "office", 7.6 + rng.uniform(0, 1)), ("office", "home", 17.3 + rng.uniform(0, 1.2))]
            if rng.random() < 0.35:
                legs.append(("home", "gym", 19.0 + rng.uniform(0, 1)))
                legs.append(("gym", "home", 20.2 + rng.uniform(0, 0.5)))
        else:
            if rng.random() < 0.8:
                legs += [("home", "shops", 10 + rng.uniform(0, 2)), ("shops", "home", 12.5 + rng.uniform(0, 1))]
            if rng.random() < 0.4:
                legs += [("home", "beach", 14 + rng.uniform(0, 1)), ("beach", "home", 17.5 + rng.uniform(0, 1))]
            if rng.random() < 0.15:
                legs += [("home", "dc_charger", 9 + rng.uniform(0, 1)), ("dc_charger", "home", 10.2)]
        for a, b, hour in legs:
            start = date + timedelta(hours=hour)
            if start > datetime.now(TZ) - timedelta(minutes=30):
                continue
            pa, pb = PLACES[a], PLACES[b]
            dist = round(_dist_km(pa, pb) * rng.uniform(1.25, 1.45), 1)
            speed = rng.uniform(28, 52)
            dur = int(dist / speed * 3600)
            cons = round(rng.uniform(15.5, 22.5) + (2 if b == "beach" else 0), 1)
            tid += 1
            track = _route(pa, pb, rng)
            start_ms = int(start.timestamp() * 1000)
            trips.append({
                "tripId": tid,
                "reportTime": start_ms + dur * 1000 + 60000,
                "startTime": start_ms,
                "endTime": start_ms + dur * 1000,
                "traveledDistance": dist,
                "avgSpeed": round(speed, 1),
                "electricConsumption": cons,
                "electricRegeneration": round(dist * rng.uniform(25, 60)),
                "startOdometer": round(odo, 1),
                "endOdometer": round(odo + dist, 1),
                "trackPoints": [track[0], track[-1]],
                "_track": track,
                "_from": a, "_to": b,
            })
            odo += dist
    return trips
