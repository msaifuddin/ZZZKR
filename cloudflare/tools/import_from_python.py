"""Import a ZZZKR (Python server) database into the Cloudflare version.

Reads the SQLite file and the old server's encryption key, re-encrypts every
secret (Zeekr account, app keys, session, VIN, authenticator secrets) from the
old Fernet format to the Cloudflare format under the new DATA_KEY, and uploads
the tables to the Worker's one-time import endpoint. Nothing is printed except
table names and row counts.

Usage (needs Python with the `cryptography` package):
  python3 -I cloudflare/tools/import_from_python.py \
      --db data/zzzkr.sqlite3 --old-key-env APP_SECRET_KEY \
      --keys ~/zzzkr-keys/NAME/import-keys.private.json --url https://NAME.YOURSUBDOMAIN.workers.dev
The old key is APP_SECRET_KEY from the Docker .env (export it first, --old-key-env), or, when
that was never set, the key file the server created next to its database (--old-key-file data/.secret_key).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import sqlite3
import urllib.request

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

# Not imported: push_subscriptions (they belong to the old server's push keys, so they could not deliver
# from the Worker: turn alerts on again on each device) and recovery_codes (Cloudflare Access is the sign-in).
TABLES = ["users", "settings", "secrets", "vehicles", "latest_state", "telemetry", "events", "commands", "charge_sessions", "trips",
          "places", "notification_rules", "notification_log", "capabilities"]
SKIP_SECRETS = {"vapid"}  # old PEM VAPID keys; the Cloudflare version makes new ones


def hkdf(key: str, salt: bytes, info: bytes) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=salt, info=info).derive(key.encode())


class Old:
    def __init__(self, key: str):
        self.f = Fernet(base64.urlsafe_b64encode(hkdf(key, b"ev-companion/v1", b"at-rest")))

    def decrypt(self, token: str) -> str:
        try:
            return self.f.decrypt(token.encode()).decode()
        except InvalidToken:
            raise SystemExit("the old key does not match this database (wrong APP_SECRET_KEY or key file); nothing was uploaded")


class New:
    """Same scheme as src/crypto.ts: HKDF-SHA256(DATA_KEY, salt 'zzzkr/cf/v1') -> AES-256-GCM, 'g1:' + b64(iv || ct)."""

    def __init__(self, key: str):
        self.aes = AESGCM(hkdf(key, b"zzzkr/cf/v1", b"at-rest"))
        self.mac = hkdf(key, b"zzzkr/cf/v1", b"lookup-hash")

    def encrypt(self, plain: str) -> str:
        iv = os.urandom(12)
        return "g1:" + base64.b64encode(iv + self.aes.encrypt(iv, plain.encode(), None)).decode()

    def lookup_hash(self, value: str) -> str:
        return hmac.new(self.mac, value.encode(), hashlib.sha256).hexdigest()


def post(url: str, token: str, payload: dict) -> dict:
    req = urllib.request.Request(url + "/internal/import", data=json.dumps(payload).encode(), method="POST",
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "zzzkr-import/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True)
    old_key = ap.add_mutually_exclusive_group(required=True)
    old_key.add_argument("--old-key-file", help="the key file next to the old database (data/.secret_key)")
    old_key.add_argument("--old-key-env", help="name of an environment variable holding the old APP_SECRET_KEY")
    ap.add_argument("--keys", required=True)
    ap.add_argument("--url", required=True)
    ap.add_argument("--chunk", type=int, default=60)
    a = ap.parse_args()

    if a.old_key_env:
        if not os.environ.get(a.old_key_env):
            raise SystemExit(f"{a.old_key_env} is not set in this shell (export it from the Docker .env first)")
        old = Old(os.environ[a.old_key_env].strip())
    else:
        old = Old(open(a.old_key_file, encoding="utf-8").read().strip())
    keys = json.load(open(os.path.expanduser(a.keys), encoding="utf-8"))
    new = New(keys["DATA_KEY"])
    con = sqlite3.connect(f"file:{a.db}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row

    # Prepare (and decrypt) everything first: a wrong old key stops here, before anything is uploaded.
    prepared: dict[str, list] = {}
    for table in TABLES:
        rows = [dict(r) for r in con.execute(f"SELECT * FROM {table}")]
        if table == "secrets":
            rows = [dict(r, ciphertext=new.encrypt(old.decrypt(r["ciphertext"]))) for r in rows if r["name"] not in SKIP_SECRETS]
        elif table == "vehicles":
            for r in rows:
                vin = old.decrypt(r["vin_enc"])
                r["vin_enc"], r["vin_hash"] = new.encrypt(vin), new.lookup_hash(vin)
        elif table == "users":
            for r in rows:
                r["password_hash"] = "access"  # Cloudflare Access signs people in; no passwords or two-step data are kept
                for col in ("totp_secret", "totp_pending", "totp_enabled_at", "totp_last_step"):
                    if col in r:
                        r[col] = None
        prepared[table] = rows
    print("old key OK: every secret was read; uploading")

    for table, rows in prepared.items():
        first = True
        for i in range(0, max(len(rows), 1), a.chunk):
            res = post(a.url, keys["IMPORT_TOKEN"], {"table": table, "rows": rows[i:i + a.chunk], "first": first})
            first = False
        print(f"{table:20s} {len(rows):5d} rows -> {res['count']}")


if __name__ == "__main__":
    main()
