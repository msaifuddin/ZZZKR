# Using ZZZKR

A page-by-page tour. The screenshots use the built-in demo with made-up data
(a car parked in central Sydney); your app shows your car.

ZZZKR reads the car through the Zeekr cloud. The interval varies with vehicle
activity and [Auto Sentry](#polling-and-alerts). Every
card shows how fresh its data is: a green dot is recent; hover or tap it for
the exact time. **Refresh** (top right on Home) asks the cloud straight away.
Values the car does not report are left out rather than guessed.

### Time zone

A new install takes the time zone of the browser that opens it first. Every
time in the app follows it, with daylight saving: schedules, quiet hours,
tariff periods, charts, alerts and exports. Change it in
**Settings > General > Time zone**.

If you open ZZZKR on a device in another time zone, it asks whether to
switch or keep the current one. It never switches by itself, so a trip
interstate does not move your morning schedule. An install from before this
setting stays on Sydney time until you choose.

## Home

![Home on a phone](screenshots/home-mobile.png)

The car with its battery, range, charging, lock, Sentry and tyre status. Below
that: **quick actions**, and cards for air conditioning, charging, location and
recent activity.

Choose up to six quick actions in **Settings > General**: lock, air
conditioner, flash, sunshade, heated steering wheel and charging. Except for
flash and lock, each follows the car's report: the sunshade tile says **Open
sunshade** when it is closed and **Close sunshade** when it is open. An action
that can not run now is greyed out; tap it to see why.

![Home on desktop](screenshots/home-desktop.png)

### Interactive 7X view

Drag the car in any direction: sideways turns it all the way round, down looks
at it from above. Flick it and it keeps turning for a moment; touch it to stop
it. To scroll the page on a phone, swipe below the car.

Onyx Black, Pearl White, Tech Grey, Tech Grey with a black roof and Forest
Green are built from five
[Australian Performance AWD photos](https://conf.zeekrlife.com/en-au/?linkCode=1967).
Those show the front, left side and rear. The right side is mirrored from them, and
the roof is an approximation. If the browser has no WebGL 2, a still photo is shown.
Brook Blue with a silver roof is an earlier Australian colour and has one image,
so it does not turn. Zeekr Australia's pages show matching white photos under two
names, Pearl White and Crystal White; the app uses Pearl White. Photos show the trim and
colour. Read the badges and markers for the last reported state.

- **Sentry** shows Armed, Off or Unknown. Auto Sentry can be enabled while the
  car is disarmed. Tap **Sentry** to inspect the controls. A time marked
  “Checked” records when the server read the data. The car may be asleep.
- **Battery and locks** appear below the car on a phone and beside it on a
  wide screen, with estimated range and charging status. Open doors, windows,
  boot, frunk, shade and charge port are listed by name above the car, even
  if a marker is hidden at the current angle.
- **Tyres** lists pressure and temperature for each wheel. Choose kPa or psi
  in **Health**. A red reading identifies a pressure or temperature warning
  from the car. Dashes indicate missing pressure. Check the age of readings
  before relying on them.

<details>
<summary>Example with simulated tyre and window alerts</summary>

![Simulated pressure warning and armed Sentry](screenshots/vehicle-warnings.png)

</details>

Select a marker, or **Parts** for the full list, to see a part's reported
state. Its switch follows the car's report; tapping it asks for confirmation
before anything is sent. Commands here require a parked car and operator
access. **Doors** and **Windows** show a separate reading for each position
(front left, front right, rear left, rear right), or "Not reported". Central
locking is its own switch under **Doors**: it locks or unlocks the whole car
and does not open a door. Windows are status only. Boot and frunk buttons
release the latch. Check the car before trying again if a command result is unknown.

## Controls

![Controls on a phone](screenshots/controls-mobile.png)

Every on/off item is a switch that shows what the car reports. Tapping it
sends the command; the switch only changes when the car confirms. If the car
does not report an item, its switch is not shown.

- **Security**: central locking for the whole car (unlocking asks for
  confirmation), the reported state of each door, flash lights, horn, Sentry
  mode.
- **Air conditioning**: temperature, run time (5, 10 or 15 minutes), on/off,
  heated steering wheel.
- **Air conditioning prestart**: weekly schedules (for example 22 °C ready at
  7:30 on weekdays). ZZZKR sends the command at the start time itself, so it
  works with your phone off. It skips when the car is driving, the battery is
  below your minimum or the air conditioning is already on, and never starts
  late. **Skip next** skips one run.
- **Departure air conditioning**: the car's own departure timer.
- **Windows**: the reported state of each window, with how far it is open if
  the car sends it. There is no window control, because the known cloud command
  moves all four together.
- **Sunshade**, **boot release** (press the button on the boot to open it; it
  locks again after about 45 seconds if left untouched), **frunk release**
  (lift by hand), **charge port**. Close the boot and frunk by hand.
- **Charging**: start/stop, charge limit, the car's charging schedule.

![Controls on desktop](screenshots/controls-desktop.png)

Each command shows three stages at the bottom of the screen: **sent**,
**accepted** by the cloud, **confirmed** by the car. "Not confirmed" means the
cloud accepted it but the car's reported state did not change in time (the
car may be asleep or out of coverage); check the car before trying again.
Flash and horn have no state to confirm and end as sent.

## Energy

![Energy](screenshots/energy-desktop.png)

Charging sessions with energy and cost, battery level and range history,
distance driven (from the odometer) and cost per 100 km. Energy is measured
from the charging power the car reports when it can be; otherwise it is
estimated from the battery change and marked **est.**

Set your electricity prices in **Settings > Tariffs** (time-of-use periods for
home, rates for public AC and DC charging). Tap a session to enter what you
actually paid, or add a note. Clearing a cost you entered goes back to the
estimate.

## Location

![Location](screenshots/location-desktop.png)

The car's last reported position, **Directions in Google Maps**, an optional
movement trail, and your saved **places**. Places are used for arrival and
departure alerts, Auto Sentry's safe places and home charging costs. (The
**private** option on a place changes nothing: everyone who can sign in sees
all places.)

## Health

![Health](screenshots/health-mobile.png)

Tyre pressures (kPa or psi) and temperatures with history, brake fluid and
coolant, odometer, the vehicle modes the car reports, and the connection to
the Zeekr cloud.

## Activity

![Activity](screenshots/activity-desktop.png)

- **Timeline**: everything the car and the app did, searchable and filterable
  (locked, unlocked, doors, charging, places, commands, automations).
- **Command audit**: every command with who sent it and how it ended. On a
  phone each command is a short block instead of a table row.
- **Alerts sent**: what was sent to your phone or webhook, and what quiet
  hours held back.

## Alerts

**Settings > Alerts**:

- **This device > Turn on** sends alerts to this phone or browser (Web Push).
  On Android, install the app first (Chrome menu > **Install app**). On an
  iPhone, Web Push needs the app added to the Home Screen (untested).
- **Webhook**: posts each alert as JSON to a URL, for Home Assistant, Node-RED
  and similar, with an optional shared-secret header.
- **Quiet hours**: alerts in that window are not sent (they are still logged),
  except the rules with **Also in quiet hours** ticked. By default those are
  car started moving, tyre warnings, cloud connection failures and
  **Sentry not on**. Car started moving also alerts when you drive yourself.
- **Rules**: turn each alert on or off and set its threshold (battery low
  below 20 %, window open for 10 minutes, ...).
- **Daily backup not written** alerts when no backup to Cloudflare R2 has been
  written for two days (only if those backups are set up).

If alerts stop on a device, for example because its registration expired, the
app shows a notice there the next time you open it.

## Automations

![Automations](screenshots/automations-desktop.png)

### Auto Sentry at home and away

Save Home under **Location > Add**, then select its place type in **Settings >
Automations**. Open **Automation history** to see each change of decision, the
reported zone, GPS confidence, odometer, cable, lock and report age. Older
entries may lack some of these fields. Activity shows command confirmations.

A parked car inside a saved safe place can stay protected from GPS drift
even when the position is marked unreliable. Uncertain evidence keeps the
current Sentry mode. Disarming needs stronger evidence and the disarm setting.
A drive or odometer change ends protection. Without a continuous cable
connection, a trusted position over 500 m beyond the safe boundary also
ends it. Charging elsewhere still allows arming. The app remembers the stop
across restarts. It cannot guarantee protection if it never sees the car
inside the saved area.

Away from safe places, the car must be stationary, parked and locked.
Arming needs either an unlocked parked report followed by a newer locked
report, or parked reports at least a minute apart. The reports must also
span the configured wait (default two minutes). Zero wait permits arming
on the lock transition. Repeated copies of one report never prove a stop.
A longer wait helps at long traffic lights.

The safety margin holds the current mode. A manual change pauses automation
for that stop until the configured timeout or a new drive. A positive
battery minimum requires a known charge level at or above it. Failed
attempts back off. Check **Activity > Command audit** for the actual result.

### Underground parking and delayed reports

When GPS is unavailable, the last trusted position can support arming if
the odometer has advanced at most 1 km and the distance from every safe
boundary exceeds the margin plus travel and 1.1 km for uncertainty.
A conflicting reading near a safe place blocks that fallback. It cannot
justify turning Sentry off.

After five minutes without a new report, arming needs evidence of at
least two minutes parked. A server read older than 20 minutes or a vehicle
report older than six hours prevents action. A sleeping car may still
receive a command. A disconnected car may miss it. On Cloudflare the
**Sentry not on** reminder can break through quiet hours when reports
stop away from saved places. Verify the mode yourself if coverage is poor.

### Polling and alerts

With Auto Sentry enabled, the app checks about every 30 seconds for up to
three minutes after observed parking with Sentry off or a recent unlock.
Driving defaults to one minute. Settled parking and charging generally use
at most five minutes, or ten minutes at Home from 10 pm to 7 am
when not charging and Sentry is off. Faster settings and error backoff can
change these intervals. A short drive can still fall between checks.

**Settings > Alerts > Morning summary** is optional and off by default.
It groups suppressed alerts after quiet hours end. Some conditions may
already have cleared. Cloud connection failures after three failed polls,
including a car report the app can not read, come through in quiet hours by
default. Recovery has a separate rule.
A quiet vehicle and a failing connection are tracked separately.

If command checks repeatedly fail, the app shows **Result unknown**.
**Check result** reads the command record without sending the command again.
Verify the vehicle state before issuing another command.

Charging estimates keep the place identified when charging starts. A
remembered garage stop can prevent drifting GPS from selecting public
rates. A later match can fill in a missing place. Existing closed sessions
are unchanged.

## Settings

On a phone, Settings opens as a list: tap a section to open it, and **Settings**
at the top (or the phone's Back) to return. On a tablet or computer the list
stays beside the open section.

- **General**: theme, [time zone](#time-zone), quick actions on Home.
- **Alerts**, **Automations**: above.
- **Vehicle** lets an admin edit the name, usable battery capacity, exterior
  colour and polling intervals. Choose **Save vehicle** to apply the colour
  to Home for everyone using that car. **Automatic** uses a
  recognised Zeekr colour and falls back to Forest Green. A manual selection
  survives cloud sync.
- **Tariffs**: electricity prices.
- **Cloud account**: the Zeekr account, app keys, **Test connection**,
  **Forget account**.
- **Data and privacy**: location history on/off, how long to keep data,
  exports (CSV/JSON), **Download backup**, **Back up to R2 now**.
- **My account**: who you are signed in as, **Sign out**.
- **About**: your version, what changed in it, and **Check for updates**.
  **Check once a day** can be turned off.

When a new version is out, admins see a notice at the top of the app.
**See what's new** opens the notes and the update steps; **Later** hides the
notice until the next version. ZZZKR never installs an update by itself. See
[Update](INSTALL.md#update).

## Sharing with your household

Everyone you add to the Cloudflare Access policy can open the app with their
own email address. They all have full control; the command audit shows who
sent what. To remove someone: take them out of the policy, revoke their
current session in Zero Trust, and press **Settings > Alerts > Other devices >
Turn off on others** so their phone stops getting alerts (others turn alerts
on again in their own Settings). See [SECURITY.md](../SECURITY.md#if-something-leaks).
