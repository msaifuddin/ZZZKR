# Getting the Zeekr app keys

The Zeekr cloud only answers requests signed with six keys that are built into
the Zeekr Android app:

```
hmac_access_key, hmac_secret_key, password_public_key, prod_secret, vin_key, vin_iv
```

They are not included in this project. You extract them once from the app's
files with a script, and paste them into ZZZKR (**Settings > Cloud account >
App keys**). They are the same for everyone using the same app version and
region; they are not your password.

> Extracting keys from an app may breach its terms of use or local law. Use
> your own setup, for your own car, and decide for yourself.

## Which app version

Use **version 1.5.5** of the Zeekr app (package `com.zeekr.global`, the app
used in Australia and South-East Asia). From version 1.6 the keys moved into a
protected part of the app and are computed at run time, so the extractor finds
only some of them.

You need two files from that version:

- the **base** apk (often named `base.apk` or `com.zeekr.global.apk`)
- the **arm64** split apk (`split_config.arm64_v8a.apk` or
  `config.arm64_v8a.apk`)

## Getting the files

- **From an Android phone that has 1.5.5 installed**: an "APK Extractor" app
  from the Play Store can export the installed app's files (choose the Zeekr
  app, export or share both files to your computer). Or, with a cable and
  USB debugging on:

  ```bash
  adb shell pm path com.zeekr.global          # lists the apk files
  adb pull <path to base.apk> base.apk
  adb pull <path to split_config.arm64_v8a.apk> split_config.arm64_v8a.apk
  ```

- **If your phone already has a newer version**, the 1.5.5 files are
  published on APK mirror sites, usually as an `.xapk` or `.apkm` bundle. Such
  a bundle is a zip file: rename it to `.zip` if needed and unzip it to get
  the two apk files. Files from a third-party site are untrusted: the
  extraction below only reads them and never installs or runs them.

Put both apk files in one folder, for example `~/Desktop/zeekr-apks`.

## Extracting the keys

You need Python 3.10 or newer and git. macOS comes with an older `python3`
(3.9); install a newer one from https://www.python.org or with
`brew install python` (the script finds it). On Windows, use WSL (Windows
Subsystem for Linux). From the repository folder:

```bash
scripts/extract-keys.sh ~/Desktop/zeekr-apks
```

It:

1. Downloads [wysie/zeekr_key_extractor](https://github.com/wysie/zeekr_key_extractor)
   (MIT), pinned to a reviewed version that uses no network and runs no shell
   commands, into a temporary folder.
2. Installs its two libraries (capstone, pyelftools) into a temporary Python
   environment.
3. Reads the keys from copies of your apk files.
4. Checks that all six keys came out, and writes them to
   `~/zzzkr-keys/zeekr-app-keys.json`, readable only by you.
5. Deletes the temporary folder (extractor, libraries, apk copies).

Australian accounts use the extractor's `EM` region keys, which is the
default. For another region, set `ZEEKR_REGION` (see the extractor's README)
before running the script.

## Using them

Open `~/zzzkr-keys/zeekr-app-keys.json`, copy its whole content, and paste it
into ZZZKR: **Settings > Cloud account > App keys > Save keys**. ZZZKR stores
them encrypted. Keep the file somewhere safe, or delete it once saved; never
share it.

## If it fails

| Message | Meaning |
|---|---|
| `Missing keys: vin_key, vin_iv` (or others) | The apk is newer than 1.5.5. Use the 1.5.5 files |
| `No .apk files` | The folder only has an `.xapk`/`.apkm` bundle: unzip it first |
| `Could not create a Python virtual environment` | On Debian/Ubuntu: `sudo apt install python3-venv` |
| `Invalid access key (0001)` when testing the connection in ZZZKR | Keys for the wrong region; Australian accounts need `EM` |
