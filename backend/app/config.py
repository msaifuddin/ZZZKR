"""Runtime configuration, read once from environment variables.

Everything a user is expected to change at runtime (polling intervals, tariffs,
notification rules) lives in the database and is edited from Settings. The
environment only holds deployment facts: where data lives, which mode to run
in, and the key used to encrypt secrets at rest.
"""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path


def _bool(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    try:
        return int(raw) if raw not in (None, "") else default
    except ValueError:
        return default


@dataclass
class Settings:
    mode: str = "demo"  # "demo" or "live"
    data_dir: Path = Path("./data")
    secret_key: str = ""
    secret_key_generated: bool = False
    host: str = "0.0.0.0"
    port: int = 8080
    public_url: str = ""
    cookie_secure: bool = False
    session_days: int = 30
    session_idle_hours: int = 72
    static_dir: Path | None = None
    tile_url: str = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
    tile_user_agent: str = "zzzkr/0.1 (self-hosted, personal use)"
    setup_token: str = ""
    zeekr_secrets_file: Path | None = None
    disable_poller: bool = False
    log_level: str = "INFO"
    trusted_proxies: list[str] = field(default_factory=list)

    @property
    def is_demo(self) -> bool:
        return self.mode == "demo"

    @property
    def db_path(self) -> Path:
        # Demo and live data never share a file, so synthetic readings can not
        # leak into real history (or the other way round).
        if self.is_demo:
            return self.data_dir / "demo.sqlite3"
        path = self.data_dir / "zzzkr.sqlite3"
        legacy = self.data_dir / "companion.sqlite3"  # name before the ZZZKR rename
        if not path.exists() and legacy.exists():
            return legacy
        return path

    @property
    def tile_cache_dir(self) -> Path:
        return self.data_dir / "tile_cache"


def _load_or_create_key(data_dir: Path) -> tuple[str, bool]:
    """Return the at-rest encryption key.

    APP_SECRET_KEY wins. Otherwise a key file inside the data volume is used,
    created on first start. The key file is the weaker option (it sits next to
    the data it protects) and the UI says so.
    """
    env_key = os.environ.get("APP_SECRET_KEY", "").strip()
    if env_key:
        return env_key, False
    key_file = data_dir / ".secret_key"
    if key_file.exists():
        return key_file.read_text().strip(), True
    data_dir.mkdir(parents=True, exist_ok=True)
    key = secrets.token_urlsafe(48)
    # Created readable only by the owner from the start (never briefly world-readable).
    fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(key)
    return key, True


def load_settings() -> Settings:
    data_dir = Path(os.environ.get("DATA_DIR", "./data")).resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    key, generated = _load_or_create_key(data_dir)
    static_dir = os.environ.get("STATIC_DIR")
    zsf = os.environ.get("ZEEKR_SECRETS_FILE")
    mode = os.environ.get("APP_MODE", "demo").strip().lower()
    if mode not in ("demo", "live"):
        mode = "demo"
    return Settings(
        mode=mode,
        data_dir=data_dir,
        secret_key=key,
        secret_key_generated=generated,
        host=os.environ.get("HOST", "0.0.0.0"),
        port=_int("PORT", 8080),
        public_url=os.environ.get("PUBLIC_URL", "").rstrip("/"),
        cookie_secure=_bool("COOKIE_SECURE", False),
        session_days=_int("SESSION_DAYS", 30),
        session_idle_hours=_int("SESSION_IDLE_HOURS", 72),
        static_dir=Path(static_dir).resolve() if static_dir else None,
        tile_url=os.environ.get("TILE_URL", Settings.tile_url),
        tile_user_agent=os.environ.get("TILE_USER_AGENT", Settings.tile_user_agent),
        setup_token=os.environ.get("SETUP_TOKEN", "").strip(),
        zeekr_secrets_file=Path(zsf).resolve() if zsf else None,
        disable_poller=_bool("DISABLE_POLLER", False),
        log_level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        trusted_proxies=[p.strip() for p in os.environ.get("TRUSTED_PROXIES", "").split(",") if p.strip()],
    )
