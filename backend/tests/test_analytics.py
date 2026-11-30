import time
from datetime import datetime

from app.adapters.base import AdapterError
from app.analytics import (DEFAULT_TARIFFS, ChargeTracker, estimate_cost, ingest_cloud_trips, rate_at,
                           summarise_trips, trip_rows)
from app.normalize import normalise
from tests.conftest import base_status

TZ = __import__("zoneinfo").ZoneInfo("Australia/Sydney")


def state_at(ts, soc, charging, plugged=True, power=7.0, lat=-33.81, lon=151.0):
    st = base_status(updateTime=str(int(ts * 1000)))
    ev = st["additionalVehicleStatus"]["electricVehicleStatus"]
    ev["chargeLevel"] = soc
    ev["chargerState"] = "2" if charging else "25"
    ev["statusOfChargerConnection"] = "1" if plugged else "0"
    st["basicVehicleStatus"]["position"] = {"latitude": lat, "longitude": lon}
    raw = {"status": st, "charging": {"chargePower": power if charging else 0}, "limit": {"soc": "800"}}
    return normalise(raw, {k: ts for k in raw})


def test_tou_rate_lookup_crosses_midnight():
    home = DEFAULT_TARIFFS["home"]
    t = datetime(2026, 11, 20, 1, 30, tzinfo=TZ).timestamp()
    assert rate_at(home, t) == (0.12, "Off-peak")
    t = datetime(2026, 11, 20, 18, 0, tzinfo=TZ).timestamp()
    assert rate_at(home, t)[1] == "Peak"
    assert rate_at({"mode": "flat", "flat_rate": 0.3}, t) == (0.3, "Flat")


def test_home_cost_includes_efficiency():
    t = datetime(2026, 11, 20, 1, 0, tzinfo=TZ).timestamp()
    cost, name = estimate_cost({"energy_kwh": 9.0, "started_at": t, "samples": []}, DEFAULT_TARIFFS, True)
    assert cost == round(9.0 / 0.9 * 0.12, 2)
    cost, name = estimate_cost({"energy_kwh": 10.0, "started_at": t, "charge_type": "DC"}, DEFAULT_TARIFFS, False)
    assert cost == 6.5 and name == "Public DC"


def test_charge_session_lifecycle(h):
    vid = h.vehicle()
    db = h.ctx.db
    home = db.insert("places", {"name": "Home", "kind": "home", "lat": -33.81, "lon": 151.0, "radius_m": 150, "created_at": 0})
    places = h.ctx.service.places()
    tr = ChargeTracker(db)
    t0 = datetime(2026, 11, 20, 23, 30, tzinfo=TZ).timestamp()
    assert tr.update(vid, state_at(t0, 40, True), 100, places, DEFAULT_TARIFFS) is None
    tr.update(vid, state_at(t0 + 3600, 47, True), 100, places, DEFAULT_TARIFFS)
    closed = tr.update(vid, state_at(t0 + 7200, 80, False), 100, places, DEFAULT_TARIFFS)
    assert closed["status"] == "completed"
    assert closed["energy_kwh"] == 40.0
    assert closed["place_id"] == home
    assert closed["cost_source"] == "tariff_estimate" and closed["cost"] > 0
    assert closed["charge_type"] == "AC"


def test_interrupted_session(h):
    vid = h.vehicle()
    tr = ChargeTracker(h.ctx.db)
    t0 = time.time() - 3600
    tr.update(vid, state_at(t0, 40, True, power=120), 100, [], DEFAULT_TARIFFS)
    closed = tr.update(vid, state_at(t0 + 900, 55, False), 100, [], DEFAULT_TARIFFS)
    assert closed["status"] == "interrupted"
    assert closed["charge_type"] == "DC"


def test_session_resumes_after_restart(tmp_path):
    from tests.conftest import Harness
    h1 = Harness(tmp_path)
    vid = h1.vehicle()
    ChargeTracker(h1.ctx.db).update(vid, state_at(time.time() - 600, 40, True), 100, [], DEFAULT_TARIFFS)
    h1.close()
    h2 = Harness(tmp_path)
    closed = ChargeTracker(h2.ctx.db).update(vid, state_at(time.time(), 50, False), 100, [], DEFAULT_TARIFFS)
    assert closed is not None and closed["energy_kwh"] == 10.0
    h2.close()


def test_cloud_trip_ingest_and_summary(h):
    vid = h.vehicle()
    now = int(time.time() * 1000)
    trips = [
        {"tripId": 1, "startTime": now - 7200_000, "endTime": now - 5400_000, "traveledDistance": 30.0,
         "electricConsumption": 18.0, "electricRegeneration": 900, "avgSpeed": 60,
         "trackPoints": [{"latitude": -33.81, "longitude": 151.0}, {"latitude": -33.86, "longitude": 151.2}]},
        {"tripId": 2, "startTime": now - 3600_000, "endTime": now - 1800_000, "traveledDistance": 10.0, "electricConsumption": 20.0},
    ]
    assert ingest_cloud_trips(h.ctx.db, vid, trips, []) == 2
    assert ingest_cloud_trips(h.ctx.db, vid, trips, []) == 0  # upsert, no duplicates
    rows = trip_rows(h.ctx.db, vid, 0, time.time() + 1)
    s = summarise_trips(rows)
    assert s["count"] == 2 and s["distance_km"] == 40.0
    assert s["energy_kwh"] == round(30 * 0.18 + 10 * 0.2, 1)
    assert rows[1]["regen_kwh"] == 0.9


def test_sampled_trip_fallback_and_cloud_preference(h):
    vid = h.vehicle()
    svc = h.ctx.service
    st = h.adapter.status
    st["basicVehicleStatus"]["engineStatus"] = "engine-running"
    st["updateTime"] = str(int(time.time() * 1000) + 1)
    svc.poll(vid, ["status"])
    st["basicVehicleStatus"]["engineStatus"] = "engine-off"
    st["additionalVehicleStatus"]["maintenanceStatus"]["odometer"] = 1012.0
    st["additionalVehicleStatus"]["electricVehicleStatus"]["chargeLevel"] = 58
    st["updateTime"] = str(int(time.time() * 1000) + 2)
    svc.poll(vid, ["status"])
    rows = trip_rows(h.ctx.db, vid, 0, time.time() + 10)
    assert len(rows) == 1 and rows[0]["source"] == "sampled"
    assert rows[0]["distance_km"] == 12.0 and rows[0]["energy_kwh"] == 2.0
    # A cloud trip over the same window hides the sampled one.
    t = int(rows[0]["started_at"] * 1000)
    ingest_cloud_trips(h.ctx.db, vid, [{"tripId": 9, "startTime": t, "endTime": t + 60000, "traveledDistance": 12.1}], [])
    rows = trip_rows(h.ctx.db, vid, 0, time.time() + 10)
    assert [r["source"] for r in rows] == ["cloud"]


def test_trip_refusal_keeps_sampling_when_a_drive_is_already_underway(h, monkeypatch):
    def refuse_log(*args, **kwargs):
        raise AdapterError("Trip log refused (079001).", "079001", retryable=False)

    monkeypatch.setattr(h.adapter, "journey_log", refuse_log)
    svc = h.ctx.service
    vid = svc.sync_vehicles()[0]["id"]
    h.user()
    client = h.login()
    path = f"/api/vehicles/{vid}/trips"
    assert client.post(f"{path}/sync").json()["ok"] is False

    h.adapter.status = base_status(basicVehicleStatus__engineStatus="engine-running", basicVehicleStatus__speed=50)
    svc.poll(vid)
    h.adapter.status = base_status(basicVehicleStatus__engineStatus=None, basicVehicleStatus__speed=None)
    svc.poll(vid)
    before_parking = client.get(path).json()
    assert before_parking["cloud_status"]["code"] == "079001"
    assert before_parking["trips"] == []

    h.adapter.status = base_status(additionalVehicleStatus__maintenanceStatus__odometer=1012.0)
    svc.poll(vid)
    svc.poll(vid)
    after_parking = client.get(path).json()
    assert after_parking["cloud_status"]["code"] == "079001"
    assert [(t["source"], t["distance_km"]) for t in after_parking["trips"]] == [("sampled", 12.0)]


def test_trends_endpoint(h):
    vid = h.vehicle()
    h.user()
    r = h.login().get(f"/api/vehicles/{vid}/trends?fields=soc,odometer&range=24h").json()
    assert r["series"]["soc"][0][1] == 60
    assert h.client.get(f"/api/vehicles/{vid}/trends?fields=password").status_code == 400


def test_place_saved_after_session_start_is_matched_and_recosted(h):
    # Real case: midnight scheduled charge started before Home was saved.
    from app.analytics import rematch_places
    vid = h.vehicle()
    db = h.ctx.db
    tr = ChargeTracker(db)
    t0 = datetime(2026, 11, 29, 0, 0, tzinfo=TZ).timestamp()
    tr.update(vid, state_at(t0, 57, True, power=1.8), 100, [], DEFAULT_TARIFFS)
    tr.update(vid, state_at(t0 + 3600, 60, True, power=1.8), 100, [], DEFAULT_TARIFFS)
    closed = tr.update(vid, state_at(t0 + 6 * 3600, 63, False), 100, [], DEFAULT_TARIFFS)
    assert closed["place_id"] is None and closed["tariff_name"] == "Public AC"
    db.insert("places", {"name": "Home", "kind": "home", "lat": -33.81, "lon": 151.0, "radius_m": 50, "created_at": t0 + 360})
    assert rematch_places(db, h.ctx.service.places(), DEFAULT_TARIFFS) == 1
    row = db.one("SELECT place_name, tariff_name, cost FROM charge_sessions")
    assert row["place_name"] == "Home" and row["tariff_name"].startswith("Home") and row["cost"] < closed["cost"]


def test_session_closes_with_a_place_saved_while_it_ran(h):
    vid = h.vehicle()
    db = h.ctx.db
    tr = ChargeTracker(db)
    t0 = datetime(2026, 11, 29, 0, 0, tzinfo=TZ).timestamp()
    tr.update(vid, state_at(t0, 57, True), 100, [], DEFAULT_TARIFFS)
    db.insert("places", {"name": "Home", "kind": "home", "lat": -33.81, "lon": 151.0, "radius_m": 50, "created_at": t0 + 60})
    closed = tr.update(vid, state_at(t0 + 3600, 80, False), 100, h.ctx.service.places(), DEFAULT_TARIFFS)
    assert closed["place_name"] == "Home"


def test_stop_at_schedule_end_is_not_an_early_stop():
    from app.events import detect, stopped_by_schedule
    t = datetime(2026, 11, 29, 6, 1, tzinfo=TZ).timestamp()
    prev = state_at(t - 120, 63.7, True)
    new = state_at(t, 63.8, False)
    for st in (prev, new):
        st["sections"]["schedules"]["charge_plan"].update(active=True, start="00:00", end="06:00")
    assert stopped_by_schedule(new)
    kinds = [e.kind for e in detect(prev, new, [])]
    assert "charging_schedule_end" in kinds and "charging_paused" not in kinds
    new["sections"]["schedules"]["charge_plan"]["end"] = "04:00"  # not at the schedule end
    assert not stopped_by_schedule(new)
    assert "charging_paused" in [e.kind for e in detect(prev, new, [])]


def test_wall_energy_and_cost_come_from_measured_power():
    # Real night: 1.8 kW for 6 h (00:00-06:00), battery 57 -> 63.8 % of 100 kWh, off-peak 8c.
    from app.analytics import estimate_cost, grid_energy
    t0 = datetime(2026, 11, 29, 0, 0, tzinfo=TZ).timestamp()
    samples = [{"ts": t0 + i * 180, "soc": 57 + 6.8 * i / 120, "p": 1.8} for i in range(121)]
    assert grid_energy(samples) == 10.8
    tariffs = {"home": {"name": "Home", "mode": "tou", "efficiency": 0.9,
                        "periods": [{"name": "Off-peak", "start": "00:00", "end": "06:00", "rate": 0.08},
                                    {"name": "Peak", "start": "06:00", "end": "00:00", "rate": 0.48}]}}
    cost, name = estimate_cost({"energy_kwh": 6.8, "started_at": t0, "samples": samples}, tariffs, True)
    assert cost == round(10.8 * 0.08, 2) and name == "Home"  # $0.86, not 6.8 / 0.9 * 0.08 = $0.60


def test_wall_energy_ignores_long_gaps_and_missing_power():
    from app.analytics import grid_energy
    assert grid_energy([{"ts": 0, "soc": 50}, {"ts": 600, "soc": 51}]) is None
    # A 3-hour hole (server down): readings cover too little of the session to give a
    # whole-session figure, so none is reported (cost falls back to the SoC estimate).
    assert grid_energy([{"ts": 0, "p": 2.0}, {"ts": 3 * 3600, "p": 2.0}]) is None



def test_stop_is_recorded_even_when_battery_percent_is_unchanged(h):
    # Codex #4: two 10-minute intervals at 1.8 kW then a stop = 0.6 kWh, not 0.3.
    vid = h.vehicle()
    tr = ChargeTracker(h.ctx.db)
    t0 = datetime(2026, 11, 29, 1, 0, tzinfo=TZ).timestamp()
    tr.update(vid, state_at(t0, 60, True, power=1.8), 100, [], DEFAULT_TARIFFS)
    tr.update(vid, state_at(t0 + 600, 60, True, power=1.8), 100, [], DEFAULT_TARIFFS)
    closed = tr.update(vid, state_at(t0 + 1200, 60, False), 100, [], DEFAULT_TARIFFS)
    assert closed["grid_kwh"] == 0.6


def test_cost_is_split_at_a_tariff_boundary_and_needs_no_soc_gain():
    # Codex #5: 6 kW from 05:55 to 06:05 across 8c -> 48c = 0.5 kWh x 0.08 + 0.5 kWh x 0.48 = $0.28.
    t0 = datetime(2026, 11, 29, 5, 55, tzinfo=TZ).timestamp()
    tariffs = {"home": {"name": "Home", "mode": "tou",
                        "periods": [{"name": "Off-peak", "start": "00:00", "end": "06:00", "rate": 0.08},
                                    {"name": "Peak", "start": "06:00", "end": "00:00", "rate": 0.48}]}}
    samples = [{"ts": t0, "soc": 60, "p": 6.0}, {"ts": t0 + 600, "soc": 60, "p": 0}]
    cost, _ = estimate_cost({"energy_kwh": 0, "started_at": t0, "samples": samples}, tariffs, True)
    assert cost == 0.28


def test_cost_entered_while_charging_survives_the_session_ending(h):
    vid = h.vehicle()
    db = h.ctx.db
    tr = ChargeTracker(db)
    t0 = datetime(2026, 11, 29, 1, 0, tzinfo=TZ).timestamp()
    tr.update(vid, state_at(t0, 50, True, power=7.0), 100, [], DEFAULT_TARIFFS)
    db.execute("UPDATE charge_sessions SET cost = 9.99, cost_source = 'manual'")
    tr.update(vid, state_at(t0 + 600, 51, True, power=7.0), 100, [], DEFAULT_TARIFFS)
    closed = tr.update(vid, state_at(t0 + 1200, 52, False), 100, [], DEFAULT_TARIFFS)
    assert closed["cost"] == 9.99 and closed["cost_source"] == "manual"


def test_tariff_steps_follow_whole_minutes():
    # 05:59:30 -> 06:00:30 at 6 kW: half a minute at 8c, half at 48c.
    from app.analytics import _priced
    t = datetime(2026, 11, 29, 5, 59, 30, tzinfo=TZ).timestamp()
    home = {"mode": "tou", "periods": [{"name": "Off-peak", "start": "00:00", "end": "06:00", "rate": 0.08},
                                        {"name": "Peak", "start": "06:00", "end": "00:00", "rate": 0.48}]}
    assert round(_priced(home, 6.0, t, t + 60), 4) == round(6.0 * 30 / 3600 * 0.08 + 6.0 * 30 / 3600 * 0.48, 4)


def test_coverage_is_measured_over_the_whole_session():
    from app.analytics import grid_energy
    pts = [{"ts": 3300, "p": 2.0}, {"ts": 3600, "p": 0}]  # 5 min of power in a 60-min session
    assert grid_energy(pts) is not None
    assert grid_energy(pts, started_at=0, ended_at=3600) is None


def test_daily_energy_counts_a_drive_once(h):
    from app.analytics import daily_energy
    vid = h.vehicle()
    db = h.ctx.db
    t = datetime(2026, 11, 29, 8, 0, tzinfo=TZ).timestamp()
    for src, ext in (("cloud", "c1"), ("sampled", "s1")):
        db.insert("trips", {"vehicle_id": vid, "source": src, "external_id": ext, "started_at": t, "ended_at": t + 1200,
                            "distance_km": 20.0, "energy_kwh": 4.0})
    day = [d for d in daily_energy(db, vid, t - 3600, t + 7200) if d["drive_kwh"]][0]
    assert day["drive_kwh"] == 4.0 and day["distance_km"] == 20.0


def test_gaps_over_30_minutes_are_not_billed_or_counted():
    from app.analytics import grid_energy
    # 60 min of readings either side of a 31-minute hole: hole excluded entirely.
    # 1 h of readings, a 31-minute hole, 1 h more: covers only 79% -> no whole-session figure.
    short = [{"ts": i * 600, "p": 2.0} for i in range(7)] + [{"ts": 3600 + 1860 + i * 600, "p": 2.0} for i in range(7)]
    assert grid_energy(short) is None
    # 8 h of readings with the same hole: 94% covered; the hole adds nothing (2 kW x 8 h = 16 kWh).
    long = [{"ts": i * 600, "p": 2.0} for i in range(25)] + [{"ts": 14400 + 1860 + i * 600, "p": 2.0} for i in range(25)]
    assert grid_energy(long) == 16.0


def test_manual_cost_saved_during_close_is_kept(h):
    vid = h.vehicle()
    db = h.ctx.db
    tr = ChargeTracker(db)
    t0 = datetime(2026, 11, 29, 1, 0, tzinfo=TZ).timestamp()
    tr.update(vid, state_at(t0, 50, True, power=7.0), 100, [], DEFAULT_TARIFFS)
    real_update = db.update

    def update_then_user_saves(table, key, kv, values):
        real_update(table, key, kv, values)
        if table == "charge_sessions" and "ended_at" in values:  # the owner saves a cost mid-close
            db.execute("UPDATE charge_sessions SET cost = 4.44, cost_source = 'manual'")

    db.update = update_then_user_saves
    closed = tr.update(vid, state_at(t0 + 1200, 52, False), 100, [], DEFAULT_TARIFFS)
    db.update = real_update
    assert closed["cost"] == 4.44 and closed["cost_source"] == "manual"


def test_odometer_distance_uses_first_and_last_reading(tmp_path):
    from app.analytics import odometer_distance
    from app.db import Database
    db = Database(tmp_path / "t.sqlite3")
    db.insert("vehicles", {"vin_hash": "h", "vin_enc": "e", "vin_last4": "0001", "created_at": 0})
    for ts, odo in ((100, 1000.0), (200, None), (300, 1012.5), (400, 1040.0)):
        db.insert("telemetry", {"vehicle_id": 1, "ts": ts, "odometer": odo})
    assert odometer_distance(db, 1, 0, 1000) == {"km": 40.0, "from_ts": 100, "to_ts": 400}
    assert odometer_distance(db, 1, 250, 350) is None  # one reading is not a distance
    assert odometer_distance(db, 1, 500, 600) is None
    # The same car report stored twice (new fetch time, same report time) is one reading, not "0 km".
    for ts in (700, 2600):
        db.insert("telemetry", {"vehicle_id": 1, "ts": ts, "reported_at": 650, "odometer": 1100.0})
    assert odometer_distance(db, 1, 690, 3000) is None
    # A poll inside the range that returns a report from before it does not count.
    db.insert("telemetry", {"vehicle_id": 1, "ts": 5005, "reported_at": 4000, "odometer": 1060.0})
    db.insert("telemetry", {"vehicle_id": 1, "ts": 5100, "reported_at": 5050, "odometer": 1100.0})
    db.insert("telemetry", {"vehicle_id": 1, "ts": 5200, "reported_at": 5150, "odometer": 1100.0})
    assert odometer_distance(db, 1, 5000, 6000)["km"] == 0.0


def test_manual_cost_can_go_back_to_the_estimate(tmp_path):
    from app.analytics import DEFAULT_TARIFFS, reset_cost
    from app.db import Database
    db = Database(tmp_path / "t.sqlite3")
    db.insert("vehicles", {"vin_hash": "h", "vin_enc": "e", "vin_last4": "0001", "created_at": 0})
    sid = db.insert("charge_sessions", {"vehicle_id": 1, "status": "completed", "started_at": 1_800_000_000, "ended_at": 1_800_003_600,
                                        "energy_kwh": 10.0, "charge_type": "AC", "cost": 99.0, "cost_source": "manual", "samples": "[]"})
    reset_cost(db, sid, [], DEFAULT_TARIFFS)
    row = db.one("SELECT cost, cost_source FROM charge_sessions WHERE id = ?", (sid,))
    assert row["cost_source"] == "tariff_estimate" and row["cost"] == round(10.0 * DEFAULT_TARIFFS["public_ac_rate"], 2)


def test_cloud_trips_keep_place_names_but_no_coordinates_when_history_is_off(tmp_path):
    from app.analytics import ingest_cloud_trips
    from app.db import Database
    db = Database(tmp_path / "t.sqlite3")
    db.insert("vehicles", {"vin_hash": "h", "vin_enc": "e", "vin_last4": "0001", "created_at": 0})
    home = {"id": 1, "name": "Home", "kind": "home", "lat": -33.81, "lon": 151.0, "radius_m": 200}
    trip = {"tripId": "t1", "startTime": 1_800_000_000_000, "endTime": 1_800_001_000_000, "distance": 10,
            "startLatitude": -33.81, "startLongitude": 151.0, "endLatitude": -33.81, "endLongitude": 151.0}
    ingest_cloud_trips(db, 1, [trip], [home], keep_location=False)
    row = db.one("SELECT * FROM trips")
    assert row["start_lat"] is None and row["end_lon"] is None and row["start_place"] == "Home"


def test_cloud_trips_older_than_location_retention_keep_no_coordinates(tmp_path):
    from app.analytics import ingest_cloud_trips
    from app.db import Database
    db = Database(tmp_path / "t.sqlite3")
    db.insert("vehicles", {"vin_hash": "h", "vin_enc": "e", "vin_last4": "0001", "created_at": 0})
    trip = {"tripId": "t1", "startTime": 1_800_000_000_000, "endTime": 1_800_001_000_000, "distance": 10,
            "startLatitude": -33.81, "startLongitude": 151.0, "endLatitude": -33.81, "endLongitude": 151.0}
    ingest_cloud_trips(db, 1, [trip], [], keep_location=True, location_cutoff=1_800_000_500)
    assert db.one("SELECT start_lat FROM trips")["start_lat"] is None
