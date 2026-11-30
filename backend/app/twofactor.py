"""Two-step sign-in: authenticator-app codes (TOTP) and one-time recovery codes.

TOTP follows RFC 6238 with the settings every authenticator app supports:
SHA-1, 6 digits, 30-second steps, a 160-bit secret. Codes from one step either
side are accepted for clock drift, and a code's step is recorded once used so
the same code can not be replayed.

The secret is encrypted at rest with the server key. Recovery codes are random
(50 bits each), stored only as SHA-256 hashes and each works once.

Sign-in with two-step on is two requests: the password returns a short-lived
challenge instead of a session, and the session is only created when the code
for that challenge is right.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
import struct
import time
from urllib.parse import quote

from .crypto import Crypto
from .db import Database

ISSUER = "ZZZKR"
DIGITS = 6
STEP_SECONDS = 30
DRIFT_STEPS = 1
RECOVERY_CODE_COUNT = 10
CHALLENGE_SECONDS = 300
CHALLENGE_ATTEMPTS = 5


# -- TOTP -----------------------------------------------------------------------------

def new_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def _b32decode(secret: str) -> bytes:
    s = secret.strip().replace(" ", "").upper()
    return base64.b32decode(s + "=" * (-len(s) % 8))


def code_at(secret: str, step: int) -> str:
    digest = hmac.new(_b32decode(secret), struct.pack(">Q", step), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(value % 10**DIGITS).zfill(DIGITS)


def current_step(now: float | None = None) -> int:
    return int((time.time() if now is None else now) // STEP_SECONDS)


def match_step(secret: str, code: str, after_step: int = -1, now: float | None = None) -> int | None:
    """Return the step the code belongs to, or None. Steps at or before after_step are refused (replay)."""
    code = "".join(ch for ch in code if ch.isdigit())
    if len(code) != DIGITS:
        return None
    base = current_step(now)
    for step in range(base - DRIFT_STEPS, base + DRIFT_STEPS + 1):
        if step > after_step and hmac.compare_digest(code_at(secret, step), code):
            return step
    return None


def otpauth_uri(secret: str, account: str) -> str:
    label = quote(f"{ISSUER}:{account}")
    return (f"otpauth://totp/{label}?secret={secret}&issuer={quote(ISSUER)}"
            f"&algorithm=SHA1&digits={DIGITS}&period={STEP_SECONDS}")


def qr_svg(data: str) -> str:
    import segno

    # Whole pixels per module and crisp edges keep it easy for phone cameras to read.
    svg = segno.make(data, error="m").svg_inline(scale=4, dark="#000", light="#fff", border=2)
    return svg.replace("<svg ", '<svg shape-rendering="crispEdges" ', 1)


# -- recovery codes ----------------------------------------------------------------------

def _normalise_recovery(code: str) -> str:
    return "".join(ch for ch in code.lower() if ch.isalnum())


def _recovery_hash(code: str) -> str:
    return hashlib.sha256(_normalise_recovery(code).encode()).hexdigest()


def looks_like_recovery_code(code: str) -> bool:
    return len(_normalise_recovery(code)) == 10 and not _normalise_recovery(code).isdigit()


def new_recovery_codes() -> list[str]:
    alphabet = "abcdefghjkmnpqrstuvwxyz23456789"  # no 0/o, 1/l/i
    out = []
    while len(out) < RECOVERY_CODE_COUNT:
        raw = "".join(secrets.choice(alphabet) for _ in range(10))
        if raw.isdigit():
            continue
        out.append(f"{raw[:5]}-{raw[5:]}")
    return out


# -- per-user state ------------------------------------------------------------------------

class TwoFactor:
    def __init__(self, db: Database, crypto: Crypto):
        self.db = db
        self.crypto = crypto

    def enabled(self, user_id: int) -> bool:
        return bool(self.db.scalar("SELECT totp_enabled_at FROM users WHERE id = ?", (user_id,)))

    def status(self, user_id: int) -> dict:
        row = self.db.one("SELECT totp_enabled_at FROM users WHERE id = ?", (user_id,))
        left = self.db.scalar("SELECT COUNT(*) FROM recovery_codes WHERE user_id = ? AND used_at IS NULL", (user_id,)) or 0
        return {"enabled": bool(row and row["totp_enabled_at"]),
                "enabled_at": row["totp_enabled_at"] if row else None,
                "recovery_codes_left": left}

    # enrolment
    def begin(self, user_id: int, account: str) -> dict:
        secret = new_secret()
        self.db.update("users", "id", user_id, {"totp_pending": self.crypto.encrypt(secret)})
        uri = otpauth_uri(secret, account)
        return {"secret": secret, "uri": uri, "qr_svg": qr_svg(uri)}

    def confirm(self, user_id: int, code: str) -> list[str] | None:
        row = self.db.one("SELECT totp_pending FROM users WHERE id = ?", (user_id,))
        if not row or not row["totp_pending"]:
            return None
        secret = self.crypto.decrypt(row["totp_pending"])
        step = match_step(secret, code)
        if step is None:
            return None
        self.db.update("users", "id", user_id, {"totp_secret": row["totp_pending"], "totp_pending": None,
                                                 "totp_enabled_at": time.time(), "totp_last_step": step})
        return self.replace_recovery_codes(user_id)

    def disable(self, user_id: int) -> None:
        self.db.update("users", "id", user_id, {"totp_secret": None, "totp_pending": None,
                                                 "totp_enabled_at": None, "totp_last_step": None})
        self.db.execute("DELETE FROM recovery_codes WHERE user_id = ?", (user_id,))
        self.drop_challenges(user_id)

    def replace_recovery_codes(self, user_id: int) -> list[str]:
        codes = new_recovery_codes()
        self.db.execute("DELETE FROM recovery_codes WHERE user_id = ?", (user_id,))
        now = time.time()
        for code in codes:
            self.db.insert("recovery_codes", {"user_id": user_id, "code_hash": _recovery_hash(code), "created_at": now})
        return codes

    # verification
    def verify(self, user_id: int, code: str) -> str | None:
        """Check an authenticator code or a recovery code. Returns 'totp', 'recovery' or None."""
        row = self.db.one("SELECT totp_secret, totp_last_step FROM users WHERE id = ? AND totp_enabled_at IS NOT NULL",
                          (user_id,))
        if not row or not row["totp_secret"]:
            return None
        if looks_like_recovery_code(code):
            n = self.db.rowcount("UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL",
                                 (time.time(), user_id, _recovery_hash(code)))
            return "recovery" if n else None
        last = row["totp_last_step"] if row["totp_last_step"] is not None else -1
        step = match_step(self.crypto.decrypt(row["totp_secret"]), code, after_step=last)
        if step is None:
            return None
        n = self.db.rowcount("UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)",
                             (step, user_id, step))
        return "totp" if n else None

    # sign-in challenges
    def create_challenge(self, user_id: int) -> str:
        token = secrets.token_urlsafe(32)
        now = time.time()
        self.db.execute("DELETE FROM login_challenges WHERE expires_at < ?", (now,))
        self.db.insert("login_challenges", {"token_hash": hashlib.sha256(token.encode()).hexdigest(), "user_id": user_id,
                                            "created_at": now, "expires_at": now + CHALLENGE_SECONDS, "attempts": 0})
        return token

    def challenge_user(self, token: str) -> int | None:
        """Resolve a challenge and count an attempt. None if unknown, expired or out of attempts."""
        th = hashlib.sha256(token.encode()).hexdigest()
        # Reserve an attempt in one statement, so two submissions at once can not
        # both get past the limit.
        n = self.db.rowcount("UPDATE login_challenges SET attempts = attempts + 1 "
                             "WHERE token_hash = ? AND attempts < ? AND expires_at > ?",
                             (th, CHALLENGE_ATTEMPTS, time.time()))
        if n != 1:
            self.db.execute("DELETE FROM login_challenges WHERE token_hash = ?", (th,))
            return None
        row = self.db.one("SELECT user_id FROM login_challenges WHERE token_hash = ?", (th,))
        return row["user_id"] if row else None

    def end_challenge(self, token: str) -> bool:
        """Consume a challenge. True only for the one request that removed it."""
        return self.db.rowcount("DELETE FROM login_challenges WHERE token_hash = ?",
                                (hashlib.sha256(token.encode()).hexdigest(),)) == 1

    def drop_challenges(self, user_id: int) -> None:
        """Cancel pending second steps, e.g. after a password or two-step change."""
        self.db.execute("DELETE FROM login_challenges WHERE user_id = ?", (user_id,))
