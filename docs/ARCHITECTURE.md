# Architecture

ZZZKR is one Cloudflare Worker with a Durable Object (`cloudflare/`) that serves
the web app (`frontend/`). It was first written in Python; that code
(`backend/`) is kept for the [demo and the reference tests](#the-python-code).

```
Browser -> Cloudflare Access -> Worker (checks the Access JWT, static files, map tiles)
                                  |  verified email in a header only the Worker sets
                                  v
                       Durable Object "Car": SQLite (same schema), routes, poller,
                       commands, automations, notifications, nightly backup -> R2
```

- The poller is the Durable Object's alarm instead of a thread. State the
  thread kept in memory lives in a `runtime` table, and command verification is
  a state machine on the command row, because the object can be evicted
  between alarms.
- Sign-in is Cloudflare Access only: no ZZZKR login, passwords, sessions,
  two-step codes or users list. Whoever passes Access is the owner; changing
  requests must carry a same-origin `Sec-Fetch-Site`/`Origin` header.
- Secrets are AES-256-GCM with a key held as a Worker Secret, not in the data.
- The daily R2 backups are encrypted with an RSA public key; only the offline
  private key can read them. A backup downloaded in the app is plain JSON
  (history readable, secrets still encrypted with `DATA_KEY`).
- A parity test replays the Python test suite's calls to the ported functions.

## The Python code

`backend/` runs the demo with a simulated car, and its tests are the reference
the Worker is compared with. The Worker's files have the same names
(`service.py` is `service.ts`, and so on), and the rest of this page applies to
both unless it says otherwise.

```
Browser / installed PWA (Svelte 5, TypeScript)
   |  HTTPS, session cookie + CSRF header
   v
FastAPI app  ------------------------------------------------------------
   |  api/          routes: auth, vehicle, commands, history, settings
   |  service.py    poller, state cache, command executor + verification
   |  normalize.py  raw cloud payload -> normalised state (None = not reported)
   |  events.py     state diffs -> activity events (geofence, locks, charging)
   |  analytics.py  charge sessions, costs, trips, trends, retention
   |  notify.py     alert rules, quiet hours, dedupe; Web Push / webhook
   |  db.py         SQLite + forward-only migrations
   |  crypto.py     Fernet encryption of secrets at rest
   v
adapters/ (one interface: VehicleAdapter)
   |-- zeekr_cloud.py  zeekr_ev_api (SEA gateway, AU account)
   '-- demo.py         simulated 7X, same raw payload shapes, own DB file
```

## Versions and updates

`frontend/src/releases.json` lists every version with its notes; the Worker, the
demo and the web app take their version from it. `updates.ts` / `updates.py` compare
it with the `release.json` attached to the latest GitHub release and only
report the difference. Making a release: [RELEASING.md](RELEASING.md).

## Decision: new backend, reuse the cloud client

zeekr-dash (BSD-2) was the starting point. It works on an Australian 7X and
its command table is the best tested source. It is a single Flask file with a
JSON user store and a 1,800-line static HTML page, with no persistence of
history, no command verification and no tests for the control paths. Extending
it to the scope here (history, analytics, roles, CSRF, verification, demo
mode, PWA) would have meant rewriting most of it anyway, so this project:

- reuses `zeekr_ev_api` (MIT) unchanged as a dependency, behind an adapter;
- adapts zeekr-dash's command payloads and known-broken list into
  `commands.py` (with attribution, see THIRD_PARTY_NOTICES.md);
- writes the server, storage and UI from scratch.

## Data model

| Table | Purpose |
|---|---|
| `vehicles` | Model metadata, encrypted VIN, keyed hash for lookup and last 4 shown |
| `latest_state` | Normalised state + raw payloads, so a restart keeps the last known state |
| `telemetry` | One row per new car report (when the report has a car timestamp, an unchanged report is stored again at most every 30 minutes; without one, every read is stored); trends and exports |
| `events` | Activity timeline (car, places, commands, system) |
| `commands` | Audit: who, what, when, accepted, verified, message |
| `charge_sessions` | Built from polls; energy/cost estimates, manual overrides |
| `trips` | Cloud journey log (preferred) and sampled fallback |
| `places` | Home/work/favourites with radius; private flag |
| `notification_rules`, `notification_log` | Alert configuration and audit |
| `capabilities` | Per-car record of which commands have been confirmed |
| `users`, `sessions`, `settings`, `secrets`, `push_subscriptions` | |

## Vehicle images and Journey Log availability

The cloud adapter resolves supported series codes, including `appModelCode`,
when the vehicle list omits the model name. The vehicle state API exposes the
stored model. Both APIs accept an admin-only `artwork_colour` in
`PATCH /api/vehicles/{vid}` and expose it on the state response. The
`artwork_colour:<vid>` setting is independent of the synced `colour`.
An empty string restores automatic selection. No schema migration is required.

`seven.ts` resolves the saved finish, reported finish and Forest Green fallback
in that order. `Seven.svelte`, shown on Home only, holds the view angle and the
markers. `CarView.svelte` and `car3d.ts` draw the car with WebGL 2: local AU
photos projected onto a small model (`assets/7x/model/`). `orbit.ts` has the
angles and the marker positions. Without WebGL 2 a still photo is shown.
`Seven.svelte` uses the same `StateToggle` as Controls. The view uses
the existing state poll, tyre units and command catalogue. It adds no vehicle
requests on drag, marker selection or colour changes. `modes.sentry`
supplies the shield. Per-wheel pressure and temperature flags come from
`health.tyres`. Report time takes priority over fetch time. The app
targets the Australian right-hand-drive 7X only: `normalize.SIDE_MAP` maps the
car's driver fields to the front-right corner and there is no drive-side
setting.

The state API returns `trips_available`: true only after a successful Journey
Log read and false while Zeekr refuses it (`079001`). The app hides Trips (and
the trips export) unless it is true. The local tracker still records observed
driving and parking transitions as sampled trips.

## Honesty rules in code

- `normalize.py` returns `None` for values the car does not report (a few are
  inferred from other readings, e.g. plugged in while charging); the UI leaves such
  values out (or shows "--" where a layout needs a placeholder), never a default.
- Every section carries `reported_at` (car time) and `fetched_at` (server
  time). Freshness: fresh <= 15 min, aging <= 6 h, stale after that. The API's
  `freshness` field is also never "fresh" if the server has not reached the
  cloud for 3 hours; the app's age labels are worked out from the timestamps.
- A command is **verified** only when a later report matches the expected
  state and is newer than the request (2 seconds of clock difference allowed) (or the value changed from not matching
  to matching). For the charging schedule, departure timer, charge limit and
  Sentry, a fresh read that matches is enough (those reads carry no usable car
  timestamp). Otherwise it ends as `not_verified` with a clear message.
- Commands with no observable state (flash, horn) end as `done`,
  shown as "Sent - the car does not report this action".

## Security

The Worker's sign-in is described [above](#architecture); see also
[SECURITY.md](../SECURITY.md).

- Rate limits: commands per user, refresh per user.
- Sensitive commands require an explicit `confirm` flag server-side.
- Strict CSP, no third-party scripts, map tiles proxied by the server.
- Logs pass through a redaction filter (tokens, passwords, VINs, coordinates);
  the `zeekr_ev_api` logger is pinned to WARNING because its DEBUG output
  includes auth headers.
- Exports leave out coordinates unless asked; diagnostics show field names
  and types only.

The demo has its own sign-in instead of Cloudflare Access:

- Local users with scrypt hashes; roles admin / operator / viewer; optional
  per-user location hiding.
- Server-side sessions (random token, hashed in DB), absolute and idle expiry,
  revocation on password change, `HttpOnly; SameSite=Strict` cookie, `Secure`
  when `COOKIE_SECURE=true`.
- CSRF token required on every signed-in request that changes something (first-run setup and sign-in create the session, so they have none yet).
- Sign-in is rate limited per IP and per email.

## Parking and notification state

The poller distinguishes a fetch time from the vehicle report time. Auto
Sentry counts only distinct reports toward a stop. A large trusted GPS jump
while unplugged can invalidate earlier parking evidence even without an
odometer change. An uncertain safe arrival can block arming. Only a confirmed
safe arrival supports automatic disarming. The decision log records changes
and evidence without coordinates. The charge tracker can reuse a remembered
place while location history is disabled.

The regular alarm or poll loop also checks cached report ages during cloud
backoff. Quiet-hour summaries use the delivery log. They are optional and
group suppressed alerts across vehicles. The browser backs off on failed
command status reads and never replays a command to resolve an unknown result.
