// SQLite inside the Durable Object, with the same schema and forward-only
// migrations as the Python server, so a backup imports table for table.

import { Dict } from "./util";

export const MIGRATIONS: string[] = [
  `CREATE TABLE users (
      id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','operator','viewer')), can_view_location INTEGER NOT NULL DEFAULT 1,
      disabled INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL, last_login_at REAL);
   CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf TEXT NOT NULL,
      created_at REAL NOT NULL, last_seen_at REAL NOT NULL, expires_at REAL NOT NULL, user_agent TEXT NOT NULL DEFAULT '');
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE secrets (name TEXT PRIMARY KEY, ciphertext TEXT NOT NULL, updated_at REAL NOT NULL);
   CREATE TABLE vehicles (
      id INTEGER PRIMARY KEY, vin_hash TEXT NOT NULL UNIQUE, vin_enc TEXT NOT NULL, vin_last4 TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', colour TEXT NOT NULL DEFAULT '',
      battery_kwh REAL NOT NULL DEFAULT 100.0, info TEXT NOT NULL DEFAULT '{}', active INTEGER NOT NULL DEFAULT 1, created_at REAL NOT NULL);
   CREATE TABLE latest_state (
      vehicle_id INTEGER PRIMARY KEY REFERENCES vehicles(id) ON DELETE CASCADE, fetched_at REAL NOT NULL, state TEXT NOT NULL,
      raw TEXT NOT NULL DEFAULT '{}');
   CREATE TABLE telemetry (
      id INTEGER PRIMARY KEY, vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE, ts REAL NOT NULL, reported_at REAL,
      soc REAL, range_km REAL, odometer REAL, interior_temp REAL, exterior_temp REAL, charge_power_kw REAL, charge_state TEXT,
      plugged INTEGER, drive_state TEXT, speed REAL, lat REAL, lon REAL, locked INTEGER,
      tyre_fl REAL, tyre_fr REAL, tyre_rl REAL, tyre_rr REAL, battery_12v REAL);
   CREATE INDEX telemetry_vehicle_ts ON telemetry(vehicle_id, ts);
   CREATE TABLE events (
      id INTEGER PRIMARY KEY, vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE CASCADE, ts REAL NOT NULL, kind TEXT NOT NULL,
      category TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'info', title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}',
      source TEXT NOT NULL DEFAULT 'cloud');
   CREATE INDEX events_vehicle_ts ON events(vehicle_id, ts);
   CREATE TABLE commands (
      id INTEGER PRIMARY KEY, vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, user_label TEXT NOT NULL DEFAULT '', command TEXT NOT NULL,
      params TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', requested_at REAL NOT NULL,
      accepted_at REAL, finished_at REAL, verified_at REAL);
   CREATE INDEX commands_vehicle_ts ON commands(vehicle_id, requested_at);
   CREATE TABLE charge_sessions (
      id INTEGER PRIMARY KEY, vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE, status TEXT NOT NULL,
      started_at REAL NOT NULL, ended_at REAL, start_soc REAL, end_soc REAL, max_power_kw REAL, avg_power_kw REAL, energy_kwh REAL,
      energy_source TEXT NOT NULL DEFAULT 'soc_estimate', charge_type TEXT NOT NULL DEFAULT 'unknown', place_id INTEGER,
      place_name TEXT NOT NULL DEFAULT '', lat REAL, lon REAL, cost REAL, cost_source TEXT NOT NULL DEFAULT 'none',
      tariff_name TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', samples TEXT NOT NULL DEFAULT '[]');
   CREATE INDEX charge_sessions_vehicle ON charge_sessions(vehicle_id, started_at);
   CREATE TABLE trips (
      id INTEGER PRIMARY KEY, vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE, source TEXT NOT NULL,
      external_id TEXT, started_at REAL NOT NULL, ended_at REAL, distance_km REAL, duration_s REAL, avg_speed REAL,
      energy_kwh REAL, consumption_kwh_100km REAL, regen_kwh REAL, start_odometer REAL, end_odometer REAL,
      start_lat REAL, start_lon REAL, end_lat REAL, end_lon REAL, start_place TEXT NOT NULL DEFAULT '',
      end_place TEXT NOT NULL DEFAULT '', report_time INTEGER, track TEXT, UNIQUE (vehicle_id, source, external_id));
   CREATE INDEX trips_vehicle_ts ON trips(vehicle_id, started_at);
   CREATE TABLE places (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'favourite', lat REAL NOT NULL, lon REAL NOT NULL,
      radius_m REAL NOT NULL DEFAULT 150, private INTEGER NOT NULL DEFAULT 1, created_at REAL NOT NULL);
   CREATE TABLE notification_rules (
      kind TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, params TEXT NOT NULL DEFAULT '{}',
      cooldown_min REAL NOT NULL DEFAULT 30, bypass_quiet INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE notification_log (
      id INTEGER PRIMARY KEY, ts REAL NOT NULL, vehicle_id INTEGER, rule_kind TEXT NOT NULL, dedupe_key TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, channels TEXT NOT NULL DEFAULT '[]');
   CREATE INDEX notification_log_key ON notification_log(rule_kind, dedupe_key, ts);
   CREATE TABLE push_subscriptions (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL, auth TEXT NOT NULL, user_agent TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL);
   CREATE TABLE capabilities (
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE, command TEXT NOT NULL, last_status TEXT NOT NULL,
      last_at REAL NOT NULL, verified_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (vehicle_id, command));`,
  `ALTER TABLE users ADD COLUMN totp_secret TEXT;
   ALTER TABLE users ADD COLUMN totp_pending TEXT;
   ALTER TABLE users ADD COLUMN totp_enabled_at REAL;
   ALTER TABLE users ADD COLUMN totp_last_step INTEGER;
   CREATE TABLE recovery_codes (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL,
      created_at REAL NOT NULL, used_at REAL);
   CREATE INDEX recovery_codes_user ON recovery_codes(user_id);
   CREATE TABLE login_challenges (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at REAL NOT NULL,
      expires_at REAL NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);`,
  `ALTER TABLE charge_sessions ADD COLUMN grid_kwh REAL;`,
  // Cloudflare: poller and command-check state that the Python server kept in memory.
  `CREATE TABLE runtime (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   ALTER TABLE commands ADD COLUMN verify_state TEXT;`,
  // A 12 V "reading" under 6 V is a deep-sleep placeholder (see normalize.ts volts12v): clear it and the false alert it caused.
  `UPDATE telemetry SET battery_12v = NULL WHERE battery_12v < 6;
   DELETE FROM events WHERE kind = 'battery_12v_low' AND json_extract(detail, '$.voltage') < 6;`,
  // No passwords on Cloudflare (Access signs people in): drop hashes copied from the Python server.
  `UPDATE users SET password_hash = 'access';`,
  // Cloudflare Access is the only sign-in: drop ZZZKR's own login data (two-step secrets,
  // recovery codes, sessions). The owner record is kept; its email follows the Access sign-in.
  `UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_enabled_at = NULL, totp_last_step = NULL;
   DELETE FROM recovery_codes;
   DELETE FROM login_challenges;
   DELETE FROM sessions;`,
  // "Car started moving" also alerts in quiet hours. There was no switch for this before, so nobody's choice is lost.
  `UPDATE notification_rules SET bypass_quiet = 1 WHERE kind = 'car_moved';`,
];

/** Tables copied by import/backup, in dependency order. */
export const DATA_TABLES = ["users", "settings", "secrets", "vehicles", "latest_state", "telemetry", "events", "commands",
  "charge_sessions", "trips", "places", "notification_rules", "notification_log", "push_subscriptions", "capabilities",
  "recovery_codes"];

export class Database {
  constructor(private sql: SqlStorage, private storage: DurableObjectStorage) {
    this.migrate();
  }

  private migrate() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
    let row = this.sql.exec("SELECT version FROM schema_version").toArray()[0];
    if (!row) {
      this.sql.exec("INSERT INTO schema_version (version) VALUES (0)");
      row = { version: 0 };
    }
    const current = Number(row.version);
    MIGRATIONS.forEach((script, i) => {
      const idx = i + 1;
      if (idx <= current) return;
      this.storage.transactionSync(() => {
        for (const stmt of script.split(";").map((s) => s.trim()).filter(Boolean)) this.sql.exec(stmt);
        this.sql.exec("UPDATE schema_version SET version = ?", idx);
      });
    });
  }

  get schemaVersion(): number {
    return Number(this.scalar("SELECT version FROM schema_version") ?? 0);
  }

  query(sql: string, ...params: any[]): Dict[] {
    return this.sql.exec(sql, ...params.map(bind)).toArray() as Dict[];
  }
  one(sql: string, ...params: any[]): Dict | null {
    return (this.sql.exec(sql, ...params.map(bind)).toArray()[0] as Dict) ?? null;
  }
  scalar(sql: string, ...params: any[]): any {
    const r = [...this.sql.exec(sql, ...params.map(bind)).raw()][0];
    return r ? r[0] : null;
  }
  /** Run a statement; returns the rows it changed (SQLite changes(), not index writes). */
  run(sql: string, ...params: any[]): number {
    this.sql.exec(sql, ...params.map(bind)).toArray();
    return Number(this.sql.exec("SELECT changes() AS n").one().n);
  }
  insert(table: string, values: Dict): number {
    const keys = Object.keys(values);
    this.sql.exec(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...keys.map((k) => bind(values[k])));
    return Number(this.scalar("SELECT last_insert_rowid()"));
  }
  update(table: string, key: string, keyValue: any, values: Dict) {
    const keys = Object.keys(values);
    if (!keys.length) return;
    this.sql.exec(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE ${key} = ?`, ...keys.map((k) => bind(values[k])), bind(keyValue));
  }
  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  getSetting(key: string, def: any = null): any {
    const row = this.one("SELECT value FROM settings WHERE key = ?", key);
    if (!row) return def;
    try { return JSON.parse(row.value); } catch { return def; }
  }
  setSetting(key: string, value: any) {
    this.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }

  getRuntime<T = any>(key: string, def: T): T {
    const row = this.one("SELECT value FROM runtime WHERE key = ?", key);
    if (!row) return def;
    try { return JSON.parse(row.value); } catch { return def; }
  }
  setRuntime(key: string, value: any) {
    this.run("INSERT INTO runtime (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }
  databaseSize(): number {
    return this.sql.databaseSize;
  }
}

function bind(v: any): any {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}
