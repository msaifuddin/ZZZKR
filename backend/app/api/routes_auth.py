"""Setup, sign-in, sessions and password changes."""

from __future__ import annotations

import hmac
import time

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from ..localtime import tz
from ..security import SESSION_COOKIE, hash_password, validate_password_strength, verify_password
from ..version import VERSION
from .deps import Ctx, client_ip, ctx, current_user

router = APIRouter(prefix="/api")

DEMO_EMAIL = "demo@example.invalid"
# Equalise timing when the email is unknown.
_DUMMY_HASH = hash_password("timing-equaliser-password")


class LoginBody(BaseModel):
    email: str = Field(max_length=200)
    password: str = Field(max_length=500)


class SetupBody(BaseModel):
    setup_token: str = Field(max_length=200)
    email: str = Field(max_length=200)
    name: str = Field(default="", max_length=100)
    password: str = Field(max_length=500)


class PasswordBody(BaseModel):
    current: str = Field(max_length=500)
    new: str = Field(max_length=500)


class CodeLoginBody(BaseModel):
    challenge: str = Field(max_length=200)
    code: str = Field(max_length=40)


class ReauthBody(BaseModel):
    password: str = Field(max_length=500)


class CodeBody(BaseModel):
    code: str = Field(max_length=40)


class ReauthCodeBody(BaseModel):
    password: str = Field(max_length=500)
    code: str = Field(max_length=40)


def _set_cookie(c: Ctx, response: Response, token: str) -> None:
    response.set_cookie(
        SESSION_COOKIE, token, max_age=c.settings.session_days * 86400, httponly=True,
        secure=c.settings.cookie_secure, samesite="strict", path="/",
    )


@router.get("/bootstrap")
def bootstrap(c: Ctx = Depends(ctx)):
    users = c.db.scalar("SELECT COUNT(*) FROM users") or 0
    return {
        "app_name": "ZZZKR",
        "version": VERSION,
        "mode": c.settings.mode,
        "synthetic": c.service.adapter.synthetic,
        "needs_setup": users == 0 and not c.settings.is_demo,
        "demo_login": c.settings.is_demo,
        "secret_key_from_file": c.settings.secret_key_generated,
    }


@router.post("/setup")
def setup(body: SetupBody, request: Request, response: Response, c: Ctx = Depends(ctx)):
    ok, _ = c.login_limiter.check(f"setup:{client_ip(request)}")
    if not ok:
        raise HTTPException(429, "Too many attempts. Wait a few minutes.")
    if c.db.scalar("SELECT COUNT(*) FROM users"):
        raise HTTPException(409, "Setup is already complete.")
    if not hmac.compare_digest(body.setup_token.strip(), c.setup_token):
        raise HTTPException(403, "Setup token is wrong. It is printed in the server log on start-up.")
    if err := validate_password_strength(body.password):
        raise HTTPException(400, err)
    email = body.email.strip().lower()
    if "@" not in email:
        raise HTTPException(400, "Enter a valid email address.")
    uid = c.db.insert("users", {"email": email, "name": body.name.strip() or email.split("@")[0],
                                "password_hash": hash_password(body.password), "role": "admin",
                                "created_at": time.time()})
    token, csrf = c.sessions.create(uid, request.headers.get("user-agent", ""))
    _set_cookie(c, response, token)
    return {"ok": True, "csrf": csrf}


@router.post("/auth/login")
def login(body: LoginBody, request: Request, response: Response, c: Ctx = Depends(ctx)):
    ip = client_ip(request)
    email = body.email.strip().lower()
    for key in (f"ip:{ip}", f"email:{email}"):
        ok, wait = c.login_limiter.check(key, consume=False)
        if not ok:
            raise HTTPException(429, f"Too many sign-in attempts. Try again in {int(wait / 60) + 1} min.")
    row = c.db.one("SELECT id, password_hash, disabled FROM users WHERE email = ?", (email,))
    valid = verify_password(body.password, row["password_hash"] if row else _DUMMY_HASH)
    if not row or not valid or row["disabled"]:
        c.login_limiter.check(f"ip:{ip}")
        c.login_limiter.check(f"email:{email}")
        raise HTTPException(401, "Email or password is incorrect.")
    if c.twofactor.enabled(row["id"]):
        # Password is right; no session until the second step succeeds.
        return {"ok": True, "two_factor": True, "challenge": c.twofactor.create_challenge(row["id"])}
    c.login_limiter.reset(f"email:{email}")
    token, csrf = c.sessions.create(row["id"], request.headers.get("user-agent", ""))
    _set_cookie(c, response, token)
    return {"ok": True, "csrf": csrf}


@router.post("/auth/login/2fa")
def login_second_step(body: CodeLoginBody, request: Request, response: Response, c: Ctx = Depends(ctx)):
    ip = client_ip(request)
    ok, wait = c.login_limiter.check(f"ip:{ip}", consume=False)
    if not ok:
        raise HTTPException(429, f"Too many sign-in attempts. Try again in {int(wait / 60) + 1} min.")
    uid = c.twofactor.challenge_user(body.challenge)
    if uid is None:
        raise HTTPException(401, "Sign-in timed out. Enter your password again.")
    _code_limit(c, uid)
    row = c.db.one("SELECT email, disabled FROM users WHERE id = ?", (uid,))
    method = c.twofactor.verify(uid, body.code) if row and not row["disabled"] else None
    if method is None:
        c.login_limiter.check(f"ip:{ip}")
        c.login_limiter.check(f"2fa:{uid}")
        raise HTTPException(401, "That code is not right. Check the time on your phone, or use a recovery code.")
    if not c.twofactor.end_challenge(body.challenge):
        raise HTTPException(401, "Sign-in timed out. Enter your password again.")  # already used by another request
    c.login_limiter.reset(f"email:{row['email']}")
    c.login_limiter.reset(f"2fa:{uid}")
    token, csrf = c.sessions.create(uid, request.headers.get("user-agent", ""))
    _set_cookie(c, response, token)
    left = c.twofactor.status(uid)["recovery_codes_left"]
    return {"ok": True, "csrf": csrf, "used_recovery_code": method == "recovery", "recovery_codes_left": left}


def _code_limit(c: Ctx, uid: int) -> None:
    ok, wait = c.login_limiter.check(f"2fa:{uid}", consume=False)
    if not ok:
        raise HTTPException(429, f"Too many wrong codes. Try again in {int(wait / 60) + 1} min.")


def _check_code(c: Ctx, uid: int, code: str) -> str:
    _code_limit(c, uid)
    method = c.twofactor.verify(uid, code)
    if method is None:
        c.login_limiter.check(f"2fa:{uid}")
        raise HTTPException(400, "That code is not right.")
    c.login_limiter.reset(f"2fa:{uid}")
    return method


def _check_password(c: Ctx, uid: int, password: str) -> None:
    row = c.db.one("SELECT password_hash FROM users WHERE id = ?", (uid,))
    if not row or not verify_password(password, row["password_hash"]):
        raise HTTPException(400, "Password is incorrect.")


@router.post("/auth/demo-login")
def demo_login(request: Request, response: Response, c: Ctx = Depends(ctx)):
    if not c.settings.is_demo:
        raise HTTPException(404, "Not found")
    row = c.db.one("SELECT id FROM users WHERE email = ?", (DEMO_EMAIL,))
    if not row:
        raise HTTPException(500, "Demo user missing")
    token, csrf = c.sessions.create(row["id"], request.headers.get("user-agent", ""))
    _set_cookie(c, response, token)
    return {"ok": True, "csrf": csrf}


@router.post("/auth/logout")
def logout(response: Response, request: Request, c: Ctx = Depends(ctx)):
    user = c.sessions.resolve(request.cookies.get(SESSION_COOKIE), touch=False)
    if user:
        token = request.headers.get("x-csrf-token", "")
        if not hmac.compare_digest(token, user.csrf):
            raise HTTPException(403, "Missing or invalid CSRF token")
        c.sessions.revoke(user.token_hash)
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


@router.get("/auth/me")
def me(user=Depends(current_user), c: Ctx = Depends(ctx)):
    return {**user.public(), "two_factor": c.twofactor.enabled(user.id), "csrf": user.csrf,
            "timezone": tz().key, "timezone_new": c.service.timezone_new()}


# -- two-step sign-in -----------------------------------------------------------------

@router.get("/auth/2fa")
def two_factor_status(user=Depends(current_user), c: Ctx = Depends(ctx)):
    return c.twofactor.status(user.id)


@router.post("/auth/2fa/setup")
def two_factor_setup(body: ReauthBody, user=Depends(current_user), c: Ctx = Depends(ctx)):
    if c.settings.is_demo:
        raise HTTPException(409, "Two-step sign-in is not available for the shared demo user.")
    if c.twofactor.enabled(user.id):
        raise HTTPException(409, "Two-step sign-in is already on. Turn it off first to move it to a new phone.")
    _check_password(c, user.id, body.password)
    return c.twofactor.begin(user.id, user.email)


@router.post("/auth/2fa/enable")
def two_factor_enable(body: CodeBody, user=Depends(current_user), c: Ctx = Depends(ctx)):
    if c.twofactor.enabled(user.id):
        raise HTTPException(409, "Two-step sign-in is already on.")
    _code_limit(c, user.id)
    codes = c.twofactor.confirm(user.id, body.code)
    if codes is None:
        c.login_limiter.check(f"2fa:{user.id}")
        raise HTTPException(400, "That code is not right. Scan the QR code again or check the time on your phone.")
    c.login_limiter.reset(f"2fa:{user.id}")
    c.sessions.revoke_user(user.id, except_hash=user.token_hash)
    return {"ok": True, "recovery_codes": codes}


@router.post("/auth/2fa/disable")
def two_factor_disable(body: ReauthCodeBody, user=Depends(current_user), c: Ctx = Depends(ctx)):
    if not c.twofactor.enabled(user.id):
        return {"ok": True}
    _check_password(c, user.id, body.password)
    _check_code(c, user.id, body.code)
    c.twofactor.disable(user.id)
    return {"ok": True}


@router.post("/auth/2fa/recovery-codes")
def two_factor_new_codes(body: ReauthCodeBody, user=Depends(current_user), c: Ctx = Depends(ctx)):
    if not c.twofactor.enabled(user.id):
        raise HTTPException(409, "Two-step sign-in is off.")
    _check_password(c, user.id, body.password)
    _check_code(c, user.id, body.code)
    return {"ok": True, "recovery_codes": c.twofactor.replace_recovery_codes(user.id)}


@router.post("/auth/password")
def change_password(body: PasswordBody, user=Depends(current_user), c: Ctx = Depends(ctx)):
    row = c.db.one("SELECT password_hash FROM users WHERE id = ?", (user.id,))
    if not row or not verify_password(body.current, row["password_hash"]):
        raise HTTPException(400, "Current password is incorrect.")
    if err := validate_password_strength(body.new):
        raise HTTPException(400, err)
    c.db.update("users", "id", user.id, {"password_hash": hash_password(body.new)})
    c.sessions.revoke_user(user.id, except_hash=user.token_hash)
    c.twofactor.drop_challenges(user.id)
    return {"ok": True}


@router.get("/auth/sessions")
def sessions(user=Depends(current_user), c: Ctx = Depends(ctx)):
    rows = c.db.query("SELECT token_hash, created_at, last_seen_at, user_agent FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC",
                      (user.id,))
    return [{"current": r["token_hash"] == user.token_hash, "created_at": r["created_at"], "last_seen_at": r["last_seen_at"],
             "user_agent": r["user_agent"], "id": r["token_hash"][:12]} for r in rows]


@router.delete("/auth/sessions")
def revoke_other_sessions(user=Depends(current_user), c: Ctx = Depends(ctx)):
    c.sessions.revoke_user(user.id, except_hash=user.token_hash)
    return {"ok": True}
