"""Turn raw Zeekr cloud payloads into one normalised vehicle state.

Rules:
- A value the car did not report is None. Nothing is defaulted or guessed.
- Every section carries `reported_at` (when the car says the data is from)
  and `fetched_at` (when this server last received it). The UI uses both.
- Enum meanings come from the community integrations (zeekr-dash and
  zeekr_homeassistant). Where the meaning of a code is not known, the raw code
  is kept in `raw_code` so it can be investigated, and the derived value is None.

Raw field names and code meanings are documented in docs/PARITY_MATRIX.md.
"""

from __future__ import annotations

from typing import Any

SIDES = ("Driver", "Passenger", "DriverRear", "PassengerRear")


# This app targets the Australian 7X, which is right-hand drive: Zeekr's
# "Driver" fields are the front-right corner.
SIDE_MAP = {"Driver": "fr", "Passenger": "fl", "DriverRear": "rr", "PassengerRear": "rl"}


def _num(v: Any) -> float | None:
    if v is None or v == "" or isinstance(v, bool):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f != f:  # NaN
        return None
    return f


def _int(v: Any) -> int | None:
    f = _num(v)
    return int(f) if f is not None else None


def _s(v: Any) -> str | None:
    if v is None:
        return None
    return str(v).strip()


def _ts(v: Any) -> float | None:
    """Zeekr timestamps are epoch milliseconds, sometimes as strings."""
    f = _num(v)
    if f is None or f <= 0:
        return None
    return f / 1000.0 if f > 1e11 else f


def _flag(v: Any, true_codes: tuple[str, ...] = ("1",), false_codes: tuple[str, ...] = ("0",)) -> bool | None:
    if isinstance(v, bool):
        return v
    s = _s(v)
    if s is None or s == "":
        return None
    if s.lower() in ("true",) or s in true_codes:
        return True
    if s.lower() in ("false",) or s in false_codes:
        return False
    return None



def _fluid(v: Any) -> str | None:
    # Level codes (AU 7X and zeekr-dash notes): 3 normal, 2 low, 1 very low. Anything else = not reported.
    # Not used for washerFluidLevelStatus: the AU 7X sends 1 with no washer warning in the car,
    # so that field uses a different, unknown scale and is not shown.
    return {"3": "ok", "2": "low", "1": "critical"}.get(_s(v) or "")


def _volts_12v(v: Any) -> float | None:
    """12 V battery voltage. Under 6 V is a placeholder, not a reading: the AU 7X sent
    voltage 5.0 with stateOfHealth "0" and an empty chargeLevel as it went into deep sleep
    (29/11/2026, minutes after reading 13.5-14.4 V). The telematics unit runs on this battery,
    so it can not report from one that low."""
    f = _num(v)
    return None if f is not None and f < 6 else f


def _lid(v: Any) -> str | None:
    s = _s(v)
    return {"1": "open", "2": "closed"}.get(s or "")


def _window(status: Any, pos: Any) -> dict[str, Any]:
    s = _s(status)
    p = _int(pos)
    if s is None and p is None:
        return {"open": None, "position": None}
    if s == "2":
        is_open: bool | None = False
    elif s in ("0", "1"):
        # zeekr-dash reads "0" as open with a position, the HA integration "1".
        # A reported position of 0 still means closed.
        is_open = (p or 0) > 0 if p is not None else True
    else:
        is_open = (p > 0) if p is not None else None
    return {"open": is_open, "position": p, "raw_code": s}


def _heat_level(v: Any) -> int | None:
    """Seat heat: the status key holds the level directly (0 off, 1-3)."""
    s = _int(v)
    return s if s is not None and 0 <= s <= 3 else None


def _vent_level(sts: Any, detail: Any) -> int | None:
    """Seat ventilation: sts 1 = on with level in detail, sts 2 = off."""
    s = _int(sts)
    if s is None:
        return None
    if s == 2 or s == 0:
        return 0
    if s == 1:
        d = _int(detail)
        return d if d is not None and 1 <= d <= 3 else None
    return None


def sentry_state(modes: dict) -> bool | None:
    """Sentry (guard) mode from the remote-control state endpoint.

    vstdModeState is the authoritative guard-mode field ("1" on, "0" off) and
    carries its own event id; zeekr_homeassistant uses it. zeekr-dash reads
    liveDetectionState, but on a real AU 7X that field reports other sub-states
    (e.g. "3") while the guard mode is off, so it must not be treated as a plain
    on/off flag. Only vstdModeState counts; any other value, or a missing field,
    is unknown (no guessing from liveDetectionState).
    """
    if not modes:
        return None
    v = (_s(modes.get("vstdModeState")) or "").lower()
    return True if v in ("1", "true") else False if v in ("0", "false") else None


def charge_state(ev: dict, chg: dict) -> tuple[str, bool | None]:
    """Return (state, plugged).

    chargerState meanings (HA integration and iOS traces): 1, 2, 15 charging;
    25, 26 stopped. statusOfChargerConnection: 1 connected, 0 not connected.
    """
    # The charger-connection sensor is the authoritative "is the cable in" signal
    # (1/2/3 = a connector is seated, 0 = none). Firmware reports isPluggedIn=False
    # while a *scheduled* charge is still waiting even though the cable is plugged
    # in, so isPluggedIn is only a fallback for when the connection field is absent.
    plugged = _flag(ev.get("statusOfChargerConnection"), true_codes=("1", "2", "3"), false_codes=("0",))
    if plugged is None and isinstance(ev.get("isPluggedIn"), bool):
        plugged = ev["isPluggedIn"]
    if plugged is False:
        return "unplugged", False  # nothing can charge with no cable connected, whatever lagging flags say
    is_charging = ev.get("isCharging")
    code = _s(ev.get("chargerState"))
    power = _num(chg.get("chargePower")) or 0.0
    stopped = code in ("25", "26") and is_charging is not True
    if is_charging is True or code in ("1", "2", "15") or (power > 0.3 and plugged is not False and not stopped):
        return "charging", True if plugged is None else plugged
    if plugged is True:
        soc = _num(ev.get("chargeLevel"))
        if code in ("25", "26") and soc is not None and soc >= 99.5:
            return "complete", True
        return "plugged", True
    if plugged is False:
        return "unplugged", False
    return "unknown", None


def _group(v: Any) -> dict:
    """A group of fields. Anything else in its place (text, a list) counts as not reported."""
    return v if isinstance(v, dict) else {}


def normalise(raw: dict[str, Any], fetched: dict[str, float]) -> dict[str, Any]:
    """Build the normalised state from a bundle of raw endpoint payloads.

    raw keys: status, charging, limit, charge_plan, travel_plan, modes
    fetched: same keys -> epoch seconds this server received each payload.
    """
    status = _group(raw.get("status"))
    add = _group(status.get("additionalVehicleStatus"))
    basic = _group(status.get("basicVehicleStatus"))
    ev = _group(add.get("electricVehicleStatus"))
    maint = _group(add.get("maintenanceStatus"))
    clim = _group(add.get("climateStatus"))
    safety = _group(add.get("drivingSafetyStatus"))
    running = _group(add.get("runningStatus"))
    chg = _group(raw.get("charging"))
    limit = _group(raw.get("limit"))
    modes = _group(raw.get("modes"))
    cplan = _group(raw.get("charge_plan"))
    tplan = _group(raw.get("travel_plan"))
    sm = SIDE_MAP

    st_fetched = fetched.get("status")
    st_reported = _ts(status.get("updateTime")) or _ts(basic.get("updateTime"))

    def section(reported: float | None, fetched_at: float | None, **data: Any) -> dict[str, Any]:
        data["reported_at"] = reported
        data["fetched_at"] = fetched_at
        data["available"] = fetched_at is not None
        return data

    # Battery ---------------------------------------------------------------
    main_batt = _group(maint.get("mainBatteryStatus"))
    battery = section(
        st_reported,
        st_fetched,
        soc=_num(ev.get("chargeLevel")),
        range_km=_num(ev.get("distanceToEmptyOnBatteryOnly")),
        avg_consumption=_num(ev.get("averPowerConsumption")),
        # 1 = the car wants a full charge to 100% to calibrate the battery (the official
        # app then sets the limit to 100% and shows its calibration message).
        calibration_needed=_s(ev.get("hvBatteryOptimizeFlag")) == "1" if ev.get("hvBatteryOptimizeFlag") is not None else None,
        time_to_full_min=_num(ev.get("timeToFullyCharged")),
        battery_12v=_volts_12v(main_batt.get("voltage")),
        battery_12v_soc=_num(main_batt.get("chargeLevel")),
    )
    # The official app treats 2046/2047 (sentinels) and anything over 24 h as
    # "no estimate yet" and shows a calculating message instead of a time.
    ttf = battery["time_to_full_min"]
    if ttf is not None and (ttf >= 2046 or ttf > 1440 or ttf < 0):
        battery["time_to_full_min"] = None

    # Charging --------------------------------------------------------------
    # Charging details older than the status call (e.g. after a failed fetch) must not
    # decide the state: an old 1.8 kW reading would otherwise override "unplugged".
    chg_fresh = (fetched.get("charging") or 0) >= (fetched.get("status") or 0) - 900
    state, plugged = charge_state(ev, chg if chg_fresh else {})
    soc_limit_raw = _num(limit.get("soc"))
    soc_limit = None
    if soc_limit_raw is not None:
        soc_limit = round(soc_limit_raw / 10) if soc_limit_raw > 100 else round(soc_limit_raw)
    power = _num(chg.get("chargePower"))
    charging = section(
        _ts(chg.get("updateTime")) or st_reported,
        fetched.get("charging") or st_fetched,
        state=state,
        plugged=plugged,
        # While charging, a charging-details reading older than the status is unknown,
        # not current power (it would skew supply energy); when not charging it is 0.
        power_kw=(None if state == "charging" and not chg_fresh
                  else 0.0 if state != "charging" and power is not None
                  else power if (power or 0) > 0 else (0.0 if power is not None else None)),
        # Voltage/current only from a charging-details read as fresh as the status.
        voltage=_num(chg.get("chargeVoltage")) if chg_fresh else None,
        current=_num(chg.get("chargeCurrent")) if chg_fresh else None,
        speed_kmh=_num(chg.get("chargeSpeed")),
        limit=soc_limit,
        limit_fetched_at=fetched.get("limit"),
        charge_type=("DC" if (power or 0) > 22 else "AC") if state == "charging" and power else None,
        # One charge-port lid. The official app reads chargeLidDcAcStatus (1 = open)
        # and ignores chargeLidAcStatus; fall back to the AC field only if absent.
        lid=_lid(ev.get("chargeLidDcAcStatus")),
        raw_code=_s(ev.get("chargerState")),
    )

    # Security --------------------------------------------------------------
    doors = {}
    for side in SIDES:
        doors[sm[side]] = {
            "open": _flag(safety.get(f"doorOpenStatus{side}")),
            "locked": _flag(safety.get(f"doorLockStatus{side}"), true_codes=("1",), false_codes=("0", "2")),
        }
    central = _flag(safety.get("centralLockingStatus"), true_codes=("1",), false_codes=("0", "2"))
    sentry = sentry_state(modes)
    security = section(
        st_reported,
        st_fetched,
        locked=central,
        doors=doors,
        boot={"open": _flag(safety.get("trunkOpenStatus")), "locked": _flag(safety.get("trunkLockStatus"), false_codes=("0", "2"))},
        frunk={"open": _flag(safety.get("engineHoodOpenStatus"))},
        park_brake=_flag(safety.get("electricParkBrakeStatus")),
        alarm=_s(safety.get("vehicleAlarm", {}).get("alrmSt")) if isinstance(safety.get("vehicleAlarm"), dict) else None,
        sentry=sentry,
    )
    any_door_open = [d["open"] for d in doors.values() if d["open"] is not None]
    security["any_open"] = (
        any(any_door_open) or bool(security["boot"]["open"]) or bool(security["frunk"]["open"])
        if any_door_open or security["boot"]["open"] is not None
        else None
    )

    # Windows ---------------------------------------------------------------
    windows = {sm[side]: _window(clim.get(f"winStatus{side}"), clim.get(f"winPos{side}")) for side in SIDES}
    curtain_pos = _int(clim.get("curtainPos"))
    curtain_code = _s(clim.get("curtainOpenStatus"))
    sunshade_open = None
    if curtain_pos is not None:
        sunshade_open = curtain_pos > 0
    elif curtain_code in ("1", "2"):
        sunshade_open = curtain_code == "2"
    win_open_flags = [w["open"] for w in windows.values() if w["open"] is not None]
    windows_section = section(
        _ts(clim.get("updateTime")) or st_reported,
        st_fetched,
        windows=windows,
        sunshade={"open": sunshade_open, "position": curtain_pos},
        # Open if any window reports open; closed only when every window reports closed.
        any_open=(True if any(win_open_flags) else False if len(win_open_flags) == len(windows) and windows else None),
    )

    # Climate ---------------------------------------------------------------
    seats = {
        sm["Driver"]: {"heat": _heat_level(clim.get("drvHeatSts")), "vent": _vent_level(clim.get("drvVentSts"), clim.get("drvVentDetail"))},
        sm["Passenger"]: {"heat": _heat_level(clim.get("passHeatingSts")), "vent": _vent_level(clim.get("passVentSts"), clim.get("passVentDetail"))},
        # Rear keys are already physical positions (rear-left / rear-right).
        "rl": {"heat": _heat_level(clim.get("rlHeatingSts")), "vent": _vent_level(clim.get("rlVentSts"), clim.get("rlVentDetail"))},
        "rr": {"heat": _heat_level(clim.get("rrHeatingSts")), "vent": _vent_level(clim.get("rrVentSts"), clim.get("rrVentDetail"))},
    }
    steer = _s(clim.get("steerWhlHeatingSts"))
    climate = section(
        _ts(clim.get("updateTime")) or st_reported,
        st_fetched,
        interior_temp=_num(clim.get("interiorTemp")),
        exterior_temp=_num(clim.get("exteriorTemp")),
        ac_on=_flag(clim.get("preClimateActive")),
        defrost=_flag(clim.get("defrost")) if "defrost" in clim else None,
        steering_heat={"1": True, "2": False}.get(steer or ""),  # AU 7X: 2 = off (seen); other codes unknown
        air_blower=_flag(clim.get("airBlowerActive")),
        seats=seats,
    )

    # Driving / location ----------------------------------------------------
    engine = (_s(basic.get("engineStatus")) or "").lower()
    speed = _num(basic.get("speed"))
    if engine == "engine-running" or (speed or 0) > 3:
        drive_state = "driving"
    elif engine in ("engine-off", "ready", "charging") or speed == 0:
        drive_state = "parked"
    else:
        drive_state = "unknown"
    driving = section(
        st_reported,
        st_fetched,
        state=drive_state,
        speed=speed,
        heading=_num(basic.get("direction")),
        engine_status=engine or None,
        usage_mode=_s(basic.get("usageMode")),
        trip_meter_km=_num(running.get("tripMeter2")) if running.get("tripMeter2") is not None else _num(running.get("tripMeter1")),
        avg_speed=_num(running.get("avgSpeed")),
    )
    pos = _group(basic.get("position"))
    lat = _num(pos.get("latitude"))
    lon = _num(pos.get("longitude"))
    # Some payloads scale coordinates by 3600000 (milliarcseconds).
    if lat is not None and abs(lat) > 90:
        lat = lat / 3600000.0
    if lon is not None and abs(lon) > 180:
        lon = lon / 3600000.0
    if lat == 0 and lon == 0:
        lat = lon = None
    trusted = pos.get("posCanBeTrusted")
    location = section(
        _ts(pos.get("updateTime")) or st_reported,
        st_fetched,
        lat=lat,
        lon=lon,
        altitude=_num(pos.get("altitude")),
        trusted=None if trusted is None else str(trusted).lower() in ("1", "true"),
    )

    # Health ----------------------------------------------------------------
    tyres = {}
    for side in SIDES:
        tyres[sm[side]] = {
            "pressure_kpa": _num(maint.get(f"tyreStatus{side}")),
            "temp_c": _num(maint.get(f"tyreTemp{side}")),
            "warning": _flag(maint.get(f"tyrePreWarning{side}"), true_codes=("1", "2", "3"), false_codes=("0",)),
            "temp_warning": _flag(maint.get(f"tyreTempWarning{side}"), true_codes=("1", "2", "3"), false_codes=("0",)),
        }
    health = section(
        st_reported,
        st_fetched,
        odometer=_num(maint.get("odometer")),
        brake_fluid=_fluid(maint.get("brakeFluidLevelStatus")),
        # The AU 7X sends coolant under runningStatus, not maintenanceStatus.
        coolant=_fluid(running.get("engineCoolantLevelStatus") or maint.get("engineCoolantLevelStatus")),
        tyres=tyres,
    )

    # Modes (remote-control state endpoint) ---------------------------------
    def mode(key: str) -> bool | None:
        return _flag(modes.get(key)) if modes else None

    # `parkingComfortState` is a persistent "enabled/configured" flag: it has
    # read "1" continuously (even while driving, where Parking Comfort cannot
    # run), so it does not indicate whether climate is running now. The real
    # "climate running while parked" signal is climate.ac_on (preClimateActive).
    # We therefore do not report a Parking Comfort on/off mode from this flag.
    modes_section = section(
        None,
        fetched.get("modes"),
        parking_comfort=None,
        camping=mode("campingModeState"),
        car_wash=mode("washCarModeState"),
        overheat_protection=mode("overheatState"),
        visitor=mode("visitorModeState"),
        privacy=mode("privacyMode"),
        journey_log=mode("journalLogState"),
        gps=mode("gpsstate"),
        sentry=sentry_state(modes),
        sentry_codes={"vstdModeState": _s(modes.get("vstdModeState")), "liveDetectionState": _s(modes.get("liveDetectionState"))} if modes else None,
        panic=mode("panicState"),
    )

    # Schedules -------------------------------------------------------------
    schedules = section(
        None,
        fetched.get("charge_plan") or fetched.get("travel_plan"),
        charge_plan={
            "active": (_s(cplan.get("command")) == "start") if cplan else None,
            "start": _s(cplan.get("startTime")) or None,
            "end": _s(cplan.get("endTime")) or None,
            "battery_conditioning": cplan.get("bcTempActive") if cplan else None,
        },
        travel_plan={
            "active": (_s(tplan.get("command")) == "start") if tplan else None,
            "scheduled_at": _ts(tplan.get("scheduledTime")),
            "ac": _flag(tplan.get("ac")) if tplan else None,
            "steering_heat": _flag(tplan.get("bw")) if tplan else None,
        },
    )

    return {
        "fetched_at": st_fetched,
        "reported_at": st_reported,
        "sections": {
            "battery": battery,
            "charging": charging,
            "security": security,
            "windows": windows_section,
            "climate": climate,
            "driving": driving,
            "location": location,
            "health": health,
            "modes": modes_section,
            "schedules": schedules,
        },
    }


def telemetry_row(state: dict[str, Any]) -> dict[str, Any]:
    """Flatten a normalised state into one telemetry history row."""
    s = state["sections"]
    tyres = s["health"]["tyres"]
    loc = s["location"]
    lat, lon = (loc["lat"], loc["lon"]) if loc.get("trusted") is not False else (None, None)
    plugged = s["charging"]["plugged"]
    locked = s["security"]["locked"]
    return {
        "ts": state["fetched_at"],
        "reported_at": state["reported_at"],
        "soc": s["battery"]["soc"],
        "range_km": s["battery"]["range_km"],
        "odometer": s["health"]["odometer"],
        "interior_temp": s["climate"]["interior_temp"],
        "exterior_temp": s["climate"]["exterior_temp"],
        "charge_power_kw": s["charging"]["power_kw"],
        "charge_state": s["charging"]["state"],
        "plugged": None if plugged is None else int(plugged),
        "drive_state": s["driving"]["state"],
        "speed": s["driving"]["speed"],
        "lat": lat,
        "lon": lon,
        "locked": None if locked is None else int(locked),
        "tyre_fl": tyres["fl"]["pressure_kpa"],
        "tyre_fr": tyres["fr"]["pressure_kpa"],
        "tyre_rl": tyres["rl"]["pressure_kpa"],
        "tyre_rr": tyres["rr"]["pressure_kpa"],
        "battery_12v": s["battery"]["battery_12v"],
    }
