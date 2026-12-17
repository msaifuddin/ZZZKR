# Install ZZZKR on Cloudflare

Three ways to install; they end in the same place. Allow about 30 minutes the
first time, most of it for the Zeekr account and the app keys.

- [With an AI coding agent](#with-an-ai-coding-agent)
- [With the setup script](#with-the-setup-script)
- [By hand](#by-hand) (no script, every step visible)

Before any of them, do steps 1 and 2.

## 1. A second Zeekr account

The Zeekr cloud allows one signed-in session per account. If ZZZKR used your
own account, every sign-in would sign your phone app out. So give ZZZKR its
own account that your car is shared with:

1. Create a new Zeekr account in the Zeekr app with a different email address
   (for example a `+zzzkr` alias of your own, if your mail provider supports
   it).
2. On your own account, in the Zeekr app: **Vehicle > Vehicle and Security >
   Share Vehicle > Create Sharing**, and share the car with the new account.
3. Sign in to the new account once and accept the share.

A shared account can do everything ZZZKR offers except Zeekr's owner-only
features (powered boot opening, driver management, PIN to drive) and the trip
log, which Zeekr refuses to shared accounts.

## 2. App keys

The Zeekr cloud only answers requests signed with six keys that are built
into the Zeekr Android app. Extract them from your own copy of the app:
[APP_KEYS.md](APP_KEYS.md). You end up with a small file,
`~/zzzkr-keys/zeekr-app-keys.json`, to paste into ZZZKR at the end.

## What you need on your computer

- **Node.js 22.12 or newer** (https://nodejs.org) and **git**
  (https://git-scm.com). Check with `node --version` and `git --version`.
- **A Cloudflare account** (free): https://dash.cloudflare.com/sign-up
- Get the code:

  ```bash
  git clone https://github.com/msaifuddin/ZZZKR.git zzzkr
  cd zzzkr/cloudflare
  npm install --include=dev
  ```

## With an AI coding agent

Open the `zzzkr` folder in an AI coding agent that can run commands on your
computer (Claude Code, Codex, Cursor, Gemini CLI, ...) and say:

> Install ZZZKR on my Cloudflare account by following AGENTS.md.

The agent follows [../AGENTS.md](../AGENTS.md). It asks you a few questions
(name, domain, backups, who may use the app), runs the setup script, and stops
whenever you need to act: signing in to Cloudflare in your browser, the
Cloudflare Access setup in the dashboard, and entering your Zeekr details in
the app. It is told never to ask for your passwords or to read your keys;
you type those into the web pages yourself.

You can watch every command it runs; the steps are the same as in the next
section.

## With the setup script

From the `cloudflare` folder:

```bash
npx wrangler login          # opens your browser: sign in to Cloudflare and allow access
node scripts/setup.mjs      # optional: --name NAME, --domain car.example.com, --no-backups
```

What the script does (it is safe to run again; it only does what is missing):

1. Checks Node.js and installs the dependencies.
2. Checks you are signed in to Cloudflare.
3. Creates `wrangler.jsonc` (your Worker's settings, not committed) from
   `wrangler.example.jsonc`.
4. Creates the R2 bucket for backups (`NAME-backups`), unless
   `--no-backups`.
5. Creates your private keys in `~/zzzkr-keys/NAME/` (never overwriting
   existing ones):
   `cloudflare-keys.private.json` (the data key and backup public key) and
   `r2-backup-private.pem` (the only key that can read your daily R2 backups). These
   are written before anything is uploaded. **Keep a copy of this folder
   somewhere safe.** (On Windows the script can not restrict who can read
   these files; keep the folder inside your user profile.)
6. Builds the web app and deploys the Worker.
7. Sets the Worker's secrets (`DATA_KEY`, `BACKUP_PUBLIC_KEY`, `PUBLIC_URL`).
   It never replaces an existing `DATA_KEY`.
8. Checks that Cloudflare Access is in front of every address the app answers
   on, and stops with **exit code 20** and the Access steps if it is not set
   up yet. It runs one at a time (a lock file in the keys folder), and stops
   without changing anything if it can not read the Worker's secrets.

Do the [Cloudflare Access](#cloudflare-access) steps, then finish with:

```bash
node scripts/setup.mjs --access-team YOURTEAM.cloudflareaccess.com --access-aud YOUR_AUD_TAG
node scripts/setup.mjs --check     # exit code 0: everything is in place
```

Exit codes: 0 done, 2 `--check` found something to do, 10 not signed in,
20 Access not set up, 30 R2 not enabled (enable it in the dashboard or use
`--no-backups`), 1 other error (the message says what to do).

Then [connect the car](#connect-the-car).

## Cloudflare Access

Access is the sign-in page in front of ZZZKR. Until it is set up, the app
refuses every request for data (only the web page's own files and a health
check answer), so nothing about you or the car is exposed while you do this.

1. If you have never used **Zero Trust**: open it once in the Cloudflare
   dashboard and choose a team name and the **Free** plan. Cloudflare may ask
   for a payment method; the Free plan (up to 50 users) is not charged.
2. **Workers & Pages > your Worker > Settings > Domains & Routes > Enable
   Cloudflare Access**. This protects every address of the Worker (the
   `workers.dev` one and your own domain).
3. **Manage Cloudflare Access** (same place) opens the Access application.
   In its **policy**: Action **Allow**, Include **Emails**, and list the email
   addresses that may use the app. Save.
4. Note two values (they are not secret):
   - **Application Audience (AUD) Tag**: shown on that Access application's
     page.
   - **Team domain**: Zero Trust > Settings, for example
     `myteam.cloudflareaccess.com`.

If your dashboard has no **Enable Cloudflare Access** button there: Zero Trust
> **Access > Applications > Add an application > Self-hosted**, with the
address(es) the setup script printed. This works for your own domain.

Sign-in methods: by default Access emails a one-time code to the address.
You can add Google, GitHub and others under Zero Trust > Settings >
Authentication.

## By hand

The same steps as the script, one by one, from the `cloudflare` folder.
Replace NAME with your Worker name (for example `zzzkr`) and the other
capitalised words with your values.

1. **Sign in**: `npx wrangler login`. If your login has several Cloudflare
   accounts, set `CLOUDFLARE_ACCOUNT_ID` to the one to use for every command
   below.
2. **Settings file**: copy `wrangler.example.jsonc` to `wrangler.jsonc`. Set
   `"name"` to NAME. Set `bucket_name` under `r2_buckets` to `NAME-backups`
   (or remove the whole `r2_buckets` entry for no backups). For your own
   domain, add `"routes": [{ "pattern": "car.example.com", "custom_domain": true }]`
   and set `"workers_dev": false`, so the app answers on one address only.
3. **Backup bucket** (skip without backups):
   `npx wrangler r2 bucket create NAME-backups`. If it fails, enable R2 in the
   dashboard first (**R2 Object Storage**).
4. **Your keys**, in a private folder outside the repository. These commands
   write the keys straight to files without showing them:

   Do this once. If the folder already has these files, stop: new keys would
   not match the ones your Worker and backups use.

   ```bash
   mkdir -p ~/zzzkr-keys/NAME && chmod 700 ~/zzzkr-keys/NAME && cd ~/zzzkr-keys/NAME
   if [ -e r2-backup-private.pem ] || [ -e cloudflare-keys.private.json ]; then
     echo "STOP: keys already exist in this folder"
   else
     openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out r2-backup-private.pem &&
     chmod 600 r2-backup-private.pem &&
     node -e "
       const fs = require('fs'), c = require('crypto');
       const pub = c.createPublicKey(fs.readFileSync('r2-backup-private.pem')).export({ type: 'spki', format: 'der' }).toString('base64');
       fs.writeFileSync('cloudflare-keys.private.json',
         JSON.stringify({ DATA_KEY: c.randomBytes(32).toString('hex'), BACKUP_PUBLIC_KEY: pub }, null, 2) + '\n',
         { mode: 0o600, flag: 'wx' });"
   fi
   cd -
   ```

5. **Deploy** with `npm run deploy`. It checks types and tests before building and uploading. If `backend/.venv` exists it also needs the Python development dependencies. Note the address it prints
   (`https://NAME.YOURSUBDOMAIN.workers.dev`).
6. **Secrets**, piped from the keys file so they are never shown
   (`WRANGLER_LOG_SANITIZE=true` keeps them out of Wrangler's own log files):

   Only for a **new** Worker: if `npx wrangler secret list` already shows
   `DATA_KEY`, do not set it again (the stored data would become unreadable).

   ```bash
   export WRANGLER_LOG_SANITIZE=true
   K=~/zzzkr-keys/NAME/cloudflare-keys.private.json
   node -e "process.stdout.write(require('$K').DATA_KEY)" | npx wrangler secret put DATA_KEY
   node -e "process.stdout.write(require('$K').BACKUP_PUBLIC_KEY)" | npx wrangler secret put BACKUP_PUBLIC_KEY   # skip without backups
   echo "https://YOUR-APP-ADDRESS" | npx wrangler secret put PUBLIC_URL
   ```

7. **Access**: do the [Cloudflare Access](#cloudflare-access) steps, then:

   ```bash
   echo "https://YOURTEAM.cloudflareaccess.com" | npx wrangler secret put ACCESS_TEAM_DOMAIN
   echo "YOUR_AUD_TAG" | npx wrangler secret put ACCESS_AUD
   ```

8. **Check**: open the address in a private browser window. You should get
   the Access sign-in page first, and ZZZKR after signing in. Check every
   address the app answers on (the `workers.dev` one too, unless you turned
   it off in step 2).

## Connect the car

1. Open your app address and sign in through Access.
2. **Settings > Cloud account**: the second Zeekr account's email and
   password, country code (`AU` for Australia), **Save account**.
3. Open `~/zzzkr-keys/zeekr-app-keys.json`, paste its content into **App
   keys**, **Save keys**.
4. **Test connection**. The car appears, and Home fills in within a minute or
   two.
5. On your phone: open the address in Chrome > menu > **Install app**. Then
   **Settings > Alerts > This device > Turn on** to get alerts.
6. Go through [VALIDATION_CHECKLIST.md](VALIDATION_CHECKLIST.md) next to the
   car to see what works on yours.

## Your own domain (optional)

If a domain is in the same Cloudflare account, the app can live on e.g.
`car.example.com`: run setup with `--domain car.example.com` on a new install,
or add the `routes` entry to `wrangler.jsonc` (see step 2 of [By hand](#by-hand))
and run `node scripts/setup.mjs` again. Add the domain to the Access
application too, and point notifications at it:
`echo "https://car.example.com" | npx wrangler secret put PUBLIC_URL`.

## Update

ZZZKR shows a notice when a new version is out. **Settings > About** has your
version, the release notes and **Check for updates**. Nothing installs by
itself.

Your data, keys and settings stay as they are, and database changes are
applied when the new version starts. They are not undone if you go back to an
older version, so you may want a backup first: **Settings > Data and privacy >
Download backup**.

Use the computer and the `zzzkr` folder you installed from. It holds
`cloudflare/wrangler.jsonc`, which says which Worker is yours.

### With an AI agent

Open the `zzzkr` folder in the agent and say:

> Update ZZZKR by following AGENTS.md.

### With the update script

From the `cloudflare` folder:

```bash
npm run update -- --check       # shows which Worker and what is new; installs nothing
npm run update                  # shows the same, then downloads and deploys it
```

It stops without changing anything if you edited ZZZKR's own files, and only
updates a Worker that already exists. Changes npm made to `package-lock.json`
are put aside with `git stash`. It ends by running the setup script, so the
[exit codes](#with-the-setup-script) are the same. If you keep your keys
somewhere else, add `-- --keys-dir PATH`.

Several Workers? Run it in each Worker's own `zzzkr` folder.

### By hand

From the `zzzkr` folder:

```bash
git pull
cd cloudflare
npm install --include=dev
npm run deploy
```

### From a version before 1.0.0

Those versions have no update script and no version notice. Run this once from
the `zzzkr` folder; after that, use any way above:

```bash
git pull
cd cloudflare && npm install --include=dev && node scripts/setup.mjs --update
```

If it says there is no such Worker, you are signed in to another Cloudflare
account; nothing was deployed. If `git pull` says `package-lock.json` would be overwritten, run `git stash`
(it puts your local changes aside) and pull again.

### Downloaded as a ZIP, or the folder is gone

1. Get a fresh copy next to the old folder, if there is one:
   `git clone https://github.com/msaifuddin/ZZZKR.git zzzkr-new`
2. Copy `cloudflare/wrangler.jsonc` from the old folder into
   `zzzkr-new/cloudflare`. If it is gone, make it again as in step 2 of
   [By hand](#by-hand), with the same Worker name, bucket and domain as before.
   The Cloudflare dashboard shows them under **Workers & Pages > your Worker >
   Settings**.
3. `npx wrangler whoami` must show the account that Worker is in. With several
   accounts, set `CLOUDFLARE_ACCOUNT_ID` to the right one.
4. Your keys folder (`~/zzzkr-keys/NAME/`) must still be there. Never make new
   keys for an existing Worker.
5. In `zzzkr-new/cloudflare`: `npm install --include=dev`, then
   `npm run update`. It stops if it can not find your Worker.

### Docker

See [DEPLOYMENT.md](DEPLOYMENT.md#upgrades-and-migrations).

## Uninstall

Download a backup first if you may want the data later (**Settings > Data and
privacy > Download backup**). Then, from the `cloudflare` folder:

1. `npx wrangler delete` removes the Worker. Treat the stored data as gone
   from then on.
2. Backups: in the dashboard, **R2 Object Storage > NAME-backups**, delete
   the objects, then delete the bucket (or
   `npx wrangler r2 bucket delete NAME-backups` once it is empty).
3. Zero Trust > **Access > Applications**: delete the ZZZKR application.
4. On your computer: delete `~/zzzkr-keys/NAME/` only when you are sure you
   will not restore a backup.
5. Optionally remove the car share from the second Zeekr account in the Zeekr
   app.
