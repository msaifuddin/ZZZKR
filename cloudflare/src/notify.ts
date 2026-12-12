// Port of app/notify.py: rules, quiet hours, duplicate suppression and delivery
// (Web Push to the installed app, webhook). Every decision is written to notification_log.
// Notification text never includes coordinates or the VIN.

import { SecretStore } from "./crypto";
import { Database } from "./db";
import { Dict, local, now, pyRound } from "./util";
import { generateVapid, sendPush, VapidKeys } from "./webpush";

export const RULES: Record<string, Dict> = {
  charging_complete: { label: "Charging complete", group: "Charging", events: ["charging_complete"], enabled: true, cooldown: 30 },
  charging_paused: { label: "Charging paused or interrupted", group: "Charging", events: ["charging_paused", "charging_stopped"], enabled: true, cooldown: 30 },
  charging_started: { label: "Charging started", group: "Charging", events: ["charging_started"], enabled: false, cooldown: 30 },
  schedule_not_started: { label: "Scheduled charge did not start", group: "Charging", events: [], enabled: true, cooldown: 360, params: { grace_min: 20 } },
  precondition_started: { label: "Air conditioning prestart started", group: "Air conditioning", events: [], enabled: false, cooldown: 5 },
  precondition_problem: { label: "Air conditioning prestart skipped or missed", group: "Air conditioning", events: [], enabled: true, cooldown: 5 },
  battery_low: { label: "Battery low", group: "Battery", events: ["battery_low"], enabled: true, cooldown: 240, params: { threshold_pct: 20 } },
  car_moved: { label: "Car started moving", group: "Security", events: ["drive_started", "moved"], enabled: true, cooldown: 20 },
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
  command_failed: { label: "Remote command failed or not confirmed", group: "System", events: ["command_failed"], enabled: true, cooldown: 1 },
};

const DEFAULT_CHANNELS: Dict = {
  webhook: { enabled: false, url: "", secret: "" },
  webpush: { enabled: true },
};
const DEFAULT_QUIET = { enabled: true, start: "22:00", end: "07:00" };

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

const f0 = (v: number) => pyRound(v).toFixed(0);
function eventBody(ev: Dict): string {
  const d = ev.detail || {};
  const parts: string[] = [];
  if (d.soc !== null && d.soc !== undefined) parts.push(`Battery ${f0(d.soc)}%`);
  if (d.limit !== null && d.limit !== undefined) parts.push(`limit ${f0(d.limit)}%`);
  if (d.pressure_kpa !== null && d.pressure_kpa !== undefined) parts.push(`${f0(d.pressure_kpa)} kPa`);
  if (d.voltage !== null && d.voltage !== undefined) parts.push(`${d.voltage.toFixed(1)} V`);
  if (d.distance_m !== null && d.distance_m !== undefined) parts.push(d.distance_m >= 1000 ? `moved about ${(d.distance_m / 1000).toFixed(1)} km` : `moved about ${d.distance_m} m`);
  if (d.message) parts.push(String(d.message));
  return parts.join(", ") || ev.title;
}

export class Notifier {
  /** Deliveries started during this invocation; the Durable Object waits for them. */
  pending: Promise<unknown>[] = [];

  constructor(private db: Database, private store: SecretStore, private publicUrl = "") {
    ensureRules(db);
  }

  async channels(): Promise<Dict> {
    const saved = this.db.getSetting("notify_channels", {}) || {};
    const out = JSON.parse(JSON.stringify(DEFAULT_CHANNELS));
    for (const [k, v] of Object.entries(saved)) if (out[k] && v && typeof v === "object") Object.assign(out[k], v);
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
    if (!force) {
      // Within the rule's cooldown: already sent, suppressed or with nothing to send to. And for condition
      // rules (re-checked on every poll), whatever the cooldown (even 0): a failed, unfinished, undeliverable
      // or quiet-hours attempt is retried after 10 minutes at most, so a persisting condition never floods
      // the history. Event rules (each alert is a new event) are not held back by that.
      const cooldownCut = rule.cooldown_min > 0 ? t - rule.cooldown_min * 60 : t + 1;
      const condition = kind in RULES && !(RULES[kind].events || []).length;
      const recent = this.db.one("SELECT id FROM notification_log WHERE rule_kind = ? AND dedupe_key = ? AND "
        + "((ts > ? AND status IN ('sent', 'quiet', 'no_channel')) OR (ts > ? AND status IN ('sending', 'failed', 'no_channel', 'quiet')))",
        kind, dedupeKey, cooldownCut, condition ? t - 600 : t + 1);
      if (recent) return "duplicate";
    }
    if (!force && !rule.bypass_quiet && inQuietHours(this.quiet(), t)) {
      this.db.insert("notification_log", { ts: t, vehicle_id: vid, rule_kind: kind, dedupe_key: dedupeKey, title, body, status: "quiet" });
      return "quiet";
    }
    const logId = this.db.insert("notification_log", { ts: t, vehicle_id: vid, rule_kind: kind, dedupe_key: dedupeKey, title, body, status: "sending" });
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
        else if (status === 404 || status === 410) this.db.run("DELETE FROM push_subscriptions WHERE id = ?", s.id);
      } catch { /* next subscription */ }
    }
    return ok ? "ok" : "failed";
  }
}
