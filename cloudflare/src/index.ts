// ZZZKR on Cloudflare.
//
//   Browser -> Cloudflare Access -> this Worker -> Durable Object "car" (all state)
//
// The Worker checks the Access JWT itself (as Cloudflare advises) and passes the
// verified email to the Durable Object in a header it sets; a client can not
// set it. Static files (the Svelte app) are served by Workers static assets.
// The Durable Object owns the SQLite database, the poller (its alarm), commands,
// automations, notifications and the nightly encrypted backup to R2.

import { DurableObject } from "cloudflare:workers";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { CloudAdapter } from "./adapter";
import { backupId, BackupWriter } from "./backup";
import { Automations } from "./automations";
import { Crypto, SecretStore } from "./crypto";
import { Database, DATA_TABLES } from "./db";
import { Notifier } from "./notify";
import { App } from "./routes";
import { VehicleService } from "./service";
import { b64, enc, HttpError, now, timingSafeEqualStr, unb64 } from "./util";

export interface Env {
  CAR: DurableObjectNamespace<Car>;
  ASSETS: Fetcher;
  BACKUPS?: R2Bucket;
  DATA_KEY: string;
  ACCESS_TEAM_DOMAIN?: string;   // e.g. https://yourteam.cloudflareaccess.com
  ACCESS_AUD?: string;           // the Access application's AUD tag
  BACKUP_PUBLIC_KEY?: string;    // SPKI (base64) RSA public key; backups can only be read with the offline private key
  PUBLIC_URL?: string;
  IMPORT_TOKEN?: string;         // set only while importing data; removed afterwards
  DEV_TOKEN?: string;            // set only before Access is configured, for testing; removed afterwards
  DEV_EMAIL?: string;
}

const IDENTITY_HEADER = "x-zzzkr-identity";
const TILE_UA = "zzzkr/0.2 (self-hosted, personal use)";
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(self)", "Strict-Transport-Security": "max-age=31536000",
};

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let jwksFor = "";

/** The verified email of the person behind this request, or null. */
async function identity(req: Request, env: Env): Promise<string | null> {
  // Test bypass for before Access exists; ignored as soon as Access is configured.
  if (env.DEV_TOKEN && env.DEV_EMAIL && !env.ACCESS_TEAM_DOMAIN && !env.ACCESS_AUD) {
    const auth = req.headers.get("authorization") || "";
    if (timingSafeEqualStr(auth, `Bearer ${env.DEV_TOKEN}`)) return env.DEV_EMAIL.toLowerCase();
  }
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
  const token = req.headers.get("cf-access-jwt-assertion");
  if (!token) return null;
  // Accept "myteam.cloudflareaccess.com" or "https://myteam.cloudflareaccess.com"; the issuer is the https URL.
  const team = `https://${env.ACCESS_TEAM_DOMAIN.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "")}`;
  if (!jwks || jwksFor !== team) { jwks = createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`)); jwksFor = team; }
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: team, audience: env.ACCESS_AUD });
    return typeof payload.email === "string" ? payload.email.toLowerCase() : null;
  } catch {
    return null;
  }
}

function withHeaders(res: Response, extra: Record<string, string> = {}): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) if (!out.headers.has(k)) out.headers.set(k, v);
  return out;
}

async function tile(req: Request, url: URL, ctx: ExecutionContext): Promise<Response> {
  const m = /^\/tiles\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(url.pathname);
  if (!m) return new Response("Not found", { status: 404 });
  const [z, x, y] = m.slice(1).map(Number);
  if (z > 19 || x >= 2 ** z || y >= 2 ** z) return new Response("Tile out of range", { status: 404 });
  const cache = caches.default;
  const key = new Request(`https://tiles.zzzkr.internal/${z}/${x}/${y}.png`);
  const hit = await cache.match(key);
  if (hit) return hit;
  const r = await fetch(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, { headers: { "User-Agent": TILE_UA } });
  if (!r.ok) return new Response("Tile fetch failed", { status: 502 });
  const res = new Response(r.body, { headers: { "content-type": "image/png", "cache-control": "private, max-age=2592000" } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const isApi = url.pathname.startsWith("/api/");
    if (!isApi && !url.pathname.startsWith("/tiles/") && !url.pathname.startsWith("/internal/")) {
      return withHeaders(await env.ASSETS.fetch(req));
    }
    if (url.pathname === "/api/health") {
      return withHeaders(Response.json({ ok: true }), { "cache-control": "no-store" });
    }
    const stub = env.CAR.get(env.CAR.idFromName("car"));
    if (url.pathname.startsWith("/internal/")) {
      // One-time data import, only while IMPORT_TOKEN is set.
      if (!env.IMPORT_TOKEN || !timingSafeEqualStr(req.headers.get("authorization") || "", `Bearer ${env.IMPORT_TOKEN}`)) return new Response("Not found", { status: 404 });
      return stub.fetch(req);
    }
    const who = await identity(req, env);
    if (!who) {
      const detail = env.ACCESS_TEAM_DOMAIN ? "Not signed in with Cloudflare Access." : "Cloudflare Access is not set up for this app yet.";
      return withHeaders(Response.json({ detail }, { status: 401 }), { "cache-control": "no-store" });
    }
    // Requests that change something must come from the ZZZKR page itself (replaces the CSRF token):
    // browsers send Sec-Fetch-Site/Origin, which another website can not forge.
    if (!["GET", "HEAD"].includes(req.method)) {
      const site = req.headers.get("sec-fetch-site");
      const origin = req.headers.get("origin");
      const sameOrigin = site ? site === "same-origin" : origin === url.origin;
      if (!sameOrigin) return withHeaders(Response.json({ detail: "Request refused: it did not come from the ZZZKR page." }, { status: 403 }), { "cache-control": "no-store" });
    }
    const headers = new Headers(req.headers);
    headers.delete(IDENTITY_HEADER);
    headers.set(IDENTITY_HEADER, who);
    if (url.pathname.startsWith("/tiles/")) {
      // Map tiles need a signed-in ZZZKR session, not just an Access identity.
      const check = await stub.fetch(new Request(new URL("/api/auth/check", url), { headers }));
      if (check.status !== 200) return withHeaders(new Response("Not signed in", { status: 401 }));
      return withHeaders(await tile(req, url, ctx));
    }
    const res = await stub.fetch(new Request(req, { headers }));
    return withHeaders(res, { "cache-control": "no-store" });
  },
} satisfies ExportedHandler<Env>;

export class Car extends DurableObject<Env> {
  private db!: Database;
  private store!: SecretStore;
  crypto!: Crypto;
  private svc!: VehicleService;
  private notifier!: Notifier;
  private app!: App;
  private wantWake = Infinity;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.db = new Database(ctx.storage.sql, ctx.storage);
      const crypto = await Crypto.create(env.DATA_KEY);
      this.crypto = crypto;
      this.store = new SecretStore(this.db, crypto);
      const adapter = new CloudAdapter(this.store, this.db);
      adapter.paused = !!env.IMPORT_TOKEN;
      this.notifier = new Notifier(this.db, this.store, env.PUBLIC_URL || "");
      this.svc = new VehicleService(this.db, this.store, crypto, adapter, this.notifier);
      this.svc.automations = new Automations(this.svc);
      this.svc.requestWake = (at) => { this.wantWake = Math.min(this.wantWake, at); };
      this.app = new App(this.db, this.store, this.notifier, this.svc);
      if (env.BACKUPS && env.BACKUP_PUBLIC_KEY) {
        this.app.backupNow = () => this.backupNow();
        this.svc.backupsOn = true;
      }
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + 5000);
    });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    let res: Response;
    // Paused for a restore or migration (IMPORT_TOKEN set): no commands to the car from this app.
    if (this.env.IMPORT_TOKEN && req.method === "POST" && /^\/api\/vehicles\/[^/]+\/(commands|refresh)$/.test(url.pathname)) {
      return Response.json({ detail: "This app is paused for a restore or migration; it does not send commands." }, { status: 503 });
    }
    if (url.pathname.startsWith("/internal/")) res = await this.internal(req, url);
    else res = await this.app.handle(req, req.headers.get(IDENTITY_HEADER) || "");
    await this.afterWork(false);
    return res;
  }

  async alarm(): Promise<void> {
    if (this.env.IMPORT_TOKEN) {
      // A restore or migration is loading data: no polling, commands or backups until it is done.
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
      return;
    }
    try {
      await this.svc.runVerifications();
      await this.svc.tick();
      await this.backupWriter.run(() => this.backupStep());
    } catch (e) {
      console.error("alarm work failed", e);
    }
    try { this.svc.checkTelemetry(); } catch (e) { console.error("telemetry check failed", e); }
    try { this.svc.checkBackup(); } catch (e) { console.error("backup check failed", e); }
    try { await this.notifier.checkSummary(); } catch (e) { console.error("summary check failed", e); }
    await this.afterWork(true);
  }

  /** Finish notification deliveries, then make sure the alarm fires when the next thing is due. */
  private async afterWork(fromAlarm: boolean) {
    const pending = this.notifier.pending.splice(0);
    if (pending.length) await Promise.allSettled(pending);
    const next = Math.min(this.svc.nextWake(), this.wantWake);
    this.wantWake = Infinity;
    const current = await this.ctx.storage.getAlarm();
    if (fromAlarm || current === null || current > next * 1000) await this.ctx.storage.setAlarm(Math.max(next * 1000, Date.now() + 1000));
  }

  // ---------------------------------------------------------------- nightly encrypted backup to R2
  //
  // Written in parts of at most PART_ROWS rows, one part per alarm run, so the CPU per
  // run stays small however much history there is. Each part is gzip + AES-256-GCM with
  // its own key, wrapped with the RSA-OAEP public key: only the offline private key can
  // read a backup. A manifest is written last; a run without a manifest is incomplete.
  private backupWriter = new BackupWriter();

  /** Write a complete R2 backup now (Settings > Data > Back up now). Continues a run already in progress. */
  async backupNow(): Promise<{ written: string | null; in_progress: boolean }> {
    const result = await this.backupWriter.run(async () => {
      for (let i = 0; i < 200; i++) {
        const id = await this.backupStep(true);
        if (id) return { written: id, in_progress: false };
        // No run left after a step that wrote nothing: it failed (logged; retried by the nightly run).
        if (!this.db.getRuntime<{ run: unknown }>("backup", { run: null }).run) throw new HttpError(502, "The backup could not be written to R2. Try again later.");
      }
      return { written: null, in_progress: true }; // very large history: the alarm finishes the run
    });
    if (!result) throw new HttpError(409, "A backup is already being written.");
    return result;
  }

  private async backupStep(force = false): Promise<string | null> {
    if (!this.env.BACKUPS || !this.env.BACKUP_PUBLIC_KEY) return null;
    if (!this.db.scalar("SELECT COUNT(*) FROM users")) return null; // nothing worth keeping yet
    const PART_ROWS = 500;
    // off = the last rowid written for the current table (paging by rowid, so rows deleted by
    // retention during a run can not make later pages skip rows).
    // k = fingerprint of the public key the run's parts are sealed with: one run, one key, so the
    // restore tool can read it with one private key. If the key changes mid-run, the run starts again.
    type Run = { v?: number; id: string; t: number; off: number; parts: string[]; counts: Record<string, number>; k?: string };
    const st = this.db.getRuntime<{ run: Run | null; retry_at: number }>("backup", { run: null, retry_at: 0 });
    // A run started by an older version counted rows instead of rowids: start that backup afresh
    // (its parts stay in R2 without a manifest, which marks them incomplete).
    if (st.run && st.run.v !== 2) st.run = null;
    const keyFp = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(this.env.BACKUP_PUBLIC_KEY)))).slice(0, 22);
    // Backup key changed (or unknown, for a run started by an older version): start this backup afresh.
    if (st.run && st.run.k !== keyFp) st.run = null;
    if (!st.run) {
      if (!force && (now() - this.svc.rt.last_backup < 86400 || now() < st.retry_at)) return null;
      st.run = { v: 2, id: backupId(), t: 0, off: 0, parts: [], counts: {}, k: keyFp };
    }
    const run = st.run;
    try {
      const table = DATA_TABLES[run.t];
      const page = this.db.query(`SELECT rowid AS __rid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`, run.off, PART_ROWS);
      const rows = page.map(({ __rid, ...r }) => r);
      if (rows.length || run.off === 0) {
        const name = `${run.id}/part-${String(run.parts.length + 1).padStart(4, "0")}.enc`;
        await this.env.BACKUPS.put(name, await this.sealed({ table, offset: run.off, rows }), { httpMetadata: { contentType: "application/json" } });
        run.parts.push(name);
        run.counts[table] = (run.counts[table] ?? 0) + rows.length;
      }
      if (page.length === PART_ROWS) run.off = Number(page[page.length - 1].__rid);
      else { run.t += 1; run.off = 0; }
      if (run.t >= DATA_TABLES.length) {
        const manifest = { format: "zzzkr-backup-manifest", version: 2, schema_version: this.db.schemaVersion, created_at: now(), parts: run.parts, counts: run.counts };
        await this.env.BACKUPS.put(`${run.id}/manifest.json`, JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
        this.svc.rt.last_backup = now();
        this.svc.saveRt();
        this.db.setRuntime("backup", { run: null, retry_at: 0 });
        await this.pruneBackups();
        return run.id;
      }
      this.db.setRuntime("backup", st);
      this.wantWake = Math.min(this.wantWake, now() + 30); // next part soon
      return null;
    } catch (e) {
      console.error("backup failed", e);
      this.db.setRuntime("backup", { run: null, retry_at: now() + 3600 }); // start again in an hour
      return null;
    }
  }

  private async sealed(payload: unknown): Promise<string> {
    const plain = enc.encode(JSON.stringify(payload));
    const gz = new Uint8Array(await new Response(new Blob([plain]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
    const pub = await crypto.subtle.importKey("spki", unb64(this.env.BACKUP_PUBLIC_KEY!), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["wrapKey"]);
    const dek = (await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"])) as CryptoKey;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, dek, gz));
    const wrapped = new Uint8Array(await crypto.subtle.wrapKey("raw", dek, pub, { name: "RSA-OAEP" }));
    return JSON.stringify({ format: "zzzkr-encrypted-backup", alg: "RSA-OAEP-256+A256GCM+gzip", key: b64(wrapped), iv: b64(iv), data: b64(ct) });
  }

  /** Keep the newest 30 complete runs (and any newer unfinished one); delete the rest. */
  // Keep the newest 30 complete backups (a complete run has a manifest). Unfinished runs older
  // than the newest complete one were abandoned and are removed; they never count toward the 30.
  private async pruneBackups() {
    const runs = (await this.env.BACKUPS!.list({ prefix: "zzzkr-", delimiter: "/" })).delimitedPrefixes.sort();
    const complete: string[] = [], incomplete: string[] = [];
    for (const prefix of runs) ((await this.env.BACKUPS!.head(`${prefix}manifest.json`)) ? complete : incomplete).push(prefix);
    const newest = complete[complete.length - 1];
    const drop = [...complete.slice(0, Math.max(0, complete.length - 30)), ...incomplete.filter((p) => newest && p < newest)];
    for (const prefix of drop) {
      let cursor: string | undefined;
      do {
        const page = await this.env.BACKUPS!.list({ prefix, cursor });
        if (page.objects.length) await this.env.BACKUPS!.delete(page.objects.map((o) => o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
  }

  // ---------------------------------------------------------------- one-time import from the Python server
  private async internal(req: Request, url: URL): Promise<Response> {
    if (req.method === "POST" && url.pathname === "/internal/import") {
      const { table, rows, first } = (await req.json()) as { table: string; rows: Record<string, unknown>[]; first?: boolean };
      if (!DATA_TABLES.includes(table)) return Response.json({ detail: "unknown table" }, { status: 400 });
      if (first && table === "users" && this.db.scalar("SELECT COUNT(*) FROM users")) return Response.json({ detail: "database is not empty" }, { status: 409 });
      const columns = new Set(this.db.query(`PRAGMA table_info(${table})`).map((c) => String(c.name)));
      if (rows.some((r) => Object.keys(r).some((k) => !columns.has(k)))) return Response.json({ detail: "unknown column" }, { status: 400 });
      this.db.transaction(() => {
        if (first) this.db.run(`DELETE FROM ${table}`);
        for (const r of rows) {
          const keys = Object.keys(r);
          this.db.run(`INSERT OR REPLACE INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...keys.map((k) => r[k]));
        }
      });
      return Response.json({ ok: true, table, count: this.db.scalar(`SELECT COUNT(*) FROM ${table}`) });
    }
    if (req.method === "POST" && url.pathname === "/internal/reload") {
      // Pick up imported state without waiting for the object to restart.
      this.ctx.abort("reload after import");
    }
    if (req.method === "POST" && url.pathname === "/internal/backup-now") {
      try {
        return Response.json(await this.backupNow());
      } catch (e) {
        return Response.json({ detail: (e as Error).message }, { status: e instanceof HttpError ? e.status : 500 });
      }
    }
    if (req.method === "POST" && url.pathname === "/internal/check-key") {
      // Restore preflight: can this Worker's DATA_KEY read the backup's encrypted values? Answers counts only.
      const values: unknown = ((await req.json()) as { values?: unknown }).values;
      if (!Array.isArray(values) || values.length > 1000) return Response.json({ detail: "values must be a list (max 1000)" }, { status: 400 });
      let ok = 0, failed = 0;
      for (const v of values) {
        try { await this.crypto.decrypt(String(v)); ok++; } catch { failed++; }
      }
      return Response.json({ ok, failed });
    }
    if (req.method === "GET" && url.pathname === "/internal/status") {
      const counts: Record<string, unknown> = {};
      for (const t of DATA_TABLES) counts[t] = this.db.scalar(`SELECT COUNT(*) FROM ${t}`);
      // The table counts must not depend on R2 (restore checks them): a listing error is reported, not thrown.
      let backups: unknown = [];
      try {
        backups = this.env.BACKUPS ? (await this.env.BACKUPS.list({ prefix: "zzzkr-" })).objects.map((o) => ({ key: o.key, size: o.size })) : [];
      } catch (e) { backups = { error: (e as Error).message }; }
      const backupState = this.db.getRuntime("backup", null);
      return Response.json({ counts, alarm: await this.ctx.storage.getAlarm(), runtime: this.svc.rt, adapter: this.svc.adapter.rt, backups, backup_state: backupState });
    }
    return new Response("Not found", { status: 404 });
  }
}
