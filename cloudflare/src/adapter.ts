// Port of app/adapters/zeekr_cloud.py on top of the TypeScript Zeekr client.
// Account, app keys and the exported session live encrypted in the SecretStore.

import { SecretStore } from "./crypto";
import { Database } from "./db";
import { Dict, now } from "./util";
import { Keys, Session, ZeekrAuthError, ZeekrClient, ZeekrError } from "./zeekr";

export const SECRET_KEYS = ["hmac_access_key", "hmac_secret_key", "password_public_key", "prod_secret", "vin_key", "vin_iv"] as const;
const MODEL_SERIES: Record<string, string> = { BX1E: "Zeekr X", CX1E: "Zeekr 7X", EF1E: "Zeekr 009", EF2: "Zeekr 009" };
const LOGGED_IN_ELSEWHERE = "079021";
export const ERROR_HINTS: Record<string, string> = {
  "079021": "The account is signed in elsewhere; only one session is allowed.",
  "079001": "Zeekr denied access to this feature.",
  "037000": "Parameter rejected. For boot power-open this means the account is not the owner account.",
  "9300": "Country or region does not match the app keys.",
  "0001": "Invalid access key: the HMAC keys are wrong for this region.",
};

export class AdapterError extends Error { constructor(message: string, public code = "", public retryable = true) { super(message); } }
export class AdapterAuthError extends AdapterError { constructor(message: string, code = "") { super(message, code, false); } }
export class NotConfigured extends AdapterError { constructor(message = "Cloud account is not configured") { super(message, "not_configured", false); } }

export interface VehicleInfo { vin: string; model: string; colour: string; name: string; shared: boolean | null; extra: Dict }
export interface SendResult { accepted: boolean; code: string; message: string }

const clean = (msg: string) => (msg.split("{")[0].trim().replace(/:$/, "").slice(0, 200) || "Zeekr cloud error");
export const maskEmail = (email: string) => {
  if (!email.includes("@")) return "";
  const [user, domain] = [email.slice(0, email.indexOf("@")), email.slice(email.indexOf("@") + 1)];
  return user ? `${user.slice(0, 2)}***@${domain}` : `***@${domain}`;
};

function vehicleModel(data: Dict): string {
  for (const key of ["modelName", "seriesName", "vehicleModel"]) {
    const name = String(data[key] ?? "").trim();
    if (name) return MODEL_SERIES[name.toUpperCase().split("-")[0]] ?? name;
  }
  for (const key of ["appModelCode", "modelCode", "seriesCode"]) {
    const series = String(data[key] ?? "").trim().toUpperCase().split("-")[0];
    if (MODEL_SERIES[series]) return MODEL_SERIES[series];
  }
  return "";
}
function sharedFlag(data: Dict): boolean | null {
  for (const key of ["isShared", "shared", "sharedCar", "isShareCar"]) {
    if (key in data) { const v = data[key]; return typeof v === "boolean" ? v : ["1", "true"].includes(String(v).toLowerCase()); }
  }
  if ("ownerType" in data) return !["0", "owner", "OWNER"].includes(String(data.ownerType));
  return null;
}

/** Last error / last success survive Durable Object restarts in the runtime table. */
interface AdapterRuntime { last_error: string; last_error_code: string; last_ok_at: number | null; logged_in_at: number | null; elsewhere_login_at?: number }

/** Runs Zeekr calls one at a time: two overlapping sign-ins would replace each other's session. */
class Queue {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    await prev;
    try { return await fn(); } finally { release(); }
  }
}

export class CloudAdapter {
  name = "zeekr-cloud";
  private queue = new Queue();
  synthetic = false;
  paused = false; // set while IMPORT_TOKEN exists: a restore or migration is under way
  private client: ZeekrClient | null = null;
  rt: AdapterRuntime;

  constructor(private store: SecretStore, private db: Database) {
    this.rt = db.getRuntime<AdapterRuntime>("adapter", { last_error: "", last_error_code: "", last_ok_at: null, logged_in_at: null });
  }
  private saveRt() { this.db.setRuntime("adapter", this.rt); }

  async configured(): Promise<boolean> {
    const creds = (await this.store.get("zeekr_credentials")) || {};
    const app = (await this.store.get("zeekr_app_secrets")) || {};
    return !!(creds.email && creds.password) && SECRET_KEYS.every((k) => app[k]);
  }

  private async build(): Promise<ZeekrClient> {
    if (!(await this.configured())) throw new NotConfigured();
    const creds = await this.store.get("zeekr_credentials");
    const app = await this.store.get("zeekr_app_secrets");
    const keys = Object.fromEntries(SECRET_KEYS.map((k) => [k, app[k]])) as unknown as Keys;
    const session: Session = (await this.store.get("zeekr_session")) || {};
    const usable = session.username === creds.email && session.bearer_token ? session : {};
    return new ZeekrClient(keys, { ...usable }, creds.email, creds.password, creds.country_code || "AU");
  }

  reset() { this.client = null; }

  private async persistSession(c: ZeekrClient) {
    const saved = (await this.store.get("zeekr_session")) || {};
    if (c.session.bearer_token && c.session.bearer_token !== saved.bearer_token) {
      await this.store.set("zeekr_session", c.session);
      this.rt.logged_in_at = now();
    }
  }

  private fail(msg: string, code: string) {
    this.rt.last_error = clean(msg);
    this.rt.last_error_code = code;
    this.saveRt();
  }

  /** After a sign-in failure the service pauses cloud access for 30 min; nothing signs in during the pause. */
  private checkPause() {
    // While paused, this app never contacts Zeekr (it must not take the account's single session
    // from the app being restored or migrated to).
    if (this.paused) throw new AdapterError("This app is paused for a restore or migration; it does not contact the Zeekr cloud.", "import_paused");
    const until = Number(this.db.getRuntime<any>("service", {}).auth_paused_until || 0);
    if (now() < until) throw new AdapterAuthError("Cloud sign-in is paused after a failure. Check Settings > Cloud account.", "auth_paused");
  }

  async connect(): Promise<void> {
    return this.queue.run(() => this.connectLocked());
  }

  private async connectLocked(): Promise<void> {
    this.checkPause();
    if (!this.client) this.client = await this.build();
    try {
      if (!this.client.loggedIn) await this.client.login();
      await this.persistSession(this.client);
    } catch (e) {
      this.client = null;
      if (e instanceof NotConfigured) throw e;
      if (e instanceof ZeekrAuthError) { this.fail(e.message, "auth"); throw new AdapterAuthError(clean(e.message), e.code); }
      if (e instanceof ZeekrError) { this.fail(e.message, e.code); throw new AdapterError(clean(e.message), e.code); }
      this.fail(String((e as Error).message), "network");
      throw new AdapterError(`Could not reach the Zeekr cloud: ${(e as Error).name}`);
    }
  }

  private async call<T>(fn: (c: ZeekrClient) => Promise<T>): Promise<T> {
    return this.queue.run(() => this.callLocked(fn));
  }

  private async callLocked<T>(fn: (c: ZeekrClient) => Promise<T>): Promise<T> {
    this.checkPause();
    if (!this.client || !this.client.loggedIn) await this.connectLocked();
    let c = this.client!;
    let result: T;
    try {
      try {
        result = await fn(c);
      } catch (e) {
        // 079021 "The account is currently logged in elsewhere": the account allows one
        // session, and another sign-in replaced ours. Sign in again once, at most every
        // 30 minutes, so two clients sharing the account do not keep signing each other out.
        if (!(e instanceof ZeekrError) || e.code !== LOGGED_IN_ELSEWHERE) throw e;
        if (now() - (this.rt.elsewhere_login_at ?? 0) < 1800) throw new ZeekrAuthError("The Zeekr account is signed in elsewhere (079021).", e.code);
        this.rt.elsewhere_login_at = now();
        this.saveRt();
        this.store.delete("zeekr_session");
        this.client = null;
        await this.connectLocked();
        c = this.client!;
        result = await fn(c);
      }
    } catch (e) {
      if (e instanceof RefusedError) {
        // The cloud answered and refused one feature (e.g. 079001); the connection is fine.
        this.rt.last_ok_at = now();
        this.saveRt();
        throw e;
      }
      if (e instanceof ZeekrAuthError) {
        this.store.delete("zeekr_session");
        this.client = null;
        this.fail(e.message, "auth");
        throw new AdapterAuthError(clean(e.message), e.code);
      }
      if (e instanceof ZeekrError) {
        const code = e.code || Object.keys(ERROR_HINTS).find((k) => e.message.includes(k)) || "";
        this.fail(e.message, code);
        throw new AdapterError(clean(e.message), code);
      }
      this.fail(String((e as Error).message), "network");
      throw new AdapterError(`Zeekr cloud request failed: ${(e as Error).name}`);
    }
    await this.persistSession(c);
    this.rt.last_ok_at = now();
    this.rt.last_error = "";
    this.rt.last_error_code = "";
    this.saveRt();
    return result;
  }

  async listVehicles(): Promise<VehicleInfo[]> {
    return this.call(async (c) => (await c.vehicleList()).map((d: Dict) => ({
      vin: d.vin, model: vehicleModel(d), colour: String(d.colorName || d.exteriorColor || ""), name: String(d.nickName || d.plateNo || ""),
      shared: sharedFlag(d), extra: Object.fromEntries(["modelCode", "seriesCode", "modelYear"].filter((k) => k in d).map((k) => [k, d[k]])),
    })));
  }

  async fetch(vin: string, endpoint: string): Promise<Dict> {
    if (!["status", "charging", "limit", "charge_plan", "travel_plan", "modes"].includes(endpoint)) throw new AdapterError(`unknown endpoint ${endpoint}`, "", false);
    return (await this.call((c) => c.fetchEndpoint(vin, endpoint))) || {};
  }

  async journeyLog(vin: string, days = 30, pageSize = 50): Promise<Dict> {
    try {
      return await this.call(async (c) => {
        const r = await c.journeyLog(vin, days, pageSize);
        if (r.success) return r.data || {};
        throw new RefusedError(String(r.code ?? ""), r.msg || "");
      });
    } catch (e) {
      if (e instanceof RefusedError) throw new AdapterError(`Trip log refused (${e.code}). ${ERROR_HINTS[e.code] ?? ""}`.trim(), e.code, false);
      throw e;
    }
  }

  async trackpoints(vin: string, reportTime: number, tripId: string): Promise<Dict[]> {
    const data: any = await this.call((c) => c.trackpoints(vin, Math.trunc(reportTime), Math.trunc(Number(tripId))));
    if (data && typeof data === "object" && !Array.isArray(data)) return data.trackPoints || data.list || data.data || [];
    return data || [];
  }

  async sendRemote(vin: string, serviceId: string, command: string, setting: Dict): Promise<SendResult> {
    const resp = await this.call((c) => c.remoteControl(vin, serviceId, command, setting));
    if (resp.success) return { accepted: true, code: String(resp.code ?? ""), message: "" };
    const code = String(resp.code ?? "");
    return { accepted: false, code, message: ERROR_HINTS[code] || clean(String(resp.msg || "The cloud rejected the command.")) };
  }

  async setChargePlan(vin: string, command: string, start: string, end: string): Promise<SendResult> {
    const ok = await this.call((c) => c.setChargePlan(vin, command, start, end));
    return { accepted: ok, code: "", message: ok ? "" : "The cloud did not accept the schedule." };
  }

  async setTravelPlan(vin: string, command: string, scheduled: string, ac: boolean, wheel: boolean): Promise<SendResult> {
    const ok = await this.call((c) => c.setTravelPlan(vin, command, scheduled, ac, wheel));
    return { accepted: ok, code: "", message: ok ? "" : "The cloud did not accept the departure plan." };
  }

  async connectionInfo(): Promise<Dict> {
    const creds = (await this.store.get("zeekr_credentials")) || {};
    const session = (await this.store.get("zeekr_session")) || {};
    return {
      adapter: this.name, configured: await this.configured(), logged_in: !!(session.bearer_token && session.username === creds.email),
      region: session.region_code ?? null, country_code: creds.country_code || "AU", account: maskEmail(creds.email || ""),
      last_ok_at: this.rt.last_ok_at, last_error: this.rt.last_error, last_error_code: this.rt.last_error_code,
      session_saved_at: this.store.updatedAt("zeekr_session"),
    };
  }
}

class RefusedError extends Error { constructor(public code: string, msg: string) { super(`${code} ${msg}`); } }
