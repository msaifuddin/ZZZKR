#!/usr/bin/env node
// Versions and releases. Steps: docs/RELEASING.md
//
//   node scripts/release.mjs sync             write the version and CHANGELOG.md from frontend/src/releases.json
//   node scripts/release.mjs check            fail if anything is out of step
//   node scripts/release.mjs publish          show what publishing would do; publishes nothing
//   node scripts/release.mjs publish --yes    push main and the tag, then publish the GitHub release

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO = "msaifuddin/ZZZKR";
const read = (f) => readFileSync(join(root, f), "utf8").replaceAll("\r\n", "\n"); // Windows checkouts
const die = (m) => { console.error(`ERROR: ${m}`); process.exit(1); };

// ---------------------------------------------------------------- the release list
const source = read("frontend/src/releases.json");
const releases = JSON.parse(source);
const key = (v) => {
  const m = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-rc\.(\d{1,3}))?$/.exec(v) || die(`"${v}" is not a version like 1.2.3 or 1.2.3-rc.1`);
  return [+m[1], +m[2], +m[3], m[4] ? +m[4] : 100000];
};
const MAX_BYTES = 256 * 1024; // the app refuses a larger file
const newer = (a, b) => { const x = key(a), y = key(b), i = x.findIndex((n, j) => n !== y[j]); return i >= 0 && x[i] > y[i]; };
// The app shortens or drops anything past these limits, so refuse it here.
releases.forEach((r, i) => {
  key(r.version);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) die(`${r.version}: date must be YYYY-MM-DD`);
  if (![undefined, true, false].includes(r.important)) die(`${r.version}: important must be true or false`);
  if (typeof r.summary !== "string" || !r.summary || r.summary.length > 300) die(`${r.version}: summary must be 1-300 characters`);
  if (!Array.isArray(r.changes) || r.changes.length > 30 || r.changes.some((c) => typeof c !== "string" || !c || c.length > 400)) die(`${r.version}: changes must be up to 30 lines of 1-400 characters`);
  if (i && !newer(releases[i - 1].version, r.version)) die(`${releases[i - 1].version} must be newer than ${r.version} (newest first)`);
});
if (Buffer.byteLength(source) > MAX_BYTES) die("releases.json is over 256 KB. Shorten or remove the oldest entries.");
const { version } = releases[0];

const notes = (r) => [...(r.important ? ["**Important update.**", ""] : []), r.summary, ...(r.changes.length ? ["", ...r.changes.map((c) => `- ${c}`)] : [])].join("\n");

// ---------------------------------------------------------------- files that carry the version
const pkg = (f, lock) => {
  const set = ({ name, version: _, ...rest }) => ({ name, version, ...rest }); // the order npm writes, so npm install changes nothing
  const j = set(JSON.parse(read(f)));
  if (lock) j.packages[""] = set(j.packages[""]);
  return JSON.stringify(j, null, 2) + "\n";
};
const files = {
  "CHANGELOG.md": "# Changelog\n\nWritten by `scripts/release.mjs` from `frontend/src/releases.json`. How to update: [README](README.md#update).\n\n"
    + releases.map((r) => `## ${r.version} (${r.date})\n\n${notes(r)}\n`).join("\n"),
  "backend/app/version.py": `"""Written by scripts/release.mjs from frontend/src/releases.json. Do not edit by hand."""\n\nVERSION = "${version}"\n`,
  ...Object.fromEntries(["frontend", "cloudflare"].flatMap((d) => [[`${d}/package.json`, pkg(`${d}/package.json`)], [`${d}/package-lock.json`, pkg(`${d}/package-lock.json`, true)]])),
};
const wrong = () => Object.keys(files).filter((f) => { try { return read(f) !== files[f]; } catch { return true; } });

// ---------------------------------------------------------------- git and GitHub
function git(args, { input, ok = false } = {}) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", input });
  if (r.status !== 0 && !ok) die(`git ${args[0]} failed:\n${(r.stderr || "").trim()}`);
  return r.status === 0 ? r.stdout.trim() : null;
}
async function github(token, method, url, body, type = "application/json") {
  const r = await fetch(url, { method, body: body === undefined ? undefined : type === "application/json" && typeof body !== "string" ? JSON.stringify(body) : body,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": type, "user-agent": "zzzkr-release" } });
  const text = await r.text();
  if (!r.ok) die(`GitHub answered ${r.status} to ${method} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function publish(yes) {
  const tag = `v${version}`;
  if (wrong().length) die(`out of step: ${wrong().join(", ")}. Run: node scripts/release.mjs sync`);
  if (version.includes("-rc.")) die(`${version} is a release candidate. Set the final version and date in frontend/src/releases.json, then run sync and commit.`);
  if (git(["status", "--porcelain"])) die("there are uncommitted changes.");
  if (git(["branch", "--show-current"]) !== "main") die("switch to main first.");
  // Git and the GitHub release must go to the same repository.
  const ours = new RegExp(`^(https://([^@/]+@)?|ssh://git@|git@)github\\.com[:/]${REPO}(\\.git)?/?$`, "i");
  for (const push of [[], ["--push"]]) {
    const urls = git(["remote", "get-url", "--all", ...push, "origin"], { ok: true });
    if (!urls || !urls.split("\n").every((u) => ours.test(u.trim()))) die(`origin is not (only) ${REPO}, so nothing was published.`);
  }
  git(["fetch", "--quiet", "--tags", "origin"]);
  if (git(["merge-base", "--is-ancestor", "origin/main", "HEAD"], { ok: true }) === null) die("main is behind GitHub. Pull first.");
  const head = git(["rev-parse", "HEAD"]);
  const tagged = git(["rev-parse", "--verify", "--quiet", `${tag}^{commit}`], { ok: true });
  if (tagged && tagged !== head) die(`${tag} already exists on another commit. A published version never changes: use the next number.`);
  console.log(`${yes ? "Publishing" : "Would publish"} ${tag} at ${head.slice(0, 7)} on ${REPO}:\n\n${git(["log", "--oneline", "origin/main..HEAD"]) || "(main is already on GitHub)"}\n\n${notes(releases[0])}\n`);
  if (!yes) return console.log("Nothing was published. Add --yes to publish.");

  const cred = git(["credential", "fill"], { input: `protocol=https\nhost=github.com\npath=${REPO}.git\n\n` });
  const token = /^password=(.+)$/m.exec(cred)?.[1] || die("git has no saved GitHub token for https://github.com. See docs/RELEASING.md.");
  const api = `https://api.github.com/repos/${REPO}/releases`;
  const existing = (await github(token, "GET", `${api}?per_page=100`)).find((r) => r.tag_name === tag);
  if (existing && !existing.draft) die(`${tag} is already published: ${existing.html_url}`);
  // Everything that can fail happens on a draft nobody sees; then the code becomes public, then the release.
  const fields = { tag_name: tag, name: `ZZZKR ${version}`, body: `${notes(releases[0])}\n\nHow to update: https://github.com/${REPO}#update` };
  const draft = existing ? await github(token, "PATCH", `${api}/${existing.id}`, fields) : await github(token, "POST", api, { ...fields, draft: true });
  for (const a of (draft.assets || []).filter((a) => a.name === "release.json")) await github(token, "DELETE", `${api}/assets/${a.id}`);
  await github(token, "POST", `https://uploads.github.com/repos/${REPO}/releases/${draft.id}/assets?name=release.json`, source);
  if (!tagged) git(["tag", tag]);
  git(["push", "--quiet", "--atomic", "origin", "HEAD:refs/heads/main", `refs/tags/${tag}`]);
  // A tag made with "git tag -a" has its own id; the ^{} line then names the commit.
  if (!git(["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]).split("\n").some((l) => l.startsWith(head))) die(`${tag} on GitHub is not this commit. The release is still a draft.`);
  const done = await github(token, "PATCH", `${api}/${draft.id}`, { draft: false, make_latest: "true" });
  console.log(`Published: ${done.html_url}`);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "sync") {
  for (const f of wrong()) { writeFileSync(join(root, f), files[f]); console.log(`updated ${f}`); }
  console.log(`version ${version}`);
} else if (cmd === "check") {
  if (wrong().length) die(`out of step with version ${version}: ${wrong().join(", ")}. Run: node scripts/release.mjs sync`);
  console.log(`version ${version}: everything is in step`);
} else if (cmd === "publish") await publish(rest.includes("--yes"));
else die("use sync, check or publish (see the top of this file)");
