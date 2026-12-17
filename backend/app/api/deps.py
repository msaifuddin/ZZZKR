"""Shared request dependencies: app context, current user, CSRF and role checks."""

from __future__ import annotations

import hmac
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request

from ..config import Settings
from ..crypto import Crypto, SecretStore
from ..db import Database
from ..notify import Notifier
from ..security import SESSION_COOKIE, RateLimiter, SessionManager, SessionUser
from ..service import VehicleService
from ..twofactor import TwoFactor
from ..updates import Updates

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


@dataclass
class Ctx:
    settings: Settings
    db: Database
    crypto: Crypto
    store: SecretStore
    sessions: SessionManager
    notifier: Notifier
    service: VehicleService
    login_limiter: RateLimiter
    setup_token: str
    twofactor: TwoFactor
    updates: Updates


def ctx(request: Request) -> Ctx:
    return request.app.state.ctx


def client_ip(request: Request) -> str:
    # Uvicorn rewrites request.client from X-Forwarded-For, but only for the
    # proxies listed in TRUSTED_PROXIES, so this value can not be spoofed.
    return request.client.host if request.client else "unknown"


def current_user(request: Request, c: Ctx = Depends(ctx)) -> SessionUser:
    user = c.sessions.resolve(request.cookies.get(SESSION_COOKIE))
    if user is None:
        raise HTTPException(401, "Not signed in")
    if request.method not in SAFE_METHODS:
        token = request.headers.get("x-csrf-token", "")
        if not token or not hmac.compare_digest(token, user.csrf):
            raise HTTPException(403, "Missing or invalid CSRF token")
    request.state.user = user
    return user


def require_role(role: str):
    def dep(user: SessionUser = Depends(current_user)) -> SessionUser:
        if not user.has_role(role):
            raise HTTPException(403, "Your account does not have permission for this.")
        return user
    return dep


def vehicle_or_404(vid: int, c: Ctx) -> dict:
    v = c.service.vehicle(vid)
    if not v:
        raise HTTPException(404, "Vehicle not found")
    return v
