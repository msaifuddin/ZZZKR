import time

from app.normalize import charge_state, normalise
from app.service import freshness
from tests.conftest import base_status


def norm(status, **extra):
    raw = {"status": status, **extra}
    fetched = {k: time.time() for k in raw}
    return normalise(raw, fetched)


def test_basic_fields():
    s = norm(base_status())["sections"]
    assert s["battery"]["soc"] == 60
    assert s["battery"]["range_km"] == 320
    assert s["security"]["locked"] is True
    assert s["health"]["odometer"] == 1000.0
    assert s["windows"]["any_open"] is False
    assert s["driving"]["state"] == "parked"
    assert s["location"]["lat"] == -33.81


def test_missing_values_are_none_not_defaults():
    s = norm({})["sections"]
    assert s["battery"]["soc"] is None
    assert s["security"]["locked"] is None
    assert s["windows"]["any_open"] is None
    assert s["charging"]["state"] == "unknown"
    assert s["climate"]["seats"]["fr"]["heat"] is None
    assert s["health"]["tyres"]["fl"]["pressure_kpa"] is None


def test_rhd_maps_driver_to_front_right():
    st = base_status(additionalVehicleStatus__drivingSafetyStatus__doorOpenStatusDriver="1")
    s = norm(st)["sections"]
    assert s["security"]["doors"]["fr"]["open"] is True
    assert s["security"]["doors"]["fl"]["open"] is False
    assert s["health"]["tyres"]["fr"]["pressure_kpa"] == 250


def test_window_semantics():
    st = base_status(additionalVehicleStatus__climateStatus__winStatusPassenger="0")
    st["additionalVehicleStatus"]["climateStatus"]["winPosPassenger"] = 40
    s = norm(st)["sections"]
    assert s["windows"]["windows"]["fl"] == {"open": True, "position": 40, "raw_code": "0"}
    assert s["windows"]["any_open"] is True


def test_coordinates_in_milliarcseconds_are_scaled():
    st = base_status()
    st["basicVehicleStatus"]["position"] = {"latitude": -33.81 * 3600000, "longitude": 151.0 * 3600000}
    s = norm(st)["sections"]
    assert round(s["location"]["lat"], 4) == -33.81


def test_charge_states():
    assert charge_state({"chargerState": "2", "statusOfChargerConnection": "1"}, {})[0] == "charging"
    assert charge_state({"chargerState": "25", "statusOfChargerConnection": "1", "chargeLevel": 80}, {})[0] == "plugged"
    assert charge_state({"chargerState": "25", "statusOfChargerConnection": "1", "chargeLevel": 100}, {})[0] == "complete"
    assert charge_state({"statusOfChargerConnection": "0"}, {}) == ("unplugged", False)
    assert charge_state({}, {}) == ("unknown", None)
    assert charge_state({"isPluggedIn": True, "isCharging": True}, {})[0] == "charging"
    # Scheduled charge waiting: cable connected (status 2) but the car reports
    # isPluggedIn=False and chargerState 6. The connection sensor must win.
    assert charge_state(
        {"statusOfChargerConnection": "2", "isPluggedIn": False, "isCharging": False,
         "chargerState": "6", "chargeLevel": "57.0"},
        {"chargePower": "0.0"},
    ) == ("plugged", True)
    # isPluggedIn is only the fallback when the connection field is absent.
    assert charge_state({"isPluggedIn": False}, {})[0] == "unplugged"


def test_limit_scaling():
    s = norm(base_status(), limit={"soc": "850"})["sections"]
    assert s["charging"]["limit"] == 85


def test_freshness_levels():
    now = time.time()
    assert freshness({"available": True, "reported_at": now - 60, "fetched_at": now}, now, now)["level"] == "fresh"
    assert freshness({"available": True, "reported_at": now - 3600, "fetched_at": now}, now, now)["level"] == "aging"
    assert freshness({"available": True, "reported_at": now - 8 * 3600, "fetched_at": now}, now, now)["level"] == "stale"
    assert freshness({"available": False, "reported_at": None, "fetched_at": None}, now, now)["level"] == "unavailable"


def test_stale_state_exposed_by_api(h):
    h.adapter.status = base_status(updateTime=str(int((time.time() - 10 * 3600) * 1000)))
    vid = h.vehicle()
    h.user()
    st = h.login().get(f"/api/vehicles/{vid}/state").json()["state"]
    assert st["freshness"]["level"] == "stale"
    assert st["sections"]["battery"]["freshness"]["level"] == "stale"


def test_fields_match_the_official_app():
    # Single charge-port lid from chargeLidDcAcStatus (1 = open); AC field ignored
    # when present, as the official app does. Real car charging: DcAc=1, Ac=2.
    s = norm(base_status(additionalVehicleStatus__electricVehicleStatus__chargeLidDcAcStatus="1",
                         additionalVehicleStatus__electricVehicleStatus__chargeLidAcStatus="2"))["sections"]
    assert s["charging"]["lid"] == "open"
    assert "lid_ac" not in s["charging"] and "lid_dc" not in s["charging"]
    # Fields the official app never shows are not exposed.
    assert "range_full_km" not in s["battery"] and "range_20_km" not in s["battery"]
    # Fluids: level codes 3/2/1; coolant comes from runningStatus on the AU 7X.
    st = base_status(additionalVehicleStatus__maintenanceStatus__brakeFluidLevelStatus="3",
                     additionalVehicleStatus__maintenanceStatus__washerFluidLevelStatus="1")
    st["additionalVehicleStatus"]["runningStatus"] = {"engineCoolantLevelStatus": "3"}
    h = norm(st)["sections"]["health"]
    assert (h["brake_fluid"], h["coolant"]) == ("ok", "ok")
    # Washer fluid's scale is unknown (car sends 1 with no warning), so it is not exposed.
    assert "washer_fluid" not in h
    # Battery calibration flag: 1 = car wants a full charge to 100%.
    st = base_status(additionalVehicleStatus__electricVehicleStatus__hvBatteryOptimizeFlag="1")
    assert norm(st)["sections"]["battery"]["calibration_needed"] is True
    st = base_status(additionalVehicleStatus__electricVehicleStatus__hvBatteryOptimizeFlag="0")
    assert norm(st)["sections"]["battery"]["calibration_needed"] is False
    # Charging time: real values kept; 2046/2047 sentinels and >24 h mean "calculating".
    for raw, want in ((1121, 1121), (1440, 1440), (1441, None), (2046, None), (2047, None)):
        st = base_status(additionalVehicleStatus__electricVehicleStatus__timeToFullyCharged=str(raw))
        assert norm(st)["sections"]["battery"]["time_to_full_min"] == want, raw



def test_stale_or_contradicted_charging_power_does_not_mean_charging():
    # Codex #2: an old 1.8 kW reading must not override an unplugged connector.
    assert charge_state({"statusOfChargerConnection": "0"}, {"chargePower": "1.8"}) == ("unplugged", False)
    st = base_status(additionalVehicleStatus__electricVehicleStatus__statusOfChargerConnection="1",
                     additionalVehicleStatus__electricVehicleStatus__chargerState="6")
    now = time.time()
    raw = {"status": st, "charging": {"chargePower": "1.8"}}
    stale = normalise(raw, {"status": now, "charging": now - 3600})["sections"]["charging"]
    assert stale["state"] == "plugged"
    fresh = normalise(raw, {"status": now, "charging": now})["sections"]["charging"]
    assert fresh["state"] == "charging"
    # The car's explicit "stopped" code beats a power reading.
    assert charge_state({"statusOfChargerConnection": "1", "chargerState": "25"}, {"chargePower": "1.8"})[0] == "plugged"


def test_12v_placeholder_is_not_a_reading():
    # Real AU 7X payload going into deep sleep: voltage 5.0 with stateOfHealth "0" and empty chargeLevel.
    raw = {"status": {"additionalVehicleStatus": {"maintenanceStatus": {"mainBatteryStatus": {
        "voltage": 5.0, "stateOfHealth": "0", "chargeLevel": ""}}}}}
    st = normalise(raw, {"status": 1000.0})
    assert st["sections"]["battery"]["battery_12v"] is None
    raw["status"]["additionalVehicleStatus"]["maintenanceStatus"]["mainBatteryStatus"]["voltage"] = 13.475
    assert normalise(raw, {"status": 1000.0})["sections"]["battery"]["battery_12v"] == 13.475


def test_windows_closed_only_when_every_window_reports():
    st = base_status()
    w = st["additionalVehicleStatus"]["climateStatus"]
    for k in ("winStatusPassenger", "winStatusDriverRear", "winStatusPassengerRear"):
        w.pop(k, None)
    assert norm(st)["sections"]["windows"]["any_open"] is None  # one closed, three unknown
    w["winStatusDriver"] = "1"
    assert norm(st)["sections"]["windows"]["any_open"] is True  # any reported open is enough


def test_sentry_steering_and_lid_never_guessed():
    from app.normalize import sentry_state
    assert sentry_state({"liveDetectionState": "3"}) is None
    st = base_status(additionalVehicleStatus__climateStatus__steerWhlHeatingSts="7")
    assert norm(st)["sections"]["climate"]["steering_heat"] is None
