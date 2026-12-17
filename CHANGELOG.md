# Changelog

Written by `scripts/release.mjs` from `frontend/src/releases.json`. How to update: [README](README.md#update).

## 1.0.0-rc.2 (2026-12-18)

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
