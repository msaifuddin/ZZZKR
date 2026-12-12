# Using ZZZKR

A page-by-page tour. The screenshots use the built-in demo with made-up data
(a car parked in central Sydney); your app shows your car.

ZZZKR reads the car through the Zeekr cloud every few minutes (10 minutes when
parked, faster while driving, charging or with the air conditioning on). Every
card shows how fresh its data is: a green dot is recent; hover or tap it for
the exact time. **Refresh** (top right on Home) asks the cloud straight away.
Values the car does not report are left out rather than guessed.

All times (schedules, quiet hours, tariff periods) use Sydney
time (Australia/Sydney, with daylight saving). Outside New South Wales,
Victoria, Tasmania and the ACT, enter times in Sydney time.

## Home

![Home on a phone](screenshots/home-mobile.png)

Battery and range, charging state and limit, lock and openings, cabin
temperature, where the car is parked and tyres, at a glance. Below that:
**quick actions** (choose them in **Settings > General**), and cards for
security, air conditioning, charging, location, health and recent activity.

![Home on desktop](screenshots/home-desktop.png)

## Controls

![Controls on a phone](screenshots/controls-mobile.png)

Every on/off item is a switch that shows what the car reports. Tapping it
sends the command; the switch only changes when the car confirms. If the car
does not report an item, it is not shown.

- **Security**: central locking (unlocking asks for confirmation), flash
  lights, horn, Sentry mode.
- **Air conditioning**: temperature, run time (5, 10 or 15 minutes), on/off,
  heated steering wheel.
- **Air conditioning prestart**: weekly schedules (for example 22 °C ready at
  7:30 on weekdays). ZZZKR sends the command at the start time itself, so it
  works with your phone off. It skips when the car is driving, the battery is
  below your minimum or the air conditioning is already on, and never starts
  late. **Skip next** skips one run.
- **Departure air conditioning**: the car's own departure timer.
- **Windows and sunshade**, **boot and frunk release** (lift and close the lid
  by hand), **charge port**.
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
**private** option on a place only matters in the Docker version, which has
separate users; on Cloudflare everyone signed in is the owner.)

## Health

![Health](screenshots/health-mobile.png)

Tyre pressures (kPa or psi) and temperatures with history, brake fluid and
coolant, odometer, the vehicle modes the car reports, and the connection to
the Zeekr cloud.

## Activity

![Activity](screenshots/activity-desktop.png)

- **Timeline**: everything the car and the app did, searchable and filterable
  (locked, unlocked, doors, charging, places, commands, automations).
- **Command audit**: every command with who sent it and how it ended.
- **Alerts sent**: what was sent to your phone or webhook, and what quiet
  hours held back.

## Alerts

**Settings > Alerts**:

- **This device > Turn on** sends alerts to this phone or browser (Web Push).
  On Android, install the app first (Chrome menu > **Install app**). On an
  iPhone, Web Push needs the app added to the Home Screen (untested).
- **Webhook**: posts each alert as JSON to a URL, for Home Assistant, Node-RED
  and similar, with an optional shared-secret header.
- **Quiet hours**: alerts in that window are not sent (they are still logged);
  some rules, such as tyre warnings, break through.
- **Rules**: turn each alert on or off and set its threshold (battery low
  below 20 %, window open for 10 minutes, ...).

## Automations

![Automations](screenshots/automations-desktop.png)

**Auto Sentry** turns Sentry on when the car is parked and locked away from
your safe places, and off when you park at one. It needs at least one saved
place (Location > Add, for example Home). Safeguards:

- a margin outside each place where nothing changes, so parking at the edge
  does not flip it;
- a wait after parking (2 minutes by default). Keep it at 2 minutes or more:
  in traffic the car can send a single "parked, speed 0, locked" report (it
  locks itself while driving), and with no wait Auto Sentry would try to arm
  at a red light;
- no arming below a battery minimum, or while the battery level is not
  reported;
- if you change Sentry yourself, it leaves that stop alone (until the car
  drives somewhere else, or for the time you set);
- it only acts on a car report at most 5 minutes old;
- if the car does not confirm, it retries after 1 minute, then 5 minutes,
  then gives up for that stop, and tells you.

### No mobile signal (underground car parks)

Every remote command goes from the app through Zeekr's servers to the car over
its mobile data connection. With no signal (for example a basement car park)
the car can not receive "Sentry on" and usually can not report that it parked,
so **Auto Sentry can not arm it there**. Nothing on the app side can change
that.

Instead you get a reminder: if the car's last report shows it driving, or
parked and locked, away from your safe places with Sentry off, and then no new
report arrives for 5 minutes, ZZZKR sends **"Sentry not on"** (once per stop,
also during quiet hours). Your phone shows it when it is back in signal. Turn
Sentry on in the car before you walk away if you park somewhere without
signal. The reminder uses only the status reads ZZZKR already makes, no extra
requests to Zeekr. Turn it off in **Settings > Alerts** ("Sentry not on: car
stopped reporting away from safe places"). Cloudflare version only.

### Timing (Cloudflare version)

With Auto Sentry on, ZZZKR reads the Sentry state again when the car arrives
and reads the car every 30 seconds for the first 3 minutes after parking (the
car itself reports about once a minute), so Sentry arms soon after the wait.

If GPS drops out (for example under a roof) but the car still has mobile data,
it can still arm using a trusted position from the last five minutes, held in
memory. It needs a car report from the last 90 seconds and a valid odometer,
and that position must be farther from every safe place than the margin plus
the distance driven since plus 1.1 km (odometer rounding and GPS error). A
position in or near a safe place blocks this. It never turns Sentry off on
such a guessed position. A Worker restart forgets the stored position.

## Settings

- **General**: theme, quick actions on Home.
- **Alerts**, **Automations**: above.
- **Vehicle**: name, battery size (used for energy estimates), polling
  intervals.
- **Tariffs**: electricity prices.
- **Cloud account**: the Zeekr account, app keys, **Test connection**,
  **Forget account**.
- **Data and privacy**: location history on/off, how long to keep data,
  exports (CSV/JSON), **Download backup**.
- **My account**: who you are signed in as, **Sign out**.

## Sharing with your household

Everyone you add to the Cloudflare Access policy can open the app with their
own email address. They all have full control; the command audit shows who
sent what. To remove someone: take them out of the policy, revoke their
current session in Zero Trust, and press **Settings > Alerts > Other devices >
Turn off on others** so their phone stops getting alerts (others turn alerts
on again in their own Settings). See [SECURITY.md](../SECURITY.md#if-something-leaks).
