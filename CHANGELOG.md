# Changelog

Written by `scripts/release.mjs` from `frontend/src/releases.json`. How to update: [README](README.md#update).

## 1.1.0 (2026-12-23)

A 3D car on Home, and alerts that tell you when something stops working.

- Home: the car is now 3D. Drag it in any direction to turn it all the way round or see it from above, and flick it to keep it turning. It is made from the Australian photos; the right side is mirrored and the roof is an approximation.
- Alerts: "Car started moving" now also comes through in quiet hours, including when you drive yourself. Each alert has an "Also in quiet hours" box in Settings > Alerts.
- Alerts: a repeat of an alert that is still on your screen sounds again. If alerts stop on a device, the app says so when you open it there.
- Backups: a new alert when no daily backup to Cloudflare R2 has been written for two days.
- Polling: if Zeekr sends a car report the app can not read, it now waits longer between tries and alerts you. Before, it could ask again every second.
- Sign-in: when your Cloudflare sign-in expires, the app asks you to sign in again instead of saying it can not reach the server.
- Boot release: says that you press the button on the boot to open it, and that it locks again after about 45 seconds. If nobody opens it, the result is now "sent" instead of a failure.

## 1.0.0 (2026-12-18)

**Important update.**

First stable version, used daily on an Australian 7X with a shared account. If you installed before 9 December 2026, update: older versions can no longer sign in to Zeekr.

- Sign-in: fixed Zeekr refusing new sign-ins (error 1001) since December 2026.
- Home: a 7X in your own colour that you can turn, with Sentry, open doors and windows, and tyre warnings.
- Auto Sentry: arms in car parks where the car goes to sleep, and is no longer confused by GPS drift in a garage. Automation history shows why it acted or waited.
- Updates: your version, release notes and an update check are in Settings > About.
- Settings: a simple list on phones. No menu or table scrolls sideways.
- Time zone: taken from your device and changeable in Settings > General. It was fixed to Sydney before.
- Quick actions: choose up to six. One that can not run now is greyed out and says why.
- Windows: status only. The window button was removed because the command always moves all four together.
- Backups: a button to back up to Cloudflare R2 straight away.

## 0.1.0 (2026-11-30)

First public version.
