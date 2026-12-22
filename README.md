# ZZZKR

![ZZZKR Home on a laptop and on a phone](docs/screenshots/mockup-home.png)

A web app for the Zeekr 7X that runs on Cloudflare's free plan: live status,
remote controls, charging history and costs, location, vehicle health, alerts
to your phone and automations such as Auto Sentry, all from a browser on your
phone or computer. It needs no computer of your own left running and no
subscription.

It works alongside the official Zeekr app (which keeps the Bluetooth key and
the owner-only features) and adds what that app does not have: history,
costs, alerts, automations and an app the whole household can open.

## Why

The official Zeekr app covers the basics, but it keeps no history of
charging or driving, works out no running costs, sends no custom alerts and
runs no automations. ZZZKR adds those, using the same cloud connection as the
official app, until Zeekr adds them itself. The name is "zzz" (asleep, waiting
for the official features) plus "KR" from Zeekr.

It is also meant to cost nothing and need nothing at home. Other ways to get
these features need a computer or home server running all the time (for
example Home Assistant with a Zeekr integration), or a paid subscription.
ZZZKR runs entirely on a free Cloudflare account: no server to buy, set up or
keep on, nothing to pay, and it keeps working when your own computer is off.

![Energy and charging costs on a laptop, and Controls on a phone](docs/screenshots/mockup-energy-controls.png)

Screenshots use the built-in demo with made-up data. More in
[docs/USAGE.md](docs/USAGE.md).

> **Disclaimer.** Unofficial and not affiliated with, endorsed or supported by
> Zeekr or Geely. It uses the Zeekr cloud the official app uses, which is not a
> public interface and can change without notice. It has been used with one
> Australian right-hand-drive Zeekr 7X Performance on a shared (non-owner)
> account. Other Zeekr models and regions use the same cloud and may partly
> work, but are untested. You need app keys extracted from your own copy of
> the Zeekr Android app; doing so may breach Zeekr's terms in your country.

## What it does

- **Home**: a 3D 7X in your own colour, which you can turn and tap, with
  battery and range, charging, lock, Sentry, openings and tyres in one view.
  Below it: quick actions, cabin temperature, where the car is parked and
  recent activity. Values the car does not report are never guessed.
- **Controls**: central locking, flash, horn, Sentry, air conditioning with
  temperature and run time, heated steering wheel, sunshade, boot and
  frunk release, charge port, start/stop charging, charge limit, charging
  schedule, departure timer and weekly air conditioning prestart. Each door
  and window has its own status reading. Every
  command shows three stages: sent, accepted, and confirmed by the car.
- **Energy**: charging sessions with energy and cost (Australian
  time-of-use tariffs, editable), battery and range history, distance from the
  odometer.
- **Location**: last reported position and saved places (home, work, ...).
- **Health**: tyre pressures and temperatures, fluids, odometer, vehicle
  modes.
- **Activity**: a searchable timeline of everything the car and the app did.
- **Alerts** to your phone (Web Push) or to a webhook (Home Assistant,
  Node-RED): charging complete or paused, scheduled charge not started,
  battery low, car started moving, left unlocked, window open, tyre warning,
  arrived/left a place, daily backup not written, and more. Quiet hours hold
  alerts back at night, and you choose which ones still come through.
- **Automations** that run in the cloud even when your phone is off:
  **Auto Sentry** (Sentry on when parked away from your safe places, off at
  home, and a reminder when the car stops reporting before Sentry is on, for
  example in an underground car park) and **weekly air conditioning
  prestart**.
- **Time zone**: taken from your browser, with daylight saving, and changeable
  in Settings.
- **Backups**: encrypted daily backups to Cloudflare R2 that only your offline
  key can read, plus a download in the app.

The full comparison with the official app is in
[docs/PARITY_MATRIX.md](docs/PARITY_MATRIX.md).

## Interactive 7X view

**Home** shows battery, range, charging, locks, openings, Sentry and tyres
around a 3D 7X you can turn all the way round and view from above. Select a
marker to inspect that part or use an available command. Touching the picture
never sends a command by itself. The
[interactive 7X guide](docs/USAGE.md#interactive-7x-view) explains how to turn
the car and use the markers. **Controls** has the full list of commands.

<details>
<summary>Show a simulated tyre warning and open windows</summary>

<p align="center">
  <img src="docs/screenshots/vehicle-warnings.png" width="390" alt="Simulated 7X with Sentry armed, four open windows and a front left tyre pressure warning">
</p>

The offline demo uses made-up readings to illustrate a front-left tyre
pressure warning and four open windows.

</details>

The **Sentry** badge shows the mode the car last reported. Auto Sentry can be
enabled while the badge reads Off, because it arms the car only when its
parking conditions are met.

A tyre turns red when the car itself reports a pressure or temperature warning.
Check the age shown beside the readings before relying on them.

To match your own car, open **Settings > Vehicle > Exterior colour**, pick a
finish and choose **Save vehicle**. **Automatic** uses the colour Zeekr reports
when the app recognises it, and Forest Green otherwise.

## What it costs

Nothing on Cloudflare's free plans for one car. Measured on a live car it uses
a few milliseconds of compute per minute, far inside the free limits. Cloudflare
may ask for a payment method when you turn on Zero Trust (the sign-in) and R2
(the backups); the free allowances are not charged. Backups are optional if
you prefer not to add one for R2. A domain name of your own is optional; the
free `workers.dev` address works.

## What you need

- A Cloudflare account (free).
- A **second Zeekr account** that your car is shared with (the Zeekr cloud
  allows one session per account, so using your own would keep signing your
  phone out). How: [docs/INSTALL.md](docs/INSTALL.md#1-a-second-zeekr-account).
- The **six app keys** from your own copy of the Zeekr Android app (version
  1.5.5), extracted once with a script: [docs/APP_KEYS.md](docs/APP_KEYS.md).
- A computer with Node.js 22.12+ and git for the install (macOS, Linux or
  Windows). After that, nothing of yours needs to stay on.

## Install

Pick one. All three end in the same place.

**1. Ask an AI coding agent to do it.** Open this repository in an agent that
can run commands on your computer (for example Claude Code, Codex, Cursor or
Gemini CLI) and say:

> Install ZZZKR on my Cloudflare account by following AGENTS.md.

The agent follows [AGENTS.md](AGENTS.md): it checks your tools, runs the setup
script, and stops to ask you whenever you have to act yourself (signing in to
Cloudflare, setting up the sign-in page, entering your Zeekr details). It never
needs your passwords: you type those into the Cloudflare and ZZZKR pages
yourself.

**2. Run the setup script yourself.**

```bash
git clone https://github.com/msaifuddin/ZZZKR.git zzzkr
cd zzzkr/cloudflare
npm install --include=dev
npx wrangler login
node scripts/setup.mjs
```

The script creates everything, then prints the one manual step (Cloudflare
Access) and the command to finish. Details:
[docs/INSTALL.md](docs/INSTALL.md#with-the-setup-script).

**3. Do every step by hand**, with no script:
[docs/INSTALL.md](docs/INSTALL.md#by-hand).

Then open the app, sign in, and enter your Zeekr account and app keys in
**Settings > Cloud account**. Work through
[docs/VALIDATION_CHECKLIST.md](docs/VALIDATION_CHECKLIST.md) next to the car to
see what works on yours.

## Everyday use

| To | Do |
|---|---|
| Install on your phone | Open the address in Chrome on Android > menu > **Install app** |
| Get alerts on your phone | **Settings > Alerts > This device > Turn on** |
| Lock, air conditioning, charging | **Controls**, or the quick actions on Home |
| Check Sentry, openings and tyre warnings | Tap a marker on the car on **Home**, or **Parts** for the list |
| Choose your car’s colour | **Settings > Vehicle > Exterior colour**, then **Save vehicle** |
| See what a command did | The command tracker at the bottom, or **Activity > Command audit** |
| Charging history and costs | **Energy**; set your tariff in **Settings > Tariffs** |
| Turn on Auto Sentry | Save a Home place (**Location > Add**), then **Settings > Automations** |
| See why Sentry armed or waited | **Settings > Automations > Automation history** |
| Get an alert at night too | **Settings > Alerts**, tick **Also in quiet hours** under that alert |
| Get one message after quiet hours | **Settings > Alerts > Quiet hours > Morning summary** (off by default) |
| Download a backup | **Settings > Data and privacy > Download backup** |
| See your version or look for an update | **Settings > About** |
| Let someone else use it | Add their email to the Cloudflare Access policy |

More: [docs/USAGE.md](docs/USAGE.md).

## Update

The app tells you when there is a new version, and **Settings > About** shows
yours, what changed and a **Check for updates** button. It never updates
itself. Update the same way you installed, with the
`zzzkr` folder you installed from:

**1. Ask an AI coding agent.** Open that folder in it and say:

> Update ZZZKR by following AGENTS.md.

**2. Run the update script yourself**:

```bash
cd cloudflare
npm run update
```

**3. By hand, or from a version before 1.0.0**:
[docs/INSTALL.md](docs/INSTALL.md#update).

Your data, keys and settings stay as they are. All versions:
[CHANGELOG.md](CHANGELOG.md).

## Security in short

- Nobody reaches the app without passing **Cloudflare Access** first (email
  code, Google, GitHub, ... as you choose), and the app checks Access's signed
  token itself as well.
- Your Zeekr password and app keys are stored **encrypted** with a key
  (`DATA_KEY`) that lives only in Cloudflare's secret store and in your own
  keys folder.
- The daily R2 backups are encrypted so that only the private key on your
  computer can read them. A backup you download in the app is different: its
  history and places are readable (the Zeekr account and keys inside stay
  encrypted), so keep that file private.
- No analytics, no third-party scripts. Map tiles come from OpenStreetMap
  through the app. At most once a day the server downloads the latest release
  notes from GitHub. That sends nothing about you or the car, but GitHub sees
  the server's address, as with any download. You can turn it off.

Full details, including what to do if something leaks:
[SECURITY.md](SECURITY.md).

## Backup, restore, uninstall

- **Backup and restore**: [docs/BACKUP_RESTORE.md](docs/BACKUP_RESTORE.md).
- **Uninstall**: [docs/INSTALL.md](docs/INSTALL.md#uninstall).
- **Problems**: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Compatibility

| | Status |
|---|---|
| Zeekr 7X, Australia, shared account | Used daily; see the validation checklist for each feature |
| Zeekr 7X, other SEA countries | May work (same cloud gateway), untested |
| Other Zeekr models | May partly work; field meanings and commands assume the 7X |
| EU or China accounts | Untested; different gateways and app versions |
| Owner account | Works, but signs your phone app out each time ZZZKR signs in |
| Android (Chrome) | App install and phone alerts |
| iPhone (Safari) | The web app works; phone alerts need the app added to the Home Screen (untested) |

## Known limitations

- Trips: Zeekr refuses its trip log to shared accounts, so the Trips page is
  hidden there; distance comes from the odometer instead.
- Not offered, because they do not work on the 7X over the cloud or can not
  be confirmed: closing the boot, the panic alarm, camp, car wash and pet
  modes, a part-open (vent) window position, defrost, seat heating and
  ventilation, and powered boot opening (owner accounts only).
- Windows are status only. The known cloud command moves all four together and
  no command for a single window is known, so the app has no window control.
- Central locking covers the whole car. No command opens a door.
- Flash and horn can not be confirmed (the car does not report them).
- In-car features (cameras, sentry clips, lock sounds) need software on the
  car and are not part of this app.
- It is unknown whether status reads wake the car. Auto Sentry checks more
  often after parking or unlocking. See [timing and garage protection](docs/USAGE.md#auto-sentry-at-home-and-away).

## Demo with a simulated car

For trying the app or working on it, on your own computer (macOS or Linux,
with Python 3.12 and Node.js). It does not connect to Zeekr. From the
repository folder:

```bash
(cd backend && python3.12 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt)
(cd frontend && npm install --include=dev)
scripts/dev.sh      # then open http://localhost:5173
```

Press **Open the demo**. Ctrl+C in the terminal stops it.

## How it works

The Cloudflare Worker serves the web app and an API. One Durable Object (with
its own SQLite database) holds your car's data, polls the Zeekr cloud on a
timer, runs alerts and automations, and writes the daily backup to R2. The
Zeekr cloud client is a TypeScript port of
[zeekr_ev_api](https://github.com/Fryyyyy/zeekr_ev_api), checked byte for byte
against it. Technical notes: [cloudflare/README.md](cloudflare/README.md) and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

```
cloudflare/  the Worker, its tests, and the setup, update and restore tools
frontend/    the web app (Svelte 5 + TypeScript PWA)
backend/     Python code for the demo, and reference tests for the Worker
scripts/     app-key extraction, the demo and releasing
docs/        install, usage, backup, troubleshooting, parity matrix, checklist
```

## Tests

Cloudflare deployment runs both JavaScript test suites and type checks before
building. It also runs the Python suite when the backend virtual environment
exists. A failed check stops deployment.

From the repository folder:

```bash
(cd backend && python3.12 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt && .venv/bin/python -m pytest)
(cd frontend && npm install --include=dev && npm test && npm run check)
(cd cloudflare && npm install --include=dev && npm run check && npm test)
```

The Cloudflare tests check request signing against `zeekr_ev_api` byte for
byte, Web Push encryption and local time across daylight saving in several
time zones, and replay the calls the Python tests make to confirm both
give the same results (that part runs once you have recorded those calls; see
[cloudflare/README.md](cloudflare/README.md)).
No test talks to the real Zeekr cloud.

## Credits

- [zeekr_ev_api](https://github.com/Fryyyyy/zeekr_ev_api) (MIT): the Zeekr
  cloud client this project ports.
- [zeekr-dash](https://github.com/billsegall/zeekr-dash) (BSD-2-Clause): remote
  command payloads and Australian 7X findings.
- [zeekr_homeassistant](https://github.com/Fryyyyy/zeekr_homeassistant) (MIT):
  field meanings.
- [wysie/zeekr_key_extractor](https://github.com/wysie/zeekr_key_extractor)
  (MIT): app-key extraction, downloaded at install time, not redistributed.
- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright)
  contributors, shown with [Leaflet](https://leafletjs.com).

Full notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). MyZeekr was
used as a feature reference only.

## Licence

MIT, see [LICENSE](LICENSE).
