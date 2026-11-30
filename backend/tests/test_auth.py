import time

from app.security import hash_password, verify_password


def test_password_hash_roundtrip():
    h = hash_password("a-long-password-1")
    assert verify_password("a-long-password-1", h)
    assert not verify_password("wrong", h)
    assert not verify_password("x", "garbage")


def test_setup_requires_token_and_only_once(h):
    c = h.client
    assert c.get("/api/bootstrap").json()["needs_setup"] is True
    r = c.post("/api/setup", json={"setup_token": "nope", "email": "a@b.co", "password": "Strong-pass-12"})
    assert r.status_code == 403
    r = c.post("/api/setup", json={"setup_token": "setup-token", "email": "a@b.co", "password": "short"})
    assert r.status_code == 400
    r = c.post("/api/setup", json={"setup_token": "setup-token", "email": "a@b.co", "password": "Strong-pass-12"})
    assert r.status_code == 200
    r = c.post("/api/setup", json={"setup_token": "setup-token", "email": "x@b.co", "password": "Strong-pass-12"})
    assert r.status_code == 409


def test_login_failure_and_rate_limit(h):
    h.user()
    for _ in range(10):
        r = h.client.post("/api/auth/login", json={"email": "admin@example.com", "password": "bad"})
        assert r.status_code == 401
    r = h.client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct-horse-9"})
    assert r.status_code == 429


def test_csrf_required_for_mutations(h):
    h.user()
    c = h.login()
    token = c.headers.pop("x-csrf-token")
    r = c.put("/api/ui-prefs", json={"theme": "dark"})
    assert r.status_code == 403
    c.headers["x-csrf-token"] = token
    assert c.put("/api/ui-prefs", json={"theme": "dark"}).status_code == 200


def test_session_idle_and_absolute_expiry(h):
    h.user()
    c = h.login()
    assert c.get("/api/auth/me").status_code == 200
    # Idle too long.
    h.ctx.db.execute("UPDATE sessions SET last_seen_at = ?", (time.time() - 80 * 3600,))
    assert c.get("/api/auth/me").status_code == 401
    c = h.login()
    h.ctx.db.execute("UPDATE sessions SET expires_at = ?", (time.time() - 1,))
    assert c.get("/api/auth/me").status_code == 401


def test_disabled_user_is_signed_out(h):
    h.user()
    c = h.login()
    h.ctx.db.execute("UPDATE users SET disabled = 1")
    assert c.get("/api/auth/me").status_code == 401


def test_logout_revokes_session(h):
    h.user()
    c = h.login()
    assert c.post("/api/auth/logout").status_code == 200
    assert c.get("/api/auth/me").status_code == 401


def test_roles_gate_commands_and_admin(h):
    vid = h.vehicle()
    h.user("viewer@example.com", "viewer")
    c = h.login("viewer@example.com")
    r = c.post(f"/api/vehicles/{vid}/commands", json={"command": "lock"})
    assert r.status_code == 403
    assert c.get("/api/users").status_code == 403
    assert c.get("/api/cloud").status_code == 403
    assert c.get(f"/api/vehicles/{vid}/state").status_code == 200


def test_location_hidden_for_restricted_user(h):
    vid = h.vehicle()
    h.user("guest@example.com", "viewer")
    h.ctx.db.execute("UPDATE users SET can_view_location = 0 WHERE email = 'guest@example.com'")
    c = h.login("guest@example.com")
    loc = c.get(f"/api/vehicles/{vid}/state").json()["state"]["sections"]["location"]
    assert loc["lat"] is None and loc["hidden"] is True
    assert c.get(f"/api/vehicles/{vid}/location/history").status_code == 403


def test_last_admin_cannot_be_removed(h):
    h.user()
    c = h.login()
    uid = c.get("/api/auth/me").json()["id"]
    assert c.patch(f"/api/users/{uid}", json={"role": "viewer"}).status_code == 400


def test_security_headers(h):
    r = h.client.get("/api/bootstrap")
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["x-frame-options"] == "DENY"
    assert r.headers["cache-control"] == "no-store"


def test_cloud_test_leaves_session_live_so_signed_in_shows_yes(h):
    # Regression: resume_after_credentials() resets the adapter client. If it runs
    # after connect (old order), a successful test reported logged_in=False.
    h.user()
    client = h.login()
    h.adapter.reset()  # start signed out, as after a restart or "forget"
    assert h.adapter.connection_info()["logged_in"] is False
    r = client.post("/api/cloud/test")
    assert r.status_code == 200 and r.json()["ok"] is True
    assert client.get("/api/cloud").json()["logged_in"] is True


def test_health_is_503_when_database_fails(h, monkeypatch):
    assert h.client.get("/api/health").status_code == 200

    def broken(*a, **k):
        raise RuntimeError("disk gone")

    monkeypatch.setattr(h.ctx.db, "scalar", broken)
    r = h.client.get("/api/health")
    assert r.status_code == 503 and r.json()["ok"] is False
