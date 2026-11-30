# Connecting your car (live mode)

Demo mode needs nothing. Live mode needs three things, all set up on your own
machine. None of them should ever be pasted into a chat, an issue or a log.

1. A Zeekr account the car is shared with.
2. Six app keys taken from your own copy of the Zeekr Android app.
3. A secret key for this server, used to encrypt the above at rest.

## 1. A secondary Zeekr account (recommended)

Zeekr allows one signed-in session per account. If this server uses the same
account as your phone, each sign-in logs the other out.

1. Create a new Zeekr account with a different email address.
2. In the official app on the owner's phone: **Vehicle > Vehicle and Security >
   Share Vehicle > Create Sharing**, and share the car with the new account.
3. Accept the share on the new account.

What a shared account can not do (from zeekr-dash testing on an AU 7X):

- Power-open the boot (`RDU_2` is rejected with code 037000), so ZZZKR does not
  offer it. The latch *release* works on a shared account: the boot and frunk
  releases were both confirmed by the car (29/11/2026). Lift the lid by hand,
  and close it firmly by hand afterwards.
- Anything Zeekr reserves for the owner in the official app (driver management, PIN-to-drive).

If you use the owner account anyway, expect the phone app to be signed out
whenever this server signs in. ZZZKR offers the same commands either way.

## 2. App keys

The Zeekr cloud checks requests with keys embedded in the Android app:

```
hmac_access_key, hmac_secret_key, password_public_key, prod_secret, vin_key, vin_iv
```

They are not included here and must come from your own copy of the app. The
community tool used by zeekr-dash on an Australian 7X is
[wysie/zeekr_key_extractor](https://github.com/wysie/zeekr_key_extractor).
In short:

```bash
# On a computer with adb, phone connected with USB debugging on:
adb shell pm list packages | grep -i zeekr     # find the package name
adb shell pm path <package>                    # list the APK files
adb pull <path to base.apk> zeekr_base.apk
adb pull <path to split_config.arm64_v8a.apk> zeekr_arm64.apk
# then follow the extractor's README; it writes zeekr_secrets.json
```

### Which app version

In app 1.6.x the keys moved into a protected native library and are computed
at run time, so the extractor finds only some of them. Use the files of
`com.zeekr.global` **1.5.5** (the base apk plus `config.arm64_v8a.apk`), which
still hold all six keys; that is what this project was set up with.

Notes:

- zeekr-dash uses `com.zeekr.global` for the SEA/AU app and says the extractor
  produces all six keys. The mescon notes (EU, `com.zeekr.overseas`) found only
  three keys static there and the rest at runtime. Check which package your
  phone has; do not assume EU instructions apply in Australia.
- Reverse-engineering an app may breach its terms or local law. Use your own
  copy, for your own car, and decide for yourself.
- Keep `zeekr_secrets.json` out of git, backups you share, and screenshots.

Load the keys into the server either way:

- **In the app:** Settings > Cloud account > App keys, paste the JSON, Save. The
  text box is cleared and the keys are never shown again.
- **From a file:** mount it read-only and set
  `ZEEKR_SECRETS_FILE=/run/secrets/zeekr_secrets.json` (see `docker-compose.yml`).
  On start it is imported into the encrypted store; you can then remove the
  mount and delete the file.

## 3. Server secret key

Only for a **new** install. If `.env` already has an `APP_SECRET_KEY`, or
`data/.secret_key` exists, keep that key and skip this step: the stored Zeekr
account and keys can only be read with the key they were saved with.

Create your settings file, if you do not have one yet, and a key:

```bash
[ -e .env ] || cp .env.example .env
chmod 600 .env                # it will hold your secret key: readable only by you
python3 -c "import secrets; print(secrets.token_urlsafe(48))"
```

Put the output in `.env` as `APP_SECRET_KEY=...` and store a copy in your
password manager. Without it, a backup can not decrypt the stored credentials
(history is still readable). If you leave it empty the server creates
`data/.secret_key`, which works but sits next to the data it protects.

## 4. Start in live mode

```bash
# in .env: APP_MODE=live, APP_SECRET_KEY (step 3), and PUID/PGID (the output of `id -u` / `id -g`)
mkdir -p data && chmod 700 data   # as yourself, so the app (running as PUID) can write to it; readable only by you
docker compose up -d --build
docker compose logs zzzkr | grep "setup token"
```

1. Open the app, enter the setup token, create your admin account.
2. Settings > Cloud account: enter the secondary account's email, password and
   country code `AU` and press **Save account**; paste the app keys and press
   **Save keys**.
3. Press **Test connection** (it uses the saved values). This signs in, lists
   the shared car and refreshes its model metadata.
4. Work through [VALIDATION_CHECKLIST.md](VALIDATION_CHECKLIST.md).

Live data goes into `data/zzzkr.sqlite3`; demo data stays in
`data/demo.sqlite3`. They never mix.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Invalid access key (0001)` | Wrong HMAC keys for the region |
| `9300` during sign-in | Country code and keys do not match (keys from an EU app with `AU`, or the other way round) |
| No Trips tab (`079001` in the logs) | Zeekr denies the Journey Log to this account (typical for a shared account; [AU report](https://github.com/Fryyyyy/zeekr_homeassistant/issues/156)). ZZZKR hides Trips until a read succeeds and stops asking Zeekr after a refusal; re-save the cloud account to try again. Energy uses the car's odometer for distance. |
| Phone app keeps signing out | The server is using the same account as the phone |
| "Cloud sign-in failed; polling is paused" | Password changed or session revoked. Saving the credentials again resumes polling |
