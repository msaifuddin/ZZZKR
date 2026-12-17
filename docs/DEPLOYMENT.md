# Deployment

This page covers the Python server in Docker. ZZZKR can also run on
Cloudflare's free plan (Worker + Durable Object, sign-in through Cloudflare
Access, nightly encrypted backups to R2): see [cloudflare/README.md](../cloudflare/README.md).

## Requirements

- Any always-on Linux box with Docker and Docker Compose (a Raspberry Pi 4, a
  NAS, a small VM). One CPU core and 512 MB RAM is plenty.
- For use from your phone: HTTPS. Browsers only allow installing the PWA,
  push notifications and service workers on HTTPS (or `localhost`).

## Start

```bash
git clone <this repo> zzzkr && cd zzzkr
cp .env.example .env && chmod 600 .env    # .env will hold your secret key: readable only by you
# edit .env: APP_MODE, APP_SECRET_KEY, PUBLIC_URL, COOKIE_SECURE, PUID/PGID (id -u / id -g)
mkdir -p data && chmod 700 data     # the database holds locations: readable only by you
docker compose up -d --build
docker compose ps            # wait for "healthy"
```

The app listens on `127.0.0.1:8080` only. Pick one of the HTTPS options below
to reach it from other devices.

## HTTPS options

### A. Tailscale (no open ports)

Install Tailscale on the server and your phone. Then on the server:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8080
```

Use the `https://<machine>.<tailnet>.ts.net` address as `PUBLIC_URL`, set
`COOKIE_SECURE=true` and `TRUSTED_PROXIES=*` (Docker hands the app connections
from its own bridge address, not 127.0.0.1; `*` is safe because the port is
bound to localhost). Then apply the changed settings with
`docker compose up -d`. Only devices on your
tailnet can reach it. This is the simplest secure setup.

### B. Caddy with a public domain

Point a DNS name at the server, open ports 80 and 443, then:

```bash
# .env
ZZZKR_DOMAIN=zzzkr.example.com
PUBLIC_URL=https://zzzkr.example.com
COOKIE_SECURE=true
TRUSTED_PROXIES=*
docker compose --profile https up -d
```

Caddy gets and renews the certificate. `TRUSTED_PROXIES=*` is safe here because
the app port is bound to localhost and only Caddy can reach it inside Docker.
A public address exposes the sign-in page to the internet; keep passwords long,
turn on two-step sign-in (**Settings → My account**) for every account, and
consider restricting access at the network level.

If the only admin loses both their phone and recovery codes:

```bash
docker compose exec zzzkr python -m app.manage reset-2fa you@example.com
```

That turns two-step off for that account and signs it out; sign in with the
password and set it up again.

### C. Your own reverse proxy

Forward to `127.0.0.1:8080`, pass `X-Forwarded-For` and `X-Forwarded-Proto`,
and set `TRUSTED_PROXIES` to the proxy's address.

## Install on Android

Open the HTTPS address in Chrome, sign in, then menu > **Install app**. Turn on
notifications in Settings > Alerts > This device.

## Data, backups and restore

Everything lives in `./data`:

| File | Content |
|---|---|
| `zzzkr.sqlite3` | Live history, settings, users, encrypted secrets |
| `demo.sqlite3` | Demo data only |
| `.secret_key` | Only if `APP_SECRET_KEY` is not set |
| `tile_cache/` | Cached map tiles (safe to delete) |

Caddy keeps its certificates in `./caddy`, outside the app's data.

### Backup

```bash
scripts/backup.sh            # backups/zzzkr-backup-<time>.tar.gz, keeps the newest 14
```

The archive holds a consistent copy of the database (taken while the app runs)
and `.env`, because `APP_SECRET_KEY` is needed to read the saved Zeekr account
and app keys. Treat it like a password: mode 600, copy it off the server with
`scp`, not through a chat or a public cloud folder. Daily at 03:30:

```bash
crontab -e
30 3 * * * cd /path/to/zzzkr && mkdir -p backups && scripts/backup.sh >> backups/backup.log 2>&1
```

Settings > Data and privacy > **Download backup** gives the database alone
(no key).

### Restore, or move to a new server

```bash
# on the new server, in a fresh copy of the project
scripts/restore-backup.sh zzzkr-backup-<time>.tar.gz
nano .env                    # ZZZKR_DOMAIN and PUBLIC_URL for this server
                             # (COOKIE_SECURE=true and TRUSTED_PROXIES=* stay as set)
docker compose --profile https up -d --build
```

Every check runs before anything changes. The script stops if the app is up,
if `.env` has a different `APP_SECRET_KEY` from the backup, or, when not run as
root, if `.env` sets a `PUID` different from the user restoring (run it with
`sudo` then). A non-root restore sets `PGID` in `.env` to the restoring user's
group; a root restore keeps the `PGID` in `.env`, or uses the `PUID` when none
is set.
It will not overwrite an existing database without `--force`, and even then it
moves the old files to `data/replaced-<time>-XXXX/`.

`scripts/backup.sh` checks that the running app is in live mode and uses the
same key as `.env` before it writes an archive, so a backup can always be
restored with its own `zzzkr.env`. Sign in with
the same account as before: users, two-step sign-in, the car link, history,
places, tariffs and automations all come back. Re-install the phone app from the
new address and turn notifications on again; push subscriptions belong to the
old address.

## Upgrades and migrations

The app shows a notice when a new version is out. **Settings > About** has
your version, the release notes and **Check for updates**. Nothing installs by
itself.

**Only if your install is from before the ZZZKR rename**, do this first: run `docker compose down`
before `git pull` (the service used to be called `companion`; with Caddy:
`docker compose --profile https down`), and rename
`COMPANION_DOMAIN` to `ZZZKR_DOMAIN` in `.env`. Start it again with
`docker compose up -d --build`, or with Caddy
`docker compose --profile https up -d --build`. The existing
`data/companion.sqlite3` keeps being used. Webhook receivers now get the
shared secret in `X-ZZZKR-Secret`.

Take a backup first: database migrations run automatically on start and only
move forward. Then, in the `zzzkr` folder on the server:

```bash
git pull
docker compose up -d --build
```

With the included Caddy, the second command is
`docker compose --profile https up -d --build`.

`docker compose logs -f zzzkr` shows it starting. Then reopen the app:
**Settings > About** shows the new version.

## Running without Docker (development)

Each block starts at the repository root; run the two servers in separate
terminals.

```bash
# terminal 1: backend (Python 3.12)
cd backend
python3.12 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
APP_MODE=demo DATA_DIR=../data .venv/bin/python -m app.main     # http://127.0.0.1:8080
```

```bash
# terminal 2: frontend dev server with hot reload (proxies /api to :8080)
cd frontend && npm install --include=dev && npm run dev                        # http://localhost:5173
```

```bash
# tests, from the repository root
(cd backend && .venv/bin/python -m pytest)
(cd frontend && npm test && npm run check)
```

To serve the built web app from the Python server itself (as Docker does),
build it once first: `(cd frontend && npm install --include=dev && npm run build)`.

## Polling and the car

Defaults: every 10 minutes parked or charging, 2 minutes with climate on or
just after parking, 1 minute while driving; charge limit and schedules every 6
hours; trip log hourly and shortly after each drive. Change them in Settings > Vehicle > Polling. It is
not known whether status reads wake the car; the defaults are deliberately
conservative. Failed status polls back off up to 30 minutes (charging,
modes and the other optional reads up to 6 hours), and a sign-in failure
pauses polling for 30 minutes so a changed password does not lock the account.
