// Port of app/service.py for a Durable Object.
//
// The Python poller was a thread that woke every 5 s. Here the Durable Object's
// alarm calls tick() and then sleeps until the next thing is due (a poll, a
// command check, or at most 60 s for the condition rules). Everything the
// thread kept in memory is saved in the runtime table, because Cloudflare can
// evict the object between alarms.
//
// Commands keep the same three stages (sent / accepted / confirmed by the car).
// The check that used to sleep in a thread is a small state machine on the
// command row (commands.verify_state), advanced by the alarm.

import { AdapterAuthError, AdapterError, CloudAdapter, NotConfigured, SendResult } from "./adapter";
import { applyRetention, ChargeTracker, DEFAULT_TARIFFS, ingestCloudTrips, SampledTripTracker } from "./analytics";
import type { Automations } from "./automations";
import { CATALOG, CommandError, CommandSpec, getSpec, publicSpec } from "./commands";
import { Crypto, SecretStore } from "./crypto";
import { Database } from "./db";
import { detect } from "./events";
import { normalise, telemetryRow } from "./normalize";
import { Notifier } from "./notify";
import { addDays, deepCopy, Dict, fmt0, fromLocal, HttpError, isoDate, local, now, timeZone, useTimeZone } from "./util";

export const DEFAULT_POLLING: Dict = { parked_s: 600, active_s: 120, charging_s: 600, driving_s: 60, slow_s: 21600, modes_s: 1800, trips_s: 3600, verify_interval_s: 6 };
export const DEFAULT_PREFS: Dict = { store_location_history: true,
  telemetry_retention_days: 730, location_retention_days: 365, events_retention_days: 0, move_threshold_m: 150, geofence_hysteresis_m: 50 };
const FRESH_S = 15 * 60;
const AGING_S = 6 * 3600;
const ROLES = ["viewer", "operator", "admin"];

export interface SessionUser { id: number; email: string; name: string; role: string; can_view_location: boolean; csrf: string; token_hash: string }
export const hasRole = (u: SessionUser, role: string) => ROLES.indexOf(u.role) >= ROLES.indexOf(role);

export class CommandRejected extends HttpError {}

export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private limit: number, private window: number) {}
  check(key: string, consume = true): [boolean, number] {
    const t = Date.now() / 1000;
    const q = (this.hits.get(key) ?? []).filter((x) => t - x <= this.window);
    this.hits.set(key, q);
    if (q.length >= this.limit) return [false, this.window - (t - q[0])];
    if (consume) q.push(t);
    return [true, 0];
  }
  reset(key: string) { this.hits.delete(key); }
}

interface Runtime {
  due: Record<string, Dict>; cond_since: Record<string, Dict>; parked_at: Record<string, number>;
  failures: number; backoff_until: number; auth_paused_until: number; last_poll_ok_at: number | null; last_poll_error: string;
  cloud_down_since: number | null; discover_due: number; last_retention: number; last_backup: number;
}
const RT_DEFAULT: Runtime = { due: {}, cond_since: {}, parked_at: {}, failures: 0, backoff_until: 0, auth_paused_until: 0,
  last_poll_ok_at: null, last_poll_error: "", cloud_down_since: null, discover_due: 0, last_retention: 0, last_backup: 0 };

/** One lock per vehicle so the alarm and a request never poll the car at the same time. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    await prev;
    try { return await fn(); } finally { release(); }
  }
}

export class VehicleService {
  charge: ChargeTracker;
  sampled: SampledTripTracker;
  automations: Automations | null = null;
  rt: Runtime;
  state = new Map<number, Dict>();
  raw = new Map<number, Dict>();
  refreshLimiter = new RateLimiter(2, 60);
  commandLimiter = new RateLimiter(12, 60);
  private locks = new Map<number, Mutex>();
  /** Set by the Durable Object: ask for the alarm to fire no later than this time. */
  requestWake: (at: number) => void = () => {};

  constructor(public db: Database, public store: SecretStore, public crypto: Crypto, public adapter: CloudAdapter, public notifier: Notifier) {
    useTimeZone(db.getSetting("timezone", null));
    this.charge = new ChargeTracker(db);
    this.sampled = new SampledTripTracker(db);
    this.rt = { ...deepCopy(RT_DEFAULT), ...db.getRuntime<Partial<Runtime>>("service", {}) };
    for (const row of db.query("SELECT * FROM latest_state")) {
      try {
        this.state.set(row.vehicle_id, JSON.parse(row.state));
        const raw = JSON.parse(row.raw || "{}");
        this.raw.set(row.vehicle_id, raw);
        if (Object.keys(raw).length) { // re-read the saved payloads with the current decoding rules
          const payloads: Dict = {}, fetched: Dict = {};
          for (const [k, v] of Object.entries(raw)) { payloads[k] = (v as Dict).data; fetched[k] = (v as Dict).fetched_at; }
          this.state.set(row.vehicle_id, normalise(payloads, fetched));
        }
      } catch { /* skip */ }
    }
  }

  saveRt() { this.db.setRuntime("service", this.rt); }
  private lock(vid: number) { if (!this.locks.has(vid)) this.locks.set(vid, new Mutex()); return this.locks.get(vid)!; }
  dueFor(vid: number): Dict { return (this.rt.due[String(vid)] ??= {}); }

  polling(): Dict { return { ...DEFAULT_POLLING, ...(this.db.getSetting("polling", {}) || {}) }; }
  prefs(): Dict { return { ...DEFAULT_PREFS, ...(this.db.getSetting("prefs", {}) || {}) }; }
  tariffs(): Dict { return this.db.getSetting("tariffs", null) || DEFAULT_TARIFFS; }
  /** Save the time zone and use it from now on for schedules, quiet hours, tariffs and dates. */
  setTimeZone(name: string): string {
    const before = timeZone();
    this.db.setSetting("timezone", name);
    const after = useTimeZone(name);
    if (after !== before) {
      const t = now();
      for (const v of this.vehicles()) this.automations?.pre.startAgainFrom(v.id, t);
      this.requestWake(t);
    }
    return after;
  }
  /** A new install (no zone saved, no car yet): the first browser can set the zone without asking. */
  timeZoneNew(): boolean { return this.db.getSetting("timezone", null) === null && !this.vehicles().length; }
  places(): Dict[] { return this.db.query("SELECT * FROM places ORDER BY id"); }

  vehicles(): Dict[] { return this.db.query("SELECT id, vin_last4, display_name, model, colour, battery_kwh, active FROM vehicles WHERE active = 1 ORDER BY id"); }
  vehicle(vid: number): Dict | null { return this.db.one("SELECT id, vin_last4, display_name, model, colour, battery_kwh, active, info FROM vehicles WHERE id = ? AND active = 1", vid); }
  async vin(vid: number): Promise<string> {
    const row = this.db.one("SELECT vin_enc FROM vehicles WHERE id = ?", vid);
    if (!row) throw new AdapterError("vehicle not found");
    return this.crypto.decrypt(row.vin_enc);
  }

  async syncVehicles(): Promise<Dict[]> {
    for (const info of await this.adapter.listVehicles()) {
      const h = await this.crypto.lookupHash(info.vin);
      const existing = this.db.one("SELECT id FROM vehicles WHERE vin_hash = ?", h);
      const meta = JSON.stringify({ shared: info.shared, ...info.extra });
      if (existing) this.db.update("vehicles", "id", existing.id, { model: info.model, colour: info.colour, info: meta, active: 1 });
      else this.db.insert("vehicles", { vin_hash: h, vin_enc: await this.crypto.encrypt(info.vin), vin_last4: info.vin.slice(-4),
        display_name: info.name || "My 7X", model: info.model, colour: info.colour, battery_kwh: 100, info: meta, created_at: now() });
    }
    return this.vehicles();
  }

  stateView(vid: number, includeLocation = true): Dict | null {
    const st0 = this.state.get(vid);
    if (!st0) return null;
    const st = deepCopy(st0);
    const t = now();
    for (const sec of Object.values(st.sections) as Dict[]) sec.freshness = freshness(sec, t);
    st.freshness = freshness({ reported_at: st.reported_at, fetched_at: st.fetched_at, available: st.fetched_at !== null && st.fetched_at !== undefined }, t);
    if (!includeLocation) {
      const loc = st.sections.location;
      loc.lat = loc.lon = loc.altitude = null;
      loc.hidden = true;
    }
    st.server_time = t;
    st.synthetic = false;
    return st;
  }

  /** Fetch endpoints and process the state. Throws on auth errors and on a failed status read. */
  async poll(vid: number, endpoints: string[] = ["status"]): Promise<Dict> {
    const vin = await this.vin(vid);
    const raw = this.raw.get(vid) ?? {};
    this.raw.set(vid, raw);
    const errors: Dict = {};
    let gotAny = false;
    for (const ep of endpoints) {
      try {
        raw[ep] = { data: await this.adapter.fetch(vin, ep), fetched_at: now() };
        gotAny = true;
      } catch (e) {
        if (e instanceof AdapterAuthError) {
          if (gotAny) await this.process(vid, raw); // keep what was read before the sign-in failed
          throw e;
        }
        if (e instanceof AdapterError) {
          errors[ep] = e.message;
          if (ep === "status") throw e;
          continue;
        }
        throw e;
      }
    }
    if (gotAny) await this.process(vid, raw);
    return errors;
  }

  async process(vid: number, raw: Dict): Promise<Dict> {
    const prefs = this.prefs();
    const payloads: Dict = {}, fetched: Dict = {};
    for (const [k, v] of Object.entries(raw)) { payloads[k] = (v as Dict).data; fetched[k] = (v as Dict).fetched_at; }
    const next = normalise(payloads, fetched);
    this.automations?.observePosition(vid, next);
    // When this server last saw the car charging (by fetch time; works with unknown SoC or old report times).
    // Time of the status read that says "charging" (not an older cached charging-details read).
    if (next.sections.charging.state === "charging" && fetched.status) this.db.setSetting(`charging_seen:${vid}`, { at: fetched.status });
    const prev = this.state.get(vid) ?? null;
    const vehicle = this.vehicle(vid) || {};
    const places = this.places();
    this.state.set(vid, next);
    this.db.run("INSERT INTO latest_state (vehicle_id, fetched_at, state, raw) VALUES (?, ?, ?, ?) ON CONFLICT(vehicle_id) DO UPDATE SET fetched_at = excluded.fetched_at, state = excluded.state, raw = excluded.raw",
      vid, next.fetched_at || now(), JSON.stringify(next), JSON.stringify(raw));
    this.recordTelemetry(vid, next, prefs);
    const lowRule = this.notifier.rule("battery_low");
    const evPrefs = { ...prefs, battery_low_pct: lowRule?.params?.threshold_pct ?? 20 };
    for (const ev of detect(prev, next, places, evPrefs)) this.recordEvent(vid, ev, "cloud", vehicle.display_name || "");
    const battery = Number(vehicle.battery_kwh || 100);
    const keepLoc = !!prefs.store_location_history;
    this.charge.update(vid, next, battery, places, this.tariffs(), keepLoc, this.automations?.rememberedPlace(vid, next.sections));
    this.sampled.update(vid, next, battery, places, keepLoc);
    const was = prev?.sections, current = next.sections;
    const moved = Number.isFinite(was?.health.odometer) && Number.isFinite(current.health.odometer)
      && current.health.odometer - was.health.odometer >= 0.5;
    if (was?.security.locked === true && current.security.locked === false)
      this.dueFor(vid).unlocked_at = now();
    if (current.driving.state === "parked" && (was?.driving.state === "driving" || moved)) {
      if (this.automations?.config().enabled && !this.dueFor(vid)["fail:modes"] &&
          (fetched.modes ?? 0) < fetched.status) this.dueFor(vid).modes = 0;
      this.dueFor(vid).trips = now() + 300; // fetch the trip log soon after a drive ends
      this.rt.parked_at[String(vid)] = now();
    }
    if (prev && prev.sections.driving.state !== "driving" && next.sections.driving.state === "driving") this.automations?.resetAfterDrive(vid);
    if (this.automations && prev) {
      try { this.automations.onStateChange(vid, prev, next); } catch (e) { console.error("automation state hook failed", e); }
    }
    this.saveRt();
    return next;
  }

  private recordTelemetry(vid: number, next: Dict, prefs: Dict) {
    if (next.fetched_at === null || next.fetched_at === undefined) return;
    const row = telemetryRow(next);
    if (!prefs.store_location_history) row.lat = row.lon = null;
    const last = this.db.one("SELECT ts, reported_at FROM telemetry WHERE vehicle_id = ? ORDER BY ts DESC LIMIT 1", vid);
    if (last && last.reported_at === row.reported_at && row.reported_at !== null && row.ts - last.ts < 1800) return;
    this.db.insert("telemetry", { ...row, vehicle_id: vid });
  }

  recordEvent(vid: number | null, ev: Dict, source = "cloud", notifyName = "", ts?: number): number {
    const id = this.db.insert("events", { vehicle_id: vid, ts: ts || now(), kind: ev.kind, category: ev.category, severity: ev.severity ?? "info",
      title: ev.title, detail: JSON.stringify(ev.detail ?? {}), source });
    try { this.notifier.onEvent(vid, ev, notifyName); } catch (e) { console.error("notification dispatch failed", e); }
    return id;
  }

  // ---------------------------------------------------------------- poller
  intervalFor(vid: number): number {
    const p = this.polling();
    const st = this.state.get(vid);
    if (!st) return Number(p.active_s);
    const s = st.sections;
    const enabled = this.automations?.config().enabled;
    if (s.driving.state === "driving") return Number(p.driving_s);
    // Just parked with Auto Sentry on: read a little more often so it arms soon after its wait.
    // (The car itself only reports about once a minute, so faster reads would only repeat it.)
    if (enabled && s.driving.state === "parked" && now() - (this.rt.parked_at[String(vid)] || 0) < 180
        && s.modes.sentry !== true) return Math.min(30, Number(p.active_s));
    if (enabled && s.security.locked === false && now() - (this.dueFor(vid).unlocked_at ?? 0) < 180)
      return Math.min(30, Number(p.active_s));
    if (s.climate.ac_on) return Number(p.active_s);
    const base = Number(s.charging.state === "charging" ? p.charging_s : p.parked_s);
    const hour = local(now()).hour;
    const overnight = (hour >= 22 || hour < 7) && s.modes.sentry !== true &&
      this.automations?.rememberedPlace(vid, s)?.kind === "home" && s.charging.state !== "charging";
    const settled = enabled ? Math.min(base, overnight ? 600 : 300) : base;
    if (s.charging.state === "charging") return settled;
    const parkedAt = this.rt.parked_at[String(vid)];
    if (parkedAt && now() - parkedAt < 20 * 60) return Number(p.active_s);
    return settled;
  }

  private static backoff(due: Dict, key: string): number {
    const n = (due[`fail:${key}`] ?? 0) + 1;
    due[`fail:${key}`] = n;
    return Math.min(900 * 2 ** (n - 1), 6 * 3600);
  }
  private static recovered(due: Dict, key: string, interval: number): number {
    delete due[`fail:${key}`];
    return interval;
  }

  /**
   * Any error that is not a normal cloud error (a report in an unexpected form, a bug) also waits longer
   * after each try and raises the alert. Without this the alarm would ask Zeekr again every second.
   */
  async tick(t = now()): Promise<void> {
    try {
      await this.pollDue(t);
    } catch (e) {
      console.error("poll crashed", e);
      this.onFailure(`The car's report could not be processed (${(e as Error).name}).`);
    }
  }

  private async pollDue(t: number): Promise<void> {
    if (Date.now() / 1000 - this.rt.last_retention > 86400) {
      this.rt.last_retention = now();
      const p = this.prefs();
      try { applyRetention(this.db, Number(p.telemetry_retention_days), Number(p.location_retention_days), Number(p.events_retention_days)); }
      catch (e) { console.error("retention failed", e); }
      this.db.run("DELETE FROM sessions WHERE expires_at < ? OR last_seen_at < ?", now(), now() - 72 * 3600);
      this.saveRt();
    }
    if (t < this.rt.backoff_until || t < this.rt.auth_paused_until) return;
    if (!this.vehicles().length) {
      if (t < this.rt.discover_due) return;
      this.rt.discover_due = t + 900;
      this.saveRt();
      try {
        await this.adapter.connect();
        await this.syncVehicles();
      } catch (e) {
        if (e instanceof NotConfigured) return;
        if (e instanceof AdapterAuthError) return this.onAuthFailure(e.message);
        if (e instanceof AdapterError) return this.onFailure(e.message);
        throw e;
      }
    }
    const p = this.polling();
    for (const v of this.vehicles()) {
      const vid = v.id;
      const due = this.dueFor(vid);
      const eps: string[] = [];
      if (t >= (due.status ?? 0)) {
        eps.push("status");
        const st = this.state.get(vid);
        const chargingNow = st && st.sections.charging.state === "charging";
        if (t >= (due.charging ?? 0)) {
          eps.push("charging");
          due.charging = t + (chargingNow ? 0 : 1800);
        }
      }
      if (t >= (due.slow ?? 0)) eps.push("limit", "charge_plan", "travel_plan");
      if (t >= (due.modes ?? 0)) eps.push("modes");
      if (eps.length) {
        const statusDue = eps.includes("status");
        const stop = await this.lock(vid).run(async () => {
          try {
            const previous = this.state.get(vid)?.sections;
            const before = previous?.driving.state;
            const errs = await this.poll(vid, eps);
            // Refresh the mode on arrival. A cached "on" can be from the previous stop.
            const sections = this.state.get(vid)?.sections;
            const changedStop = Number.isFinite(previous?.health.odometer) && Number.isFinite(sections?.health.odometer)
              && sections!.health.odometer - previous!.health.odometer >= 0.5;
            const arrived = (before === "driving" || changedStop) && sections?.driving.state === "parked";
            const departed = before !== "driving" && sections?.driving.state === "driving" && sections.modes.sentry === true;
            if (statusDue && (arrived || departed) && this.automations?.config().enabled && !eps.includes("modes")
                && !due["fail:modes"]) {
              Object.assign(errs, await this.poll(vid, ["modes"]));
              eps.push("modes");
            }
            if (statusDue) this.onSuccess();
            if (statusDue) due.status = t + this.intervalFor(vid);
            if (eps.includes("limit")) {
              const failed = ["limit", "charge_plan", "travel_plan"].some((e) => e in errs);
              due.slow = t + (failed ? VehicleService.backoff(due, "slow") : VehicleService.recovered(due, "slow", Number(p.slow_s)));
            }
            if (eps.includes("modes")) due.modes = t + ("modes" in errs ? VehicleService.backoff(due, "modes") : VehicleService.recovered(due, "modes", Number(p.modes_s)));
            if (eps.includes("charging") && "charging" in errs) due.charging = t + VehicleService.backoff(due, "charging");
            else if (eps.includes("charging")) delete due["fail:charging"];
            const ns = this.state.get(vid);
            const backingOff = !!due["fail:charging"] && t < (due.charging ?? 0);
            if (!eps.includes("charging") && !backingOff && ns && ns.sections.charging.state === "charging") {
              // A charge just started: read its power now, not at the next 30-minute slot.
              const cerr = await this.poll(vid, ["charging"]);
              due.charging = t + (Object.keys(cerr).length ? VehicleService.backoff(due, "charging") : 0);
            }
            this.saveRt();
            return false;
          } catch (e) {
            if (e instanceof AdapterAuthError) { this.onAuthFailure(e.message); return true; }
            if (e instanceof AdapterError) { this.onFailure(e.message); return true; }
            throw e;
          }
        });
        if (stop) return;
      }
      if (t >= (due.trips ?? 0)) {
        due.trips = t + Number(p.trips_s);
        this.saveRt();
        // After a 079001 refusal, the journey log is only asked again on request.
        if ((this.db.getSetting(`trips_status:${vid}`, null) || {}).code !== "079001") await this.syncTrips(vid);
      }
      await this.evaluateConditions(vid, t);
    }
  }

  /** When the alarm should next fire: the earliest poll or check that is due, at most 60 s away. */
  nextWake(t = now()): number {
    let next = t + 60;
    if (t < this.rt.auth_paused_until) next = Math.min(next, this.rt.auth_paused_until);
    else if (t < this.rt.backoff_until) next = Math.min(next, this.rt.backoff_until);
    else {
      for (const v of this.vehicles()) {
        const due = this.dueFor(v.id);
        for (const k of ["status", "slow", "modes", "trips"]) if (due[k] !== undefined) next = Math.min(next, due[k]);
        if (due.status === undefined) next = t;
      }
      if (!this.vehicles().length) next = Math.min(next, Math.max(t, this.rt.discover_due));
    }
    const v = this.db.scalar("SELECT MIN(json_extract(verify_state, '$.next_at')) FROM commands WHERE status = 'verifying' AND verify_state IS NOT NULL");
    if (v !== null) next = Math.min(next, Number(v));
    return Math.max(next, t + 1);
  }

  private onSuccess() {
    const t = now();
    if (this.rt.cloud_down_since !== null) {
      this.recordEvent(null, { kind: "cloud_restored", category: "system", title: "Cloud connection restored", detail: { down_for_s: Math.round(t - this.rt.cloud_down_since) } });
    }
    Object.assign(this.rt, { cloud_down_since: null, failures: 0, backoff_until: 0, last_poll_ok_at: t, last_poll_error: "" });
    this.saveRt();
  }

  private onFailure(msg: string) {
    this.rt.failures += 1;
    this.rt.last_poll_error = msg;
    const delay = Math.min(1800, 30 * 2 ** Math.min(this.rt.failures - 1, 6));
    this.rt.backoff_until = now() + delay;
    console.warn(`poll failed (${this.rt.failures} in a row), retry in ${delay}s: ${msg}`);
    if (this.rt.cloud_down_since === null && this.rt.failures >= 3) {
      this.rt.cloud_down_since = now();
      this.recordEvent(null, { kind: "cloud_error", category: "system", severity: "warning", title: "Cloud connection failing", detail: { message: msg } });
    }
    this.saveRt();
  }

  onAuthFailure(msg: string) {
    this.rt.last_poll_error = msg;
    this.rt.auth_paused_until = now() + 1800;
    this.recordEvent(null, { kind: "cloud_auth_failed", category: "system", severity: "critical", title: "Cloud sign-in failed", detail: { message: msg } });
    this.saveRt();
  }

  resumeAfterCredentials() {
    Object.assign(this.rt, { auth_paused_until: 0, backoff_until: 0, failures: 0 });
    this.db.run("DELETE FROM settings WHERE key LIKE 'trips_status:%'");
    this.adapter.reset();
    this.saveRt();
    this.requestWake(now());
  }

  requestRefresh(vid: number, userKey: string): boolean {
    const [ok] = this.refreshLimiter.check(`${userKey}:${vid}`);
    if (!ok) return false;
    const due = this.dueFor(vid);
    // Everything the owner may have just changed in the official app (rate limited to 2 a minute).
    for (const k of ["status", "charging", "modes", "slow"]) due[k] = 0;
    this.saveRt();
    this.requestWake(now());
    return true;
  }

  async syncTrips(vid: number, days = 30): Promise<Dict> {
    const key = `trips_status:${vid}`;
    const prev = this.db.getSetting(key, null) || {};
    let data: Dict;
    try {
      data = await this.adapter.journeyLog(await this.vin(vid), days, 100);
    } catch (e) {
      if (e instanceof AdapterAuthError) { this.onAuthFailure(e.message); return { ok: false, message: e.message, code: e.code }; }
      if (e instanceof AdapterError) {
        // A temporary error must not replace a known denial (that would restart automatic requests).
        if (prev.code === "079001" && e.code !== "079001") this.db.setSetting(key, { ...prev, last_check_at: now(), last_check_error: e.message });
        else this.db.setSetting(key, { ok: false, message: e.message, code: e.code, at: now(), last_check_at: now(), ever_ok: !!(prev.ok || prev.ever_ok) });
        return { ok: false, message: e.message, code: e.code };
      }
      throw e;
    }
    const rows = data.data || data.list || [];
    const prefs = this.prefs();
    const locDays = Number(prefs.location_retention_days || 0);
    const added = ingestCloudTrips(this.db, vid, rows, this.places(), !!prefs.store_location_history, locDays > 0 ? now() - locDays * 86400 : 0);
    this.db.setSetting(key, { ok: true, added, at: now() });
    return { ok: true, added };
  }

  async tripTrack(vid: number, tripId: number): Promise<number[][]> {
    const trip = this.db.one("SELECT * FROM trips WHERE id = ? AND vehicle_id = ?", tripId, vid);
    if (!trip) throw new HttpError(404, "Trip not found");
    if (trip.track) return JSON.parse(trip.track);
    if (trip.source !== "cloud") {
      return [[trip.start_lat, trip.start_lon], [trip.end_lat, trip.end_lon]].filter((p) => !p.includes(null));
    }
    const raw = await this.adapter.trackpoints(await this.vin(vid), trip.report_time || 0, trip.external_id);
    const pts: number[][] = [];
    for (const p of raw) {
      const lat = Number(p.latitude), lon = Number(p.longitude);
      if (p.latitude === null || p.longitude === null || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      pts.push([Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6]);
    }
    const prefs = this.prefs();
    const days = Number(prefs.location_retention_days || 0);
    const expired = days > 0 && (trip.started_at || 0) < now() - days * 86400;
    // Shown, but not stored again once exact locations for that date have been removed by retention.
    if (pts.length && prefs.store_location_history && !expired) this.db.update("trips", "id", tripId, { track: JSON.stringify(pts) });
    return pts;
  }

  // ---------------------------------------------------------------- condition rules
  async evaluateConditions(vid: number, t = now()) {
    const st = this.state.get(vid);
    if (!st) return;
    if (this.automations) {
      try { await this.automations.evaluate(vid, t); } catch (e) { console.error("automation evaluation failed", e); }
      try { await this.automations.pre.evaluate(vid, t); } catch (e) { console.error("pre-conditioning evaluation failed", e); }
      try { this.automations.checkQuiet(vid, t); } catch (e) { console.error("sentry reminder check failed", e); }
    }
    const s = st.sections;
    const since = (this.rt.cond_since[String(vid)] ??= {});
    const name = this.vehicle(vid)?.display_name || "";
    const hold = (key: string, active: boolean): number | null => {
      if (!active) { delete since[key]; return null; }
      since[key] ??= t;
      return t - since[key];
    };
    const parked = s.driving.state === "parked";
    let rule = this.notifier.rule("left_unlocked");
    let held = hold("left_unlocked", parked && s.security.locked === false);
    if (rule && held !== null && held >= Number(rule.params.minutes ?? 10) * 60) {
      this.notifier.notify("left_unlocked", `${name}: Car left unlocked`, `Unlocked for ${fmt0(held / 60)} minutes while parked.`, vid, "left_unlocked");
    }
    rule = this.notifier.rule("window_open_parked");
    held = hold("window_open", parked && s.windows.any_open === true);
    if (rule && held !== null && held >= Number(rule.params.minutes ?? 10) * 60) {
      this.notifier.notify("window_open_parked", `${name}: Window open`, "A window has been open for a while with the car parked.", vid, "window_open");
    }
    rule = this.notifier.rule("schedule_not_started");
    const plan = s.schedules.charge_plan;
    const soc = s.battery.soc, limit = s.charging.limit;
    if (rule && plan.active && plan.start && plan.end && s.charging.plugged === true && ["plugged", "complete", "charging"].includes(s.charging.state)
        && soc !== null && limit !== null) {
      const lt = local(t);
      const [sh, sm] = String(plan.start).split(":").slice(0, 2).map(Number); // "HH:MM" or "HH:MM:SS"
      const [eh, em] = String(plan.end).split(":").slice(0, 2).map(Number);
      const grace = Number(rule.params.grace_min ?? 20);
      // The window opened at today's start time if that moment has passed, else at yesterday's
      // (by the clock, not the wall-clock minute, so a repeated hour when clocks go back is handled).
      let startDay = lt;
      let windowStart = fromLocal(startDay.year, startDay.month, startDay.day, sh, sm);
      if (windowStart > t) { startDay = addDays(lt, -1); windowStart = fromLocal(startDay.year, startDay.month, startDay.day, sh, sm); }
      // The window ends at its own wall-clock end time (the next day if it crosses midnight), so a clock
      // change inside the window does not move the end; inside is then judged by real time.
      const endDay = eh * 60 + em <= sh * 60 + sm ? addDays(startDay, 1) : startDay;
      const windowEnd = fromLocal(endDay.year, endDay.month, endDay.day, eh, em);
      const inside = windowStart + grace * 60 <= t && t < windowEnd;
      // Charging seen in this window (even if it has paused since) is not "did not start":
      // a start detected in the window, or a charge session that overlaps it.
      const seen = (this.db.getSetting(`charging_seen:${vid}`, null) || {}).at || 0;
      const started = seen >= windowStart || this.db.one("SELECT 1 AS x FROM events WHERE vehicle_id = ? AND kind = 'charging_started' AND ts >= ? LIMIT 1", vid, windowStart)
        || this.db.one("SELECT 1 AS x FROM charge_sessions WHERE vehicle_id = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?) LIMIT 1", vid, t, windowStart);
      // One alert per window (its date and times), even across midnight or a clock change.
      const p2 = (x: number) => String(x).padStart(2, "0");
      const wkey = `sched:${isoDate(startDay)}:${p2(sh)}${p2(sm)}-${p2(eh)}${p2(em)}`;
      // Once delivered (or being delivered) for this window, never again, whatever the cooldown.
      // ("sending" counts while a delivery could still be running; the date-only key is the format used
      // before this version and only counts for the same window times, which its text names.)
      const already = this.db.one("SELECT 1 AS x FROM notification_log WHERE vehicle_id = ? AND rule_kind = 'schedule_not_started' "
        + "AND (dedupe_key = ? OR (dedupe_key = ? AND body LIKE ?)) AND (status = 'sent' OR (status = 'sending' AND ts > ?)) LIMIT 1",
        vid, wkey, `sched:${isoDate(startDay)}`, `%schedule ${plan.start}-${plan.end},%`, t - 600);
      if (inside && !started && !already && s.charging.state !== "charging" && soc < limit - 1) {
        this.notifier.notify("schedule_not_started", `${name}: Scheduled charge has not started`,
          `Plugged in, schedule ${plan.start}-${plan.end}, battery ${fmt0(soc)}%.`, vid, wkey);
      }
    }
    this.saveRt();
  }

  /** Runs on every alarm even during cloud backoff. No calls to the car. */
  checkTelemetry(t = now()) {
    const rule = this.notifier.rule("telemetry_unavailable");
    if (!rule?.enabled) return;
    for (const v of this.vehicles()) {
      const st = this.state.get(v.id);
      const last = st?.reported_at || st?.fetched_at;
      if (!last) continue;
      const key = `telemetry_outage:${v.id}`;
      const alerted = this.db.getRuntime(key, false);
      if (t - last > Number(rule.params.hours ?? 6) * 3600) {
        if (alerted) continue;
        if (this.db.one("SELECT id FROM notification_log WHERE vehicle_id = ? AND rule_kind = 'telemetry_unavailable' AND dedupe_key = 'telemetry' AND ts > ? AND status = 'sent' LIMIT 1", v.id, last)) {
          this.db.setRuntime(key, true);
          continue;
        }
        this.notifier.notify("telemetry_unavailable", `${v.display_name}: No fresh data from the car`,
          `Last report ${fmtAge(t - last)} ago. The car may be asleep or offline.`, v.id, "telemetry");

      } else if (alerted) {
        this.db.setRuntime(key, false);
        this.notifier.notify("telemetry_unavailable", `${v.display_name}: Vehicle reports resumed`,
          "A fresh vehicle report has arrived.", v.id, "telemetry_recovered");
      }
    }
  }

  /** Set by the Durable Object when daily backups to R2 are configured. */
  backupsOn = false;
  /** Runs on every alarm: say so when the daily backup has not been written for two days. */
  checkBackup(t = now()) {
    if (!this.backupsOn) return;
    let since = this.rt.last_backup;
    if (!since) { // never written: count from the first time this was checked
      since = this.db.getRuntime("backup_watch", 0);
      if (!since) return this.db.setRuntime("backup_watch", t);
    }
    if (t - since < 2 * 86400) return;
    this.notifier.notify("backup_failed", `No backup for ${Math.floor((t - since) / 86400)} days`,
      "The daily backup to Cloudflare R2 was not written. Open Settings > Data and privacy and press 'Back up to R2 now'.", null, "backup");
  }

  // ---------------------------------------------------------------- commands
  availableCommands(vid: number): Dict[] {
    const caps: Record<string, Dict> = {};
    for (const r of this.db.query("SELECT * FROM capabilities WHERE vehicle_id = ?", vid)) caps[r.command] = r;
    return Object.values(CATALOG).map((spec) => {
      const cap = caps[spec.id];
      return { ...publicSpec(spec), enabled: spec.build !== null,
        history: cap ? { verified_count: cap.verified_count, failed_count: cap.failed_count, last_status: cap.last_status, last_at: cap.last_at } : null };
    });
  }

  inFlight(vid: number): Dict | null {
    return this.db.one("SELECT * FROM commands WHERE vehicle_id = ? AND status IN ('sending', 'accepted', 'verifying') AND requested_at > ? ORDER BY id DESC LIMIT 1", vid, now() - 300);
  }

  async submitCommand(vid: number, user: SessionUser, commandId: string, params: Dict, confirm: boolean, automation = false): Promise<Dict> {
    const spec = getSpec(commandId);
    if (!spec) throw new CommandRejected(404, "Unknown command.");
    if (!hasRole(user, spec.min_role)) throw new CommandRejected(403, "Your account is not allowed to send remote commands.");
    if (!spec.build) throw new CommandRejected(409, spec.note || "This command is not available for this vehicle.");
    if (spec.sensitive && !confirm) throw new CommandRejected(428, "This command needs confirmation.");
    const [ok, wait] = this.commandLimiter.check(`user:${user.id}`);
    if (!ok) throw new CommandRejected(429, `Too many commands. Try again in ${Math.trunc(wait) + 1} s.`);
    params = { ...(params || {}) };
    let payload: Dict;
    try { payload = spec.build(params); } catch (e) {
      if (e instanceof CommandError) throw new CommandRejected(400, e.message);
      throw e;
    }
    const safeParams = Object.fromEntries(Object.entries(params).filter(([k]) => k in spec.params));
    // Check and reserve in one synchronous step, so two phones (or a phone and an
    // automation) can not both send a command to the car at the same time.
    if (this.inFlight(vid)) throw new CommandRejected(409, "Another command is still in progress for this car.");
    const cid = this.db.insert("commands", { vehicle_id: vid, user_id: user.id > 0 ? user.id : null, user_label: user.name || user.email,
      command: spec.id, params: JSON.stringify(safeParams), status: "sending", requested_at: now() });
    if (this.automations && !automation) this.automations.noteUserCommand(vid, spec.id);
    await this.sendCommand(cid, vid, spec, payload, params);
    return this.command(cid)!;
  }

  command(cid: number): Dict | null {
    const row = this.db.one("SELECT * FROM commands WHERE id = ?", cid);
    if (row) {
      row.params = JSON.parse(row.params || "{}");
      const spec = getSpec(row.command);
      row.label = spec ? spec.label : row.command;
      row.verifiable = !!(spec && spec.verify);
      delete row.verify_state;
    }
    return row;
  }

  private async sendCommand(cid: number, vid: number, spec: CommandSpec, payload: Dict, params: Dict) {
    const vin = await this.vin(vid);
    const requestedAt = this.db.scalar("SELECT requested_at FROM commands WHERE id = ?", cid);
    const before = this.state.get(vid);
    const preMatch = spec.verify && before ? spec.verify(before, params) : null;
    let res: SendResult;
    try {
      if (spec.kind === "charge_plan") res = await this.adapter.setChargePlan(vin, payload.command, payload.start_time, payload.end_time);
      else if (spec.kind === "travel_plan") res = await this.adapter.setTravelPlan(vin, payload.command, payload.scheduled_time, payload.ac, payload.steering_heat);
      else res = await this.adapter.sendRemote(vin, spec.service_id, spec.command, payload);
    } catch (e) {
      if (e instanceof AdapterAuthError) { this.onAuthFailure(e.message); return this.finish(cid, vid, spec, "error", e.message); }
      if (e instanceof AdapterError) return this.finish(cid, vid, spec, "error", e.message);
      console.error(`command ${spec.id} crashed`, e);
      return this.finish(cid, vid, spec, "error", (e as Error).name);
    }
    if (!res.accepted) return this.finish(cid, vid, spec, "rejected", res.message || "The cloud rejected the command.", res.code);
    this.db.update("commands", "id", cid, { status: "accepted", accepted_at: now() });
    if (!spec.verify) {
      this.finish(cid, vid, spec, "done", spec.verify_note || "Accepted by the cloud. No state to confirm.");
      this.dueFor(vid).status = now() + 20;
      this.saveRt();
      return;
    }
    // Read only what this command's check needs.
    let eps: string[];
    if (spec.kind === "charge_plan") eps = ["charge_plan"];
    else if (spec.kind === "travel_plan") eps = ["travel_plan"];
    else if (spec.id === "charge_limit") eps = ["limit"];
    else if (spec.id.startsWith("charge_lid")) eps = ["status"];
    else if (spec.service_id === "RCS" || spec.id.startsWith("charge")) eps = ["status", "charging"];
    else if (spec.service_id === "RSM") eps = ["modes", "status"]; // sentry from the modes data; status so the stop (odometer) is current
    else eps = ["status"];
    const base = Number(this.polling().verify_interval_s);
    const vs = { eps, deadline: now() + spec.verify_timeout, attempt: 0, base, next_at: now() + base, pre_match: preMatch,
      requested_at: requestedAt, params, last_result: null };
    this.db.update("commands", "id", cid, { status: "verifying", verify_state: JSON.stringify(vs) });
    this.requestWake(vs.next_at);
  }

  /** Close a stored command whose type no longer exists, so it can never block polling. */
  private retire(cid: number) {
    this.db.update("commands", "id", cid, { status: "error", message: "This command is no longer offered; its result was not checked.",
      finished_at: now(), verify_state: null });
  }

  /** Advance every command check that is due (called by the alarm). */
  async runVerifications(t = now()) {
    for (const r of this.db.query("SELECT id, vehicle_id, command FROM commands WHERE status IN ('sending', 'accepted') AND requested_at < ?", t - 120)) {
      const spec = getSpec(r.command);
      if (spec) this.finish(r.id, r.vehicle_id, spec, "error", "The server restarted while sending this command; the result is unknown. Check the car before trying again.");
      else this.retire(r.id);
    }
    const rows = this.db.query("SELECT id, vehicle_id, command, verify_state FROM commands WHERE status = 'verifying' AND verify_state IS NOT NULL");
    for (const row of rows) {
      const vs = JSON.parse(row.verify_state);
      if (vs.next_at > t) continue;
      const spec = getSpec(row.command);
      if (!spec) { this.retire(row.id); continue; } // a command removed from the catalogue while it was being checked
      if (now() >= vs.deadline) { this.endVerification(row.id, row.vehicle_id, spec, vs); continue; }
      vs.attempt += 1;
      let done = false;
      try {
        const errs = await this.lock(row.vehicle_id).run(() => this.poll(row.vehicle_id, vs.eps));
        if (!vs.eps.some((e: string) => e in errs)) {
          const st = this.state.get(row.vehicle_id);
          if (st) {
            const result = spec.verify!(st, vs.params);
            vs.last_result = result;
            const reported = st.reported_at || 0;
            let fresh = !!(reported && reported >= vs.requested_at - 2) || vs.pre_match === false;
            // These endpoints carry no car timestamp; a matching read after the request is enough.
            if (spec.kind === "charge_plan" || spec.kind === "travel_plan" || spec.id === "charge_limit" || spec.service_id === "RSM") fresh = true;
            vs.reported_since = !!(reported && reported >= vs.requested_at - 2);
            if (result === true && fresh) { this.finish(row.id, row.vehicle_id, spec, "verified", "The car reports the expected state."); done = true; }
          }
        }
      } catch (e) {
        if (e instanceof AdapterAuthError) {
          this.onAuthFailure(e.message);
          this.finish(row.id, row.vehicle_id, spec, "not_verified", "Accepted, but the cloud sign-in failed while checking the car.");
          continue;
        }
        // Anything else is logged; the next read waits its normal turn and the check still ends in time.
        if (!(e instanceof AdapterError)) console.error("command check crashed", e);
      }
      if (done) continue;
      // 6 s for the first few reads, then slower (12 s, 18 s, capped at 20 s).
      vs.next_at = now() + (vs.base ? Math.min(vs.base * (1 + Math.floor(vs.attempt / 3)), 20) : 0);
      if (vs.next_at >= vs.deadline) { this.endVerification(row.id, row.vehicle_id, spec, vs); continue; }
      this.db.update("commands", "id", row.id, { verify_state: JSON.stringify(vs) });
    }
  }

  private endVerification(cid: number, vid: number, spec: CommandSpec, vs: Dict) {
    if (spec.unused_note && vs.last_result === false && vs.reported_since) return this.finish(cid, vid, spec, "done", spec.unused_note);
    if (spec.stale_note && !vs.reported_since) return this.finish(cid, vid, spec, "not_verified", spec.stale_note);
    this.finish(cid, vid, spec, "not_verified", vs.last_result === null
      ? "Accepted, but the car has not reported a state that confirms it." : "Accepted, but the car still reports the previous state.");
  }

  private finish(cid: number, vid: number, spec: CommandSpec, status: string, message: string, code = "") {
    const t = now();
    const values: Dict = { status, message: message.slice(0, 300), finished_at: t, verify_state: null };
    if (status === "verified") values.verified_at = t;
    this.db.update("commands", "id", cid, values);
    const good = status === "verified" || status === "done";
    this.db.run("INSERT INTO capabilities (vehicle_id, command, last_status, last_at, verified_count, failed_count) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(vehicle_id, command) DO UPDATE SET last_status = excluded.last_status, last_at = excluded.last_at, " +
      "verified_count = verified_count + excluded.verified_count, failed_count = failed_count + excluded.failed_count",
      vid, spec.id, status, t, status === "verified" ? 1 : 0, good ? 0 : 1);
    const row = this.command(cid);
    const who = row?.user_label ?? "";
    if (this.automations && row) {
      try { this.automations.onCommandFinished(vid, row); } catch (e) { console.error("automation completion hook failed", e); }
    }
    if (good) {
      this.recordEvent(vid, { kind: "command_ok", category: "command", title: `${spec.label}: ${status === "verified" ? "confirmed" : "sent"}`,
        detail: { command: spec.id, status, by: who, command_id: cid } }, "app");
    } else {
      const sev = status === "not_verified" ? "warning" : spec.sensitive ? "critical" : "warning";
      const title = ({ rejected: "rejected", error: "failed", not_verified: "not confirmed" } as Dict)[status] ?? status;
      this.recordEvent(vid, { kind: "command_failed", category: "command", severity: sev, title: `${spec.label}: ${title}`,
        detail: { command: spec.id, status, by: who, message, code, command_id: cid } }, "app", this.vehicle(vid)?.display_name || "");
    }
  }

  async connection(): Promise<Dict> {
    const info = await this.adapter.connectionInfo();
    const t = now();
    return { ...info, last_poll_ok_at: this.rt.last_poll_ok_at, last_poll_error: this.rt.last_poll_error, consecutive_failures: this.rt.failures,
      backoff_until: this.rt.backoff_until > t ? this.rt.backoff_until : null,
      auth_paused_until: this.rt.auth_paused_until > t ? this.rt.auth_paused_until : null,
      poller_running: true, synthetic: false };
  }
}

export function freshness(sec: Dict, t: number): Dict {
  if (!sec.available) return { level: "unavailable", age_s: null };
  const reported = sec.reported_at, fetched = sec.fetched_at;
  const ref = reported || fetched;
  if (ref === null || ref === undefined) return { level: "unavailable", age_s: null };
  const age = Math.max(0, t - ref);
  let level = age <= FRESH_S ? "fresh" : age <= AGING_S ? "aging" : "stale";
  // If the cloud has not been reachable for a while, the data can not be called fresh.
  if (fetched && t - fetched > 3 * 3600 && level === "fresh") level = "aging";
  return { level, age_s: Math.round(age), source: reported ? "car" : "server" };
}

export function fmtAge(seconds: number): string {
  if (seconds < 90) return `${Math.trunc(seconds)} s`;
  if (seconds < 5400) return `${Math.trunc(seconds / 60)} min`;
  if (seconds < 172800) return `${fmt0(seconds / 3600)} h`;
  return `${fmt0(seconds / 86400)} days`;
}
