"""The one time zone the app works in.

Schedules, quiet hours and tariffs run on the server with no browser open, so the zone is a
saved setting. The browser supplies it: automatically on a new install, or when the person
picks one in Settings. Until then it is Australia/Sydney.
"""

from __future__ import annotations

import re
from zoneinfo import ZoneInfo

SETTING = "timezone"
DEFAULT = "Australia/Sydney"
# IANA names only ("Australia/Perth", "UTC"): no paths and no bare offsets such as "+10:00".
_NAME = re.compile(r"(UTC|[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)+)")
_zone = ZoneInfo(DEFAULT)


def parse(name: object) -> ZoneInfo | None:
    """The zone with this IANA name, or None."""
    if not isinstance(name, str) or len(name) > 64 or not _NAME.fullmatch(name):
        return None
    try:
        return ZoneInfo(name)
    except (KeyError, ValueError, OSError):  # unknown, malformed, or a folder such as "America/Argentina"
        return None


def tz() -> ZoneInfo:
    return _zone


def use(name: object) -> str:
    """Work in this zone from now on (the default if the name is not valid). Returns the zone in use."""
    global _zone
    _zone = parse(name) or ZoneInfo(DEFAULT)
    return _zone.key


def load(db) -> str:
    return use(db.get_setting(SETTING, DEFAULT))
