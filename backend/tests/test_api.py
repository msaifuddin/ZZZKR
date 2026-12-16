import time
import json


def _viewer_without_location(h):
    h.user("nl@example.com", "viewer")
    h.ctx.db.execute("UPDATE users SET can_view_location = 0 WHERE email = 'nl@example.com'")
    return h.login("nl@example.com")


def test_place_names_hidden_from_users_without_location_access(h):
    vid = h.vehicle()
    h.ctx.db.insert("places", {"name": "Café Park", "kind": "favourite", "lat": -33.8, "lon": 151.0, "radius_m": 150, "created_at": 0})
    h.ctx.service.record_event(vid, {"kind": "auto_sentry", "category": "security", "title": "Auto Sentry: disarming",
                                     "detail": {"message": "Parked at Café Park."}})
    h.ctx.service.record_event(vid, {"kind": "place_arrived", "category": "location", "title": "Arrived at Café Park",
                                     "detail": {"place": "Café Park"}})
    h.ctx.service.record_event(vid, {"kind": "locked", "category": "security", "title": "Car locked", "detail": {}})
    h.ctx.db.insert("notification_log", {"ts": time.time(), "vehicle_id": vid, "rule_kind": "place_arrived",
                                         "dedupe_key": "x", "title": "Arrived at Café Park", "body": "b", "status": "sent"})
    c = _viewer_without_location(h)
    rows = c.get(f"/api/vehicles/{vid}/events?limit=20").json()
    assert [r["kind"] for r in rows] == ["locked"]                      # other events still shown, unchanged
    assert c.get(f"/api/vehicles/{vid}/events?q=Caf").json() == []      # search can not find them either
    assert "Caf" not in c.get(f"/api/vehicles/{vid}/export/events.csv").text
    assert "Caf" not in json.dumps(c.get(f"/api/vehicles/{vid}/export/events.json").json())
    h.ctx.db.insert("notification_log", {"ts": time.time() - 5, "vehicle_id": vid, "rule_kind": "car_moved",
                                         "dedupe_key": "y", "title": "Car started driving", "body": "b", "status": "sent"})
    log = c.get("/api/notifications/log?limit=1").json()              # hidden rows do not use up the limit
    assert [r["title"] for r in log] == ["Car started driving"]


def test_private_places_are_not_listed_for_non_admins(h):
    h.vehicle()
    h.ctx.db.insert("places", {"name": "Secret", "kind": "favourite", "lat": -33.8, "lon": 151.0, "radius_m": 150, "private": 1, "created_at": 0})
    h.ctx.db.insert("places", {"name": "Shops", "kind": "favourite", "lat": -33.7, "lon": 151.1, "radius_m": 150, "private": 0, "created_at": 0})
    h.user("v@example.com", "viewer")
    names = [p["name"] for p in h.login("v@example.com").get("/api/places").json()]
    assert names == ["Shops"]


def test_command_export_with_mixed_rows(h):
    vid = h.vehicle()
    h.ctx.db.insert("commands", {"vehicle_id": vid, "command": "lock", "params": "{}", "status": "not_verified", "requested_at": time.time() - 200, "user_label": "x"})
    h.ctx.db.insert("commands", {"vehicle_id": vid, "command": "lock", "params": "{}", "status": "verified", "requested_at": time.time() - 100,
                                 "verified_at": time.time() - 90, "user_label": "x"})
    h.user()
    r = h.login().get(f"/api/vehicles/{vid}/export/commands.csv")
    assert r.status_code == 200 and "verified_at_local" in r.text.splitlines()[0]


def test_vehicle_artwork_survives_reported_colour_change(h):
    vid = h.vehicle()
    h.user()
    client = h.login()
    path = f"/api/vehicles/{vid}"
    assert client.patch(path, json={"artwork_colour": "Forest Green"}).status_code == 200
    h.ctx.db.update("vehicles", "id", vid, {"colour": "707"})
    vehicle = client.get(path + "/state").json()["vehicle"]
    assert vehicle["colour"] == "707"
    assert vehicle["artwork_colour"] == "Forest Green"
    assert client.patch(path, json={"artwork_colour": ""}).status_code == 200
    assert client.get(path + "/state").json()["vehicle"]["artwork_colour"] == ""
