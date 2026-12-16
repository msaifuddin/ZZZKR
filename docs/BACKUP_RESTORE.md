# Backup and restore

## What is backed up

Everything ZZZKR stores: settings, places, tariffs, schedules, status
history, charging sessions, activity, commands and alert history, and the
Zeekr account and app keys (these stay encrypted with your `DATA_KEY`).

## Automatic daily backups (R2)

If you installed with backups (the default), the Worker writes an encrypted
backup to your R2 bucket (`<name>-backups`) once a day and keeps the newest
30. Each backup is a folder named with the date and time in UTC, for example
`zzzkr-20300101-010203456-0123456789abcdef0123456789abcdef/`. The suffix separates
runs started at the same time. The restore tool also accepts older names such
as `zzzkr-20261129-0753/`. Use the full folder name without the trailing slash
for `--run`. Only completed backups have a `manifest.json`. You can see them in the Cloudflare dashboard under
**R2 Object Storage > <name>-backups**.

They are encrypted with your backup public key. Only
`r2-backup-private.pem` in your keys folder can read them, so keep that folder
safe (see [SECURITY.md](../SECURITY.md)).

## Download a backup yourself

**Settings > Data and privacy > Download backup** saves a JSON file. The Zeekr
password and keys in it stay encrypted with `DATA_KEY`; the rest (history,
places) is readable, so store it like any personal file. Exports in CSV or
JSON for spreadsheets are on the same page.

## Your keys folder

Created by the setup script in `~/zzzkr-keys/<name>/`:

| File | Needed for |
|---|---|
| `cloudflare-keys.private.json` | `DATA_KEY` (reading the stored Zeekr account and keys after a restore), `BACKUP_PUBLIC_KEY`, Access settings |
| `r2-backup-private.pem` | Reading the daily R2 backups |

Copy this folder to a password manager or an offline drive. Without it the
app keeps working, but you can not restore.

## Restore

The commands below are for a Unix shell: macOS, Linux, or Windows with WSL
(as for the app keys).

A backup is restored into a **new, empty Worker** (called `zzzkr2` below;
your old one is `zzzkr`) that uses the **same `DATA_KEY`**, before Cloudflare
Access is turned on for it (the restore tool can not sign in through Access).
Run everything from the `cloudflare` folder.

You need Python 3.10+ with the `cryptography` package for R2 backups:

```bash
python3 -m venv ~/.zzzkr-venv && ~/.zzzkr-venv/bin/pip install cryptography
```

(Use `~/.zzzkr-venv/bin/python` in place of `python3` below.)

**1. Get the backup into a file and check it.** Keep the file outside the
repository folder: it holds your history in readable form.

```bash
# a daily backup from R2 (find the folder name in the R2 dashboard)
python3 -I tools/restore_backup.py --run zzzkr-20261129-0753 --bucket zzzkr-backups \
    --private-key ~/zzzkr-keys/zzzkr/r2-backup-private.pem --out ~/zzzkr-keys/restore.json
```

(If you made a new backup key pair since that backup, use the older
`r2-backup-private.before-DATE.pem` from the keys folder instead; see
[SECURITY.md](../SECURITY.md#new-backup-key-pair).)

Or check a file you downloaded in the app (**Settings > Data and privacy >
Download backup**) the same way:

```bash
python3 -I tools/restore_backup.py --file ~/Downloads/zzzkr-backup-202611290753.json --out ~/zzzkr-keys/restore.json
```

Either way you end up with a checked `~/zzzkr-keys/restore.json`. If this
step fails, stop: nothing has changed.

**2. Create the new Worker** with a copy of your keys folder (same
`DATA_KEY`; the restored Zeekr account and app keys can only be read with
it). Run this block once. It does nothing if `~/zzzkr-keys/zzzkr2` or a
saved `wrangler.zzzkr.jsonc` already exists:

```bash
if [ -e ~/zzzkr-keys/zzzkr2 ] || [ -e wrangler.zzzkr.jsonc ]; then
  echo "STOP: already done once (see below)"
else
  { [ ! -e wrangler.jsonc ] || mv wrangler.jsonc wrangler.zzzkr.jsonc; } &&
  cp -R ~/zzzkr-keys/zzzkr ~/zzzkr-keys/zzzkr2 &&
  node scripts/setup.mjs --name zzzkr2      # add --no-backups if this account does not use R2
fi
```

If setup stopped with an error, fix what it says and run
`node scripts/setup.mjs --name zzzkr2` again (with `--no-backups` too if you
used it): it continues with the copied keys. Do not run the block again.

Setup deploys `zzzkr2` and stops at the Access step (exit code 20). Do not
set up Access yet. Note the `workers.dev` address it printed. Your old
Worker's settings file is kept as `wrangler.zzzkr.jsonc`.

**3. Pause the old Worker** (skip if it is already deleted), so two apps never
act on the car at once. A one-time token on a Worker pauses it completely: no
reading the car, commands, automations, alerts or backups, and it does not
contact the Zeekr cloud at all:

```bash
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" | \
  WRANGLER_LOG_SANITIZE=true npx wrangler secret put IMPORT_TOKEN --name zzzkr
```

This pause needs a Worker deployed from this version of the code or later
(older ones ignore the token). For an older Worker, use **Settings > Cloud
account > Forget account** in the old app instead; it then stops reading the
car and sending commands (it may still send alerts based on its last
readings until you delete it in step 7).

**4. Load the backup** into the new Worker.

On the Workers **Free** plan, Cloudflare allows 100,000 database row writes a
day (the counter resets daily). A restore writes about two rows per history
row, so a backup with more than about 45,000 telemetry rows (roughly eight
months of history; step 1 prints the counts) does not fit in one day. For the
restore, switch to the Workers Paid plan (you can switch back afterwards), or
restore an older, smaller backup. Otherwise the upload stops part-way and you
have to start again.

Then load it:

```bash
python3 -I tools/restore_backup.py --file ~/zzzkr-keys/restore.json \
    --upload https://zzzkr2.YOURSUBDOMAIN.workers.dev --worker zzzkr2 &&
  npm run deploy      # only after a successful load: restarts zzzkr2 so it uses the restored data
```

The tool checks the new Worker is empty and that its `DATA_KEY` can read the
backup's encrypted values (it stops, changing nothing, if not), uploads every table, checks the row
counts, and removes its one-time token. Rows for a car added while the backup
was being written are left out, with a note. If it stops half-way, the new
Worker stays paused (the tool keeps its token): delete it
(`npx wrangler delete --name zzzkr2`), run `node scripts/setup.mjs` again
(it recreates `zzzkr2` from the same settings file and copied keys), and
repeat this step. If everything was uploaded but the Worker could not be
read back (a network problem), it says so and stays paused: run the same
command again with `--verify-only` once it is reachable. Do not run two
restores at once.

**5. Turn on Access** for the new address (see
[INSTALL.md](INSTALL.md#cloudflare-access)) and finish setup:

```bash
node scripts/setup.mjs --access-team YOURTEAM.cloudflareaccess.com --access-aud YOUR_AUD_TAG
```

**6. Check it**: open the new address and sign in. Your history and settings
are back. The car may need **Settings > Cloud account > Test connection**
once. Phone alerts belong to the old address: on each phone, open the new
address, install it again and turn alerts on (**Settings > Alerts**). If you
are moving your own domain to the new Worker (step 7), wait and do this on
that domain afterwards instead, so phones do not get every alert twice. Delete
`~/zzzkr-keys/restore.json`.

**7. Remove the old Worker** when you are happy (it stays paused until then).

If the old Worker uses your own domain and you want to keep it: before
deleting anything, make sure that domain is in the Cloudflare account the new
Worker is in (after moving accounts, add the domain to the new account
first). Then:

```bash
npx wrangler delete --name zzzkr
```

To keep your own domain, continue in this order: the old Worker is now
deleted (it held the domain), so run `node scripts/setup.mjs --domain car.example.com`
(adds the domain to `wrangler.jsonc` and deploys, which attaches it), make
sure the domain is in the Access application, and update the link used in
notifications:
`echo "https://car.example.com" | npx wrangler secret put PUBLIC_URL --name zzzkr2`.
Then, on each phone that uses that domain, open the app there once and go to
**Settings > Alerts** and press **Turn on**.

If you change your mind before deleting the old Worker: first remove the new
one (`npx wrangler delete --name zzzkr2`), put the old settings file back
(`mv wrangler.zzzkr.jsonc wrangler.jsonc`, so updates go to the old Worker
again), then un-pause the old one with
`npx wrangler secret delete IMPORT_TOKEN --name zzzkr` (or, if you used
**Forget account**, enter the Zeekr account and the app keys again in the
old app's **Settings > Cloud account**).

**Moving to another Cloudflare account**: do step 1 signed in to the old
account, then `npx wrangler login` to the new one and do steps 2, 4, 5 and 6
there. Steps 3 and 7 (and a rollback) act on the old Worker, so do them in
the old account's dashboard (**Workers & Pages > zzzkr > Settings >
Variables and Secrets** to add `IMPORT_TOKEN`; **Settings > Delete** to
remove the Worker). A rollback across accounts is: delete `zzzkr2` in the
new account first, then remove `IMPORT_TOKEN` from `zzzkr` in the old
account's dashboard (or, if you used **Forget account**, enter the Zeekr
account and app keys again in the old app), then
`mv wrangler.zzzkr.jsonc wrangler.jsonc` and
`npx wrangler login` to the old account again, so updates go to the old
Worker. If one Wrangler login can reach both accounts, put
`CLOUDFLARE_ACCOUNT_ID=THAT_ACCOUNT_ID` (ids from `npx wrangler whoami`) in
front of each command so it acts on the right account.

## Moving from the Docker version

The Python server's data can be moved into a new Worker with
`tools/import_from_python.py`; see [cloudflare/README.md](../cloudflare/README.md#import-from-the-python-server).
