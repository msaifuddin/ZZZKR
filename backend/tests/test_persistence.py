import json
import time

from app.crypto import Crypto, SecretStore
from app.db import Database
from tests.conftest import Harness, base_status


def test_state_survives_restart(tmp_path):
    h1 = Harness(tmp_path)
    vid = h1.vehicle()
    soc = h1.ctx.service.state(vid)["sections"]["battery"]["soc"]
    h1.close()
    h2 = Harness(tmp_path)
    st = h2.ctx.service.state(vid)
    assert st is not None and st["sections"]["battery"]["soc"] == soc
    h2.close()


def test_secrets_encrypted_at_rest(tmp_path):
    db = Database(tmp_path / "x.sqlite3")
    store = SecretStore(db, Crypto("key-one-abcdefghijklmnop"))
    store.set("zeekr_credentials", {"email": "a@b.co", "password": "hunter2-very-secret"})
    raw = db.one("SELECT ciphertext FROM secrets WHERE name = 'zeekr_credentials'")["ciphertext"]
    assert "hunter2" not in raw and "a@b.co" not in raw
    assert store.get("zeekr_credentials")["password"] == "hunter2-very-secret"
    # A different key can not read it and does not crash.
    assert SecretStore(db, Crypto("another-key-zyxwvutsrqpo")).get("zeekr_credentials") is None


def test_vin_never_stored_in_plaintext(h):
    h.vehicle()
    dump = "\n".join(str(r) for r in h.ctx.db.query("SELECT * FROM vehicles"))
    assert "TESTVIN0000000042" not in dump
    assert h.ctx.service.vin(1) == "TESTVIN0000000042"


def test_telemetry_deduplicates_unchanged_reports(h):
    vid = h.vehicle()
    for _ in range(3):
        h.ctx.service.poll(vid, ["status"])
    assert h.ctx.db.scalar("SELECT COUNT(*) FROM telemetry") == 1
    h.adapter.status["updateTime"] = str(int(time.time() * 1000) + 5000)
    h.ctx.service.poll(vid, ["status"])
    assert h.ctx.db.scalar("SELECT COUNT(*) FROM telemetry") == 2


def test_location_history_can_be_disabled(h):
    vid = h.vehicle()
    h.ctx.db.set_setting("prefs", {"store_location_history": False})
    h.adapter.status["updateTime"] = str(int(time.time() * 1000) + 5000)
    h.ctx.service.poll(vid, ["status"])
    row = h.ctx.db.one("SELECT lat FROM telemetry ORDER BY ts DESC LIMIT 1")
    assert row["lat"] is None


def test_migrations_idempotent(tmp_path):
    db = Database(tmp_path / "m.sqlite3")
    v = db.schema_version
    db.migrate()
    assert db.schema_version == v >= 1


def test_backup_download(h):
    h.user()
    c = h.login()
    r = c.get("/api/admin/backup")
    assert r.status_code == 200
    assert r.content[:16] == b"SQLite format 3\x00"


def test_exports_exclude_location_by_default(h):
    vid = h.vehicle()
    h.user()
    c = h.login()
    r = c.get(f"/api/vehicles/{vid}/export/telemetry.csv")
    assert r.status_code == 200
    header = r.text.splitlines()[0]
    assert "lat" not in header.split(",") and "soc" in header
    r = c.get(f"/api/vehicles/{vid}/export/telemetry.json?include_location=true")
    assert "lat" in json.loads(r.text)["rows"][0]


def test_diagnostics_never_include_values(h):
    vid = h.vehicle()
    h.user()
    d = h.login().get("/api/admin/diagnostics").json()
    text = json.dumps(d)
    assert "-33.81" not in text and "TESTVIN" not in text
    assert d["payload_shape"][str(vid)]["status"]["fields"]["basicVehicleStatus"]["position"]["latitude"] == "float"


def test_retention(h):
    from app.analytics import apply_retention
    vid = h.vehicle()
    h.ctx.db.execute("UPDATE telemetry SET ts = ?", (time.time() - 400 * 86400,))
    res = apply_retention(h.ctx.db, 730, 365, 0)
    assert res["locations"] == 1
    assert h.ctx.db.one("SELECT lat FROM telemetry")["lat"] is None
    _ = base_status, vid
