"""Server-side maintenance commands. Run on the host, never exposed over HTTP.

    python -m app.manage reset-2fa you@example.com

Docker:

    docker compose exec zzzkr python -m app.manage reset-2fa you@example.com

reset-2fa turns off two-step sign-in for one account and signs it out
everywhere. It is the way back in for an admin who has lost both the phone
and the recovery codes; anyone with shell access to the server can already
read the database, so this adds no new access.
"""

from __future__ import annotations

import sys

from .config import load_settings
from .crypto import Crypto
from .db import Database
from .twofactor import TwoFactor

USAGE = "usage: python -m app.manage reset-2fa <email>"


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[0] != "reset-2fa":
        print(USAGE, file=sys.stderr)
        return 2
    email = argv[1].strip().lower()
    settings = load_settings()
    db = Database(settings.db_path)
    try:
        row = db.one("SELECT id FROM users WHERE email = ?", (email,))
        if not row:
            print(f"No account with email {email} in {settings.db_path}", file=sys.stderr)
            return 1
        TwoFactor(db, Crypto(settings.secret_key)).disable(row["id"])
        db.execute("DELETE FROM sessions WHERE user_id = ?", (row["id"],))
        db.execute("DELETE FROM login_challenges WHERE user_id = ?", (row["id"],))
        print(f"Two-step sign-in is off for {email}. Sign in with the password, then set it up again.")
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
