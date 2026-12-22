# Troubleshooting

## Updates

- **Which version do I have?** — **Settings > About**. If it shows no
  **Check for updates** button, you are either not an admin or on a version
  before 1.0.0: see [Update](INSTALL.md#update).
- **"No published release was found" or "Could not read the latest
  release"** — GitHub did not answer with usable release notes. Try again later. The car
  side of the app is not affected.
- **"ZZZKR was updated" with a Reload button** — The server has a newer version
  than the page you left open. Press **Reload**.
- **Still the old version after updating** — Close the app completely and open
  it again. If it stays, the update did not finish: run `npm run update` again
  and read its last lines.
- **`npm run update` says `wrangler.jsonc` is missing, or there is no Worker** —
  It is not the folder ZZZKR was installed from, or you are signed in to another
  Cloudflare account. Nothing was deployed. See
  [the folder is gone](INSTALL.md#downloaded-as-a-zip-or-the-folder-is-gone).
- **`npm run update` says you changed files** — You or a tool edited ZZZKR's own
  files. It names them, and how to keep or undo the changes.

## Vehicle view

- **Unexpected colour** — Check **Settings > Vehicle > Exterior colour**.
  Automatic falls back to Forest Green if the report is missing or unrecognised.
- **No angle buttons** — Brook Blue has one image. Every other colour turns.
- **No Crystal White** — It is listed as Pearl White. A car saved or reported as
  Crystal White shows as Pearl White.
- **Sentry off with Auto Sentry enabled** — The shield reflects the latest
  vehicle reading. Check its age and **Settings > Automations > Automation
  history** before changing anything.
- **Missing tyre pressure** — Check **Health** for the last report and
  pressure unit. Missing data does not establish that a tyre is healthy.

## Deployment checks

First, from the `cloudflare` folder:

```bash
node scripts/setup.mjs --check     # what is done, what is missing (changes nothing)
npx wrangler tail NAME             # the Worker's live log (no secrets are logged)
```

## Installing

| Symptom | Cause and fix |
|---|---|
| Setup exits with code 10 | Not signed in to Cloudflare: `npx wrangler login`, then run setup again |
| Setup exits with code 30 | R2 is not enabled on the account. Dashboard > **R2 Object Storage** > enable (Cloudflare may ask for a payment method). Or run setup with `--no-backups` |
| Setup exits with code 20 | Cloudflare Access is not set up yet. Follow the printed steps ([INSTALL.md](INSTALL.md#cloudflare-access)), then run setup with `--access-team` and `--access-aud` |
| "already has a DATA_KEY, but there is no local copy" | The Worker was set up before from another computer or keys folder. Copy that keys folder here, or pass `--keys-dir` to it. Setup will not replace the key, because the stored data would become unreadable |
| "more than one Cloudflare account" | Set `CLOUDFLARE_ACCOUNT_ID` to the account to use (shown by `npx wrangler whoami`) |
| "wrangler.jsonc is for Worker X, not Y" | You asked for a different name than the existing settings file. Use the same name, or move `wrangler.jsonc` aside |
| Every page shows the Access sign-in, then an error | Your email is not in the Access policy, or the Access application does not include this exact address (check `workers.dev` and your own domain separately) |
| The app says Cloudflare Access is not set up | `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is missing or wrong: run setup with both flags again. The AUD tag is on the Access application's page |
| HTTP error 1010 from a tool | Cloudflare blocked a script's default user agent; the bundled tools set their own, so update them with `git pull` |

## Connecting the car

| Symptom | Cause and fix |
|---|---|
| `Invalid access key (0001)` | App keys for the wrong region. Australian accounts need `EM` keys (the extraction script's default) |
| `User check failed` (code `1001`) at sign-in | Since December 2026 Zeekr refuses sign-ins that identify as an Android emulator. [Update ZZZKR](INSTALL.md#update); versions from 9 December 2026 send accepted values. Sessions that were already signed in keep working until Zeekr ends them |
| `9300` during sign-in | Country code and keys do not match (for example keys from an EU app with `AU`) |
| Your phone's Zeekr app keeps signing out | ZZZKR uses the same Zeekr account as your phone. Give ZZZKR its own account that the car is shared with ([INSTALL.md](INSTALL.md#1-a-second-zeekr-account)) |
| "Cloud sign-in failed; polling is paused" | The password changed or the session was revoked. Saving the account again in **Settings > Cloud account** resumes polling |
| `079021`, "logged in elsewhere", in the log | Another client signed in with the same Zeekr account. ZZZKR signs in again at most once every 30 minutes; if it keeps happening, the account is being used elsewhere |
| No Trips page | Zeekr refuses its trip log to shared accounts (`079001`). Expected; distance comes from the odometer. Saving the cloud account again allows one new try |
| `Missing keys` when extracting | The app version is newer than 1.5.5 ([APP_KEYS.md](APP_KEYS.md)) |

## Using it

| Symptom | Cause and fix |
|---|---|
| Values are old | The car only reports while it is awake. ZZZKR reads every 10 minutes when parked; press **Refresh** on Home to ask straight away. A change made in the official app shows at the next read |
| A command says "Not confirmed" | The cloud accepted it, but the car's reported state did not change in time (asleep, poor coverage, or it really did not work). Check the car before sending it again |
| A switch is missing on Controls | The car does not report that item's state, so it is not shown rather than guessed |
| No alerts on the phone | Install the app first (Chrome menu > **Install app**), then **Settings > Alerts > This device > Turn on**, and allow notifications. Alerts are tied to the address: after moving to a new address, turn them on again there |
| An alert did not arrive at night | Quiet hours hold alerts back (they are logged under **Activity > Alerts sent**). Tick **Also in quiet hours** under that alert in **Settings > Alerts** to get it anyway |
| "Alerts have stopped on this device" | The browser's registration for alerts ended, or alerts were turned off for this device. Press **Turn on again** |
| "No backup for 2 days" | The daily backup to R2 was not written. Press **Settings > Data and privacy > Back up to R2 now**. If that fails, check that the `<name>-backups` bucket still exists in the Cloudflare dashboard |
| "Your Cloudflare sign-in has expired" | Press **Sign in again**. How long a sign-in lasts is set in Cloudflare Access |
| GPS jumps at home | Open **Settings > Automations > Automation history**. Check the first parked zone and cable evidence. Confirm the garage is inside the saved Home radius. An uncertain Home reading holds the current mode |
| Command result unknown | **Check result** reads the existing record. Verify the car before sending any new command |
| Morning summary missing | Enable quiet hours and Morning summary. Check delivery channels and the alert log. No message is sent for an empty window |
| Auto Sentry does nothing | It needs a saved place of a safe kind (**Location > Add**), the car parked and locked, a known battery level above your minimum, and no recent manual Sentry change. **Settings > Automations > Last check** says why it waited |
