// Build the web app and deploy the Worker (works on macOS, Linux and Windows).
// Usage: npm run deploy   (from the cloudflare folder)
import { copyFileSync, existsSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // the cloudflare folder
const frontend = join(here, "..", "frontend");
const shell = process.platform === "win32";

function run(cmd, args, cwd) {
  // Only npm and npx need the Windows shell, which would split a path like C:\Program Files\nodejs\node.exe.
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: shell && !isAbsolute(cmd) });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

if (!existsSync(join(here, "wrangler.jsonc"))) {
  console.error("wrangler.jsonc not found. Run `node scripts/setup.mjs` first (it creates it from wrangler.example.jsonc).");
  process.exit(1);
}
// Install when missing, when package-lock.json changed since the last install (e.g. after git pull),
// or when an earlier install stopped half-way (the folder's main tool missing).
const bin = (dir, name) => join(dir, "node_modules", ".bin", process.platform === "win32" ? `${name}.cmd` : name);
for (const [dir, tool] of [[here, bin(here, "wrangler")], [frontend, bin(frontend, "vite")]]) {
  const stamp = join(dir, "node_modules", ".package-lock.json");
  if (!existsSync(stamp) || statSync(stamp).mtimeMs < statSync(join(dir, "package-lock.json")).mtimeMs || !existsSync(tool)) run("npm", ["install", "--include=dev"], dir);
  if (!existsSync(tool)) { console.error(`${tool} is still missing after npm install. Delete ${join(dir, "node_modules")} and try again.`); process.exit(1); }
}
// Stop before touching the Worker if the app fails its offline checks.
run(process.execPath, [join(here, "..", "scripts", "release.mjs"), "check"], here);
for (const dir of [here, frontend]) {
  run("npm", ["run", "check"], dir);
  run("npm", ["test"], dir);
}
const backend = join(here, "..", "backend");
const python = join(backend, ".venv", shell ? "Scripts/python.exe" : "bin/python");
if (existsSync(python)) run(python, ["-m", "pytest", "-q"], backend);
else console.log("Docker tests skipped (no backend/.venv). Worker and web checks passed.");
run("npm", ["run", "build"], frontend);
copyFileSync(join(here, "_headers"), join(frontend, "dist", "_headers"));
run("npx", ["wrangler", "deploy"], here);
