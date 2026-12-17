# Security

How ZZZKR on Cloudflare protects your car, your accounts and your data, what
it can not protect against, and what to do if something leaks.

## What is worth protecting

- **Your car.** Anyone who can use the app can unlock the car (it asks for
  confirmation), open windows, start or stop charging and see where it is.
- **The Zeekr account** ZZZKR signs in with, and the **app keys**.
- **Your history**: where the car has been parked, charging, activity.

## Who can reach the app

1. **Cloudflare Access** stands in front of the whole address. Only email
   addresses in your Access policy can sign in (by default with a one-time
   code sent to that address; you can add Google, GitHub and others).
   Requests without an Access sign-in never reach ZZZKR.
2. ZZZKR then checks the signed token Access adds to each request itself
   (signature, issuer, audience and expiry, against your team's published keys), so
   a request that somehow skipped Access is still refused. Until
   `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set, every request for data is
   refused (only the web page's static files and the health check answer;
   they contain nothing about you). The setup script only reports success when
   Access is in front of every address the app answers on.
3. Requests that change something must come from the ZZZKR page itself
   (`Sec-Fetch-Site`/`Origin` checks), which blocks cross-site request
   forgery.
4. Everyone who passes Access is the owner of this instance: there are no
   separate roles. Only add people you would hand your car key to.

Unlocking asks for confirmation. Commands are limited per minute, and only one
runs at a time.

## Secrets

| Secret | Where it lives | Protects |
|---|---|---|
| `DATA_KEY` | Cloudflare's secret store, and your keys folder | Encrypts the Zeekr account, password and app keys stored in the database (AES-256-GCM) |
| Backup private key (`r2-backup-private.pem`) | Only your keys folder | The only key that can read the R2 backups |
| `BACKUP_PUBLIC_KEY` | Cloudflare's secret store | Lets the Worker encrypt backups; can not decrypt them |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Cloudflare's secret store | Not secret; tell ZZZKR which Access application to trust |
| Zeekr email and password, app keys | Encrypted in the database | Signing in to the Zeekr cloud |

- Secrets are never logged and never sent back to the browser; the app only
  shows whether they are set.
- The keys folder (`~/zzzkr-keys/<name>/`) is created readable only by you
  (on macOS and Linux; on Windows keep it inside your user profile).
  Keep a copy offline or in a password manager. If you lose it, the app keeps
  working, but the daily R2 backups can not be read, and no backup (R2 or
  downloaded) can be restored into a new Worker, since the restored Zeekr
  account and keys need the same `DATA_KEY`.
- Nothing secret is in the repository. Your `wrangler.jsonc` (Worker name,
  bucket, domain) is not committed.

## Data

- All your data (status history, charging, places, activity) is in one
  Durable Object in your Cloudflare account. Nobody else runs a server for
  ZZZKR.
- Data leaves your account only to: the Zeekr cloud (to read the car and send
  commands), OpenStreetMap (map tiles, fetched by the Worker, so your browser
  does not contact OpenStreetMap), the alert channels you turn on (Web Push
  via your browser's push service, your webhook), and Google Maps if you press
  **Directions**.
- For the update check the server also downloads one public file, the latest
  release notes, from GitHub: at most once a day when someone opens the app, or
  when you press **Check for updates**. The request names ZZZKR and contains nothing
  about you, the car or your version. GitHub sees the address it comes from:
  Cloudflare's, or your own server's with Docker.
  Turn it off in **Settings > About**. The app only shows the notes as text and
  never installs anything.
- No analytics, no tracking, no third-party scripts. The page sends strict
  security headers (Content-Security-Policy, no framing, no referrer).
- Location history can be turned off (**Settings > Data and privacy**), and
  exact locations, telemetry and activity can be deleted after a number of
  days.

## Backups

- Daily backups to R2 are encrypted on the Worker with a fresh AES-256-GCM key
  per part, wrapped with your RSA public key (RSA-OAEP-256). The Worker can
  write them but not read them; only your offline private key can.
- **Download backup** in the app gives a JSON file. The Zeekr password and
  keys in it stay encrypted with `DATA_KEY`; the rest (history, places) is
  readable, so store it like any personal file.

## Your Zeekr account

- Use a **second Zeekr account** the car is shared with. If it ever leaks, you
  remove the share in the Zeekr app and the account can no longer reach the
  car; your own account is unaffected.
- The Zeekr cloud is not a public interface. ZZZKR polls conservatively and
  signs in again at most once every 30 minutes if another client signed it
  out, to avoid looking like abuse; there is still some risk that Zeekr
  limits or blocks accounts used this way.

## If something leaks

| What leaked | Do this |
|---|---|
| Someone unwanted can sign in | Remove them from the Access policy (takes effect at their next sign-in), revoke their current session in Zero Trust, and in the app press **Settings > Alerts > Other devices > Turn off on others** so their phone stops getting alerts |
| The second Zeekr account password | Change it in the Zeekr app, then **Settings > Cloud account > Save account** with the new one. Or remove the car share |
| `DATA_KEY` | Download a backup, remove the Zeekr password and keys (**Settings > Cloud account > Forget account**), change the Zeekr password, and reinstall as a new Worker with a new key, then enter the account again |
| Backup private key | Make a new key pair as below. Old backups in R2 stay readable with the old key, so delete them if that matters |
| Cloudflare account | Secure it first (password, two-factor authentication), then treat all of the above as leaked |

### New backup key pair

From the `cloudflare` folder (replace NAME with your Worker name). The first
block keeps the old private key under a new, unique name (it still reads
backups made before the change), writes the new pair into your keys folder,
and records the new public key. Run it once. Nothing is printed.

```bash
K=~/zzzkr-keys/NAME
OLD="$K/r2-backup-private.before-$(date +%Y%m%d-%H%M%S).pem"
if [ -e "$OLD" ] || [ -e "$K/r2-backup-private.new.pem" ]; then echo "STOP: $OLD or r2-backup-private.new.pem exists; see below"; else
  # 1. make and check the new pair in side files; nothing in use changes yet
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$K/r2-backup-private.new.pem" &&
  chmod 600 "$K/r2-backup-private.new.pem" &&
  K="$K" node -e "
    const fs = require('fs'), c = require('crypto'), f = process.env.K + '/cloudflare-keys.private.json';
    const k = JSON.parse(fs.readFileSync(f));
    k.BACKUP_PUBLIC_KEY = c.createPublicKey(fs.readFileSync(process.env.K + '/r2-backup-private.new.pem')).export({ type: 'spki', format: 'der' }).toString('base64');
    fs.writeFileSync(f + '.new', JSON.stringify(k, null, 2) + '\n', { mode: 0o600 });" &&
  # 2. switch: keep the old private key, put the new pair in place
  mv "$K/r2-backup-private.pem" "$OLD" &&
  mv "$K/r2-backup-private.new.pem" "$K/r2-backup-private.pem" &&
  mv "$K/cloudflare-keys.private.json.new" "$K/cloudflare-keys.private.json" &&
  echo "new key pair saved"
fi
```

If it stops in part 1, nothing in use has changed: delete
`r2-backup-private.new.pem` and `cloudflare-keys.private.json.new` from the
keys folder and run it again.

Then give the Worker the new public key. If this fails, fix the cause and run
only this command again (never the block above):

```bash
K=~/zzzkr-keys/NAME
K="$K" node -e "process.stdout.write(require(process.env.K + '/cloudflare-keys.private.json').BACKUP_PUBLIC_KEY)" |
  WRANGLER_LOG_SANITIZE=true npx wrangler secret put BACKUP_PUBLIC_KEY --name NAME
```

A backup that was being written at that moment starts again with the new
key. Copy the keys folder to your safe place again. To read a backup made
before the change, pass the older file to the restore tool with
`--private-key`.

## Reporting a problem

If you find a security problem in ZZZKR, please report it privately through
GitHub's **Security > Report a vulnerability** on this repository rather than
in a public issue.
