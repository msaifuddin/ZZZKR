#!/usr/bin/env node
// Update ZZZKR on Cloudflare: get the newest version from GitHub and deploy it.
//
//   npm run update                 from the cloudflare folder (or: node scripts/update.mjs)
//   npm run update -- --check      show what is new; installs nothing
//
// Anything else you add is passed on to setup.mjs, for example --keys-dir PATH.
// Your data, keys and settings stay as they are. Exit codes are those of setup.mjs.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // the cloudflare folder
const root = join(here, "..");
const args = process.argv.slice(2);
const CHECK = args.includes("--check");
if (args.includes("--help")) {
  console.log("npm run update                 get the newest version from GitHub and deploy it\nnpm run update -- --check      show what is new; installs nothing\nOther options go to setup.mjs; see: node scripts/setup.mjs --help");
  process.exit(0);
}
const fail = (m) => { console.error(`\nERROR: ${m}`); process.exit(1); };
function git(a, required = true) {
  const r = spawnSync("git", a, { cwd: root, encoding: "utf8" });
  if (r.error) fail("git is not installed. Get it from https://git-scm.com");
  if (r.status !== 0 && required) fail(`git ${a[0]} failed:\n${r.stderr.trim()}`);
  return r.status === 0 ? r.stdout.replace(/\n$/, "") : null;
}

if (git(["rev-parse", "--is-inside-work-tree"], false) !== "true") fail("this folder was not made with git clone, so it can not update itself. See \"Update\" in docs/INSTALL.md.");
// Without its settings file, setup would make a new, empty install instead of updating yours.
const cfg = join(here, "wrangler.jsonc");
if (!existsSync(cfg)) fail("cloudflare/wrangler.jsonc is missing, so this is not the folder your ZZZKR was installed from. Nothing was updated. Use that folder, or see \"the folder is gone\" under \"Update\" in docs/INSTALL.md.");
const upstream = git(["rev-parse", "--abbrev-ref", "@{upstream}"], false);
if (!upstream) fail("this folder is not on a branch that follows GitHub. Run: git switch main");

console.log("==> Looking for a new version");
git(["fetch", "--quiet"]);
const releasesAt = (ref) => JSON.parse(git(["show", `${ref}:frontend/src/releases.json`]));
const key = (v) => { const [n, rc] = v.split("-rc."); return [...n.split(".").map(Number), rc ? Number(rc) : Infinity]; };
const newer = (a, b) => { const x = key(a), y = key(b), i = x.findIndex((n, j) => n !== y[j]); return i >= 0 && x[i] > y[i]; };
const have = releasesAt("HEAD")[0].version;
const list = releasesAt(upstream);
const fresh = list.filter((r) => newer(r.version, have));
const behind = Number(git(["rev-list", "--count", `HEAD..${upstream}`]));
const ahead = Number(git(["rev-list", "--count", `${upstream}..HEAD`]));
const from = (git(["remote", "get-url", upstream.split("/")[0]], false) || upstream).replace(/\/\/[^/@]*@/, "//"); // never print a saved token
const worker = /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(cfg, "utf8"))?.[1] ?? "?";
console.log(`    Worker:      ${worker}\n    this folder: ${have}\n    newest:      ${list[0].version}  (${from})`);
for (const r of fresh) console.log(`\n${r.version} (${r.date})${r.important ? "  IMPORTANT" : ""}\n  ${r.summary}${r.changes.map((c) => `\n  - ${c}`).join("")}`);
if (!behind) console.log("\n    Nothing new to download. Settings > About in the app shows the version that is running.");
else if (!fresh.length) console.log("\n    There are changes without a new version number.");
if (CHECK) process.exit(0);

if (behind && ahead) fail("this folder has its own commits, so it can not simply move to the new version. Merge them yourself, then run: node scripts/setup.mjs --update");
const changed = (git(["status", "--porcelain", "--untracked-files=no"]) || "").split("\n").filter(Boolean).map((l) => l.slice(3));
// npm sometimes rewrites the lock files by itself. Put those changes aside (nothing is lost); stop for anything else.
const locks = changed.filter((f) => /^(frontend|cloudflare)\/package-lock\.json$/.test(f));
const yours = changed.filter((f) => !locks.includes(f));
if (yours.length) fail(`you changed these files, so nothing was updated:\n    ${yours.join("\n    ")}\nKeep your changes with "git stash", update, then "git stash pop". Or undo them with "git checkout -- FILE".\nTo deploy them as they are: node scripts/setup.mjs --update`);
if (locks.length) {
  git(["-c", "user.name=zzzkr-update", "-c", "user.email=update@localhost", "stash", "push", "--quiet", "-m", "package-lock.json before the ZZZKR update", "--", ...locks]);
  console.log(`\n    ${locks.join(" and ")} had local changes; they are saved in "git stash list".`);
}
if (behind) git(["merge", "--ff-only", "--quiet", upstream]);
const now = JSON.parse(readFileSync(join(root, "frontend", "src", "releases.json"), "utf8"))[0].version;
console.log(`\n==> Deploying ${now} to "${worker}" (your data, keys and settings stay as they are)`);
const r = spawnSync(process.execPath, [join(here, "scripts", "setup.mjs"), "--update", ...args], { cwd: here, stdio: "inherit" });
if (r.status === 0) console.log(`\nZZZKR ${now} is live. Reopen the app to see it.`);
else console.error(`\nNot finished: this folder has ${now}, but your ZZZKR may still run the version it had. Fix the problem above, then run "npm run update" again.`);
process.exit(r.status ?? 1);
