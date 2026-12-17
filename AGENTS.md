# Instructions for AI agents: install ZZZKR on Cloudflare

You are helping a person install (or update, restore or remove) ZZZKR, a web
app for their Zeekr car, on their own Cloudflare account. Follow these steps in
order. The person may not be technical: explain each step in one or two plain
sentences before you run it.

## Rules

1. **Never ask for, type, store or print passwords or secret values.** The
   person types their Cloudflare login, Zeekr password and app keys into the
   Cloudflare and ZZZKR web pages themselves. Do not read or display
   `cloudflare-keys.private.json`, `r2-backup-private.pem`,
   `zeekr-app-keys.json`, `.dev.vars` or any `*.private.*` file. Do not paste
   their contents anywhere.
2. **Never replace an existing `DATA_KEY`** on a deployed Worker. The setup
   script refuses to; do not work around it. Replacing it makes the stored
   Zeekr account and keys unreadable.
3. **Ask before anything that deletes or overwrites**: deleting a Worker,
   bucket, Access application, keys folder or `wrangler.jsonc`.
4. **Stop and hand over** whenever a step needs the person (a browser login,
   a dashboard click, a choice). Tell them exactly what to click, then wait.
5. Do not commit `cloudflare/wrangler.jsonc` or anything in the keys folder.
   Do not change the code unless the person asks.
6. Run commands from the repository's `cloudflare/` folder unless a step
   says otherwise.

## 0. Ask first

Ask the person, and use the answers below:

- **Worker name** (default `zzzkr`; lowercase letters, digits, dashes). It
  becomes part of the address: `https://<name>.<their-subdomain>.workers.dev`.
- **Own domain?** Only if they already have a domain in this Cloudflare
  account and want e.g. `car.example.com`. Otherwise use the free
  `workers.dev` address.
- **Backups to R2?** Recommended. Cloudflare may ask them to add a payment
  method to enable R2 (the free allowance is not charged). If they do not
  want that, use `--no-backups`; they can still download backups in the app.
- **Who may use the app**: the email address(es) for the Access policy.

## 1. Tools

Check: `node --version` (22.12 or newer), `npm --version`, `git --version`.
If one is missing, tell the person how to install it (Node.js from
https://nodejs.org, git from https://git-scm.com) and wait. Do not install
system software without asking.

## 2. Dependencies

```bash
cd cloudflare
npm install --include=dev
```

## 3. Cloudflare login

```bash
npx wrangler whoami
```

If it says they are not logged in, run `npx wrangler login`. It opens a
browser window: tell the person to sign in to Cloudflare there and allow
access, then continue. If `whoami` lists more than one account, ask which
one, and set the environment variable `CLOUDFLARE_ACCOUNT_ID` to that account id for the next commands.

## 4. Run the setup script

```bash
node scripts/setup.mjs                      # add --name NAME, --domain HOST or --no-backups as chosen in step 0
```

It is safe to run again at any time. React to its exit code:

| Exit code | Meaning | What to do |
|---|---|---|
| 0 | Done | Go to step 6 |
| 10 | Not logged in | Step 3, then run setup again |
| 30 | R2 not enabled | Ask the person to open the Cloudflare dashboard > **R2 Object Storage** and enable it (it may ask for a payment method). Or, if they prefer, rerun with `--no-backups`. Then run setup again |
| 20 | Cloudflare Access not set up yet | Step 5 |
| 1 | Other error | Read the message; it says what to do. Nothing half-done is left. Check docs/TROUBLESHOOTING.md |

The script prints where it saved the person's private keys (by default
`~/zzzkr-keys/<name>/`). Tell them to keep a copy of that folder somewhere
safe (a password manager or an offline drive): without it, the daily R2
backups can not be read, and no backup can be restored into a new Worker (the
saved Zeekr account and keys need the same data key). Backups they download in
the app are readable JSON (history and places), so they should keep those
files private too.

## 5. Cloudflare Access (the person does this in the dashboard)

Until Access is set up, the app refuses every request for data (only the web
page's own files and a health check answer), so nothing about the person or
the car is exposed in the meantime. Walk the person through it (the script also prints these
steps with their exact address):

1. If they have never used **Zero Trust**: open it once in the Cloudflare
   dashboard, pick a team name and the **Free** plan (it may ask for a payment
   method; the Free plan is not charged).
2. **Workers & Pages > their Worker > Settings > Domains & Routes > Enable
   Cloudflare Access**. This protects every address of the Worker. (If that
   button is missing: Zero Trust > Access > Applications > Add an application
   > Self-hosted, with exactly the address(es) the script printed.)
3. **Manage Cloudflare Access** (same place): in its policy, Action **Allow**,
   Include **Emails** = the address(es) from step 0. Save. The setup script
   checks every address the app answers on.
4. Ask them for two values (these are not secret): the application's
   **Application Audience (AUD) Tag**, and their **team domain**
   (Zero Trust > Settings; looks like `myteam.cloudflareaccess.com`).

Then run:

```bash
node scripts/setup.mjs --access-team YOURTEAM.cloudflareaccess.com --access-aud YOUR_AUD_TAG
```

Then confirm everything is in place:

```bash
node scripts/setup.mjs --check
```

Exit code 0 means done; 2 means something is still listed as TODO.

## 6. Zeekr app keys

The app needs six keys from the person's own copy of the Zeekr Android app,
version 1.5.5 (newer versions hide some of them). Explain this and follow
[docs/APP_KEYS.md](docs/APP_KEYS.md) to get the app files into a folder. Then
(macOS, Linux, or Windows with WSL), from the repository root:

```bash
scripts/extract-keys.sh ~/Desktop/zeekr-apks      # the folder with the apk files
```

It writes `~/zzzkr-keys/zeekr-app-keys.json` (readable only by them). Do not
open or print it. Tell the person to open that file themselves for the next
step.

## 7. Connect the car (the person does this in the app)

Tell the person to:

1. Open the app address and sign in through Cloudflare Access.
2. **Settings > Cloud account**: enter the second Zeekr account's email and
   password (the car must be shared with it, see
   [docs/INSTALL.md](docs/INSTALL.md#1-a-second-zeekr-account)), country `AU`
   (or theirs), and press **Save account**.
3. Paste the content of `zeekr-app-keys.json` into **App keys** and press
   **Save keys**.
4. Press **Test connection**. The car should appear, and Home fills in within
   a minute or two.
5. On their phone: open the address in Chrome > menu > **Install app**, then
   **Settings > Alerts > This device > Turn on** for alerts.

## Update

Use the folder ZZZKR was installed from: `cloudflare/wrangler.jsonc` in it names
the person's Worker. If that file is missing, stop and follow "Downloaded as a
ZIP, or the folder is gone" in [docs/INSTALL.md](docs/INSTALL.md#update). If
there is an `.env` in the repository root and no `wrangler.jsonc`, this is the
Docker version: follow
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#upgrades-and-migrations) instead.

1. See what is new (this installs nothing):

   ```bash
   cd cloudflare
   npm run update -- --check
   ```

   `Missing script: "update"` means a version before 1.0.0. Read the newest
   notes at https://github.com/msaifuddin/ZZZKR/blob/main/CHANGELOG.md, do
   step 2, and then, instead of step 3, follow "From a version before 1.0.0" in
   [docs/INSTALL.md](docs/INSTALL.md#from-a-version-before-100).
2. Tell the person which Worker it names, their version, the new one and the main changes in plain
   words, and point out an update marked IMPORTANT. Suggest **Settings > Data
   and privacy > Download backup** in the app, because database changes are not
   undone by going back to an older version. Wait for their go-ahead.
3. Update:

   ```bash
   npm run update
   ```

   It downloads the new version and runs the setup script, so the exit codes in
   "Run the setup script" above apply. If it downloads a newer version than
   you told them about, say so. If it stops because files were changed, show the person
   which ones and ask; do not discard their changes yourself.
4. Ask them to reopen the app and check the version in **Settings > About**.

Data, keys and settings stay in place; database changes are applied when the
new version starts.

## Restore a backup or move to a new account

Follow [docs/BACKUP_RESTORE.md](docs/BACKUP_RESTORE.md). It needs the keys
folder from the original install (copy it; never edit or regenerate it). Ask
before uploading into any deployment, and never run two restores at once.

## Uninstall

Ask for confirmation first, and remind the person to download a backup if
they may want the data later. Then follow
[docs/INSTALL.md](docs/INSTALL.md#uninstall).

## If something goes wrong

- `node scripts/setup.mjs --check` lists what is done and what is missing.
- `npx wrangler tail NAME` shows the Worker's live log (no secrets are
  logged).
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) covers the common cases.
