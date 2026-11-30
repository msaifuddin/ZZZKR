"""Local users, server-side sessions, CSRF and rate limiting.

Sessions are random tokens stored hashed in SQLite, so they can be revoked and
expire both absolutely (SESSION_DAYS) and on idle (SESSION_IDLE_HOURS). Every
state-changing request must echo the per-session CSRF token in X-CSRF-Token.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
import threading
import time
from collections import defaultdict, deque
from dataclasses import dataclass

from .db import Database

ROLES = ("viewer", "operator", "admin")
ROLE_RANK = {r: i for i, r in enumerate(ROLES)}

SESSION_COOKIE = "evc_session"

# scrypt parameters: n=2**15 keeps a login around 50-100 ms on a Pi 4.
_SCRYPT_N = 2**15
_SCRYPT_R = 8
_SCRYPT_P = 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P, maxmem=64 * 1024 * 1024, dklen=32)
    return "scrypt${}${}${}${}${}".format(
        _SCRYPT_N, _SCRYPT_R, _SCRYPT_P, base64.b64encode(salt).decode(), base64.b64encode(dk).decode()
    )


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt_b64, dk_b64 = stored.split("$")
        if algo != "scrypt":
            return False
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(dk_b64)
        dk = hashlib.scrypt(
            password.encode(), salt=salt, n=int(n), r=int(r), p=int(p), maxmem=64 * 1024 * 1024, dklen=len(expected)
        )
        return hmac.compare_digest(dk, expected)
    except (ValueError, TypeError):
        return False


def validate_password_strength(password: str) -> str | None:
    if len(password) < 10:
        return "Password must be at least 10 characters."
    if password.lower() == password and password.isalpha():
        return "Use a mix of letters with numbers, symbols or capitals."
    return None


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


@dataclass
class SessionUser:
    id: int
    email: str
    name: str
    role: str
    can_view_location: bool
    csrf: str
    token_hash: str

    def has_role(self, role: str) -> bool:
        return ROLE_RANK[self.role] >= ROLE_RANK[role]

    def public(self) -> dict:
        return {
            "id": self.id,
            "email": self.email,
            "name": self.name,
            "role": self.role,
            "can_view_location": self.can_view_location,
            "can_control": self.has_role("operator"),
            "is_admin": self.has_role("admin"),
        }


class SessionManager:
    def __init__(self, db: Database, session_days: int = 30, idle_hours: int = 72):
        self.db = db
        self.session_seconds = session_days * 86400
        self.idle_seconds = idle_hours * 3600

    def create(self, user_id: int, user_agent: str = "") -> tuple[str, str]:
        token = secrets.token_urlsafe(32)
        csrf = secrets.token_urlsafe(24)
        now = time.time()
        self.db.insert(
            "sessions",
            {
                "token_hash": _token_hash(token),
                "user_id": user_id,
                "csrf": csrf,
                "created_at": now,
                "last_seen_at": now,
                "expires_at": now + self.session_seconds,
                "user_agent": user_agent[:200],
            },
        )
        self.db.execute("UPDATE users SET last_login_at = ? WHERE id = ?", (now, user_id))
        return token, csrf

    def resolve(self, token: str | None, touch: bool = True) -> SessionUser | None:
        if not token:
            return None
        th = _token_hash(token)
        row = self.db.one(
            "SELECT s.token_hash, s.csrf, s.last_seen_at, s.expires_at, u.id, u.email, u.name, u.role, "
            "u.can_view_location, u.disabled FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
            (th,),
        )
        if not row:
            return None
        now = time.time()
        if row["disabled"] or now > row["expires_at"] or now - row["last_seen_at"] > self.idle_seconds:
            self.db.execute("DELETE FROM sessions WHERE token_hash = ?", (th,))
            return None
        if touch and now - row["last_seen_at"] > 60:
            self.db.execute("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?", (now, th))
        return SessionUser(
            id=row["id"],
            email=row["email"],
            name=row["name"],
            role=row["role"],
            can_view_location=bool(row["can_view_location"]),
            csrf=row["csrf"],
            token_hash=th,
        )

    def revoke(self, token_hash: str) -> None:
        self.db.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))

    def revoke_user(self, user_id: int, except_hash: str | None = None) -> None:
        if except_hash:
            self.db.execute("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?", (user_id, except_hash))
        else:
            self.db.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))

    def purge_expired(self) -> int:
        now = time.time()
        return self.db.rowcount(
            "DELETE FROM sessions WHERE expires_at < ? OR last_seen_at < ?", (now, now - self.idle_seconds)
        )


class RateLimiter:
    """Sliding-window limiter keyed by an arbitrary string (IP, user id...)."""

    def __init__(self, limit: int, window_seconds: float):
        self.limit = limit
        self.window = window_seconds
        self._hits: dict[str, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def check(self, key: str, consume: bool = True) -> tuple[bool, float]:
        now = time.monotonic()
        with self._lock:
            q = self._hits[key]
            while q and now - q[0] > self.window:
                q.popleft()
            if len(q) >= self.limit:
                return False, self.window - (now - q[0])
            if consume:
                q.append(now)
            return True, 0.0

    def reset(self, key: str) -> None:
        with self._lock:
            self._hits.pop(key, None)
