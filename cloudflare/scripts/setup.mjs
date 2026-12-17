#!/usr/bin/env node
// One-command install / update of ZZZKR on Cloudflare (free plan).
//
//   node scripts/setup.mjs                 install or update (safe to run again)
//   node scripts/setup.mjs --check         show what is done and what is missing; changes nothing
//
// Options:
//   --name NAME             Worker name (default: zzzkr). Also names the backup bucket (NAME-backups).
//   --domain HOST           Serve on your own domain (its DNS zone must be in this Cloudflare account).
//   --access-team HOST      Cloudflare Access team domain, e.g. myteam.cloudflareaccess.com
//   --access-aud TAG        The Access application's Audience (AUD) tag
//   --no-backups            No R2 backup bucket (you can still download backups in the app)
//   --keys-dir PATH         Where your private keys are kept (default: ~/zzzkr-keys/NAME)
//
// Exit codes (for people and AI agents running this):
//   0  done            2  --check found things still to do
//   10 run `npx wrangler login` first
//   20 Cloudflare Access is not protecting the app yet (see the printed steps)
//   30 R2 is not enabled on the account (enable it, or use --no-backups)
//   1  any other error (the message says what to do); nothing half-done is left behind
//
// Safety: it never replaces DATA_KEY on a Worker that has one, never overwrites key files,
// writes your keys locally before uploading anything, stops if it can not read the Worker's
// secret list, runs one at a time, and never prints secret values.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync, chmodSync } from "node:fs";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // the cloudflare folder
const frontend = join(here, "..", "frontend");
const isWin = process.platform === "win32";
// Wrangler must never write secret request bodies to its logs, and its output must be plain text.
const childEnv = { ...process.env, WRANGLER_LOG_SANITIZE: "true", NO_COLOR: "1", FORCE_COLOR: "0" };

let todos = 0;
const say = (m) => console.log(`\n==> ${m}`);
const ok = (m) => console.log(`    ok: ${m}`);
function todo(m) { todos++; console.log(`    TODO: ${m}`); }
let lockFile = null;
let heldLocks = [];
function fail(m, code = 1) {
  releaseLock();
  console.error(`\nERROR: ${m}`);
  process.exit(code);
}

// ---------------------------------------------------------------- arguments (validated: they reach a shell on Windows)
const argv = process.argv.slice(2);
const known = ["check", "no-backups", "help", "name", "domain", "access-team", "access-aud", "keys-dir", "update"]; // --update: used by update.mjs
for (const a of argv) if (a.startsWith("--") && !known.includes(a.slice(2))) fail(`Unknown option ${a}. Run with --help.`);
const flag = (n) => argv.includes(`--${n}`);
function opt(n) {
  const i = argv.indexOf(`--${n}`);
  if (i < 0) return null;
  const v = argv[i + 1];
  if (!v || v.startsWith("--")) fail(`--${n} needs a value.`);
  return v;
}
if (flag("help")) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 25).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(0);
}
const CHECK = flag("check");
if (!CHECK) { lockFile = true; lockOne(join(here, ".setup.lock"), "this folder"); process.on("exit", releaseLock); }
const domain = opt("domain")?.toLowerCase() ?? null;
if (domain && !/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) fail("--domain must be a host name like car.example.com (no https://).");
let accessTeam = opt("access-team");
if (accessTeam) {
  accessTeam = accessTeam.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(accessTeam)) fail("--access-team must look like myteam.cloudflareaccess.com");
  accessTeam = `https://${accessTeam}`; // stored with https://, which is what Access tokens name as their issuer
}
const accessAud = opt("access-aud");
if (accessAud && !/^[A-Za-z0-9]{32,128}$/.test(accessAud)) fail("--access-aud must be the AUD tag (letters and digits only) from the Access application's page.");
const backups = !flag("no-backups");
const cfgFile = join(here, "wrangler.jsonc");
const cfgExisted = existsSync(cfgFile);
// An account_id in wrangler.jsonc applies to every command (r2 bucket list ignores the file otherwise).
if (cfgExisted && !process.env.CLOUDFLARE_ACCOUNT_ID) {
  try { const id = parseJsonc(readFileSync(cfgFile, "utf8")).account_id; if (/^[0-9a-f]{32}$/.test(id || "")) childEnv.CLOUDFLARE_ACCOUNT_ID = id; } catch { /* checked below */ }
}
const name = opt("name") || (cfgExisted ? parseJsonc(readFileSync(cfgFile, "utf8")).name : null) || "zzzkr";
if (!/^[a-z0-9][a-z0-9-]{0,50}[a-z0-9]$/.test(name)) fail("--name must be lowercase letters, digits and dashes (2-52 characters).");
const keysDir = resolve(opt("keys-dir") || join(homedir(), "zzzkr-keys", name));
const keysFile = join(keysDir, "cloudflare-keys.private.json");
const pemFile = join(keysDir, "r2-backup-private.pem");

// ---------------------------------------------------------------- helpers
function run(cmd, args, { cwd = here, input } = {}) {
  const r = spawnSync(cmd, args, { cwd, input, env: childEnv, encoding: "utf8", shell: isWin,
    stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"] });
  const text = `${r.stdout || ""}${r.stderr || ""}`.replace(/\x1b\[[0-9;]*m/g, ""); // plain text, whatever the terminal settings
  return { code: r.status ?? 1, out: text.split("\n").filter((l) => !/^npm notice/.test(l)).join("\n") };
}
const wrangler = (args, o = {}) => run("npx", ["wrangler", ...args], o);
const tail = (t, n = 15) => t.trim().split("\n").slice(-n).join("\n");
function parseJsonc(text) {
  let out = "", inStr = false, i = 0;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (inStr) { out += c; if (c === "\\") { out += n; i += 2; continue; } if (c === '"') inStr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i += 2; continue; }
    out += c; i++;
  }
  return JSON.parse(out);
}
function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}
function writeConfig(cfg) {
  writeAtomic(cfgFile, "// Created by scripts/setup.mjs from wrangler.example.jsonc. Not committed.\n" + JSON.stringify(cfg, null, 2) + "\n");
}
// Two locks: one per checkout (runs share wrangler.jsonc; taken before reading it) and one per Worker
// name (whatever --keys-dir is).
function lockOne(file, what) {
  try {
    writeFileSync(file, String(process.pid), { flag: "wx" });
  } catch {
    const age = Date.now() - statSync(file).mtimeMs;
    if (age < 2 * 60 * 60 * 1000) fail(`Another setup run for ${what} is in progress (lock: ${file}). Wait for it, or delete that file if no setup is running.`);
    unlinkSync(file);
    writeFileSync(file, String(process.pid), { flag: "wx" });
  }
  heldLocks.push(file);
}
function takeLock() {
  const lockDir = join(homedir(), "zzzkr-keys", ".locks");
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  lockOne(join(lockDir, `${name}.lock`), `"${name}"`);
}
function releaseLock() {
  for (const f of heldLocks) { try { unlinkSync(f); } catch { /* already gone */ } }
  heldLocks = [];
  lockFile = null;
}
// The Worker's secret names. Fails closed: an unreadable list stops setup instead of looking empty.
function secretNames() {
  const r = wrangler(["secret", "list", "--name", name]);
  if (r.code !== 0) {
    if (r.out.includes(`Worker "${name}" not found`)) return { exists: false, names: new Set() }; // Wrangler's exact wording

    fail(`Could not read the secret names of Worker "${name}", so nothing was changed. Try again; if it keeps failing:\n${tail(r.out)}`);
  }
  try {
    const list = JSON.parse(r.out.slice(r.out.indexOf("["), r.out.lastIndexOf("]") + 1));
    if (!Array.isArray(list) || !list.every((s) => s && typeof s.name === "string")) throw new Error("unexpected shape");
    return { exists: true, names: new Set(list.map((s) => s.name)) };
  } catch {
    fail(`Could not understand Wrangler's secret list for "${name}", so nothing was changed. Update Wrangler (npm install) and try again.`);
  }
}
// Cloudflare Access answers an unsigned request with a redirect to the team's sign-in host.
async function probe(url, teamHost) {
  try {
    const r = await fetch(`${url}/api/health`, { redirect: "manual" });
    let host = "";
    try { host = new URL(r.headers.get("location") || "").hostname; } catch { /* no or bad Location */ }
    const isAccess = teamHost ? host === teamHost : host.endsWith(".cloudflareaccess.com");
    if ([301, 302, 303].includes(r.status) && isAccess) return "access";
    return `HTTP ${r.status}${host ? ` to ${host}` : ""}`;
  } catch (e) { return `unreachable (${e.message})`; }
}

// ---------------------------------------------------------------- 1. tools
say("Checking tools");
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 12)) fail(`Node.js 22.12 or newer is needed (this is ${process.versions.node}). Install it from https://nodejs.org`);
ok(`Node.js ${process.versions.node}`);
const bin = (dir, name) => join(dir, "node_modules", ".bin", process.platform === "win32" ? `${name}.cmd` : name);
const wranglerBin = bin(here, "wrangler");
const needs = new Map([[here, wranglerBin], [frontend, bin(frontend, "vite")]]); // the tool each folder must have
for (const dir of [here, frontend]) {
  // Install when missing, when package-lock.json changed since the last install (e.g. after git pull),
  // or when an earlier install stopped half-way (its main tool missing).
  const stamp = join(dir, "node_modules", ".package-lock.json");
  const current = existsSync(stamp) && statSync(stamp).mtimeMs >= statSync(join(dir, "package-lock.json")).mtimeMs;
  if (current && existsSync(needs.get(dir))) continue;
  if (CHECK) { todo(`dependencies not installed in ${dir} (npm install)`); continue; }
  say(`Installing dependencies in ${dir}`);
  const r = run("npm", ["install", "--include=dev"], { cwd: dir });
  if (r.code !== 0) fail(`npm install failed in ${dir}:\n${tail(r.out)}`);
}
if (!CHECK) for (const [dir, tool] of needs) {
  if (!existsSync(tool)) fail(`${tool} is still missing after npm install. Delete ${join(dir, "node_modules")} and run setup again.`);
}

// --check changes nothing, so it can not go on without the local Wrangler (npx would offer to download it).
if (CHECK && !existsSync(wranglerBin)) {
  say(`${todos} thing(s) still to do (see TODO above). Run without --check to do them; the rest is checked after that.`);
  process.exit(2);
}

// ---------------------------------------------------------------- 2. Cloudflare login
say("Checking your Cloudflare login");
const who = wrangler(["whoami", "--json"]);
let whoJson = null;
try { whoJson = JSON.parse(who.out.slice(who.out.indexOf("{"), who.out.lastIndexOf("}") + 1)); } catch { /* not JSON: not logged in */ }
if (!whoJson || !whoJson.loggedIn) {
  fail("Not signed in to Cloudflare. Run this, sign in in the browser window it opens, then run setup again:\n\n    npx wrangler login\n", 10);
}
const accounts = whoJson.accounts || [];
if (accounts.length > 1 && !childEnv.CLOUDFLARE_ACCOUNT_ID) {
  fail(`This login has ${accounts.length} Cloudflare accounts. Set CLOUDFLARE_ACCOUNT_ID to the one to use (ids: npx wrangler whoami), then run setup again.`);
}
ok("signed in");

if (!CHECK) takeLock();
process.on("exit", releaseLock);

// ---------------------------------------------------------------- 3. wrangler.jsonc
say("Worker settings (wrangler.jsonc)");
const remoteAtStart = secretNames();
if (flag("update") && !(cfgExisted && remoteAtStart.exists)) {
  fail(`There is no Worker "${name}" in this Cloudflare account, so there is nothing to update, and nothing was deployed. Check that you are signed in to the right account (npx wrangler whoami). To make a new install, run: node scripts/setup.mjs`);
}
if (cfgExisted) {
  const cfg = parseJsonc(readFileSync(cfgFile, "utf8"));
  if (opt("name") && cfg.name !== opt("name")) fail(`wrangler.jsonc is for Worker "${cfg.name}", not "${opt("name")}". Move wrangler.jsonc aside first (it only holds the name, bucket and domain).`);
  ok(`using wrangler.jsonc (Worker "${cfg.name}")`);
  if (domain && !(cfg.routes || []).some((r) => r.pattern === domain)) {
    if (CHECK) todo(`--domain ${domain} is not in wrangler.jsonc yet`);
    else { cfg.routes = [...(cfg.routes || []), { pattern: domain, custom_domain: true }]; writeConfig(cfg); ok(`added ${domain} to wrangler.jsonc (add it to the Access application too)`); }
  }
  if (!backups && (cfg.r2_buckets || []).length) {
    if (CHECK) todo("--no-backups given, but wrangler.jsonc still has the backup bucket");
    else { delete cfg.r2_buckets; writeConfig(cfg); ok("removed the backup bucket from wrangler.jsonc (--no-backups)"); }
  }
} else if (CHECK) {
  todo("wrangler.jsonc does not exist yet (setup creates it)");
} else {
  if (remoteAtStart.exists) {
    fail(`A Worker named "${name}" already exists in this Cloudflare account, and there is no wrangler.jsonc for it here. Use another --name, or put that Worker's wrangler.jsonc back.`);
  }
  const cfg = parseJsonc(readFileSync(join(here, "wrangler.example.jsonc"), "utf8"));
  cfg.name = name;
  if (backups) cfg.r2_buckets = [{ binding: "BACKUPS", bucket_name: `${name}-backups` }];
  else delete cfg.r2_buckets;
  if (domain) { cfg.routes = [{ pattern: domain, custom_domain: true }]; cfg.workers_dev = false; }
  writeConfig(cfg);
  ok(`created wrangler.jsonc for Worker "${name}"${domain ? ` on ${domain} only` : ""}${backups ? "" : " (no backups)"}`);
}
const cfgNow = existsSync(cfgFile) ? parseJsonc(readFileSync(cfgFile, "utf8")) : null;
const bucketName = cfgNow?.r2_buckets?.[0]?.bucket_name ?? (backups && !cfgNow ? `${name}-backups` : null);
const routes = (cfgNow?.routes || []).map((r) => `https://${r.pattern}`);

// ---------------------------------------------------------------- 4. R2 bucket
if (bucketName) {
  say(`Backup bucket (R2: ${bucketName})`);
  const list = wrangler(["r2", "bucket", "list"]);
  if (list.code !== 0) {
    if (/10042|not enabled|enable R2|purchase R2/i.test(list.out)) {
      fail("R2 is not enabled on this account yet. Cloudflare dashboard > R2 Object Storage > enable it (Cloudflare may ask for a payment method; the free allowance is not charged). Or run setup with --no-backups.", 30);
    }
    fail(`Could not list R2 buckets:\n${tail(list.out)}`);
  }
  const escaped = bucketName.replace(/[-]/g, "\\-");
  if (new RegExp(`^\\s*name:\\s+${escaped}\\s*$`, "m").test(list.out)) ok("bucket exists");
  else if (CHECK) todo("bucket does not exist yet");
  else {
    const mk = wrangler(["r2", "bucket", "create", bucketName]);
    if (mk.code !== 0) fail(`Could not create the R2 bucket ${bucketName}:\n${tail(mk.out)}`, /10042|not enabled|enable R2|purchase R2/i.test(mk.out) ? 30 : 1);
    ok("bucket created");
  }
}

// ---------------------------------------------------------------- 5. keys (local first, never overwritten)
say(`Your private keys (${keysDir})`);
let keys = existsSync(keysFile) ? JSON.parse(readFileSync(keysFile, "utf8")) : null;
if (keys) ok("keys file found");
else if (CHECK) todo("no keys file yet (setup creates it)");
else {
  if (remoteAtStart.names.has("DATA_KEY")) {
    fail(`Worker "${name}" already has a DATA_KEY, but there is no local copy at ${keysFile}. Setup will not replace it (the stored data would become unreadable). Put your saved keys folder there, or pass --keys-dir to it.`);
  }
  if (existsSync(pemFile)) fail(`${pemFile} exists but ${keysFile} does not. Setup will not overwrite a backup key that may be the only way to read old backups. Restore the missing file, or move the folder aside.`);
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  writeFileSync(pemFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  keys = { DATA_KEY: randomBytes(32).toString("hex"), BACKUP_PUBLIC_KEY: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  writeFileSync(keysFile, JSON.stringify(keys, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  if (!isWin) { chmodSync(keysDir, 0o700); chmodSync(keysFile, 0o600); chmodSync(pemFile, 0o600); }
  ok("created DATA_KEY and the backup key pair. Keep a copy of this folder somewhere safe (a password manager or offline drive).");
}
function saveKeys() { if (keys && !CHECK) writeAtomic(keysFile, JSON.stringify(keys, null, 2) + "\n"); }
if (keys && accessTeam) keys.ACCESS_TEAM_DOMAIN = accessTeam;
if (keys && accessAud) keys.ACCESS_AUD = accessAud;
if (accessTeam || accessAud) saveKeys();

// ---------------------------------------------------------------- 6. deploy
const workersDevOn = !cfgNow || cfgNow.workers_dev !== false;
// A recorded workers.dev address only counts if it belongs to this Worker (a copied keys folder holds the old one).
const knownWorkersDev = keys?.WORKERS_DEV_URL?.startsWith(`https://${name}.`) ? keys.WORKERS_DEV_URL : null;
let deployedUrl = null;
if (CHECK) {
  say("Deploy: skipped in --check");
} else {
  say("Building the web app and deploying the Worker");
  const b = run("npm", ["run", "build"], { cwd: frontend });
  if (b.code !== 0) fail(`The web app build failed:\n${tail(b.out)}`);
  writeFileSync(join(frontend, "dist", "_headers"), readFileSync(join(here, "_headers")));
  const dep = wrangler(["deploy"]);
  if (dep.code !== 0) fail(`Deploy failed:\n${tail(dep.out, 25)}`);
  const wd = dep.out.match(new RegExp(`https://${name}\\.[a-z0-9-]+\\.workers\\.dev`));
  if (wd && workersDevOn) { deployedUrl = wd[0]; if (keys) { keys.WORKERS_DEV_URL = wd[0]; saveKeys(); } }
  ok(`deployed${deployedUrl ? ` (${deployedUrl})` : ""}`);
}
// Every address the app answers on: your domains, and the workers.dev address if it is on.
const urls = new Set(routes);
if (workersDevOn && (deployedUrl || knownWorkersDev)) urls.add(deployedUrl || knownWorkersDev);
const mainUrl = routes[0] || deployedUrl || knownWorkersDev || null;

// ---------------------------------------------------------------- 7. secrets (only missing ones)
say("Worker secrets");
const remote = CHECK ? remoteAtStart : secretNames(); // read again right before writing
const want = {};
if (keys) {
  if (!remote.names.has("DATA_KEY")) want.DATA_KEY = keys.DATA_KEY;
  if (bucketName && !remote.names.has("BACKUP_PUBLIC_KEY")) want.BACKUP_PUBLIC_KEY = keys.BACKUP_PUBLIC_KEY;
  if (accessTeam) want.ACCESS_TEAM_DOMAIN = accessTeam;
  if (accessAud) want.ACCESS_AUD = accessAud;
}
if (mainUrl && !remote.names.has("PUBLIC_URL")) want.PUBLIC_URL = mainUrl;
for (const n of ["DATA_KEY", "BACKUP_PUBLIC_KEY", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "PUBLIC_URL"]) {
  if (remote.names.has(n) && !(n in want)) ok(`${n} is set`);
}
if (Object.keys(want).length) {
  if (CHECK) for (const n of Object.keys(want)) todo(`${n} is not set`);
  else {
    const put = wrangler(["secret", "bulk", "--name", name], { input: JSON.stringify(want) });
    if (put.code !== 0) {
      let msg = tail(put.out);
      for (const v of Object.values(want)) msg = msg.split(v).join("[hidden]");
      fail(`Setting secrets failed:\n${msg}`);
    }
    for (const n of Object.keys(want)) ok(`${n} set`);
  }
}
const after = CHECK ? remote.names : secretNames().names;
const accessSecrets = after.has("ACCESS_TEAM_DOMAIN") && after.has("ACCESS_AUD");

// ---------------------------------------------------------------- 8. is Access in front of every address?
let protectedAll = urls.size > 0;
const teamHost = (accessTeam || keys?.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/+$/, "") || null;
if (workersDevOn && ![...urls].some((u) => u.endsWith(".workers.dev"))) {
  protectedAll = false;
  todo("the workers.dev address is on but not known yet; run setup without --check once (it records it)");
}
if (urls.size) {
  say("Checking that Cloudflare Access protects every address");
  for (const u of urls) {
    const p = await probe(u, teamHost);
    if (p === "access") ok(`${u}: Access sign-in in front`);
    else { protectedAll = false; todo(`${u}: no Access sign-in in front (${p})`); }
  }
} else {
  protectedAll = false;
  todo("address not known yet (run setup without --check once)");
}

if (!accessSecrets || !protectedAll) {
  const hosts = [...urls].map((u) => u.replace("https://", ""));
  console.log(`
==> One manual step left: Cloudflare Access (the sign-in in front of the app)
    Until both parts are done, the app refuses every request for data (only the
    web page's own files and a health check answer), so your car and data are
    not exposed.
    In the Cloudflare dashboard:
      1. If you have never used Zero Trust: open Zero Trust once, pick a team name
         and the Free plan (Cloudflare may ask for a payment method; Free is not charged).
      2. Workers & Pages > ${name} > Settings > Domains & Routes > Enable Cloudflare
         Access. This protects every address of the Worker:
         ${hosts.join("  and  ") || "its workers.dev address"}
      3. Manage Cloudflare Access (same place): in its policy, Action "Allow",
         Include "Emails" = the email address(es) allowed to use the app. Save.
      4. Copy that Access application's "Application Audience (AUD) Tag", and your
         team domain (Zero Trust > Settings, looks like YOURTEAM.cloudflareaccess.com).
    (No such button? Zero Trust > Access > Applications > Add an application >
    Self-hosted, with the address(es) above, works for your own domain.)
    Then run (with your values):
      node scripts/setup.mjs --access-team YOURTEAM.cloudflareaccess.com --access-aud YOUR_AUD_TAG
`);
  releaseLock();
  process.exit(CHECK ? 2 : 20);
}

if (CHECK) {
  say(todos ? `${todos} thing(s) still to do (see TODO above). Run without --check to do them.` : "Everything is in place.");
  process.exit(todos ? 2 : 0);
}
say("Done");
console.log(`    Open ${mainUrl} and sign in with an allowed email address; seeing the app after
    signing in confirms Access and the app agree.
    Then: Settings > Cloud account (Zeekr email, password, country) and the app keys.
    Your keys folder: ${keysDir}  (keep a copy somewhere safe)`);
releaseLock();
process.exit(0);
