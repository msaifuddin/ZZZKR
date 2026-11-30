"""Encryption of secrets at rest (Zeekr credentials, API keys, VINs, VAPID keys)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from typing import Any

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .db import Database


class Crypto:
    def __init__(self, secret_key: str):
        if not secret_key:
            raise ValueError("secret key required")
        derived = HKDF(
            # Salt keeps the pre-ZZZKR name on purpose: changing it would make
            # every stored secret unreadable.
            algorithm=hashes.SHA256(), length=32, salt=b"ev-companion/v1", info=b"at-rest"
        ).derive(secret_key.encode())
        self._fernet = Fernet(base64.urlsafe_b64encode(derived))
        self._hmac_key = HKDF(
            algorithm=hashes.SHA256(), length=32, salt=b"ev-companion/v1", info=b"lookup-hash"
        ).derive(secret_key.encode())

    def encrypt(self, plaintext: str) -> str:
        return self._fernet.encrypt(plaintext.encode()).decode()

    def decrypt(self, token: str) -> str:
        return self._fernet.decrypt(token.encode()).decode()

    def lookup_hash(self, value: str) -> str:
        """Keyed hash for equality lookups (e.g. VIN) without storing plaintext."""
        return hmac.new(self._hmac_key, value.encode(), hashlib.sha256).hexdigest()


class SecretStore:
    def __init__(self, db: Database, crypto: Crypto):
        self.db = db
        self.crypto = crypto

    def get(self, name: str) -> Any:
        row = self.db.one("SELECT ciphertext FROM secrets WHERE name = ?", (name,))
        if not row:
            return None
        try:
            return json.loads(self.crypto.decrypt(row["ciphertext"]))
        except (InvalidToken, json.JSONDecodeError):
            # Key changed or data corrupt: treat as missing rather than crash.
            return None

    def set(self, name: str, value: Any) -> None:
        ct = self.crypto.encrypt(json.dumps(value))
        self.db.execute(
            "INSERT INTO secrets (name, ciphertext, updated_at) VALUES (?, ?, ?) "
            "ON CONFLICT(name) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at",
            (name, ct, time.time()),
        )

    def delete(self, name: str) -> None:
        self.db.execute("DELETE FROM secrets WHERE name = ?", (name,))

    def exists(self, name: str) -> bool:
        return self.db.one("SELECT 1 FROM secrets WHERE name = ?", (name,)) is not None

    def updated_at(self, name: str) -> float | None:
        return self.db.scalar("SELECT updated_at FROM secrets WHERE name = ?", (name,))
