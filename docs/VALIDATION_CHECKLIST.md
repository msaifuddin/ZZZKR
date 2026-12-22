# Validating on a real car

Work through this once after connecting a car, ideally parked at home in a
safe spot with you standing next to it. Record the outcome in the right-hand
column. The app also keeps its own record: every command that the car
confirms is counted per car (shown on the Controls page as "Confirmed Nx on
this car").

Stop at the first sign of trouble (unexpected behaviour, repeated sign-outs,
error codes you do not recognise) and check the server log.

## A. Read-only checks (no commands)

| # | Check | Expected | Result |
|---|---|---|---|
| A1 | Settings > Cloud account > Test connection | "Connected. 1 vehicle(s) found." and "Signed in: Yes" right after | Passed 28/11/2026 (after the signed-in fix) |
| A2 | Home shows battery %, range, lock state | Matches the official app within a few minutes | |
| A3 | Freshness pill on Home | "just now" or a few minutes; green dot | |
| A4 | Open a door, wait for the next poll (or press refresh) | Door shows open on the top view; event in Activity | |
| A5 | Health: tyre pressures | Match the car's own display in kPa, and in psi after switching the unit | |
| A6 | Health: odometer, brake fluid, coolant | Odometer matches the car; fluids OK when the car shows no warning | Fluids OK, no car warning (29/11/2026) |
| A7 | Location card | Shows the car's spot; "Low accuracy" only if the car flags it | |
| A8 | Trips after a drive | When Journey Log is authorised, the Trips tab is shown and the trip appears. On `079001`, there is no Trips tab and /trips goes to Home | |
| A9 | Plug in at home | "Plugged in" within one poll, including while a scheduled charge waits; session starts when charging; "X h Y min until charged" while charging | Passed 29/11/2026 (scheduled midnight charge) |
| A10 | Leave the server running overnight | No "Cloud sign-in failed" event; official app on the owner's phone still signed in | |
| A11 | Diagnostics (Settings > Data and privacy) | Counts increase; no values in the payload shape | |
| A12 | Home vehicle image | Saved colour on Home, Automatic follows the recognised reported finish or Forest Green | |
| A12a | Drag the car and select a marker | The car turns all the way round and can be seen from above; no vehicle command until an action is confirmed | |
| A12b | Compare tyre readings and Sentry with Health and the official app | Four correctly labelled positions, matching units, shield shows reported state independently of Auto Sentry | |
| A13 | Sentry state at home with sentry off | Health and Home show Sentry off | Passed 29/11/2026 (after the `vstdModeState` fix) |
| A14 | Charge port lid while charging | "Open" | Passed 29/11/2026 |
| A15 | Seat heating on in the official app, then refresh | Note which raw `*HeatDetail` value changes (to add seat heating status later) | |
| A17 | Charge on the home schedule, with Home saved | Session shows Home, home tariff, and "Schedule ended" if the window closes before the limit; no "Charging paused" warning | Passed 29/11/2026 (after the fix) |
| A16 | Washer fluid: top up or run low | Note `washerFluidLevelStatus` in each state (currently hidden: 1 with no warning) | |

## B. Low-risk commands

Send each one, watch the three-stage tracker, and check the car.

| # | Command | Expected tracker result | Physical check | Result |
|---|---|---|---|---|
| B1 | Flash lights | "Sent - the car does not report this action" | Lights flash | |
| B2 | Lock (car unlocked first) | "Done - the car confirms it" | Mirrors fold / lock chirp | Passed 29/11/2026 (verified) |
| B3 | Climate on 22°, 5 min | Confirmed | Fan running, cabin temperature moves | Passed 29/11/2026 (verified) |
| B4 | Climate stop | Confirmed | Fan stops | Passed 29/11/2026 |
| B5 | Heated steering wheel on/off | Confirmed | Wheel warms | The car reported it on and off (see D4); date not recorded |
| B6 | Sunshade (single toggle) | Confirmed | Shade moves | Passed 30/11/2026 |
| B7 | Charge limit to a different value | Confirmed | Car's charge settings show the new limit | |
| B8 | Charging schedule save, then turn off | Confirmed each time | Car's schedule screen | |
| B9 | Departure climate 30 minutes ahead, then cancel | Confirmed | Car's timer screen | |

## C. Sensitive commands (stand next to the car)

| # | Command | Expected | Result |
|---|---|---|---|
| C1 | Unlock (confirm in the dialog) | Confirmed; audit entry with your name | Passed 29/11/2026 (verified) |
| C2 | Lock again | Confirmed | Passed 29/11/2026 |
| C3 | Windows (single toggle) open, then close | Confirmed each time | Passed 30/11/2026 (open and close both work on the car). The toggle has since been removed from the app; windows are status only |
| C4 | Release boot latch | Latch releases; press the button on the boot to open it. The car then reports the boot open. Left untouched, it locks again after about 45 seconds | Passed: confirmed by the car once (shared account). An earlier 29/11/2026 try only unlocked |
| C5 | Release frunk | Latch releases; car reports the frunk open | Passed 29/11/2026 22:15 (verified, shared account) |
| C6 | Charge port (single toggle) open/close | Reliable open and close | Passed 29/11/2026 (open + close both verified) |
| C7 | Start/stop charging while plugged in | Confirmed against charge state | Charging confirmed via overnight schedule (A9/A17); explicit start/stop command not separately tested |

## D. Sentry

Seat heating/ventilation were removed (unconfirmed on an AU 7X); Sentry is a
normal control.

| # | Command | Result |
|---|---|---|
| D3 | Sentry on, then off | Passed 29/11/2026 (`sentry_on` verified against `vstdModeState` on this 7X) |
| D4 | Heated steering wheel on, then off | Confirmed: the car reports `1` for on (seen at level 3) and `2` for off |

## E. Auto Sentry

Do D3 (manual sentry on/off) first. Then, with a Home place saved and Auto
Sentry turned on:

| # | Check | Expected | Result |
|---|---|---|---|
| E1 | Park and lock somewhere at least 300 m from home, wait 3-5 minutes | Activity: "Auto Sentry: arming", then "Sentry on: confirmed"; alert received | 29/11/2026: did NOT arm away — a manual-override pause had wrongly persisted across the drive. Fixed (override now clears on drive; self-change window widened). Re-tested since: passed (confirmed by the owner, 18/12/2026) |
| E2 | Check the car | Sentry is on (car screen or official app) | Passed (confirmed by the owner, 18/12/2026) |
| E3 | Drive home, park | "Auto Sentry: disarming", sentry off | |
| E4 | Switch sentry on in the car while at home | Auto Sentry shows "paused after a manual change"; it does not switch it back. Driving to a new stop ends that pause | |
| E5 | If E1 fails | Activity: "Auto Sentry could not change sentry"; once the command was recorded (rejected, error or not confirmed), also the "Remote command failed or not confirmed" alert (if enabled); retries back off; note the message | |
| E6 | Note: Auto Sentry acts on the server's latest status read (within 20 min). For a parked, sleeping car that is its last report, which still holds. It does not arm while the battery level is not reported and a minimum above 0% is set | | |
| E7 | Replay an uncertain arrival followed by 232 m drift while plugged in | No automatic change or away reminder | Synthetic test passed |
| E8 | Repeat a single locked report for two minutes | No arm until the car supplies new evidence | Synthetic test passed |
| E9 | Observe the next real garage stop and next public charging stop | Check Automation history and the reported Sentry state | Pending field observation |

## F. Climate schedules

| # | Check | Expected | Result |
|---|---|---|---|
| F1 | Add a schedule for today, ready 20 minutes from now, start 10 min before | At the start time Activity shows "Air conditioning prestart sent", then "Air conditioning prestart running" once the car confirms; cabin fan runs | Passed (confirmed by the owner, 18/12/2026) |
| F2 | Set "Skip next" on it and repeat for tomorrow's time | Activity: "Air conditioning prestart skipped"; nothing sent | |
| F3 | Stop the server from before a start time until more than 10 minutes after it, then start it | "Air conditioning prestart missed" alert; nothing sent late (after a restart within 10 minutes of the start it may still send, if its checks pass) | |

## G. Alerts

| # | Check | Result |
|---|---|---|
| G1 | Settings > Alerts > Turn on (this device), then Send test | Passed (confirmed by the owner, 18/12/2026) |
| G2 | Webhook test, if used | |
| G3 | Leave the car unlocked for longer than the "left unlocked" threshold | |
| G4 | Drive away from home | "Car started driving" (or "Car position changed" if no poll caught the start) and "Left Home" (if enabled) |

## Reporting results

If you share results (for example to update the parity matrix), include only:
command name, tracker result, physical result, error code. Never include the
VIN, coordinates, account details, tokens or screenshots showing them.
