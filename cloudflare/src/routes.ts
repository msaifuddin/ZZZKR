// The HTTP API, ported route for route from app/api/*.py. Same paths, inputs
// and responses, so the Svelte frontend works unchanged (except sign-in, where
// Cloudflare Access replaces passwords).

import { AdapterError, SECRET_KEYS } from "./adapter";
import * as analytics from "./analytics";
import { DEFAULT_AUTO_SENTRY, ScheduleError } from "./automations";
import { SecretStore } from "./crypto";
import { Database, DATA_TABLES } from "./db";
import { listRules, Notifier, RULES } from "./notify";
import { CommandRejected, DEFAULT_POLLING, DEFAULT_PREFS, hasRole, SessionUser, VehicleService } from "./service";
import { Updates, VERSION } from "./updates";
import { Dict, fmtLocal, HttpError, now, timeZone, timingSafeEqualStr, validTimeZone } from "./util";

const RANGES: Dict = { "24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400, "90d": 90 * 86400, "1y": 365 * 86400, all: 20 * 365 * 86400 };
const SAFE_SHORTCUTS = new Set(["lock", "flash", "climate", "windows_close", "sunshade_close", "steering_heat_on", "charge", "none"]); // "none": cleared on purpose

interface Ctx { req: Request; url: URL; params: string[]; body: any; identity: string; user?: SessionUser }
type Handler = (c: Ctx) => Promise<Response | Dict | Dict[] | null> | Response | Dict | Dict[] | null;

const bad = (status: number, detail: string): never => { throw new HttpError(status, detail); };
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

// ---- light input checks (the pydantic models in the Python version) ----
const str = (v: any, max: number, name: string, def = ""): string => {
  if (v === undefined || v === null) return def;
  if (typeof v !== "string") bad(422, `${name} must be text`);
  if (v.length > max) bad(422, `${name} is too long`);
  return v;
};
const optNum = (v: any, name: string, lo: number, hi: number, int = false): number | null => {
  if (v === undefined || v === null) return null;
  const n = Number(v);
  if (typeof v === "boolean" || !Number.isFinite(n) || (int && !Number.isInteger(n))) bad(422, `${name} must be a number`);
  if (n < lo || n > hi) bad(422, `${name} must be between ${lo} and ${hi}`);
  return n;
};
const optBool = (v: any, name: string): boolean | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "boolean") bad(422, `${name} must be true or false`);
  return v;
};
/** Web Push endpoints must belong to a real browser push service. */
const PUSH_HOSTS = ["fcm.googleapis.com", "android.googleapis.com", "updates.push.services.mozilla.com", "push.services.mozilla.com",
  "web.push.apple.com", "notify.windows.com"];
const isPushEndpoint = (u: string) => {
  try {
    const url = new URL(u);
    return url.protocol === "https:" && PUSH_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith("." + h));
  } catch { return false; }
};
/** The webhook must be a valid https URL. */
const httpsUrl = (v: any, what: string) => {
  if (!v) return;
  let u: URL | null = null;
  try { u = new URL(String(v)); } catch { /* invalid */ }
  if (!u || u.protocol !== "https:" || u.username || u.password) bad(400, `${what} must be an https:// URL`);
};
const hhmm = (v: any, name: string) => { if (typeof v !== "string" || !/^\d{2}:\d{2}$/.test(v)) bad(422, `${name} must be HH:MM`); return v as string; };

export class App {
  private routes: [string, RegExp, Handler][] = [];
  /** Writes an encrypted R2 backup now; set by the Durable Object only when R2 backups are configured. */
  backupNow: (() => Promise<{ written: string | null; in_progress: boolean }>) | null = null;

  private updates: Updates;
  constructor(private db: Database, private store: SecretStore, private notifier: Notifier, private svc: VehicleService) {
    this.updates = new Updates(db);
    this.register();
  }

  async handle(req: Request, identity: string): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    for (const [method, re, fn] of this.routes) {
      if (method !== req.method) continue;
      const m = re.exec(path);
      if (!m) continue;
      let body: any = null;
      if (req.method !== "GET" && req.method !== "DELETE") {
        const text = await req.text();
        if (text.length > 64 * 1024 && !path.startsWith("/api/admin/import")) return json({ detail: "Request too large" }, 413);
        if (text) { try { body = JSON.parse(text); } catch { return json({ detail: "Invalid JSON" }, 400); } }
      }
      try {
        const out = await fn({ req, url, params: m.slice(1), body: body ?? {}, identity });
        return out instanceof Response ? out : json(out);
      } catch (e) {
        if (e instanceof HttpError) return json({ detail: e.message }, e.status);
        console.error(`unhandled error on ${path}`, e);
        return json({ detail: "Something went wrong on the server." }, 500);
      }
    }
    return json({ detail: "Not found" }, 404);
  }

  private on(method: string, pattern: string, fn: Handler) {
    const re = new RegExp("^" + pattern.replace(/\{(\w+)\}/g, (_, n) => (n.endsWith("id") ? "(\\d+)" : "([^/]+)")) + "$");
    this.routes.push([method, re, fn]);
  }

  // ---------------------------------------------------------------- the owner
  // Cloudflare Access is the only sign-in. Whoever gets through it is the owner:
  // record #1 in users, created on the first visit and kept in step with the Access
  // email (it is only a label in the command history; nothing compares it).
  private owner(c: Ctx): SessionUser {
    if (!c.identity) bad(401, "Not signed in with Cloudflare Access.");
    let row = this.db.one("SELECT * FROM users ORDER BY id LIMIT 1");
    if (!row) {
      this.db.insert("users", { email: c.identity, name: "", password_hash: "access", role: "admin", created_at: now() });
      row = this.db.one("SELECT * FROM users ORDER BY id LIMIT 1")!;
    } else if (row.email !== c.identity || row.name !== "" || row.role !== "admin" || row.disabled || !row.can_view_location) {
      // An imported Docker install can have another user with this email: rename that old record
      // (its history keeps its id), so the email stays unique.
      const clash = this.db.one("SELECT id FROM users WHERE email = ? AND id != ?", c.identity, row.id);
      if (clash) {
        let alt = "";
        for (let i = 0; !alt || this.db.one("SELECT 1 AS x FROM users WHERE email = ?", alt); i++) alt = `imported-user-${clash.id}${i ? `-${i}` : ""}@local.invalid`;
        this.db.update("users", "id", clash.id, { email: alt, disabled: 1 });
      }
      this.db.update("users", "id", row.id, { email: c.identity, name: "", role: "admin", disabled: 0, can_view_location: 1 });
      row = { ...row, email: c.identity, name: "" };
    }
    c.user = { id: row.id, email: c.identity, name: "", role: "admin", can_view_location: true, csrf: "", token_hash: "" };
    return c.user;
  }
  private async user(c: Ctx): Promise<SessionUser> { return this.owner(c); }
  private async role(c: Ctx, _role: string): Promise<SessionUser> { return this.owner(c); }
  private vehicleOr404(vid: number): Dict {
    return this.svc.vehicle(vid) || bad(404, "Vehicle not found");
  }
  private window(c: Ctx, def = "30d"): [number, number] {
    const until = Number(c.url.searchParams.get("to")) || now();
    const frm = Number(c.url.searchParams.get("from"));
    if (frm) return [frm, until];
    const r = c.url.searchParams.get("range") || def;
    return [until - (RANGES[r] ?? RANGES["30d"]), until];
  }
  private register() {
    const on = this.on.bind(this);

    // ------------------------------------------------------------ sign-in (Cloudflare Access)
    on("GET", "/api/bootstrap", () => ({ app_name: "ZZZKR", version: VERSION, mode: "live", synthetic: false, needs_setup: false,
      demo_login: false, secret_key_from_file: false, access: true }));
    on("GET", "/api/auth/me", async (c) => {
      const u = this.owner(c);
      return { id: u.id, email: u.email, name: u.email, role: u.role, can_view_location: true, can_control: true, is_admin: true,
        two_factor: false, csrf: "", access: true, timezone: timeZone(), timezone_new: this.svc.timeZoneNew() };
    });
    on("GET", "/api/auth/check", async (c) => { this.owner(c); return { ok: true }; });
    on("POST", "/api/auth/logout", () => ({ ok: true, access_logout: "/cdn-cgi/access/logout" }));
    for (const path of ["/api/setup", "/api/auth/login", "/api/auth/login/2fa", "/api/auth/demo-login", "/api/auth/password",
      "/api/auth/2fa/setup", "/api/auth/2fa/enable", "/api/auth/2fa/disable", "/api/auth/2fa/recovery-codes"]) {
      on("POST", path, () => bad(410, "ZZZKR has no separate login here: Cloudflare Access signs you in."));
    }

    // ------------------------------------------------------------ vehicles and state
    on("GET", "/api/vehicles", async (c) => {
      await this.user(c);
      return this.svc.vehicles().map((v) => { const { vin_last4, ...rest } = v; return { ...rest, vin_masked: "..." + vin_last4 }; });
    });
    on("PATCH", "/api/vehicles/{vid}", async (c) => {
      await this.role(c, "admin");
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const values: Dict = {};
      if (c.body.display_name != null) values.display_name = str(c.body.display_name, 60, "display_name");
      const artwork = c.body.artwork_colour == null ? null : str(c.body.artwork_colour, 60, "artwork_colour");
      if (c.body.colour != null) values.colour = str(c.body.colour, 60, "colour");
      const kwh = optNum(c.body.battery_kwh, "battery_kwh", 20, 200);
      if (kwh !== null) values.battery_kwh = kwh;
      this.db.update("vehicles", "id", vid, values);
      if (artwork !== null) this.db.setSetting(`artwork_colour:${vid}`, artwork);
      return { ok: true };
    });
    on("GET", "/api/vehicles/{vid}/state", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      const v = this.vehicleOr404(vid);
      const pending = this.svc.inFlight(vid);
      const conn = await this.svc.connection();
      return {
        vehicle: { id: v.id, name: v.display_name, model: v.model, colour: v.colour, artwork_colour: this.db.getSetting(`artwork_colour:${vid}`, ""), vin_masked: "..." + v.vin_last4, battery_kwh: v.battery_kwh },
        state: this.svc.stateView(vid, u.can_view_location),
        pending_command: pending ? this.svc.command(pending.id) : null,
        connection: Object.fromEntries(["last_poll_ok_at", "last_poll_error", "consecutive_failures", "auth_paused_until", "synthetic", "configured"].map((k) => [k, conn[k]])),
        poll_interval_s: this.svc.intervalFor(vid),
        timezone: timeZone(), // so a page left open follows a change made on another device
        // Shown only once the trip log has been read successfully, and hidden while Zeekr refuses it (079001).
        trips_available: ((st: Dict) => !!(st.ok || st.ever_ok) && st.code !== "079001")(this.db.getSetting(`trips_status:${vid}`, null) || {}),
      };
    });
    on("POST", "/api/vehicles/{vid}/refresh", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      if (!this.svc.requestRefresh(vid, `u${u.id}`)) bad(429, "Refreshed recently. Wait a minute to avoid waking the car too often.");
      return { ok: true };
    });

    // ------------------------------------------------------------ commands
    on("GET", "/api/vehicles/{vid}/commands", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      return { commands: this.svc.availableCommands(vid), can_control: hasRole(u, "operator") };
    });
    on("POST", "/api/vehicles/{vid}/commands", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const params = c.body.params && typeof c.body.params === "object" && !Array.isArray(c.body.params) ? c.body.params : {};
      try {
        return await this.svc.submitCommand(vid, u, str(c.body.command, 60, "command"), params, !!c.body.confirm);
      } catch (e) {
        if (e instanceof CommandRejected) bad(e.status, e.message);
        throw e;
      }
    });
    on("GET", "/api/vehicles/{vid}/commands/history", async (c) => {
      await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const limit = Math.min(Number(c.url.searchParams.get("limit") || 50), 500);
      const before = Number(c.url.searchParams.get("before")) || now() + 1;
      return this.db.query("SELECT id FROM commands WHERE vehicle_id = ? AND requested_at < ? ORDER BY requested_at DESC LIMIT ?", vid, before, limit)
        .map((r) => this.svc.command(r.id)!);
    });
    on("GET", "/api/commands/{cid}", async (c) => {
      await this.user(c);
      return this.svc.command(+c.params[0]) || bad(404, "Command not found");
    });

    // ------------------------------------------------------------ history
    on("GET", "/api/vehicles/{vid}/trends", async (c) => {
      await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const [since, until] = this.window(c, "7d");
      const points = Math.min(Number(c.url.searchParams.get("points") || 240), 1000);
      const series: Dict = {};
      for (const f0 of (c.url.searchParams.get("fields") || "soc").split(",")) {
        const f = f0.trim();
        try { series[f] = analytics.trend(this.db, vid, f, since, until, points); } catch { bad(400, `Unknown field ${f}`); }
      }
      return { from: since, to: until, series };
    });
    on("GET", "/api/vehicles/{vid}/trips", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const [since, until] = this.window(c);
      const rows = analytics.tripRows(this.db, vid, since, until, u.can_view_location);
      return { from: since, to: until, trips: rows, summary: analytics.summariseTrips(rows), cloud_status: this.db.getSetting(`trips_status:${vid}`, null) };
    });
    on("POST", "/api/vehicles/{vid}/trips/sync", async (c) => {
      await this.role(c, "operator");
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const days = optNum(c.url.searchParams.get("days") ?? 30, "days", 1, 90, true)!;
      if (now() < this.svc.rt.auth_paused_until) return { ok: false, code: "auth", message: "Cloud sign-in is paused after a failure. Check Settings > Cloud account." };
      const key = `trips_manual_check:${vid}`;
      if (now() - (this.db.getSetting(key, 0) || 0) < 300) {
        return { ok: false, code: (this.db.getSetting(`trips_status:${vid}`, null) || {}).code || "", message: "Checked a moment ago. Try again in a few minutes." };
      }
      this.db.setSetting(key, now());
      return this.svc.syncTrips(vid, days);
    });
    on("GET", "/api/vehicles/{vid}/trips/{tid}/track", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      if (!u.can_view_location) bad(403, "Location is hidden for your account.");
      try {
        return { points: await this.svc.tripTrack(vid, +c.params[1]), synthetic: false };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        bad(502, `Could not load the route: ${(e as Error).message}`);
      }
      return null;
    });
    const sessionsFor = (vid: number, since: number, until: number, u: SessionUser) =>
      this.db.query("SELECT cs.*, p.kind AS place_kind FROM charge_sessions cs LEFT JOIN places p ON p.id = cs.place_id WHERE cs.vehicle_id = ? AND cs.started_at BETWEEN ? AND ? ORDER BY cs.started_at DESC",
        vid, since, until).map((r) => { delete r.samples; if (!u.can_view_location) r.lat = r.lon = null; return r; });
    on("GET", "/api/vehicles/{vid}/charging/sessions", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const [since, until] = this.window(c);
      const rows = sessionsFor(vid, since, until, u);
      return { from: since, to: until, sessions: rows, summary: analytics.summariseCharging(rows), tariffs: this.svc.tariffs() };
    });
    on("GET", "/api/charging/sessions/{sid}", async (c) => {
      const u = await this.user(c);
      const row = this.db.one("SELECT * FROM charge_sessions WHERE id = ?", +c.params[0]) || bad(404, "Session not found");
      row.samples = JSON.parse(row.samples || "[]");
      if (!u.can_view_location) row.lat = row.lon = null;
      return row;
    });
    on("PATCH", "/api/charging/sessions/{sid}", async (c) => {
      await this.role(c, "operator");
      const sid = +c.params[0];
      if (!this.db.one("SELECT id FROM charge_sessions WHERE id = ?", sid)) bad(404, "Session not found");
      const values: Dict = {};
      const cost = optNum(c.body.cost, "cost", 0, 10000);
      if (cost !== null) Object.assign(values, { cost, cost_source: "manual" });
      const energy = optNum(c.body.energy_kwh, "energy_kwh", 0, 500);
      if (energy !== null) Object.assign(values, { energy_kwh: energy, energy_source: "manual" });
      if (c.body.notes != null) values.notes = str(c.body.notes, 500, "notes");
      this.db.update("charge_sessions", "id", sid, values);
      // Drop a hand-entered cost and use the tariff estimate again.
      if (c.body.reset_cost === true && cost === null) analytics.resetCost(this.db, sid, this.svc.places(), this.svc.tariffs());
      return { ok: true };
    });
    on("GET", "/api/vehicles/{vid}/energy/daily", async (c) => {
      await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const [since, until] = this.window(c);
      return { from: since, to: until, days: analytics.dailyEnergy(this.db, vid, since, until), odometer: analytics.odometerDistance(this.db, vid, since, until) };
    });
    on("GET", "/api/vehicles/{vid}/events", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const q = c.url.searchParams;
      let sql = "SELECT * FROM events WHERE (vehicle_id = ? OR vehicle_id IS NULL) AND ts < ?";
      const params: any[] = [vid, Number(q.get("before")) || now() + 1];
      if (!u.can_view_location) sql += " AND kind NOT IN ('auto_sentry','auto_sentry_decision','place_arrived','place_left')";
      const cats = (q.get("category") || "").split(",").filter(Boolean);
      if (cats.length) { sql += ` AND category IN (${cats.map(() => "?").join(",")})`; params.push(...cats); }
      if (q.get("severity")) { sql += " AND severity = ?"; params.push(q.get("severity")); }
      if (q.get("q")) { sql += " AND (title LIKE ? OR kind LIKE ?)"; params.push(`%${q.get("q")}%`, `%${q.get("q")}%`); }
      sql += " ORDER BY ts DESC LIMIT ?";
      params.push(Math.min(Number(q.get("limit") || 100), 1000));
      return this.db.query(sql, ...params).map((r) => {
        r.detail = JSON.parse(r.detail || "{}");
        if (!u.can_view_location) {
          delete r.detail.place;
          if (r.kind === "place_arrived") r.title = "Arrived at a saved place";
          if (r.kind === "place_left") r.title = "Left a saved place";
        }
        return r;
      });
    });
    on("GET", "/api/vehicles/{vid}/location/history", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      if (!u.can_view_location) bad(403, "Location is hidden for your account.");
      const [since, until] = this.window(c, "7d");
      const out: number[][] = [];
      for (const r of this.db.query("SELECT ts, lat, lon FROM telemetry WHERE vehicle_id = ? AND ts BETWEEN ? AND ? AND lat IS NOT NULL ORDER BY ts", vid, since, until)) {
        const last = out[out.length - 1];
        if (last && Math.abs(last[1] - r.lat) < 0.0003 && Math.abs(last[2] - r.lon) < 0.0003) continue;
        out.push([r.ts, r.lat, r.lon]);
      }
      return { points: out };
    });

    // ------------------------------------------------------------ places
    const placeBody = (b: Dict) => {
      const name = str(b.name, 60, "name");
      if (!name.length) bad(422, "name is required");
      const kind = b.kind ?? "favourite";
      if (!["home", "work", "favourite", "charger"].includes(kind)) bad(422, "Unknown place type");
      return { name, kind, lat: optNum(b.lat, "lat", -90, 90) ?? bad(422, "lat is required"), lon: optNum(b.lon, "lon", -180, 180) ?? bad(422, "lon is required"),
        radius_m: optNum(b.radius_m, "radius_m", 30, 5000) ?? 150, private: (optBool(b.private, "private") ?? true) ? 1 : 0 };
    };
    on("GET", "/api/places", async (c) => {
      const u = await this.user(c);
      let rows = this.svc.places();
      if (!u.can_view_location) rows = rows.map((r) => ({ ...r, lat: null, lon: null }));
      else if (!hasRole(u, "admin")) rows = rows.map((r) => (r.private ? { ...r, lat: null, lon: null, hidden: true } : r));
      return rows;
    });
    on("POST", "/api/places", async (c) => {
      await this.role(c, "admin");
      const p = placeBody(c.body);
      if (p.kind === "home" && this.db.scalar("SELECT COUNT(*) FROM places WHERE kind = 'home'")) bad(409, "A home place already exists. Edit it instead.");
      const id = this.db.insert("places", { ...p, created_at: now() });
      analytics.rematchPlaces(this.db, this.svc.places(), this.svc.tariffs());
      return { id };
    });
    on("PUT", "/api/places/{pid}", async (c) => {
      await this.role(c, "admin");
      const pid = +c.params[0];
      if (!this.db.one("SELECT id FROM places WHERE id = ?", pid)) bad(404, "Place not found");
      this.db.update("places", "id", pid, placeBody(c.body));
      analytics.rematchPlaces(this.db, this.svc.places(), this.svc.tariffs());
      return { ok: true };
    });
    on("DELETE", "/api/places/{pid}", async (c) => {
      await this.role(c, "admin");
      this.db.run("DELETE FROM places WHERE id = ?", +c.params[0]);
      return { ok: true };
    });

    // ------------------------------------------------------------ exports
    const EXPORTS: Dict = {
      telemetry: "SELECT ts, reported_at, soc, range_km, odometer, interior_temp, exterior_temp, charge_power_kw, charge_state, plugged, drive_state, speed, lat, lon, locked, tyre_fl, tyre_fr, tyre_rl, tyre_rr, battery_12v FROM telemetry WHERE vehicle_id = ? AND ts BETWEEN ? AND ? ORDER BY ts",
      trips: "SELECT source, started_at, ended_at, distance_km, duration_s, avg_speed, energy_kwh, consumption_kwh_100km, regen_kwh, start_odometer, end_odometer, start_place, end_place, start_lat, start_lon, end_lat, end_lon FROM trips WHERE vehicle_id = ? AND started_at BETWEEN ? AND ? AND ended_at IS NOT NULL ORDER BY started_at",
      charging: "SELECT status, started_at, ended_at, start_soc, end_soc, energy_kwh, energy_source, max_power_kw, avg_power_kw, charge_type, place_name, lat, lon, cost, cost_source, tariff_name, notes FROM charge_sessions WHERE vehicle_id = ? AND started_at BETWEEN ? AND ? ORDER BY started_at",
      events: "SELECT ts, kind, category, severity, title, detail, source FROM events WHERE (vehicle_id = ? OR vehicle_id IS NULL) AND ts BETWEEN ? AND ? ORDER BY ts",
      commands: "SELECT requested_at, user_label, command, params, status, message, accepted_at, finished_at, verified_at FROM commands WHERE vehicle_id = ? AND requested_at BETWEEN ? AND ? ORDER BY requested_at",
    };
    const LOC = new Set(["lat", "lon", "start_lat", "start_lon", "end_lat", "end_lon"]);
    const TIME = ["ts", "reported_at", "started_at", "ended_at", "requested_at", "accepted_at", "finished_at", "verified_at"];
    on("GET", "/api/vehicles/{vid}/export/{file}", async (c) => {
      const u = await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const m = /^(\w+)\.(csv|json)$/.exec(c.params[1]);
      if (!m || !EXPORTS[m[1]]) bad(404, "Unknown export");
      const [, kind, fmt] = m!;
      const since = now() - (RANGES[c.url.searchParams.get("range") || "all"] ?? RANGES["30d"]);
      const keepLoc = c.url.searchParams.get("include_location") === "true" && u.can_view_location;
      const rows = this.db.query(EXPORTS[kind], vid, since, now())
        .filter((r) => kind !== "events" || u.can_view_location || !["place_arrived", "place_left", "auto_sentry", "auto_sentry_decision"].includes(r.kind))
        .map((r) => {
        for (const col of Object.keys(r)) if (LOC.has(col) && !keepLoc) delete r[col];
        for (const col of TIME) if (col in r && r[col] !== null) r[`${col}_local`] = fmtLocal(r[col]);
        return r;
      });
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const headers = { "content-disposition": `attachment; filename="${kind}-${stamp}.${fmt}"` };
      if (fmt === "json") return new Response(JSON.stringify({ synthetic: false, rows }, null, 1), { headers: { ...headers, "content-type": "application/json" } });
      // Columns from every row (a later row can have a time the first row lacks).
      const cols = [...new Set(rows.flatMap((r: Dict) => Object.keys(r)))];
      const esc = (v: any) => { const s = v === null || v === undefined ? "" : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      const csv = rows.length ? [cols.join(","), ...rows.map((r) => cols.map((k) => esc(r[k])).join(","))].join("\r\n") + "\r\n" : "";
      return new Response(csv, { headers: { ...headers, "content-type": "text/csv" } });
    });

    // ------------------------------------------------------------ updates
    on("GET", "/api/updates", async (c) => { await this.user(c); return this.updates.check(); });
    on("POST", "/api/updates/check", async (c) => { await this.role(c, "admin"); return this.updates.check(true); });
    on("PUT", "/api/updates", async (c) => {
      await this.role(c, "admin");
      return this.updates.setEnabled(optBool(c.body.enabled, "enabled") ?? bad(422, "enabled is required"));
    });

    // ------------------------------------------------------------ settings
    on("GET", "/api/settings", async (c) => {
      await this.user(c);
      const ch = await this.notifier.channels();
      if (ch.webhook.secret) ch.webhook.secret = "********";
      return { prefs: this.svc.prefs(), polling: this.svc.polling(), polling_defaults: DEFAULT_POLLING, tariffs: this.svc.tariffs(),
        quiet_hours: this.notifier.quiet(), timezone: timeZone(), channels: ch, rules: listRules(this.db), mode: "live", secret_key_from_file: false };
    });
    const merge = (key: string, defaults: Dict, values: Dict) => {
      const cur = { ...defaults, ...(this.db.getSetting(key, {}) || {}) };
      for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined) cur[k] = v;
      this.db.setSetting(key, cur);
      return cur;
    };
    on("PUT", "/api/settings/prefs", async (c) => {
      await this.role(c, "admin");
      const b = c.body;
      return merge("prefs", DEFAULT_PREFS, {
        store_location_history: optBool(b.store_location_history, "store_location_history"),
        telemetry_retention_days: optNum(b.telemetry_retention_days, "telemetry_retention_days", 0, 3650, true),
        location_retention_days: optNum(b.location_retention_days, "location_retention_days", 0, 3650, true),
        events_retention_days: optNum(b.events_retention_days, "events_retention_days", 0, 3650, true),
        move_threshold_m: optNum(b.move_threshold_m, "move_threshold_m", 50, 5000, true),
        geofence_hysteresis_m: optNum(b.geofence_hysteresis_m, "geofence_hysteresis_m", 0, 1000, true),
      });
    });
    on("PUT", "/api/settings/polling", async (c) => {
      await this.role(c, "admin");
      const b = c.body;
      const limits: Dict = { parked_s: [120, 7200], active_s: [30, 1800], charging_s: [120, 3600], driving_s: [30, 900], slow_s: [600, 86400], modes_s: [300, 86400], trips_s: [600, 86400] };
      const vals: Dict = {};
      for (const [k, [lo, hi]] of Object.entries(limits)) vals[k] = optNum(b[k], k, lo, hi, true);
      const res = merge("polling", DEFAULT_POLLING, vals);
      this.svc.requestWake(now());
      return res;
    });
    on("PUT", "/api/settings/timezone", async (c) => {
      await this.role(c, "admin");
      const name = c.body.timezone;
      if (!validTimeZone(name)) return bad(422, "Unknown time zone.");
      return { timezone: this.svc.setTimeZone(name) };
    });
    on("PUT", "/api/settings/tariffs", async (c) => {
      await this.role(c, "admin");
      const b = c.body;
      const h = b.home && typeof b.home === "object" ? b.home : bad(422, "home is required");
      const mode = h.mode ?? "tou";
      if (!["flat", "tou"].includes(mode)) bad(422, "mode must be flat or tou");
      const periods = Array.isArray(h.periods) ? h.periods : [];
      if (periods.length > 12) bad(422, "Too many periods");
      const data = {
        currency: "AUD",
        home: { name: str(h.name, 40, "name", "Home"), mode, flat_rate: optNum(h.flat_rate, "flat_rate", 0, 5) ?? 0.3,
          periods: periods.map((p: Dict) => ({ name: str(p.name, 40, "name"), start: hhmm(p.start, "start"), end: hhmm(p.end, "end"), rate: optNum(p.rate, "rate", 0, 5) ?? bad(422, "rate is required") })),
          efficiency: optNum(h.efficiency, "efficiency", 0.5, 1) ?? 0.9 },
        public_ac_rate: optNum(b.public_ac_rate, "public_ac_rate", 0, 5) ?? bad(422, "public_ac_rate is required"),
        public_dc_rate: optNum(b.public_dc_rate, "public_dc_rate", 0, 5) ?? bad(422, "public_dc_rate is required"),
      };
      this.db.setSetting("tariffs", data);
      return data;
    });
    on("GET", "/api/settings/tariffs/default", async (c) => { await this.user(c); return analytics.DEFAULT_TARIFFS; });

    on("GET", "/api/ui-prefs", async (c) => {
      const u = await this.user(c);
      return this.db.getSetting(`ui:${u.id}`, null) || { theme: "system", home_cards: ["security", "climate", "charging", "location", "health", "activity"],
        shortcuts: ["lock", "climate", "flash"], vehicle_id: null };
    });
    on("PUT", "/api/ui-prefs", async (c) => {
      const u = await this.user(c);
      const b = c.body;
      const theme = b.theme ?? "system";
      if (!["system", "dark", "light"].includes(theme)) bad(422, "Unknown theme");
      const list = (v: any, max: number) => (Array.isArray(v) ? v.slice(0, max).map(String) : []);
      const data = { theme, home_cards: list(b.home_cards, 20), shortcuts: [...new Set(list(b.shortcuts, 8).map((s: string) => (s === "charge_start" || s === "charge_stop" ? "charge" : s)))].filter((s) => SAFE_SHORTCUTS.has(s)),
        vehicle_id: b.vehicle_id == null ? null : Number(b.vehicle_id) };
      this.db.setSetting(`ui:${u.id}`, data);
      return data;
    });

    // ------------------------------------------------------------ automations
    on("GET", "/api/vehicles/{vid}/automations", async (c) => {
      await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const st = this.svc.automations!.status(vid);
      if (!c.user!.can_view_location) { st.nearest_safe_place = null; st.last_decision = null; st.zone = st.zone === "unknown" ? "unknown" : "hidden"; }
      return { auto_sentry: st, places: this.svc.places().length };
    });
    on("PUT", "/api/automations/auto-sentry", async (c) => {
      await this.role(c, "admin");
      const b = c.body;
      if (b.safe_kinds != null && (!Array.isArray(b.safe_kinds) || b.safe_kinds.length > 4 || !b.safe_kinds.every((k: any) => ["home", "work", "favourite", "charger"].includes(k)))) bad(400, "Unknown place type");
      const cur = { ...DEFAULT_AUTO_SENTRY, ...(this.db.getSetting("auto_sentry", {}) || {}) };
      const vals: Dict = { enabled: optBool(b.enabled, "enabled"), safe_kinds: b.safe_kinds ?? null, margin_m: optNum(b.margin_m, "margin_m", 20, 500, true),
        min_parked_min: optNum(b.min_parked_min, "min_parked_min", 0, 60, true), override_hours: optNum(b.override_hours, "override_hours", 0, 168),
        min_soc: optNum(b.min_soc, "min_soc", 0, 80, true), disarm_in_safe_place: optBool(b.disarm_in_safe_place, "disarm_in_safe_place") };
      for (const [k, v] of Object.entries(vals)) if (v !== null) cur[k] = v;
      if (cur.enabled && !this.svc.places().some((p) => cur.safe_kinds.includes(p.kind))) {
        bad(400, "Add at least one safe place (for example Home) on the Location page first, otherwise sentry would be armed everywhere, including at home.");
      }
      this.db.setSetting("auto_sentry", cur);
      this.svc.requestWake(now());
      return cur;
    });
    on("POST", "/api/vehicles/{vid}/automations/auto-sentry/resume", async (c) => {
      await this.role(c, "operator");
      this.svc.automations!.clearOverride(+c.params[0]);
      this.svc.requestWake(now());
      return { ok: true };
    });
    on("GET", "/api/vehicles/{vid}/precondition", async (c) => {
      await this.user(c);
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      return this.svc.automations!.pre.status(vid);
    });
    on("PUT", "/api/vehicles/{vid}/precondition", async (c) => {
      await this.role(c, "operator");
      const vid = +c.params[0];
      this.vehicleOr404(vid);
      const list = Array.isArray(c.body.schedules) ? c.body.schedules : [];
      if (list.length > 8) bad(422, "At most 8 schedules");
      try { this.svc.automations!.pre.saveSchedules(vid, list); } catch (e) {
        if (e instanceof ScheduleError) bad(400, e.message);
        throw e;
      }
      this.svc.requestWake(now());
      return this.svc.automations!.pre.status(vid);
    });

    // ------------------------------------------------------------ notifications
    on("PUT", "/api/notifications/rules/{kind}", async (c) => {
      await this.role(c, "admin");
      const kind = c.params[0];
      if (!RULES[kind]) bad(404, "Unknown rule");
      const b = c.body;
      const values: Dict = {};
      const en = optBool(b.enabled, "enabled");
      if (en !== null) values.enabled = en ? 1 : 0;
      if (b.params && typeof b.params === "object") {
        const allowed = RULES[kind].params ?? {};
        const clean: Dict = {};
        for (const [k, v] of Object.entries(b.params)) {
          if (!(k in allowed)) continue;
          if (Array.isArray(allowed[k])) clean[k] = Array.isArray(v) ? v.slice(0, 5).map(String) : allowed[k];
          else { const n = Number(v); if (typeof v === "boolean" || !Number.isFinite(n)) bad(400, `${k} must be a number`); clean[k] = n; }
        }
        values.params = JSON.stringify(clean);
      }
      const cd = optNum(b.cooldown_min, "cooldown_min", 0, 10080);
      if (cd !== null) values.cooldown_min = cd;
      const bq = optBool(b.bypass_quiet, "bypass_quiet");
      if (bq !== null) values.bypass_quiet = bq ? 1 : 0;
      this.db.update("notification_rules", "kind", kind, values);
      return { ok: true };
    });
    on("PUT", "/api/notifications/channels", async (c) => {
      await this.role(c, "admin");
      const b = c.body;
      const saved = this.db.getSetting("notify_channels", {}) || {};
      const secrets = (await this.store.get("notify_channel_secrets")) || {};
      const url = httpsUrl;
      if (b.webhook && typeof b.webhook === "object") {
        const w = Object.fromEntries(["enabled", "url"].filter((k) => k in b.webhook).map((k) => [k, b.webhook[k]]));
        url(w.url, "Webhook");
        saved.webhook = { ...(saved.webhook || {}), ...w };
        if (b.webhook.secret != null && b.webhook.secret !== "********") secrets.webhook_secret = b.webhook.secret;
      }
      if (b.webpush && typeof b.webpush === "object") saved.webpush = { enabled: !!(b.webpush.enabled ?? true) };
      this.db.setSetting("notify_channels", saved);
      await this.store.set("notify_channel_secrets", secrets);
      return { ok: true };
    });
    on("PUT", "/api/notifications/quiet", async (c) => {
      await this.role(c, "admin");
      const enabled = optBool(c.body.enabled, "enabled");
      if (enabled === null) bad(422, "enabled is required");
      // Left out (an older page): keep the saved choice.
      const summary = optBool(c.body.morning_summary, "morning_summary") ?? this.notifier.quiet().morning_summary === true;
      this.db.setSetting("quiet_hours", { enabled, start: hhmm(c.body.start, "start"), end: hhmm(c.body.end, "end"), morning_summary: summary });
      return { ok: true };
    });
    on("POST", "/api/notifications/test", async (c) => {
      await this.role(c, "admin");
      const results = await this.notifier.deliverSync("Test notification", "Notifications from ZZZKR are working.");
      this.db.insert("notification_log", { ts: now(), rule_kind: "test", title: "Test notification", body: "Manual test",
        status: Object.values(results).some((v) => v === "ok") ? "sent" : "failed", channels: JSON.stringify(results) });
      return { results };
    });
    on("GET", "/api/notifications/log", async (c) => {
      await this.user(c);
      return this.db.query("SELECT * FROM notification_log ORDER BY ts DESC LIMIT ?", Math.min(Number(c.url.searchParams.get("limit") || 100), 500))
        .map((r) => ({ ...r, channels: JSON.parse(r.channels || "[]") }));
    });

    // ------------------------------------------------------------ web push
    on("GET", "/api/push/vapid", async (c) => { await this.user(c); return { public_key: (await this.notifier.vapid()).public_key }; });
    on("POST", "/api/push/subscribe", async (c) => {
      const u = await this.user(c);
      const endpoint = str(c.body.endpoint, 1000, "endpoint");
      if (!isPushEndpoint(endpoint)) bad(400, "Invalid push endpoint");
      const keys = c.body.keys || {};
      if (!keys.p256dh || !keys.auth) bad(400, "Missing push keys");
      this.db.run("DELETE FROM push_subscriptions WHERE endpoint = ?", endpoint);
      this.db.insert("push_subscriptions", { user_id: u.id, endpoint, p256dh: String(keys.p256dh), auth: String(keys.auth),
        user_agent: (c.req.headers.get("user-agent") || "").slice(0, 200), created_at: now() });
      return { ok: true };
    });
    on("POST", "/api/push/unsubscribe", async (c) => {
      const u = await this.user(c);
      this.db.run("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?", str(c.body.endpoint, 1000, "endpoint"), u.id);
      return { ok: true };
    });
    on("POST", "/api/push/known", async (c) => {
      await this.user(c);
      return { known: !!this.db.scalar("SELECT 1 FROM push_subscriptions WHERE endpoint = ?", str(c.body.endpoint, 1000, "endpoint")) };
    });
    // Stop alerts to every other device (e.g. after removing someone from Access); keeps this one if given.
    on("POST", "/api/push/unsubscribe-others", async (c) => {
      await this.role(c, "admin");
      const keep = typeof c.body.endpoint === "string" ? c.body.endpoint : "";
      const n = this.db.scalar("SELECT COUNT(*) FROM push_subscriptions WHERE endpoint != ?", keep);
      this.db.run("DELETE FROM push_subscriptions WHERE endpoint != ?", keep);
      return { removed: n };
    });

    // ------------------------------------------------------------ cloud account
    on("GET", "/api/cloud", async (c) => {
      await this.role(c, "admin");
      const info = await this.svc.connection();
      const app = (await this.store.get("zeekr_app_secrets")) || {};
      return { ...info, app_secrets: Object.fromEntries(SECRET_KEYS.map((k) => [k, !!app[k]])), vehicles: this.svc.vehicles().length };
    });
    on("PUT", "/api/cloud/credentials", async (c) => {
      await this.role(c, "admin");
      const cc = c.body.country_code ?? "AU";
      if (!/^[A-Z]{2}$/.test(cc)) bad(422, "country_code must be two capital letters");
      await this.store.set("zeekr_credentials", { email: str(c.body.email, 200, "email").trim(), password: str(c.body.password, 500, "password"), country_code: cc });
      this.store.delete("zeekr_session");
      this.svc.resumeAfterCredentials();
      return { ok: true };
    });
    on("PUT", "/api/cloud/app-secrets", async (c) => {
      await this.role(c, "admin");
      let data: Dict;
      try { data = JSON.parse(str(c.body.secrets_json, 20000, "secrets_json")); } catch { return bad(400, "That is not valid JSON."); }
      const missing = SECRET_KEYS.filter((k) => !String(data[k] ?? "").trim());
      if (missing.length) bad(400, `Missing keys: ${missing.join(", ")}`);
      await this.store.set("zeekr_app_secrets", Object.fromEntries(SECRET_KEYS.map((k) => [k, String(data[k]).trim()])));
      this.store.delete("zeekr_session");
      this.svc.resumeAfterCredentials();
      return { ok: true };
    });
    on("POST", "/api/cloud/test", async (c) => {
      await this.role(c, "admin");
      this.svc.resumeAfterCredentials();
      try {
        await this.svc.adapter.connect();
        const vehicles = await this.svc.syncVehicles();
        return { ok: true, vehicles: vehicles.length };
      } catch (e) {
        if (e instanceof AdapterError) bad(502, e.message);
        throw e;
      }
    });
    on("DELETE", "/api/cloud", async (c) => {
      await this.role(c, "admin");
      for (const n of ["zeekr_credentials", "zeekr_app_secrets", "zeekr_session"]) this.store.delete(n);
      this.svc.resumeAfterCredentials();
      return { ok: true };
    });

    // ------------------------------------------------------------ admin
    on("GET", "/api/admin/backup", async (c) => {
      await this.role(c, "admin");
      const tables: Dict = {};
      for (const t of DATA_TABLES) tables[t] = this.db.query(`SELECT * FROM ${t}`);
      const name = `zzzkr-backup-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}.json`;
      return new Response(JSON.stringify({ format: "zzzkr-cf-backup", version: 1, schema_version: this.db.schemaVersion, created_at: now(),
        note: "Secrets are encrypted with the Worker's DATA_KEY.", tables }), {
        headers: { "content-type": "application/json", "content-disposition": `attachment; filename="${name}"` } });
    });
    on("POST", "/api/admin/backup-now", async (c) => {
      await this.role(c, "admin");
      if (!this.backupNow) bad(409, "R2 backups are not set up for this Worker.");
      return { ...(await this.backupNow!()), last_backup: this.svc.rt.last_backup || null };
    });
    on("GET", "/api/admin/diagnostics", async (c) => {
      await this.role(c, "admin");
      const counts: Dict = {};
      for (const t of ["telemetry", "events", "commands", "charge_sessions", "trips", "places", "users", "push_subscriptions"]) counts[t] = this.db.scalar(`SELECT COUNT(*) FROM ${t}`);
      const shape = (d: any, depth = 0): any => {
        if (d && typeof d === "object" && !Array.isArray(d) && depth < 4) return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, shape(v, depth + 1)]));
        if (Array.isArray(d)) return [`list[${d.length}]`];
        return d === null ? "NoneType" : typeof d === "number" ? (Number.isInteger(d) ? "int" : "float") : typeof d === "boolean" ? "bool" : typeof d === "string" ? "str" : "dict";
      };
      const payload: Dict = {};
      for (const row of this.db.query("SELECT vehicle_id, raw FROM latest_state")) {
        const raw = JSON.parse(row.raw || "{}");
        payload[row.vehicle_id] = Object.fromEntries(Object.entries(raw).map(([ep, v]: [string, any]) => [ep, { fetched_at: v.fetched_at, fields: shape(v.data) }]));
      }
      return { schema_version: this.db.schemaVersion, mode: "live", db_path: "Durable Object SQLite", db_size_bytes: this.db.databaseSize(), counts,
        connection: await this.svc.connection(), payload_shape: payload, runtime: "Cloudflare Workers",
        r2_backups: !!this.backupNow, last_backup: this.svc.rt.last_backup || null };
    });
  }
}
