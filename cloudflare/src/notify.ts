// Port of app/notify.py: rules, quiet hours, duplicate suppression and delivery
// (Web Push to the installed app, webhook). Every decision is written to notification_log.
// Notification text never includes coordinates or the VIN.

import { SecretStore } from "./crypto";
import { Database } from "./db";
import { addDays, Dict, fromLocal, local, LocalParts, now, pyRound } from "./util";
import { generateVapid, sendPush, VapidKeys } from "./webpush";

export const RULES: Record<string, Dict> = {
  charging_complete: { label: "Charging complete", group: "Charging", events: ["charging_complete"], enabled: true, cooldown: 30 },
  charging_paused: { label: "Charging paused or interrupted", group: "Charging", events: ["charging_paused", "charging_stopped"], enabled: true, cooldown: 30 },
  charging_started: { label: "Charging started", group: "Charging", events: ["charging_started"], enabled: false, cooldown: 30 },
  schedule_not_started: { label: "Scheduled charge did not start", group: "Charging", events: [], enabled: true, cooldown: 360, params: { grace_min: 20 } },
  precondition_started: { label: "Air conditioning prestart started", group: "Air conditioning", events: [], enabled: false, cooldown: 5 },
  precondition_problem: { label: "Air conditioning prestart skipped or missed", group: "Air conditioning", events: [], enabled: true, cooldown: 5 },
  battery_low: { label: "Battery low", group: "Battery", events: ["battery_low"], enabled: true, cooldown: 240, params: { threshold_pct: 20 } },
  car_moved: { label: "Car started moving", group: "Security", events: ["drive_started", "moved"], enabled: true, cooldown: 20, bypass_quiet: true },
  unlocked: { label: "Car unlocked", group: "Security", events: ["unlocked"], enabled: false, cooldown: 5 },
  left_unlocked: { label: "Left unlocked while parked", group: "Security", events: [], enabled: true, cooldown: 120, params: { minutes: 10 } },
  window_open_parked: { label: "Window open while parked", group: "Security", events: [], enabled: true, cooldown: 180, params: { minutes: 10 } },
  auto_sentry: { label: "Auto Sentry armed or turned off", group: "Security", events: [], enabled: true, cooldown: 30 },
  sentry_unconfirmed: { label: "Sentry not on: car stopped reporting away from safe places", group: "Security", events: [], enabled: true, cooldown: 720, bypass_quiet: true },
  sentry_changed: { label: "Sentry switched on/off", group: "Security", events: ["sentry_on", "sentry_off"], enabled: false, cooldown: 5 },
  place_arrived: { label: "Arrived at a saved place", group: "Location", events: ["place_arrived"], enabled: true, cooldown: 15, params: { kinds: ["home"] } },
  place_left: { label: "Left a saved place", group: "Location", events: ["place_left"], enabled: false, cooldown: 15, params: { kinds: ["home"] } },
  trip_finished: { label: "Car parked after driving", group: "Location", events: ["drive_ended"], enabled: false, cooldown: 10 },
  tyre_warning: { label: "Tyre pressure warning", group: "Health", events: ["tyre_warning"], enabled: true, cooldown: 720, bypass_quiet: true },
  telemetry_unavailable: { label: "Telemetry unavailable", group: "System", events: [], enabled: true, cooldown: 360, params: { hours: 6 } },
  cloud_auth_failed: { label: "Cloud sign-in failed", group: "System", events: ["cloud_auth_failed"], enabled: true, cooldown: 360 },
  cloud_error: { label: "Cloud connection failing", group: "System", events: ["cloud_error"], enabled: true, cooldown: 60, bypass_quiet: true },
  cloud_restored: { label: "Cloud connection restored", group: "System", events: ["cloud_restored"], enabled: true, cooldown: 60 },
  backup_failed: { label: "Daily backup not written", group: "System", events: [], enabled: true, cooldown: 1440 },
  command_failed: { label: "Remote command failed or not confirmed", group: "System", events: ["command_failed"], enabled: true, cooldown: 1 },
};

const DEFAULT_CHANNELS: Dict = {
  webhook: { enabled: false, url: "", secret: "" },
  webpush: { enabled: true },
};
const DEFAULT_QUIET = { enabled: true, start: "22:00", end: "07:00", morning_summary: false };

/** The quiet-hours summary is sent (or retried) for this long after quiet hours end, then skipped. */
const SUMMARY_GRACE_S = 3 * 3600;
const SUMMARY_RETRY_S = 600;
const SUMMARY_LINES = 8;

export function ensureRules(db: Database) {
  for (const [kind, meta] of Object.entries(RULES)) {
    db.run("INSERT OR IGNORE INTO notification_rules (kind, enabled, params, cooldown_min, bypass_quiet) VALUES (?, ?, ?, ?, ?)",
      kind, meta.enabled ?? true ? 1 : 0, JSON.stringify(meta.params ?? {}), meta.cooldown ?? 30, meta.bypass_quiet ? 1 : 0);
  }
}

export function listRules(db: Database): Dict[] {
  const rows: Record<string, Dict> = {};
  for (const r of db.query("SELECT * FROM notification_rules")) rows[r.kind] = r;
  return Object.entries(RULES).filter(([k]) => rows[k]).map(([kind, meta]) => {
    const r = rows[kind];
    return { kind, label: meta.label, group: meta.group, enabled: !!r.enabled, params: JSON.parse(r.params || "{}"),
      cooldown_min: r.cooldown_min, bypass_quiet: !!r.bypass_quiet, condition: !meta.events.length };
  });
}

export function inQuietHours(quiet: Dict, ts = now()): boolean {
  if (!quiet.enabled) return false;
  const l = local(ts);
  const m = l.hour * 60 + l.minute;
  const [sh, sm] = String(quiet.start ?? "22:00").split(":").map(Number);
  const [eh, em] = String(quiet.end ?? "07:00").split(":").map(Number);
  const s = sh * 60 + sm, e = eh * 60 + em;
  if (s === e) return false;
  return s < e ? s <= m && m < e : m >= s || m < e;
}

/** The last time quiet hours ended, and the time they ended the day before. */
function lastQuietEnd(quiet: Dict, t: number): [number, number] {
  const [h, m] = String(quiet.end ?? "07:00").split(":").map(Number);
  const at = (d: LocalParts) => fromLocal(d.year, d.month, d.day, h, m);
  const today = local(t);
  const day = at(today) <= t ? today : addDays(today, -1);
  return [at(day), at(addDays(day, -1))];
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);
/** One line per different alert (repeats are counted), in the order they first happened. */
function summaryBody(rows: Dict[]): string {
  const seen = new Map<string, { title: string; first: number; n: number }>();
  for (const r of rows) {
    const key = JSON.stringify([r.vehicle_id, r.title]);
    const e = seen.get(key);
    if (e) e.n++;
    else seen.set(key, { title: r.title, first: r.ts, n: 1 });
  }
  const all = [...seen.values()];
  const lines = all.slice(0, SUMMARY_LINES).map((e) => {
    const l = local(e.first);
    const time = `${String(l.hour).padStart(2, "0")}:${String(l.minute).padStart(2, "0")}`;
    return `${time} ${cut(e.title, 100)}${e.n > 1 ? ` (${e.n} times)` : ""}`;
  });
  if (all.length > SUMMARY_LINES) lines.push(`and ${all.length - SUMMARY_LINES} more in Activity`);
  return lines.join("\n");
}

const f0 = (v: number) => pyRound(v).toFixed(0);
function eventBody(ev: Dict): string {
  const d = ev.detail || {};
  const parts: string[] = [];
  if (d.soc !== null && d.soc !== undefined) parts.push(`Battery ${f0(d.soc)}%`);
  if (d.limit !== null && d.limit !== undefined) parts.push(`limit ${f0(d.limit)}%`);
  if (d.pressure_kpa !== null && d.pressure_kpa !== undefined) parts.push(`${f0(d.pressure_kpa)} kPa`);
  if (d.voltage !== null && d.voltage !== undefined) parts.push(`${d.voltage.toFixed(1)} V`);
  if (d.distance_m !== null && d.distance_m !== undefined) parts.push(d.distance_m >= 1000 ? `moved about ${(d.distance_m / 1000).toFixed(1)} km` : `moved about ${d.distance_m} m`);
  if (d.down_for_s !== null && d.down_for_s !== undefined) parts.push(`Down for about ${Math.max(1, pyRound(d.down_for_s / 60))} min`);
  if (d.message) parts.push(String(d.message));
  return parts.join(", ") || ev.title;
}

export class Notifier {
  /** Deliveries started during this invocation; the Durable Object waits for them. */
  pending: Promise<unknown>[] = [];

  constructor(private db: Database, private store: SecretStore, private publicUrl = "") {
    ensureRules(db);
  }

  private channelSettings(): Dict {
    const saved = this.db.getSetting("notify_channels", {}) || {};
    const out = JSON.parse(JSON.stringify(DEFAULT_CHANNELS));
    for (const [k, v] of Object.entries(saved)) if (out[k] && v && typeof v === "object") Object.assign(out[k], v);
    return out;
  }

  /** Is there anything to send to right now? */
  private hasChannel(): boolean {
    const ch = this.channelSettings();
    return !!(ch.webhook.enabled && ch.webhook.url) || !!(ch.webpush.enabled && this.db.one("SELECT id FROM push_subscriptions LIMIT 1"));
  }

  async channels(): Promise<Dict> {
    const out = this.channelSettings();
    const secret = (await this.store.get("notify_channel_secrets")) || {};
    if (secret.webhook_secret) out.webhook.secret = secret.webhook_secret;
    return out;
  }

  quiet(): Dict { return { ...DEFAULT_QUIET, ...(this.db.getSetting("quiet_hours", {}) || {}) }; }

  rule(kind: string): Dict | null {
    const r = this.db.one("SELECT * FROM notification_rules WHERE kind = ?", kind);
    if (!r) return null;
    r.params = JSON.parse(r.params || "{}");
    return r;
  }

  async vapid(): Promise<VapidKeys> {
    const keys = await this.store.get("vapid_webcrypto");
    if (keys) return keys;
    const fresh = await generateVapid();
    await this.store.set("vapid_webcrypto", fresh);
    return fresh;
  }

  onEvent(vid: number | null, event: Dict, vehicleName = "") {
    for (const [kind, meta] of Object.entries(RULES)) {
      if (!meta.events.includes(event.kind)) continue;
      const rule = this.rule(kind);
      if (!rule || !rule.enabled) continue;
      if (kind === "place_arrived" || kind === "place_left") {
        const kinds = rule.params.kinds || [];
        if (kinds.length && !kinds.includes(event.detail?.kind)) continue;
      }
      const key = `${event.kind}:${event.detail?.place_id ?? ""}${event.detail?.position ?? ""}`;
      this.notify(kind, vehicleName ? `${vehicleName}: ${event.title}` : event.title, eventBody(event), vid, key);
    }
  }

  notify(kind: string, title: string, body: string, vid: number | null = null, dedupeKey = "", force = false): string {
    const rule = kind !== "test" ? this.rule(kind) : { enabled: 1, cooldown_min: 0, bypass_quiet: 1 };
    if (!rule || (!rule.enabled && !force)) return "disabled";
    const t = now();
    const quiet = !force && !rule.bypass_quiet && inQuietHours(this.quiet(), t);
    if (!force) {
      // The cooldown counts per vehicle. An alert that was sent holds back repeats for the whole cooldown.
      // One that never reached anyone only holds back another that would not reach anyone either (so the
      // history is not flooded): "quiet" while quiet hours last, "no_channel" while there is none.
      // Condition rules (re-checked on every poll) also wait 10 minutes after a failed or unfinished
      // attempt, and between history entries when the cooldown is 0. Event rules (each alert is a new
      // event) are not held back by that.
      const held = quiet ? ["sent", "quiet"] : this.hasChannel() ? ["sent"] : ["sent", "no_channel"];
      const retry = ["sending", "failed", ...held.filter((s) => s !== "sent")];
      const list = (v: string[]) => v.map((s) => `'${s}'`).join(", ");
      const cooldownCut = rule.cooldown_min > 0 ? t - rule.cooldown_min * 60 : t + 1;
      const condition = kind in RULES && !(RULES[kind].events || []).length;
      const recent = this.db.one("SELECT id FROM notification_log WHERE rule_kind = ? AND dedupe_key = ? AND vehicle_id IS ? AND "
        + `((ts > ? AND status IN (${list(held)})) OR (ts > ? AND status IN (${list(retry)})))`,
        kind, dedupeKey, vid, cooldownCut, condition ? t - 600 : t + 1);
      if (recent) return "duplicate";
    }
    if (quiet) {
      this.db.insert("notification_log", { ts: t, vehicle_id: vid, rule_kind: kind, dedupe_key: dedupeKey, title, body, status: "quiet" });
      return "quiet";
    }
    const logId = this.db.insert("notification_log", { ts: t, vehicle_id: vid, rule_kind: kind, dedupe_key: dedupeKey, title, body, status: "sending" });
    this.pending.push(this.deliver(logId, title, body).catch(() => undefined));
    return "sent";
  }

  /**
   * Once after quiet hours end: one message listing the alerts they held back (quiet_hours.morning_summary,
   * off by default). Call it on every alarm, before the pending deliveries are awaited; it does nothing
   * unless a summary is due. Returns "sent" when a delivery was started, else null.
   */
  checkSummary(t = now()): string | null {
    const quiet = this.quiet();
    if (!quiet.enabled || quiet.morning_summary !== true || inQuietHours(quiet, t)) return null;
    const [end, previousEnd] = lastQuietEnd(quiet, t);
    if (!(t >= end && t - end <= SUMMARY_GRACE_S)) return null;
    if (this.db.getRuntime<Dict>("quiet_summary", {}).done === end) return null;
    const done = () => { this.db.setRuntime("quiet_summary", { done: end }); return null; };
    const key = `summary:${end}`;
    const last = this.db.one("SELECT ts, status FROM notification_log WHERE rule_kind = 'quiet_summary' AND dedupe_key = ? ORDER BY ts DESC LIMIT 1", key);
    if (last?.status === "sent") return done();
    if (last && last.ts > t - SUMMARY_RETRY_S) return null; // being delivered, or failed a moment ago
    if (!this.hasChannel()) return null;
    // Alerts older than the last delivered summary were in it (matters when the quiet hours are changed).
    const after = this.db.scalar("SELECT MAX(id) FROM notification_log WHERE rule_kind = 'quiet_summary' AND status = 'sent'") ?? 0;
    const rows = this.db.query("SELECT ts, vehicle_id, title FROM notification_log WHERE id > ? AND ts >= ? AND ts <= ? AND status = 'quiet' ORDER BY ts, id",
      after, previousEnd, t);
    if (!rows.length) return done();
    const title = `${rows.length} alert${rows.length === 1 ? "" : "s"} during quiet hours`;
    const body = summaryBody(rows);
    const logId = this.db.insert("notification_log", { ts: t, rule_kind: "quiet_summary", dedupe_key: key, title, body, status: "sending" });
    this.pending.push(this.deliver(logId, title, body).catch(() => undefined));
    return "sent";
  }

  async deliverSync(title: string, body: string): Promise<Dict> { return this.sendAll(title, body); }

  private async deliver(logId: number, title: string, body: string) {
    const results = await this.sendAll(title, body);
    const ok = Object.values(results).some((v) => v === "ok");
    const status = ok ? "sent" : Object.keys(results).length ? "failed" : "no_channel";
    this.db.update("notification_log", "id", logId, { status, channels: JSON.stringify(results) });
  }

  private async sendAll(title: string, body: string): Promise<Dict> {
    const ch = await this.channels();
    const results: Dict = {};
    if (ch.webhook.enabled && ch.webhook.url) results.webhook = await this.webhook(ch.webhook, title, body);
    if (ch.webpush.enabled) {
      const subs = this.db.query("SELECT * FROM push_subscriptions");
      if (subs.length) results.webpush = await this.webpush(subs, title, body);
    }
    return results;
  }

  private async webhook(cfg: Dict, title: string, body: string): Promise<string> {
    try {
      const headers: Dict = { "Content-Type": "application/json" };
      if (cfg.secret) headers["X-ZZZKR-Secret"] = cfg.secret;
      const r = await fetch(cfg.url, { method: "POST", headers, body: JSON.stringify({ title, message: body, ts: now() }), redirect: "manual", signal: AbortSignal.timeout(10000) });
      await r.arrayBuffer();
      return r.status < 300 ? "ok" : `http ${r.status}`;
    } catch (e) { return (e as Error).name; }
  }

  private async webpush(subs: Dict[], title: string, body: string): Promise<string> {
    const keys = await this.vapid();
    const subject = this.publicUrl.startsWith("https://") ? this.publicUrl : "mailto:noreply@example.com";
    let ok = 0;
    for (const s of subs) {
      try {
        const status = await sendPush({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }, JSON.stringify({ title, body, url: "/activity" }), keys, subject);
        if (status < 300) ok++;
        else if ((status === 404 || status === 410) && this.db.run("DELETE FROM push_subscriptions WHERE id = ?", s.id)) {
          // The device itself shows a notice when ZZZKR is opened on it (frontend/src/lib/push.ts).
          this.db.insert("events", { vehicle_id: null, ts: now(), kind: "push_expired", category: "system", severity: "warning",
            title: "Alerts stopped on one device", detail: JSON.stringify({ message: "Its registration expired. Open ZZZKR on that device to turn alerts on again." }), source: "app" });
        }
      } catch { /* next subscription */ }
    }
    return ok ? "ok" : "failed";
  }
}
