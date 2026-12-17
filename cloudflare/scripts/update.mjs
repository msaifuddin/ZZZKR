#!/usr/bin/env node
// Update ZZZKR on Cloudflare: get the newest version from GitHub and deploy it.
//
//   npm run update                 from the cloudflare folder (or: node scripts/update.mjs)
//   npm run update -- --check      show what is new; changes nothing
//
// Anything else you add is passed on to setup.mjs, for example --keys-dir PATH.
// Your data, keys and settings stay as they are. Exit codes are those of setup.mjs.

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // the cloudflare folder
const root = join(here, "..");
const args = process.argv.slice(2);
const CHECK = args.includes("--check");
const fail = (m) => { console.error(`\nERROR: ${m}`); process.exit(1); };
function git(a, required = true) {
  const r = spawnSync("git", a, { cwd: root, encoding: "utf8" });
  if (r.error) fail("git is not installed. Get it from https://git-scm.com");
  if (r.status !== 0 && required) fail(`git ${a[0]} failed:\n${r.stderr.trim()}`);
  return r.status === 0 ? r.stdout.replace(/\n$/, "") : null;
}

if (git(["rev-parse", "--is-inside-work-tree"], false) !== "true") fail("this folder was not made with git clone, so it can not update itself. See \"Update\" in docs/INSTALL.md.");
const upstream = git(["rev-parse", "--abbrev-ref", "@{upstream}"], false);
if (!upstream) fail("this folder is not on a branch that follows GitHub. Run: git switch main");

console.log("==> Looking for a new version");
git(["fetch", "--quiet"]);
const releasesAt = (ref) => JSON.parse(git(["show", `${ref}:frontend/src/releases.json`]));
const have = releasesAt("HEAD")[0].version;
const list = releasesAt(upstream);
const at = list.findIndex((r) => r.version === have);
const fresh = at < 0 ? list.slice(0, 1) : list.slice(0, at);
const behind = Number(git(["rev-list", "--count", `HEAD..${upstream}`]));
console.log(`    this folder: ${have}    GitHub: ${list[0].version}`);
for (const r of fresh) console.log(`\n${r.version} (${r.date})${r.important ? "  IMPORTANT" : ""}\n  ${r.summary}${r.changes.map((c) => `\n  - ${c}`).join("")}`);
if (!behind) console.log("    Nothing new to download.");
else if (!fresh.length) console.log("    Only small corrections since this version.");
if (CHECK) process.exit(0);

// npm can rewrite the lock files on its own; they come back with the new version.
const changed = () => (git(["status", "--porcelain", "--untracked-files=no"]) || "").split("\n").filter(Boolean).map((l) => l.slice(3));
const locks = changed().filter((f) => /^(frontend|cloudflare)\/package-lock\.json$/.test(f));
if (locks.length) git(["checkout", "HEAD", "--", ...locks]);
if (changed().length) fail(`you changed these files, so nothing was updated:\n    ${changed().join("\n    ")}\nKeep your changes with "git stash", update, then "git stash pop". Or undo them with "git checkout -- FILE".`);
if (behind) {
  if (git(["merge", "--ff-only", "--quiet", upstream], false) === null) fail("this folder has its own commits, so it can not simply move to the new version. Merge them yourself, then run: node scripts/setup.mjs");
  console.log(`\n==> Downloaded ${list[0].version}`);
}
console.log("\n==> Deploying (your data, keys and settings stay as they are)");
const r = spawnSync(process.execPath, [join(here, "scripts", "setup.mjs"), ...args], { cwd: here, stdio: "inherit" });
if (r.status === 0) console.log(`\nZZZKR ${list[0].version} is live. Reopen the app to see it.`);
process.exit(r.status ?? 1);
