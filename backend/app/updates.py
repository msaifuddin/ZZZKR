"""Update check: reads the notes attached to the latest published GitHub release.

It only tells people about a new version; installing it is always their own step.
The Cloudflare version has the same logic in cloudflare/src/updates.ts.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time

import httpx

from .db import Database
from .version import VERSION

log = logging.getLogger("zzzkr.updates")

# An asset of the latest published release (never a draft or pre-release), so no API key or rate limit is involved.
URL = "https://github.com/msaifuddin/ZZZKR/releases/latest/download/release.json"
AUTO_S = 86400  # at most once a day, when someone opens the app
RETRY_S = 6 * 3600  # after a failed automatic check
MANUAL_S = 30  # "Check for updates" pressed repeatedly
MAX_BYTES = 256 * 1024

_VERSION = re.compile(r"(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-rc\.(\d{1,3}))?", re.ASCII)
_DATE = re.compile(r"\d{4}-\d{2}-\d{2}", re.ASCII)


def version_key(v: object) -> tuple[int, int, int, int] | None:
    """Sortable form of "1.2.3" or "1.2.3-rc.1" (a candidate sorts before its release)."""
    m = _VERSION.fullmatch(v) if isinstance(v, str) else None
    if not m:
        return None
    return int(m[1]), int(m[2]), int(m[3]), int(m[4]) if m[4] else 100000


def parse_releases(data: object) -> list[dict]:
    """The valid entries, newest first. Raises ValueError when there are none."""
    out = {}
    for r in data if isinstance(data, list) else []:
        if not isinstance(r, dict) or version_key(r.get("version")) is None:
            continue
        date, summary, changes = r.get("date"), r.get("summary"), r.get("changes")
        out[r["version"]] = {
            "version": r["version"],
            "date": date if isinstance(date, str) and _DATE.fullmatch(date) else "",
            "important": r.get("important") is True,
            "summary": summary[:300] if isinstance(summary, str) else "",
            "changes": [c[:400] for c in changes if isinstance(c, str)][:30] if isinstance(changes, list) else [],
        }
    if not out:
        raise ValueError("no releases in the file")
    return sorted(out.values(), key=lambda r: version_key(r["version"]), reverse=True)[:30]


def download() -> list[dict]:
    with httpx.stream("GET", URL, timeout=8, follow_redirects=True, headers={"User-Agent": "ZZZKR-update-check"}) as r:
        if r.status_code == 404:
            raise LookupError
        r.raise_for_status()
        body = b""
        for chunk in r.iter_bytes():
            body += chunk
            if len(body) > MAX_BYTES:
                raise ValueError("file too large")
    return parse_releases(json.loads(body))


class Updates:
    def __init__(self, db: Database, auto: bool = True):
        self.db = db
        self.auto = auto  # off in demo mode
        self._lock = threading.Lock()

    def _saved(self) -> dict:
        s = self.db.get_setting("updates", {})
        return s if isinstance(s, dict) else {}

    def status(self) -> dict:
        s = self._saved()
        current = version_key(VERSION)
        newer = [r for r in s.get("releases") or [] if (version_key(r.get("version")) or current) > current]
        return {"current": VERSION, "enabled": s.get("enabled", True), "checked_at": s.get("checked_at"), "error": s.get("error", ""),
                "latest": newer[0]["version"] if newer else None, "important": any(r.get("important") for r in newer), "releases": newer}

    def set_enabled(self, on: bool) -> dict:
        with self._lock:
            self.db.set_setting("updates", {**self._saved(), "enabled": on})
        return self.status()

    def check(self, manual: bool = False) -> dict:
        """Ask GitHub if it is time to (or the person pressed the button). Never raises."""
        if not self._lock.acquire(blocking=manual):
            return self.status()  # a check is already running
        try:
            s, now = self._saved(), time.time()
            since = now - (s.get("tried_at") or 0)
            wait = MANUAL_S if manual else RETRY_S if s.get("error") else AUTO_S
            if 0 <= since < wait or (not manual and not (self.auto and s.get("enabled", True))):
                return self.status()
            s["tried_at"] = now
            try:
                s.update(releases=download(), checked_at=now, error="")
            except LookupError:
                s["error"] = "No release has been published yet."
            except (httpx.HTTPError, ValueError) as e:
                log.info("update check failed: %s", type(e).__name__)
                s["error"] = "Could not read the latest release from GitHub. Try again later."
            self.db.set_setting("updates", s)
        finally:
            self._lock.release()
        return self.status()
