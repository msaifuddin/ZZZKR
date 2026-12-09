// TypeScript port of zeekr_ev_api 0.1.15 (MIT, (c) 2025 Fryyyyy, see THIRD_PARTY_NOTICES.md):
// both request-signing schemes, VIN and password encryption, the sign-in sequence and
// the endpoint calls ZZZKR uses. Signing is checked byte for byte against the Python
// library by the vectors in src/vectors.json (test/units.test.ts).

import { publicEncrypt, createPublicKey, constants, createHash } from "node:crypto";
import { Buffer } from "node:buffer";

const enc = new TextEncoder();
const b64 = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as ArrayBuffer).toString("base64");

export async function hmacB64(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

export async function md5B64(data: string): Promise<string> {
  // node:crypto MD5 works both on Workers (nodejs_compat) and in Node tests; Web Crypto MD5 is Workers-only.
  return createHash("md5").update(data, "utf8").digest("base64");
}

/** AES/CBC/PKCS7 with the key and IV taken as the UTF-8 bytes of the given strings (as the app does). */
export async function aesCbcB64(plain: string, keyStr: string, ivStr: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(keyStr), { name: "AES-CBC" }, false, ["encrypt"]);
  return b64(await crypto.subtle.encrypt({ name: "AES-CBC", iv: enc.encode(ivStr) }, k, enc.encode(plain)));
}

/** RSA PKCS#1 v1.5 encryption of the password with the app's embedded public key (base64 DER). */
export function rsaPkcs1B64(plain: string, pubKeyB64: string): string {
  const der = Buffer.from(pubKeyB64, "base64");
  let key;
  try {
    key = createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    key = createPublicKey({ key: der, format: "der", type: "pkcs1" });
  }
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(plain, "utf8")).toString("base64");
}

/** Python json.dumps(obj, sort_keys=True, separators=(",", ":")) with ensure_ascii. */
export function pyCanonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return pyAscii(JSON.stringify(v));
  if (Array.isArray(v)) return "[" + v.map(pyCanonicalJson).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => pyAscii(JSON.stringify(k)) + ":" + pyCanonicalJson(o[k])).join(",") + "}";
}
const pyAscii = (s: string) => s.replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/** requests' default JSON body: json.dumps(obj) with ", " and ": " separators. */
export const pyDefaultJson = (o: unknown) =>
  pyAscii(JSON.stringify(o)).replace(/("(?:[^"\\]|\\.)*")|([,:])/g, (m, str, sep) => (str ? str : sep === "," ? ", " : ": "));

// ---------------------------------------------------------------- HMAC (pre-login)
export async function hmacHeaders(method: string, url: string, access: string, secret: string, date = new Date().toUTCString()) {
  const u = new URL(url);
  const segs = u.pathname.replace(/^\/+|\/+$/g, "");
  const path = segs ? "/" + segs.split("/").filter(Boolean).join("/") : "/";
  const q = new Map<string, string>();
  for (const pair of u.search.replace(/^\?/, "").split("&")) {
    const i = pair.indexOf("=");
    if (pair && i >= 0) q.set(pair.slice(0, i), pair.slice(i + 1));
  }
  const query = [...q.keys()]
    .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))
    .map((k) => `${k}=${q.get(k)}`)
    .join("&");
  const sign = [method.toUpperCase(), path, query, access, date].join("\n");
  return {
    "X-HMAC-ALGORITHM": "hmac-sha256",
    "X-HMAC-SIGNATURE": await hmacB64(secret, sign + "\n"),
    "X-HMAC-ACCESS-KEY": access,
    // The library digests request.data, which is empty for json= bodies.
    "X-HMAC-DIGEST": await hmacB64(secret, ""),
    "X-DATE": date,
  };
}

// ---------------------------------------------------------------- app signature (logged in)
const ALLOWED = ["x-app-id", "content-type", "x-api-signature-nonce", "x-timestamp", "x-api-signature-version",
  "x-project-id", "authorization", "accept-language", "x-vin", "x-device-id", "x-platform"];

export async function appSignature(method: string, url: string, headers: Record<string, string>, body: string, secret: string) {
  const u = new URL(url);
  const lower = Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v] as const)
    .filter(([k, v]) => ALLOWED.includes(k) && ((k !== "x-vin" && k !== "authorization") || !!v))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const headerStr = lower.map(([k, v]) => `${k}:${v}\n`).join("");
  const params = new Map<string, string>();
  for (const [k, v] of u.searchParams) if (!params.has(k)) params.set(k, v);
  const queryStr = [...params.keys()].sort().map((k) =>
    `${k}=${params.get(k)!.replace(/%2F/g, "/").replace(/%3F/g, "?").replace(/\*/g, "%2A")}`).join("&");
  let bodyHash = "";
  const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
  if (ct.toLowerCase().includes("application/json") && body) {
    try { bodyHash = await md5B64(pyCanonicalJson(JSON.parse(body))); } catch { /* as the library */ }
  }
  let base = headerStr;
  if (queryStr) base += queryStr + "\n";
  if (bodyHash) base += bodyHash + "\n";
  base += method.toUpperCase() + "\n" + u.pathname.trimEnd();
  return hmacB64(secret, base);
}

// ---------------------------------------------------------------- client
// device-name and user-agent: Zeekr refuses the emulator values at checkUserV2 (code 1001) since Dec 2026;
// these match zeekr_ev_api PR #49.
export const DEFAULT_HEADERS: Record<string, string> = {
  "accept-encoding": "gzip", "accept-language": "en-AU", "app-authorization": "1003",
  "app-code": "32816dbd-ff17-47b7-e250-5dae7d9f8cd4", "appcode": "eu-app", "appid": "TSP", "appsecret": "zeekr_tis",
  "appversion": "1.4.1", "call-source": "android", "client-id": "1JwLroFkFFIpgFGdTRrm4_nzkkwDkfHj7RxJQb7J8tc",
  "Content-Type": "application/json; charset=UTF-8", "country": "AU", "device-name": "SM-A525F",
  "device-type": "app", "language": "en", "msgappid": "11002", "msgclientid": "1003", "registcountry": "AU",
  "tmp-tenant-code": "3300743799505195008",
  "user-agent": "Device/samsungAppName/com.zeekr.overseasAppVersion/3.0.6Platform/androidOSVersion/14Ditto/true",
};
const LOGGED_IN_HEADERS: Record<string, string> = {
  "Accept-Encoding": "gzip", "ACCEPT-LANGUAGE": "en-AU", "AppId": "ONEX97FB91F061405", "authorization": "",
  "Content-Type": "application/json; charset=UTF-8", "user-agent": "okhttp/4.12.0", "X-API-SIGNATURE-VERSION": "2.0",
  "X-APP-ID": "ZEEKRCNCH001M0001", "x-app-os-version": "", "x-p": "Android", "X-PLATFORM": "APP", "X-PROJECT-ID": "ZEEKR_SEA",
};
const APP_SERVER_HOST = "https://gateway-pub-hw-em-sg.zeekrlife.com/overseas-app/";
const REGION_LOGIN_SERVERS: Record<string, string> = { SEA: "https://sea-snc-tsp-api-gw.zeekrlife.com/" };

export interface Keys { hmac_access_key: string; hmac_secret_key: string; password_public_key: string; prod_secret: string; vin_key: string; vin_iv: string }
export interface Session { username?: string; country_code?: string; auth_token?: string; bearer_token?: string; app_server_host?: string;
  usercenter_host?: string; message_host?: string; region_code?: string; region_login_server?: string; device_id?: string }

/** The cloud answered with success=false. `code` is Zeekr's code (e.g. 079001). */
export class ZeekrError extends Error { constructor(message: string, public code = "", public block: any = null) { super(message); } }
export class ZeekrAuthError extends ZeekrError {}

const URLS = {
  vehicleList: "ms-app-bff/api/v4.0/veh/vehicle-list?needSharedCar=true",
  status: "ms-vehicle-status/api/v1.0/vehicle/status/latest?latest=false&target=new",
  charging: "ms-vehicle-status/api/v1.0/vehicle/status/qrvs",
  remoteState: "ms-app-bff/api/v1.0/remoteControl/getVehicleState",
  remoteControl: "ms-remote-control/v1.0/remoteControl/control",
  limit: "ms-charge-manage/api/v1.0/charge/getLatestSoc",
  chargeControl: "ms-charge-manage/api/v1.0/charge/control",
  chargePlan: "ms-charge-manage/api/v1.0/charge/getChargingPlan",
  travelPlan: "ms-charge-manage/api/v1.0/charge/getLatestTravelPlan",
  setChargePlan: "ms-charge-manage/api/v1.0/charge/setChargingPlan",
  setTravelPlan: "ms-charge-manage/api/v1.0/charge/setTravelPlan",
  journeyLog: "ms-vehicle-trail/v1.0/journalLog/trip/listForPage",
  trackpoints: "ms-vehicle-trail/v1.0/journalLog/trackpoint/list",
};

export class ZeekrClient {
  calls = 0;
  private vinCache = new Map<string, string>();
  constructor(private keys: Keys, public session: Session, private email = "", private password = "", private country = "AU") {
    this.session.device_id ||= crypto.randomUUID();
    this.session.username ||= email;
    this.session.country_code ||= country;
  }

  get loggedIn() { return !!this.session.bearer_token; }

  private async send(url: string, init: RequestInit): Promise<any> {
    this.calls++;
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    try { return JSON.parse(text); } catch { return { success: false, error: "Invalid JSON response", status_code: r.status }; }
  }

  private async customGet(url: string) {
    const h = { ...DEFAULT_HEADERS, ...(this.session.auth_token ? { authorization: this.session.auth_token } : {}),
      ...(await hmacHeaders("GET", url, this.keys.hmac_access_key, this.keys.hmac_secret_key)) };
    return this.send(url, { method: "GET", headers: h });
  }

  private async customPost(url: string, body?: unknown) {
    const h = { ...DEFAULT_HEADERS, ...(this.session.auth_token ? { authorization: this.session.auth_token } : {}),
      ...(await hmacHeaders("POST", url, this.keys.hmac_access_key, this.keys.hmac_secret_key)) };
    return this.send(url, { method: "POST", headers: h, body: body === undefined ? undefined : pyDefaultJson(body) });
  }

  private async appSigned(method: "GET" | "POST", url: string, extra: Record<string, string> = {}, body = "", retry = true, anon = false): Promise<any> {
    if (!anon && !this.session.bearer_token) throw new ZeekrError("Client is not logged in.");
    // Before the bearer login the authorization header is empty, so it is left out of the signature.
    const h: Record<string, string> = { ...LOGGED_IN_HEADERS, authorization: anon ? "" : this.session.bearer_token || "",
      "x-device-id": this.session.device_id!, "X-PROJECT-ID": this.session.region_code === "EU" ? "ZEEKR_EU" : "ZEEKR_SEA", ...extra,
      "X-API-SIGNATURE-NONCE": crypto.randomUUID(), "X-TIMESTAMP": String(Date.now()) };
    h["X-SIGNATURE"] = await appSignature(method, url, h, body, this.keys.prod_secret);
    const result = await this.send(url, { method, headers: h, body: method === "POST" ? body : undefined });
    if (result && result.code === "079021" && retry && !anon) throw new ZeekrError("Logged in elsewhere", "079021", result);
    if (result && result.msg === "Token expired") {
      if (!retry) throw new ZeekrAuthError("Token expired (retry failed)");
      try { await this.login(); } catch (e) { throw new ZeekrAuthError(`Token refresh failed: ${(e as Error).message}`); }
      return this.appSigned(method, url, extra, body, false);
    }
    return result;
  }

  async login(): Promise<void> {
    this.session.auth_token = undefined;
    const urls = await this.customGet(APP_SERVER_HOST + "region/url");
    if (!urls.success) throw new ZeekrError("Unable to fetch URL data");
    const block = (urls.data || []).find((b: any) => String(b.countryCode || "").toLowerCase() === this.country.toLowerCase());
    if (!block) throw new ZeekrError(`Country code not supported in region lookup: ${this.country}`);
    const slash = (x: string) => (x && !x.endsWith("/") ? x + "/" : x);
    this.session.app_server_host = slash(block.url?.appServerUrl || "");
    this.session.usercenter_host = slash(block.url?.userCenterUrl || "");
    this.session.message_host = slash(block.url?.messageCoreUrl || "");
    this.session.region_code = block.regionCode || "SEA";
    if (!this.session.app_server_host || !this.session.usercenter_host) throw new ZeekrError("One or more API URLs are blank after fetching.");
    this.session.region_login_server = REGION_LOGIN_SERVERS[this.session.region_code!];
    if (!this.session.region_login_server) throw new ZeekrError(`No login server for region: ${this.session.region_code}`);
    const uc = this.session.usercenter_host;

    const check = await this.customPost(uc + "auth/checkUserV2", { email: this.email, checkType: "1" });
    if (!check.success) throw new ZeekrAuthError("User check failed", String(check.code ?? ""));
    const login = await this.customPost(uc + "auth/loginByEmailEncrypt",
      { code: "", codeId: "", email: this.email, password: rsaPkcs1B64(this.password, this.keys.password_public_key) });
    if (!login?.success) throw new ZeekrAuthError("Login failed", String(login?.code ?? ""));
    if (login.data?.tokenName !== "Authorization" || !login.data?.tokenValue) throw new ZeekrAuthError("Unknown login token type");
    this.session.auth_token = login.data.tokenValue;

    const info = await this.customPost(uc + "user/info");
    void info;
    await this.customPost(this.session.app_server_host + "protocol/service/getProtocol", { country: this.country });
    await this.customGet(this.session.app_server_host + "member/inbox/home");
    const tsp = await this.customGet(`${uc}user/tspCode?tspClientId=${DEFAULT_HEADERS["client-id"]}`);
    if (!tsp.success || !tsp.data?.code) throw new ZeekrError("Unable to fetch TSP Code", String(tsp.code ?? ""));
    await this.customGet(`${uc}user/updateLanguage?language=en`);
    const bearer = await this.appSigned("POST", this.session.region_login_server + "ms-user-auth/v1.0/auth/login", {},
      JSON.stringify({ identifier: tsp.data.code, identityType: 10, loginDeviceId: "google-sdk_gphone64_x86_64-36-16",
        loginDeviceJgId: "", loginDeviceType: 1, loginPhoneBrand: "google", loginPhoneModel: "sdk_gphone64_x86_64", loginSystem: "Android" }), false, true);
    if (!bearer.success || !bearer.data?.accessToken) {
      throw new ZeekrAuthError("Bearer login failed", String(bearer.code ?? ""));
    }
    this.session.bearer_token = bearer.data.accessToken;
  }

  private async xvin(vin: string) {
    if (!this.vinCache.has(vin)) this.vinCache.set(vin, await aesCbcB64(vin, this.keys.vin_key, this.keys.vin_iv));
    return { "X-VIN": this.vinCache.get(vin)! };
  }
  private base() { return this.session.region_login_server!; }

  async vehicleList(): Promise<any[]> {
    const r = await this.appSigned("GET", this.base() + URLS.vehicleList);
    if (!r.success) throw new ZeekrError("Failed to get vehicle list", String(r.code ?? ""), r);
    return r.data || [];
  }

  /** status | charging | limit | modes raise on failure; charge_plan | travel_plan return {} (as the library). */
  async fetchEndpoint(vin: string, endpoint: string): Promise<any> {
    const map: Record<string, [string, boolean]> = {
      status: [URLS.status, true], charging: [URLS.charging, true], limit: [URLS.limit, true], modes: [URLS.remoteState, true],
      charge_plan: [URLS.chargePlan, false], travel_plan: [URLS.travelPlan, false],
    };
    const [path, strict] = map[endpoint];
    const r = await this.appSigned("GET", this.base() + path, await this.xvin(vin));
    if (!r.success) {
      if (strict) throw new ZeekrError(`Failed to get ${endpoint} (${r.code ?? "?"}: ${String(r.msg ?? r.error ?? "").slice(0, 80)})`, String(r.code ?? ""), r);
      return {};
    }
    return r.data || {};
  }

  async remoteControl(vin: string, serviceId: string, command: string, setting: any): Promise<any> {
    const path = serviceId === "RCS" ? URLS.chargeControl : URLS.remoteControl;
    return this.appSigned("POST", this.base() + path, await this.xvin(vin), JSON.stringify({ command, serviceId, setting }));
  }

  async setChargePlan(vin: string, command: string, start: string, end: string): Promise<boolean> {
    const body = { bcCycleActive: false, bcTempActive: false, command, endTime: end, scheduledTime: "", startTime: start, target: "2", timerId: "2" };
    const r = await this.appSigned("POST", this.base() + URLS.setChargePlan, await this.xvin(vin), JSON.stringify(body));
    return !!r.success;
  }

  async setTravelPlan(vin: string, command: string, scheduledTime: string, ac: boolean, steeringHeat: boolean): Promise<boolean> {
    const body = { ac: ac ? "true" : "false", btActive: false, btTempActive: false, bw: steeringHeat ? "1" : "0", bwl: "1", command,
      scheduleList: [], scheduledTime, timerId: "4" };
    const r = await this.appSigned("POST", this.base() + URLS.setTravelPlan, await this.xvin(vin), JSON.stringify(body));
    return !!r.success;
  }

  async journeyLog(vin: string, days: number, pageSize: number, endTimeMs = 0): Promise<any> {
    const end = endTimeMs > 0 ? endTimeMs : Date.now();
    const body = { currentPage: 1, endTime: end, lastId: -1, pageSize, startTime: end - days * 86_400_000 };
    return this.appSigned("POST", this.base() + URLS.journeyLog, await this.xvin(vin), JSON.stringify(body));
  }

  async trackpoints(vin: string, reportTime: number, tripId: number): Promise<any> {
    const r = await this.appSigned("GET", `${this.base()}${URLS.trackpoints}?tripReportTime=${reportTime}&tripId=${tripId}`, await this.xvin(vin));
    return r.success ? r.data || {} : {};
  }
}
