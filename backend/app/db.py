"""SQLite storage with forward-only migrations.

One connection shared behind a re-entrant lock is plenty for a single-car,
few-user self-hosted app, and keeps the code free of an ORM. WAL mode lets the
poller write while the API reads.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

MIGRATIONS: list[str] = [
    # 1 - initial schema
    """
    CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin','operator','viewer')),
        can_view_location INTEGER NOT NULL DEFAULT 1,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at REAL NOT NULL,
        last_login_at REAL
    );
    CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf TEXT NOT NULL,
        created_at REAL NOT NULL,
        last_seen_at REAL NOT NULL,
        expires_at REAL NOT NULL,
        user_agent TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE secrets (name TEXT PRIMARY KEY, ciphertext TEXT NOT NULL, updated_at REAL NOT NULL);
    CREATE TABLE vehicles (
        id INTEGER PRIMARY KEY,
        vin_hash TEXT NOT NULL UNIQUE,
        vin_enc TEXT NOT NULL,
        vin_last4 TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        colour TEXT NOT NULL DEFAULT '',
        battery_kwh REAL NOT NULL DEFAULT 100.0,
        info TEXT NOT NULL DEFAULT '{}',
        active INTEGER NOT NULL DEFAULT 1,
        created_at REAL NOT NULL
    );
    CREATE TABLE latest_state (
        vehicle_id INTEGER PRIMARY KEY REFERENCES vehicles(id) ON DELETE CASCADE,
        fetched_at REAL NOT NULL,
        state TEXT NOT NULL,
        raw TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE telemetry (
        id INTEGER PRIMARY KEY,
        vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
        ts REAL NOT NULL,
        reported_at REAL,
        soc REAL, range_km REAL, odometer REAL,
        interior_temp REAL, exterior_temp REAL,
        charge_power_kw REAL, charge_state TEXT, plugged INTEGER,
        drive_state TEXT, speed REAL,
        lat REAL, lon REAL,
        locked INTEGER,
        tyre_fl REAL, tyre_fr REAL, tyre_rl REAL, tyre_rr REAL,
        battery_12v REAL
    );
    CREATE INDEX telemetry_vehicle_ts ON telemetry(vehicle_id, ts);
    CREATE TABLE events (
        id INTEGER PRIMARY KEY,
        vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE CASCADE,
        ts REAL NOT NULL,
        kind TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        source TEXT NOT NULL DEFAULT 'cloud'
    );
    CREATE INDEX events_vehicle_ts ON events(vehicle_id, ts);
    CREATE TABLE commands (
        id INTEGER PRIMARY KEY,
        vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        user_label TEXT NOT NULL DEFAULT '',
        command TEXT NOT NULL,
        params TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        requested_at REAL NOT NULL,
        accepted_at REAL,
        finished_at REAL,
        verified_at REAL
    );
    CREATE INDEX commands_vehicle_ts ON commands(vehicle_id, requested_at);
    CREATE TABLE charge_sessions (
        id INTEGER PRIMARY KEY,
        vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        started_at REAL NOT NULL,
        ended_at REAL,
        start_soc REAL, end_soc REAL,
        max_power_kw REAL, avg_power_kw REAL,
        energy_kwh REAL,
        energy_source TEXT NOT NULL DEFAULT 'soc_estimate',
        charge_type TEXT NOT NULL DEFAULT 'unknown',
        place_id INTEGER,
        place_name TEXT NOT NULL DEFAULT '',
        lat REAL, lon REAL,
        cost REAL,
        cost_source TEXT NOT NULL DEFAULT 'none',
        tariff_name TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        samples TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX charge_sessions_vehicle ON charge_sessions(vehicle_id, started_at);
    CREATE TABLE trips (
        id INTEGER PRIMARY KEY,
        vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
        source TEXT NOT NULL,
        external_id TEXT,
        started_at REAL NOT NULL,
        ended_at REAL,
        distance_km REAL, duration_s REAL, avg_speed REAL,
        energy_kwh REAL, consumption_kwh_100km REAL, regen_kwh REAL,
        start_odometer REAL, end_odometer REAL,
        start_lat REAL, start_lon REAL, end_lat REAL, end_lon REAL,
        start_place TEXT NOT NULL DEFAULT '', end_place TEXT NOT NULL DEFAULT '',
        report_time INTEGER,
        track TEXT,
        UNIQUE (vehicle_id, source, external_id)
    );
    CREATE INDEX trips_vehicle_ts ON trips(vehicle_id, started_at);
    CREATE TABLE places (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'favourite',
        lat REAL NOT NULL, lon REAL NOT NULL,
        radius_m REAL NOT NULL DEFAULT 150,
        private INTEGER NOT NULL DEFAULT 1,
        created_at REAL NOT NULL
    );
    CREATE TABLE notification_rules (
        kind TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        params TEXT NOT NULL DEFAULT '{}',
        cooldown_min REAL NOT NULL DEFAULT 30,
        bypass_quiet INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE notification_log (
        id INTEGER PRIMARY KEY,
        ts REAL NOT NULL,
        vehicle_id INTEGER,
        rule_kind TEXT NOT NULL,
        dedupe_key TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        channels TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX notification_log_key ON notification_log(rule_kind, dedupe_key, ts);
    CREATE TABLE push_subscriptions (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT NOT NULL DEFAULT '',
        created_at REAL NOT NULL
    );
    CREATE TABLE capabilities (
        vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
        command TEXT NOT NULL,
        last_status TEXT NOT NULL,
        last_at REAL NOT NULL,
        verified_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (vehicle_id, command)
    );
    """,
    # Two-step sign-in (authenticator app + recovery codes).
    """
    ALTER TABLE users ADD COLUMN totp_secret TEXT;
    ALTER TABLE users ADD COLUMN totp_pending TEXT;
    ALTER TABLE users ADD COLUMN totp_enabled_at REAL;
    ALTER TABLE users ADD COLUMN totp_last_step INTEGER;
    CREATE TABLE recovery_codes (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        created_at REAL NOT NULL,
        used_at REAL
    );
    CREATE INDEX recovery_codes_user ON recovery_codes(user_id);
    CREATE TABLE login_challenges (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at REAL NOT NULL,
        expires_at REAL NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
    );
    """,
    # Energy drawn from the supply, integrated from the car's reported charging power.
    """
    ALTER TABLE charge_sessions ADD COLUMN grid_kwh REAL;
    """,
]


class Database:
    def __init__(self, path: Path | str):
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self._conn.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        with self._lock:
            self._conn.execute("PRAGMA foreign_keys = ON")
            if self.path != ":memory:":
                self._conn.execute("PRAGMA journal_mode = WAL")
                self._conn.execute("PRAGMA synchronous = NORMAL")
        self.migrate()

    # -- migrations -------------------------------------------------------
    def migrate(self) -> None:
        with self._lock:
            self._conn.execute("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)")
            row = self._conn.execute("SELECT version FROM schema_version").fetchone()
            current = row["version"] if row else 0
            if row is None:
                self._conn.execute("INSERT INTO schema_version (version) VALUES (0)")
            for idx, sql in enumerate(MIGRATIONS, start=1):
                if idx <= current:
                    continue
                self._conn.execute("BEGIN")
                try:
                    for stmt in _split_sql(sql):
                        self._conn.execute(stmt)
                    self._conn.execute("UPDATE schema_version SET version = ?", (idx,))
                    self._conn.execute("COMMIT")
                except Exception:
                    self._conn.execute("ROLLBACK")
                    raise

    @property
    def schema_version(self) -> int:
        return int(self.scalar("SELECT version FROM schema_version") or 0)

    # -- helpers ----------------------------------------------------------
    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            self._conn.execute("BEGIN")
            try:
                yield self._conn
                self._conn.execute("COMMIT")
            except Exception:
                self._conn.execute("ROLLBACK")
                raise

    def execute(self, sql: str, params: tuple | dict = ()) -> int:
        with self._lock:
            cur = self._conn.execute(sql, params)
            return cur.lastrowid if cur.lastrowid is not None else cur.rowcount

    def rowcount(self, sql: str, params: tuple | dict = ()) -> int:
        with self._lock:
            return self._conn.execute(sql, params).rowcount

    def query(self, sql: str, params: tuple | dict = ()) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._conn.execute(sql, params).fetchall()]

    def one(self, sql: str, params: tuple | dict = ()) -> dict[str, Any] | None:
        with self._lock:
            r = self._conn.execute(sql, params).fetchone()
            return dict(r) if r else None

    def scalar(self, sql: str, params: tuple | dict = ()) -> Any:
        with self._lock:
            r = self._conn.execute(sql, params).fetchone()
            return r[0] if r else None

    def insert(self, table: str, values: dict[str, Any]) -> int:
        cols = ", ".join(values.keys())
        marks = ", ".join("?" for _ in values)
        return self.execute(f"INSERT INTO {table} ({cols}) VALUES ({marks})", tuple(values.values()))

    def update(self, table: str, key: str, key_value: Any, values: dict[str, Any]) -> None:
        if not values:
            return
        sets = ", ".join(f"{k} = ?" for k in values)
        self.execute(f"UPDATE {table} SET {sets} WHERE {key} = ?", (*values.values(), key_value))

    # -- settings ---------------------------------------------------------
    def get_setting(self, key: str, default: Any = None) -> Any:
        row = self.one("SELECT value FROM settings WHERE key = ?", (key,))
        if not row:
            return default
        try:
            return json.loads(row["value"])
        except json.JSONDecodeError:
            return default

    def set_setting(self, key: str, value: Any) -> None:
        self.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, json.dumps(value)),
        )

    def backup_to(self, dest: Path) -> None:
        with self._lock:
            target = sqlite3.connect(str(dest))
            try:
                self._conn.backup(target)
            finally:
                target.close()

    def close(self) -> None:
        with self._lock:
            self._conn.close()


def _split_sql(script: str) -> list[str]:
    return [s.strip() for s in script.split(";") if s.strip()]


def now() -> float:
    return time.time()
