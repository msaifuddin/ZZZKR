# MyZeekr parity matrix

This compares the features MyZeekr documents publicly with what this project
does, and says how sure we are that each one works on an **Australian Zeekr 7X
Performance** (right-hand drive). Other models and regions are out of scope.

## Sources

MyZeekr pages read on 28/11/2026 (product reference only; no code was copied):

- Home and FAQ: https://api.appventureai.com/
- Self-host: https://api.appventureai.com/self-host/
- Guide pages: `/guide/automations/`, `/guide/charging-page/`, `/guide/security-page/`,
  `/guide/cannot-do/`, `/guide/second-account/`
- Car-screen apps: `/apk/`, `/halo/`

Not read (listed on the guide index only): home, controls, climate, location,
charge stats, battery health, trips, mileage export, schedules, service, live
camera, DVR, sentry clips, companion apps, Stargate, lock sounds, cam app,
blindspot, curtain, sounds, EQ, notifications, widgets, watch, CarPlay, Siri.
Rows that rely on those pages say so.

Community code examined (licence checked, latest commits reviewed on 28/11/2026):

| Project | Licence | Latest commit | Used for |
|---|---|---|---|
| [billsegall/zeekr-dash](https://github.com/billsegall/zeekr-dash) | BSD-2-Clause | 28/11/2026 | Command payloads, AU 7X test notes, known-broken list |
| [Fryyyyy/zeekr_ev_api](https://github.com/Fryyyyy/zeekr_ev_api) | MIT | 06/10/2026 (v0.1.15) | Cloud client, used as a dependency |
| [Fryyyyy/zeekr_homeassistant](https://github.com/Fryyyyy/zeekr_homeassistant) | MIT | 27/11/2026 | Field meanings, seat/vent payloads, charger state codes |
| [solderer-de/ioBroker.zeekr](https://github.com/solderer-de/ioBroker.zeekr) | MIT | 27/11/2026 | Reference only (charging history ideas); no code reused |
| [mescon/zeekr-7x-home-assistant](https://github.com/mescon/zeekr-7x-home-assistant) | MIT | 24/08/2026 | Key-extraction notes. Tested on the **EU** gateway (Sweden); not assumed to apply in AU |
| [kitnipanz/7xdash-companion](https://github.com/kitnipanz/7xdash-companion) | GPL-3.0 | 14/11/2026 | Reference for in-car features only; no code reused (GPL would apply) |
| [Dantenothing/openavm-recorder](https://github.com/Dantenothing/openavm-recorder) | No licence (all rights reserved) | 14/10/2026 | Not used. Inspection only, no reuse permitted |

## AU region

`zeekr_ev_api` defaults to the **SEA** gateway (`sea-snc-tsp-api-gw.zeekrlife.com`)
with country code `AU`. zeekr-dash runs against this path from Australia with a
7X and a shared secondary account. MyZeekr also says it uses the "SEA cloud" for
AU, NZ and South-East Asia. EU hosts are not used by this project.

Gaps: AU-specific behaviour has **not** been tested by this project against a
real car. Everything marked "reported" below comes from zeekr-dash's notes and
must be confirmed with [VALIDATION_CHECKLIST.md](VALIDATION_CHECKLIST.md).
The app records each confirmed command per car, so the status becomes
"confirmed on this car" once it has worked once.

## Status key

| Status | Meaning |
|---|---|
| **Built, tested** | Implemented here and covered by automated tests. It does not depend on cloud behaviour. |
| **Built, confirmed on car** | Exercised on this owner's AU 7X and the car reported the expected result. First on-car test run 29/11/2026. |
| **Built, AU unverified** | Implemented against a cloud call that zeekr-dash reports working on an AU 7X. Not yet confirmed by this project on a real car. |
| **Built, experimental** | Implemented from another integration's payload; not reported on an AU 7X. Hidden by default. |
| **Permission-limited** | Exists but Zeekr only allows it for the owner account. Not offered in ZZZKR. |
| **In-car only** | Needs software on the head unit. Interface only; nothing claimed. |
| **Not available** | No working cloud method is known, or it is not feasible. Not offered in ZZZKR; listed here only. |
| **Not built** | Feasible but not implemented in this version. |

## Vehicle status and telemetry

| Feature | MyZeekr | This project | Status | Cloud source / notes |
|---|---|---|---|---|
| Vehicle image | Not assessed | Per-vehicle colour on Home: five current AU finishes in 3D, all the way round and from above, plus Brook Blue (earlier AU colour, one photo) | Built | Made from five AU photos; right side mirrored, roof approximated. The viewer shows Sentry, tyre alerts and opening status |
| Battery % and range | Yes | Home hero, Energy ring, trends | Built, AU unverified | `electricVehicleStatus.chargeLevel`, `distanceToEmptyOnBatteryOnly` |
| Range at 100% / 20% | Not stated | Not shown | Not shown | `distanceToEmptyOnBattery100Soc` / `20Soc` gave 95 km at 100% vs 233 km current on the AU 7X; the official app never displays them |
| Charging power, voltage, current, time until charged | Yes (`%s h %s min`) | Power on Home and Energy while charging; voltage and current on Energy; time until charged on Home ("18 h 31 min until charged") | Verified on AU 7X | Power, voltage and current from the `qrvs` charging endpoint; time until charged from the vehicle status; `timeToFullyCharged`: 2046/2047 and >1440 min mean "calculating", as in the official app |
| Plug and charge state | Yes | Everywhere | Verified on AU 7X | `statusOfChargerConnection` (1/2/3 connected, 0 not) is authoritative: while a scheduled charge waits the car sends `isPluggedIn=false`, connection 2, `chargerState` 6. `chargerState` 1/2/15 charging, 25/26 stopped |
| Charge limit | Yes | Energy, Controls | Built, AU unverified | `getLatestSoc` (value x10) |
| Doors, boot, frunk, charge port | Yes (3D twin) | Interactive Australian 7X photos and per-door list on Home | Built; charge port, boot and frunk open seen on the car | Doors, boot and frunk: `drivingSafetyStatus.*OpenStatus`. Charge port: `electricVehicleStatus.chargeLidDcAcStatus` (1 open), as the official app reads it; `chargeLidAcStatus` is ignored |
| Lock state (central and per door) | Yes | Home, Controls | Built, AU unverified | `centralLockingStatus`, `doorLockStatus*` |
| Windows and sunshade with position | Yes | Top view, Controls | Built; windows and sunshade confirmed on the car | `winStatus*`, `winPos*`, `curtainPos` |
| Interior temperature | Yes | Home, Controls | Built, AU unverified | `climateStatus.interiorTemp` |
| Exterior temperature | Yes (falls back to Open-Meteo) | Shown when the car reports it | Built, AU unverified | `climateStatus.exteriorTemp` if present. No weather-service fallback: an estimate is not a car reading |
| Seat occupancy | Yes | - | Not built | Field name not identified in the community code |
| Tyre pressures and temperatures, warnings | Yes | Health page (kPa or psi, remembered per device), top view, pressure history (temperature: current reading only) | Built, AU unverified | `tyreStatus*`, `tyreTemp*`, `tyrePreWarning*` |
| Recommended cold tyre pressure | Yes | - | Not built | Placard value, not a cloud field |
| Odometer | Yes | Health | Built, AU unverified | `maintenanceStatus.odometer`. The car's own service countdown (`distanceToService`, `daysToService`) is not shown: the official app never displays it (its service info comes from Zeekr's service system) |
| Brake fluid, coolant | Brake/fluid warnings | Health (OK / Low / Very low) | Verified on AU 7X (both OK, no car warnings) | `brakeFluidLevelStatus`; coolant is `runningStatus.engineCoolantLevelStatus` on the AU 7X. Codes 3 normal, 2 low, 1 very low |
| Washer fluid | Not stated | Not shown | Not shown | `washerFluidLevelStatus` is 1 with no warning in the car, so it is not on the 3/2/1 scale; meaning unknown |
| 12 V battery voltage | Yes | Not shown, no alert | Removed | `mainBatteryStatus.voltage` is a placeholder on the AU 7X |
| Parked/driving state, speed | Yes | Home, adaptive polling | Built, AU unverified | `engineStatus`, `speed` |
| Location with freshness | Yes | Home, Location page | Built, AU unverified | `basicVehicleStatus.position`, `posCanBeTrusted` honoured |
| Vehicle modes (sentry, camp, car wash, overheat, visitor, privacy, GPS) | sentry | Health page, read-only, only modes the car reports | Built; Sentry confirmed on car | `getVehicleState`. Sentry comes only from `vstdModeState` (`1`/`true` on, `0`/`false` off; anything else unknown). `liveDetectionState` is not used: it reads 3 with Sentry off on the AU 7X |
| Pet Mode status | No (not shared by Zeekr) | - | Not available | Not exposed by the cloud |
| Software/firmware version | Not stated | Not shown | Not available | No cloud field identified |
| Battery health / capacity estimate | Yes (page not read) | No capacity model | Not built | Could be estimated from charge sessions later |
| Battery calibration request | Charge-limit widget message | Notice on Controls and Energy | Built, tested | `hvBatteryOptimizeFlag` = 1: the car wants a full charge to 100% to calibrate (official app's `tip_charging_battery_calibration`) |
| Last-update time | Last-updated on widgets | Page headers and most cards show how old their data is, with a stale warning | Built, tested | Car-reported time vs server-fetched time are both kept |

## Remote controls

| Feature | MyZeekr | This project | Status | Cloud call / notes |
|---|---|---|---|---|
| Lock | Yes | Controls, quick action | Built, confirmed on car | `RDL start door=all`; verified against `centralLockingStatus`. On-car 29/11: verified |
| Unlock | Yes | Controls, confirmation required | Built, confirmed on car | `RDU stop door=all`; audit-logged. On-car 29/11: verified |
| Flash lights / horn and lights | Yes | Controls, quick action | Built, AU unverified | `RHL`; no state to verify, shown as "sent" |
| Climate on/off with temperature | 15.5-28.5 °C in 0.5° steps | 16-30 °C whole degrees, 1-15 min | Built, confirmed on car | `ZAF AC/AC.temp/AC.duration`. Half degrees are not sent because zeekr-dash only confirms whole degrees. On-car 29/11: verified |
| Rapid cool / rapid heat | Yes | - | Not built | Payload not public |
| Defrost | Yes | Removed | Removed | `ZAF DF`; the cloud never reports defrost state, so it could not be confirmed |
| Heated steering wheel | Not stated | Controls | Built, state confirmed on AU 7X | `ZAF SW`; verified against `steerWhlHeatingSts` (`1` on, `2` off) |
| Seat heating and ventilation | Not stated | Removed | Removed | `ZAF SH/SV` payloads unconfirmed on the AU 7X and not verifiable |
| Windows open/close | Close / Vent / Open | Status per window, no control | Removed from the app | `RWS target=window` moves all four together (worked on the car 30/11/2026). No payload for a single window is known |
| Window vent position | Yes (~8%) | Not offered | Not available | Payload not public |
| Sunshade open/close | Yes | Single toggle (reads reported state) | Built, confirmed on car (30/11/2026) | `RWS target=sunshade` |
| Frunk release | Yes | Controls, confirmation | Confirmed on car (shared account) | `RDU target=hood`. 29/11 22:15: the car reported the frunk open (`engineHoodOpenStatus`). Lift and close by hand |
| Boot latch release | Yes (latch only) | Controls, confirmation | Confirmed on car (shared account) | `RDU target=trunk` unlocks the latch for a short time; press the button on the boot to open it, or it locks again (owner, 19/12/2026). Shown as confirmed only if the boot is opened within about 90 s |
| Boot powered open | No | Not offered | Not available (owner only) | `RDU_2` returns 037000 for shared accounts (zeekr-dash); ZZZKR offers only the latch release |
| Boot close | No | Not offered | Not available | Not offered by the official app over the cloud either (1.5.5 code): it opens and closes the boot only while connected by Bluetooth |
| Charge port open/close | Open | Single toggle (reads lid state) | Built, confirmed on car | `RDO`/`RDC target=front-charge-lid`. On-car 29/11: open and close both verified against the car's reported lid state |
| Start/stop charging | Yes | Controls, quick action | Built, AU unverified | `RCS rcs.restart` / `rcs.terminate`; verified against charge state |
| Charge limit | Yes | Controls slider (50-100 in 5s) | Built, AU unverified | `RCS soc=limit*10` |
| Scheduled charging window | Yes | Controls | Built, AU unverified | `setChargingPlan` |
| Departure pre-conditioning (car timer) | Scheduled precondition (server-run) | Controls: one-off departure time; weekly schedules (see automation table) | Built, AU unverified | `setTravelPlan` for the one-off timer |
| Sentry on/off | Yes | Controls | Built, confirmed on car | `RSM rsm=6`; zeekr-dash listed it untested, but on-car 29/11 `sentry_on` verified against `vstdModeState` on this 7X |
| Parking Comfort off | Read-only | Removed | Removed | `PCM stop`; no reliable state to confirm it |
| Panic alarm | Ignored by car | Not offered | Not available | |
| Camp mode, car wash mode | Read-only | Read-only | Not available | Service IDs unknown |
| Start the car / phone as key | No | - | Not available | Bluetooth only; use the official app |
| PIN-to-drive, authorised drivers | Official app only | - | Not available | |
| Request accepted vs confirmed | Pulse until car confirms (charging) | Three-stage tracker for every command | Built, tested | sent -> accepted -> confirmed by car's reported state, with timeouts; flash and horn have no state to confirm and end as sent. Schedules are confirmed only with the requested hours; each command re-reads only the data its check needs |
| Confirmation and audit for sensitive commands | Not stated | Unlock, openings, windows open | Built, tested | Server-side enforcement, audit table, export |

## Charging and energy

| Feature | MyZeekr | This project | Status | Notes |
|---|---|---|---|---|
| Charging sessions log | Yes | Energy page | Built, tested | Built from polls: start/end SoC, peak and average power, AC/DC by power |
| Energy per session | Yes | Battery kWh from SoC change, plus energy drawn from the supply measured from the car's reported charging power, and the efficiency between them | Verified on AU 7X | Supply energy is what the house meter sees (apart from the cable's own loss). Without power samples there is no measured supply energy; the home cost estimate then uses the configured charging efficiency |
| Cost by location and charger type | Yes | Home TOU tariff + public AC/DC rates; manual override | Built, tested | AUD, efficiency factor for home AC. Saving a place later also matches and recosts earlier sessions there |
| Find chargers with live availability | Yes (Google data) | - | Not built | Would need a paid Google key; out of scope for a subscription-free setup |
| Battery health estimate | Yes | - | Not built | See above |
| Charging alerts (started, complete, paused, interrupted) | Yes | Alert rules | Built, tested | Also "scheduled charge did not start" |
| SoC, range and daily energy charts | Not stated | Energy page | Built, tested | |

## Trips and driving

| Feature | MyZeekr | This project | Status | Notes |
|---|---|---|---|---|
| Trip list with distance, duration, speed, energy, regen | Yes | Trips page (only after a successful read) | Denied on the tested AU shared account | On `079001` the Trips tab is hidden. [AU upstream report](https://github.com/Fryyyyy/zeekr_homeassistant/issues/156) |
| Route replay | Yes | Map per trip | Built, AU unverified | `journalLog/trackpoint/list` |
| Sampled trip recording | - | Automatic from status polls | Built, tested | Continues after `079001` and feeds the daily-energy API and exports. Start/end only, with energy estimated from battery percentage. On `079001` the Energy page shows odometer distance and no driving series |
| Efficiency kWh/100 km | Yes | Trips and Energy | Built, tested | |
| Idle trips labelled | Yes | - | Not built | |
| Mileage export | Yes | CSV/JSON export of stored trips | Built, tested | On `079001` the Trips page and the trip export links in Settings are hidden; the export API itself remains available |
| Odometer history | Not stated | Health page chart | Built, tested | |

## Map, location and places

| Feature | MyZeekr | This project | Status | Notes |
|---|---|---|---|---|
| Live map of parked car | Yes | Location page and Home card | Built, AU unverified | OSM tiles proxied and cached by the server |
| Directions hand-off | Apple/Google/Waze | Google Maps link | Built | |
| Saved places (home, work, favourites) | Yes | Places with radius, private flag | Built, tested | Home is private by default |
| Movement trail | Not stated | Last 24 h / 7 days from stored polls | Built, tested | Labelled as sampled positions |
| Geofence alerts | Used for Auto Sentry | Arrive/leave alerts with hysteresis | Built, tested | |

## Automation and notifications

| Feature | MyZeekr | This project | Status | Notes |
|---|---|---|---|---|
| Per-type notification switches | Yes | Alert rules with parameters and cooldowns | Built, tested | |
| Quiet hours, duplicate suppression | Not stated | Yes, with an "Also in quiet hours" box per alert | Built, tested | On by default for car started moving, tyre warnings, cloud connection failures and Sentry not on |
| Car moved, arrived home, left home | Partly | Yes | Built, tested | |
| Left unlocked / window open while parked | Not stated | Yes | Built, tested | Condition rules evaluated each poll |
| Telemetry unavailable, cloud sign-in failed | Not stated | Yes | Built, tested | |
| Push to phone | iOS push | Web Push (PWA), webhook | Built, confirmed on the owner's phone (18/12/2026) | Web Push needs HTTPS |
| Auto Sentry by location | Yes | Settings > Automations | Built, confirmed on car (18/12/2026) | [Parking evidence, Home drift protection and GPS fallback](USAGE.md#auto-sentry-at-home-and-away). A saved wait still applies. |
| Automation history | Not stated | Decisions grouped by day, with evidence | Tested offline | No coordinates in decision details. Missing older evidence is labelled. |
| Daily backup not written (Cloudflare) | No | Alert after two days without a backup to R2 | Tested with simulated time | At most once a day |
| Notice when alerts stopped on a device | Not stated | Shown when the app is opened on that device | Tested in the demo | Also logged in Activity when the registration expired |
| Morning summary | Not stated | Optional message after quiet hours | Tested with simulated channels | Off by default. Cooldowns apply per vehicle. |
| Sentry-not-on reminder (Cloudflare) | No | Alert 'Sentry not on' when the car's last report (driving, or parked + locked where Auto Sentry would arm) is away from safe places with Sentry off and no new report arrives for 5 min | Built, tested (logic) | For no-signal car parks. Once per stop (keyed by odometer), breaks through quiet hours, no extra Zeekr requests. Only while Zeekr still answers (fresh read, same old report) and for episodes under 6 h |
| Server-run weekly preconditioning | Yes | Controls > Climate schedules: days, ready time, temperature, lead time, optional heated steering wheel, battery minimum, skip next | Built, confirmed on car (18/12/2026) | Sent by this server at the start time (the car's own repeating-timer format is not public). Skips while driving, when not reported parked, when the battery level is unknown or below the minimum, or if the air conditioning is already on. Sends within 10 minutes of the start time at most; after that it is logged as missed. "Started" is announced only once the car confirms. Uses the time zone in Settings, incl. daylight saving |

## Platforms

| Feature | MyZeekr | This project | Status |
|---|---|---|---|
| iPhone app | Yes (TestFlight) | Any modern browser | Built |
| Android | No | Installable PWA (Chrome, Pixel) | Built |
| Desktop web | No | Responsive desktop layout | Built |
| Home-screen widgets | iOS widgets | - | Not built (a PWA can not provide native widgets; needs the later Android wrapper) |
| Watch, CarPlay, Siri | Yes | - | Not built |
| Android Auto | No | - | Not available (category restrictions) |
| Several people | Share car to accounts | Everyone in your Cloudflare Access policy can open the app, with full control. The command history shows who sent what. They need no Zeekr account | Built, tested |
| Version, release notes, update check | Not assessed | Settings > About, with a notice for admins when a new version is out. Never installs by itself | Built, tested | Reads the notes of the latest GitHub release |
| Two-step sign-in | Not stated | Depends on the sign-in method you choose in Cloudflare Access | Part of Cloudflare Access |
| Self-hosted without subscription | Self-host still needs a licence | Yes | Built |

## In-car features

Sentry clips and a live Sentry camera are not offered by ZZZKR.

The features below need an app on the head unit. MyZeekr says App Lab 1.0.0.26 and
later blocks installs from outside its store, which disables its car-screen apps
on those cars. ZZZKR does not offer them. Nothing below works here.

| Feature | MyZeekr | Status here |
|---|---|---|
| Live 360/surround camera | MyZeekr Cam | In-car only |
| Recorded clips, DVR (Halo) | Yes | In-car only |
| Sentry clip list | Hosted only | In-car only |
| Stargate light patterns (Performance trim) | MyZeekr Curtain | In-car only |
| Custom lock sounds | MyZeekr Sounds | In-car only |
| Blind-spot camera popup | MyZeekr Blindspot | In-car only |
| Equaliser | MyZeekr EQ | In-car only |
