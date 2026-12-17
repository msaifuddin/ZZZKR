# ZZZKR on Cloudflare (free plan)

The ZZZKR backend ported to one Cloudflare Worker and one SQLite Durable
Object. The Svelte frontend in `../frontend` is served unchanged as static
assets. No server, no open ports, nothing to patch.

```
Phone / browser -> Cloudflare Access (sign-in) -> Worker -> Durable Object "car"
                                                   |          SQLite, poller (alarm), commands,
                                                   |          automations, notifications
                                                   +-> static assets (frontend/dist)
                    nightly encrypted backup ----------------> R2 bucket zzzkr-backups
```

## What runs where

| File | Python original | Notes |
|---|---|---|
| `src/index.ts` | `main.py` | Worker: checks the Access JWT, passes the verified email to the Durable Object, map tiles, static files. Durable Object `Car`: alarm-driven poller, nightly backup. |
| `src/routes.ts` | `api/*.py` | Mostly the same paths and responses. Notable differences: setup, sign-in, password and two-step routes answer `410` and there are no users routes (Access does sign-in); `/api/health` answers before the Access check with only `{"ok": true}` (no database or poller details); Download backup gives JSON instead of an SQLite file; `/api/bootstrap`, `/api/auth/me` and logout describe the Access sign-in, `/api/auth/check` is added, and there are no session or two-step management routes; admin diagnostics describe the Durable Object (for example `runtime`, and `db_path` is "Durable Object SQLite"). |
| `src/service.ts` | `service.py` | The 5-second thread became the Durable Object alarm (next wake = earliest due poll or command check, at most 60 s). In-memory state is kept in the `runtime` table. Command checks are a state machine in `commands.verify_state`. |
| `src/normalize.ts`, `events.ts`, `analytics.ts`, `commands.ts`, `automations.ts`, `notify.ts` | same names | Line-by-line ports. |
| `src/zeekr.ts`, `adapter.ts` | `zeekr_ev_api` + `adapters/zeekr_cloud.py` | Signing checked byte for byte against the library (`src/vectors.json`). |
| (none) | `security.py`, `twofactor.py` | Not ported: Cloudflare Access is the sign-in (see below). No passwords, sessions, users list or two-step codes. |
| `src/crypto.ts` | `crypto.py` | AES-256-GCM, key from the `DATA_KEY` secret. |
| `src/webpush.ts` | pywebpush | VAPID + aes128gcm with Web Crypto only. |

## Differences from the Python server

- **Sign-in:** Cloudflare Access is the only sign-in. ZZZKR has no login page,
  passwords, two-step codes, sessions or users list of its own: whoever gets
  through Access is the owner. The owner record (#1) is created on the first
  visit and its email follows the Access email; it is only the "pressed by"
  label in the command history. Who may get in, how they sign in and how long
  a sign-in lasts are set in Cloudflare Zero Trust. Requests that change
  something must come from the ZZZKR page itself (`Sec-Fetch-Site`/`Origin`),
  which replaces the CSRF token. The Docker version keeps its own login (the
  frontend shows it only when `/api/bootstrap` lacks `access: true`).
- **New deployment:** empty database; the first person through Access becomes
  the owner. Until `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` are set, every API request
  except `/api/health` is refused, apart from local testing with `DEV_TOKEN`
  (see Secrets).
- **Zeekr session:** the Zeekr account allows one session. If another client
  signs in (`079021 The account is currently logged in elsewhere`), ZZZKR
  signs in again, at most once per 30 minutes, so two clients sharing the
  account do not keep signing each other out.
- **Backups:** Settings > Data > Download backup gives a JSON file (secrets
  stay encrypted with `DATA_KEY`). With R2 backups set up (the default; not
  with `--no-backups`), the Durable Object also writes once a day
  an encrypted copy to R2 (newest 30 kept), as a folder named in UTC
  (`zzzkr-YYYYMMDD-HHMM/`: `manifest.json` plus `part-NNNN.enc`). It is
  encrypted with the RSA public key in `BACKUP_PUBLIC_KEY`; only the offline
  private key can read it. Settings > Data > Back up to R2 now writes one
  straight away (the next daily one then follows 24 hours later).
- **Reading recent history:** the live database is inside the Durable Object
  and there is no command to query it. For anything newer than the last R2
  backup, press Back up to R2 now, or use the app's own exports (Settings > Data > Export, or Activity >
  Export), which need your Access sign-in. `/internal/*` is behind Access as
  well, on both the custom domain and `workers.dev`.

## Install

`node scripts/setup.mjs` does the whole install or update (see
[docs/INSTALL.md](../docs/INSTALL.md)): it creates `wrangler.jsonc` from
`wrangler.example.jsonc` (your copy is not committed), the R2 bucket, your
keys in `~/zzzkr-keys/<name>/`, deploys, and sets the secrets below.
`node scripts/setup.mjs --check` reports what is in place without changing
anything.

## Secrets

| Secret | Purpose |
|---|---|
| `DATA_KEY` | Encrypts secrets at rest in the Durable Object. Keep an offline copy: without it the Zeekr account and keys in a backup can not be read. |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Cloudflare Access team URL and the application's AUD tag; every API request except `/api/health` needs a valid Access JWT for them. |
| `BACKUP_PUBLIC_KEY` | RSA public key (SPKI, base64) for the nightly R2 backup. |
| `PUBLIC_URL` | Link used in notifications and as the Web Push subject. |
| `IMPORT_TOKEN` | Only while importing or restoring data (`/internal/*` exists only while it is set). Delete afterwards (`npx wrangler secret delete NAME`). |
| `DEV_TOKEN`, `DEV_EMAIL` | Local testing only (`.dev.vars`); ignored once Access is configured. |

## Commands

```bash
npm install --include=dev && npm --prefix ../frontend install --include=dev   # the deploy builds the frontend too
npm run check      # TypeScript
npm test           # signing vectors, Web Push, time zones, and the parity replay (needs the recording below)
npm run update     # get the newest version from GitHub, then run setup (add -- --check to only look)
npm run setup      # install, or deploy this folder's version (node scripts/setup.mjs)
npm run deploy     # only build ../frontend, copy _headers and deploy (scripts/deploy.mjs)
```

The parity test replays the calls the Python tests make. Record them first
(the file is private test data and is not committed). From the `cloudflare`
folder (it needs Python 3.12):

```bash
cd ../backend
[ -x .venv/bin/python ] || { python3.12 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt; }
RECORD_OUT=../cloudflare/test/fixtures/python-calls.private.json \
  PYTHONPATH=../cloudflare/test .venv/bin/python -m pytest -q -p record_plugin
```

The recorder is `test/record_plugin.py`; the parity test compares every
recorded result with the TypeScript port.

## Import from the Python server

Moves a Docker install's history, settings, places and Zeekr account into a
new Worker. Do it before Cloudflare Access is turned on for that Worker (the
tool can not sign in through Access). Stop the Docker server first and work
on a copy of its `data/` folder. The Cloudflare version has one owner
(whoever signs in through Access); other Docker users stay only as names in
the command history. Phone alerts must be turned on again on each device.

1. From the `cloudflare` folder, create the Worker with
   `node scripts/setup.mjs` (add `--no-backups` if the account does not use
   R2). It stops at the Access step; leave Access off for now.
2. Still in the `cloudflare` folder, make a one-time token in your keys
   folder (readable only by you) and set it, without showing it:

   ```bash
   export WRANGLER_LOG_SANITIZE=true
   KD=~/zzzkr-keys/NAME
   (umask 077 && node -e "
     const fs = require('fs'), d = process.argv[1], t = require('crypto').randomBytes(32).toString('hex');
     const k = JSON.parse(fs.readFileSync(d + '/cloudflare-keys.private.json', 'utf8'));
     fs.writeFileSync(d + '/import-keys.private.json', JSON.stringify({ ...k, IMPORT_TOKEN: t }), { mode: 0o600, flag: 'wx' });
     fs.writeFileSync(d + '/import-header.private', 'Authorization: Bearer ' + t, { mode: 0o600, flag: 'wx' });" "$KD")
   node -e "process.stdout.write(require(process.argv[1]).IMPORT_TOKEN)" "$KD/import-keys.private.json" | npx wrangler secret put IMPORT_TOKEN --name NAME
   ```

3. Go to the repository folder (`cd ..`) and import. You need Python with the
   `cryptography` package (see docs/BACKUP_RESTORE.md). The old key is
   `APP_SECRET_KEY` from the Docker `.env` (export it in this shell), or, if
   that was never set, the key file next to the database:

   ```bash
   python3 -I cloudflare/tools/import_from_python.py \
     --db data/zzzkr.sqlite3 --old-key-env APP_SECRET_KEY \
     --keys ~/zzzkr-keys/NAME/import-keys.private.json --url https://NAME.YOURSUBDOMAIN.workers.dev
   # or, instead of --old-key-env:  --old-key-file data/.secret_key
   ```

   An install from before the ZZZKR rename keeps its database as
   `data/companion.sqlite3`: pass that to `--db` instead (the app only uses
   `companion.sqlite3` when there is no `zzzkr.sqlite3`).

   It re-encrypts every secret from the old key to `DATA_KEY` and uploads
   the tables through `/internal/import`, which only exists while
   `IMPORT_TOKEN` is set.
   It checks the old key against every stored secret before uploading
   anything, so a wrong key stops it with nothing changed. If it stops during
   the upload itself, the Worker holds part of the data and refuses a second
   try: remove the token (step 5), delete the Worker
   (`npx wrangler delete --name NAME`), and start again at step 1.
4. Reload (the header comes from the file, so the token is not on the command
   line):
   `curl -X POST -H @$HOME/zzzkr-keys/NAME/import-header.private https://NAME.YOURSUBDOMAIN.workers.dev/internal/reload`.
   The reload restarts the Worker's storage, which ends that request, so an
   error answer or a dropped connection here is normal; carry on.
5. Back in the `cloudflare` folder: remove the token
   (`npx wrangler secret delete IMPORT_TOKEN --name NAME`), delete
   `import-keys.private.json` and `import-header.private` from the keys
   folder, run `npm run deploy` once, then set up Access
   (`node scripts/setup.mjs --access-team ... --access-aud ...`).

## Restore a backup

`tools/restore_backup.py` reads a daily R2 backup (`--run`, with your
private key) or a downloaded backup file (`--file`), and can load it into a
new, empty Worker with the same `DATA_KEY` (`--upload <url> --worker <name>`:
it sets a one-time `IMPORT_TOKEN`, uploads, reloads and removes the token).
Every `/internal/*` request goes through Cloudflare Access first, on the
custom domain and on `workers.dev`, and the tool sends no Access credentials,
so restore before Access is turned on for the new Worker. Step by step:
[docs/BACKUP_RESTORE.md](../docs/BACKUP_RESTORE.md).

## Free plan use

Measured on the live car: 0 to 3 ms CPU per request and per alarm (limit 10 ms).
About 1,500 alarm runs a day when parked (one a minute for the condition rules),
far under the 100,000 daily requests.

## Release checks and recovery

Run `npm run deploy` from this folder. The script checks types and tests for
the Worker and web app, runs pytest when the backend virtual environment is
installed, and builds the frontend before calling Wrangler. To test locally
without publishing, use the [repository test commands](../README.md#tests).

The scheduled and manual R2 writers share one lock. Each new run has a
unique UTC prefix. Use the complete folder name with the current
[restore tool](../docs/BACKUP_RESTORE.md). Older folders remain readable.

For Auto Sentry evidence, adaptive polling, alerts and garage behaviour,
see the [usage guide](../docs/USAGE.md#auto-sentry-at-home-and-away).
