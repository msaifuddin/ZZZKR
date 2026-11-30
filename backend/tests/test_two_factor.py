import time

from app import twofactor as tf
from app.twofactor import code_at, current_step, match_step


def test_totp_matches_rfc6238_vectors():
    # RFC 6238 appendix B, SHA-1 key "12345678901234567890"; apps show the last 6 digits.
    secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    assert code_at(secret, 59 // 30) == "287082"
    assert code_at(secret, 1111111109 // 30) == "081804"
    assert code_at(secret, 1234567890 // 30) == "005924"
    assert code_at(secret, 2000000000 // 30) == "279037"


def test_match_step_allows_one_step_of_drift_and_refuses_replay():
    secret = tf.new_secret()
    now = 1_800_000_000
    step = current_step(now)
    assert match_step(secret, code_at(secret, step), now=now) == step
    assert match_step(secret, code_at(secret, step - 1), now=now) == step - 1
    assert match_step(secret, code_at(secret, step + 2), now=now) is None
    assert match_step(secret, code_at(secret, step), after_step=step, now=now) is None
    assert match_step(secret, "12345", now=now) is None
    assert match_step(secret, code_at(secret, step)[:3] + " " + code_at(secret, step)[3:], now=now) == step


def test_recovery_codes_are_unique_and_readable():
    codes = tf.new_recovery_codes()
    assert len(set(codes)) == tf.RECOVERY_CODE_COUNT
    assert all(len(c) == 11 and c[5] == "-" and tf.looks_like_recovery_code(c) for c in codes)
    assert not any(ch in "".join(codes) for ch in "01ilo")


def _enrol(h, client, password="correct-horse-9"):
    r = client.post("/api/auth/2fa/setup", json={"password": password})
    assert r.status_code == 200, r.text
    setup = r.json()
    assert setup["uri"].startswith("otpauth://totp/ZZZKR%3A")
    assert setup["qr_svg"].startswith("<svg")
    secret = setup["secret"]
    assert client.post("/api/auth/2fa/enable", json={"code": "000000" if code_at(secret, current_step()) != "000000" else "111111"}).status_code == 400
    step = current_step()
    r = client.post("/api/auth/2fa/enable", json={"code": code_at(secret, step)})
    assert r.status_code == 200, r.text
    return secret, step, r.json()["recovery_codes"]


def test_setup_needs_password_and_secret_is_encrypted(h):
    h.user()
    client = h.login()
    assert client.post("/api/auth/2fa/setup", json={"password": "wrong-password-1"}).status_code == 400
    secret, _, codes = _enrol(h, client)
    assert len(codes) == 10
    row = h.ctx.db.one("SELECT totp_secret, totp_pending FROM users WHERE email = 'admin@example.com'")
    assert secret not in row["totp_secret"] and row["totp_pending"] is None
    stored = [r["code_hash"] for r in h.ctx.db.query("SELECT code_hash FROM recovery_codes")]
    assert not any(c in stored or c.replace("-", "") in stored for c in codes)
    assert client.get("/api/auth/me").json()["two_factor"] is True
    assert client.get("/api/auth/2fa").json() == {"enabled": True, "enabled_at": client.get("/api/auth/2fa").json()["enabled_at"],
                                                  "recovery_codes_left": 10}
    assert client.post("/api/auth/2fa/setup", json={"password": "correct-horse-9"}).status_code == 409


def test_sign_in_needs_the_second_step(h):
    h.user()
    secret, step, _ = _enrol(h, h.login())
    h.client.cookies.clear()

    r = h.client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct-horse-9"})
    assert r.status_code == 200 and r.json()["two_factor"] is True and "csrf" not in r.json()
    assert "evc_session" not in r.cookies and not h.client.cookies.get("evc_session")
    assert h.client.get("/api/auth/me").status_code == 401
    challenge = r.json()["challenge"]

    bad = h.client.post("/api/auth/login/2fa", json={"challenge": challenge, "code": "999999" if code_at(secret, step + 1) != "999999" else "888888"})
    assert bad.status_code == 401
    # The step used to enable is spent; the next one works once.
    assert h.client.post("/api/auth/login/2fa", json={"challenge": challenge, "code": code_at(secret, step)}).status_code == 401
    ok = h.client.post("/api/auth/login/2fa", json={"challenge": challenge, "code": code_at(secret, step + 1)})
    assert ok.status_code == 200, ok.text
    assert ok.json()["used_recovery_code"] is False
    h.client.headers["x-csrf-token"] = ok.json()["csrf"]
    assert h.client.get("/api/auth/me").status_code == 200
    # The challenge is single use.
    assert h.client.post("/api/auth/login/2fa", json={"challenge": challenge, "code": code_at(secret, step + 1)}).status_code == 401


def test_code_can_not_be_replayed_on_a_new_challenge(h):
    h.user()
    secret, step, _ = _enrol(h, h.login())
    h.client.cookies.clear()
    code = code_at(secret, step + 1)
    for expected in (200, 401):
        ch = h.client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct-horse-9"}).json()["challenge"]
        assert h.client.post("/api/auth/login/2fa", json={"challenge": ch, "code": code}).status_code == expected


def test_recovery_code_works_once(h):
    h.user()
    _, _, codes = _enrol(h, h.login())
    h.client.cookies.clear()
    for expected in (200, 401):
        ch = h.client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct-horse-9"}).json()["challenge"]
        r = h.client.post("/api/auth/login/2fa", json={"challenge": ch, "code": codes[0].upper()})
        assert r.status_code == expected
        if expected == 200:
            assert r.json()["used_recovery_code"] is True and r.json()["recovery_codes_left"] == 9
            h.client.cookies.clear()


def test_challenge_dies_after_five_attempts_and_expires(h, monkeypatch):
    h.user()
    secret, step, _ = _enrol(h, h.login())
    h.client.cookies.clear()
    ch = h.client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct-horse-9"}).json()["challenge"]
    wrong = "123456" if code_at(secret, step + 1) != "123456" else "654321"
    for _ in range(tf.CHALLENGE_ATTEMPTS):
        h.client.post("/api/auth/login/2fa", json={"challenge": ch, "code": wrong})
    assert h.client.post("/api/auth/login/2fa", json={"challenge": ch, "code": code_at(secret, step + 1)}).status_code == 401

    ch = h.client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct-horse-9"}).json()["challenge"]
    real = time.time
    monkeypatch.setattr(tf.time, "time", lambda: real() + tf.CHALLENGE_SECONDS + 1)
    assert h.client.post("/api/auth/login/2fa", json={"challenge": ch, "code": code_at(secret, current_step())}).status_code == 401


def test_wrong_codes_are_rate_limited_across_challenges(h):
    h.user()
    secret, step, _ = _enrol(h, h.login())
    h.client.cookies.clear()
    wrong = "123456" if code_at(secret, step + 1) != "123456" else "654321"
    statuses = []
    for _ in range(12):
        ch = h.client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct-horse-9"})
        if ch.status_code != 200:
            statuses.append(ch.status_code)
            break
        statuses.append(h.client.post("/api/auth/login/2fa", json={"challenge": ch.json()["challenge"], "code": wrong}).status_code)
    assert 429 in statuses


def test_disable_needs_password_and_code(h):
    h.user()
    client = h.login()
    secret, step, codes = _enrol(h, client)
    assert client.post("/api/auth/2fa/disable", json={"password": "wrong-password-1", "code": code_at(secret, step + 1)}).status_code == 400
    assert client.post("/api/auth/2fa/disable", json={"password": "correct-horse-9", "code": "000000"}).status_code == 400
    assert client.post("/api/auth/2fa/disable", json={"password": "correct-horse-9", "code": codes[3]}).status_code == 200
    assert client.get("/api/auth/me").json()["two_factor"] is False
    assert h.ctx.db.scalar("SELECT COUNT(*) FROM recovery_codes") == 0
    h.client.cookies.clear()
    r = h.client.post("/api/auth/login", json={"email": "admin@example.com", "password": "correct-horse-9"})
    assert "csrf" in r.json()


def test_new_recovery_codes_replace_the_old_ones(h):
    h.user()
    client = h.login()
    secret, step, old = _enrol(h, client)
    r = client.post("/api/auth/2fa/recovery-codes", json={"password": "correct-horse-9", "code": code_at(secret, step + 1)})
    assert r.status_code == 200
    new = r.json()["recovery_codes"]
    assert not set(new) & set(old)
    assert h.ctx.twofactor.verify(1, old[0]) is None
    assert h.ctx.twofactor.verify(1, new[0]) == "recovery"


def test_enabling_signs_out_other_devices(h):
    h.user()
    h.login()
    other_session_count = 1
    h.ctx.sessions.create(1, "other phone")
    assert h.ctx.db.scalar("SELECT COUNT(*) FROM sessions") == other_session_count + 1
    _enrol(h, h.client)
    assert h.ctx.db.scalar("SELECT COUNT(*) FROM sessions") == 1


def test_admin_can_reset_someone_elses_two_step(h):
    h.user()
    h.user(email="op@example.com", role="operator")
    admin = h.login()
    uid = h.ctx.db.scalar("SELECT id FROM users WHERE email = 'op@example.com'")
    h.ctx.twofactor.begin(uid, "op@example.com")
    secret = h.ctx.crypto.decrypt(h.ctx.db.scalar("SELECT totp_pending FROM users WHERE id = ?", (uid,)))
    assert h.ctx.twofactor.confirm(uid, code_at(secret, current_step()))
    assert {u["email"]: u["two_factor"] for u in admin.get("/api/users").json()}["op@example.com"] == 1
    assert admin.patch(f"/api/users/{uid}", json={"reset_two_factor": True}).status_code == 200
    assert not h.ctx.twofactor.enabled(uid)
    me = h.ctx.db.scalar("SELECT id FROM users WHERE email = 'admin@example.com'")
    assert admin.patch(f"/api/users/{me}", json={"reset_two_factor": True}).status_code == 400


def test_manage_cli_reset(tmp_path, monkeypatch, capsys):
    from app import manage
    from tests.conftest import Harness

    h = Harness(tmp_path)
    h.user()
    _enrol(h, h.login())
    h.close()
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("APP_MODE", "live")
    monkeypatch.setenv("APP_SECRET_KEY", "test-secret-key-0123456789")
    assert manage.main(["reset-2fa", "ADMIN@example.com"]) == 0
    assert manage.main(["reset-2fa", "nobody@example.com"]) == 1
    assert manage.main(["oops"]) == 2
    h2 = Harness(tmp_path)
    assert not h2.ctx.twofactor.enabled(1)
    assert h2.ctx.db.scalar("SELECT COUNT(*) FROM sessions") == 0
    h2.close()


def test_challenge_is_single_use_and_cancelled_by_password_change(h):
    # Codex #7: a second request with the same challenge must fail, and a password
    # change cancels pending second steps.
    h.user()
    secret, step, _ = _enrol(h, h.login())
    h.client.cookies.clear()
    tf_ = h.ctx.twofactor
    uid = h.ctx.db.scalar("SELECT id FROM users WHERE email = 'admin@example.com'")
    token = tf_.create_challenge(uid)
    assert tf_.end_challenge(token) is True
    assert tf_.end_challenge(token) is False
    token = tf_.create_challenge(uid)
    for _ in range(tf_.CHALLENGE_ATTEMPTS if hasattr(tf_, "CHALLENGE_ATTEMPTS") else tf.CHALLENGE_ATTEMPTS):
        assert tf_.challenge_user(token) == uid
    assert tf_.challenge_user(token) is None  # attempts used up, atomically
    token = tf_.create_challenge(uid)
    tf_.drop_challenges(uid)
    assert tf_.challenge_user(token) is None
