#!/usr/bin/env bash
#
# Read the six Zeekr app keys out of your own copy of the Zeekr Android app,
# for pasting into ZZZKR (Settings > Cloud account > App keys).
#
# You provide: a folder with the Zeekr app files (version 1.5.5, see
# docs/APP_KEYS.md): the "base" apk and the "arm64" split apk.
#
# Usage (macOS, Linux, or Windows with WSL):
#   scripts/extract-keys.sh <folder-with-the-apks> [output-file]
#
# Output: a JSON file (default ~/zzzkr-keys/zeekr-app-keys.json), readable only
# by you. The app files, the extractor and its libraries are deleted afterwards.
# Uses the open-source wysie/zeekr_key_extractor (MIT), pinned to a reviewed
# version: standard library plus capstone/pyelftools, no network access, no
# shell commands; it only reads the apk files and writes the keys file.

set -euo pipefail

apk_dir="${1:-}"
out="${2:-$HOME/zzzkr-keys/zeekr-app-keys.json}"
region="${ZEEKR_REGION:-EM}"           # Australian/SEA accounts: EM keys
extractor_rev="4fff1aa3f0489f160af91530bd148fecf4607f3b"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }

[ -n "$apk_dir" ] || die "Give the folder with your Zeekr apk files:  scripts/extract-keys.sh ~/Desktop/zeekr-apks"
[ -d "$apk_dir" ] || die "Folder not found: $apk_dir"
command -v git >/dev/null || die "git is needed (https://git-scm.com)."
# Any Python 3.10 or newer (macOS ships 3.9 as python3). Override with PYTHON=/path/to/python.
py=""
for c in ${PYTHON:-} python3.14 python3.13 python3.12 python3.11 python3.10 python3; do
  p="$(command -v "$c" 2>/dev/null || true)"
  if [ -n "$p" ] && "$p" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then py="$p"; break; fi
done
[ -n "$py" ] || die "Python 3.10 or newer is needed. Install it from https://www.python.org (or on macOS: brew install python), then run this again."

# --- find the apks ------------------------------------------------------------
shopt -s nullglob
apks=("$apk_dir"/*.apk "$apk_dir"/*.APK)
[ ${#apks[@]} -ge 1 ] || die "No .apk files in $apk_dir (an .xapk bundle is a zip: unzip it first)."
base_apk=""; arm_apk=""; base_size=0
for f in "${apks[@]}"; do
  low="$(basename "$f" | tr '[:upper:]' '[:lower:]')"
  case "$low" in
    *arm64*|*v8a*) arm_apk="$f"; continue ;;
    *dpi*|*config.en*|*config.xx*) continue ;;   # density/language splits are not needed
  esac
  size=$(wc -c < "$f" | tr -d ' ')
  if [ "$size" -gt "$base_size" ]; then base_apk="$f"; base_size="$size"; fi
done
[ -n "$base_apk" ] || die "Could not find the main (base) apk in $apk_dir"
say "Using base apk:  $(basename "$base_apk")"
[ -n "$arm_apk" ] && say "Using arm64 apk: $(basename "$arm_apk")"

# --- isolated work folder, removed on exit ------------------------------------
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
say "Fetching the key extractor (pinned version)..."
git clone -q https://github.com/wysie/zeekr_key_extractor.git "$work/extractor" || die "Could not download the extractor."
git -C "$work/extractor" checkout -q "$extractor_rev" || die "Could not find the reviewed extractor version."
say "Installing its two libraries into a throwaway environment..."
"$py" -m venv "$work/venv" || die "Could not create a Python virtual environment (on Debian/Ubuntu: sudo apt install python3-venv)."
"$work/venv/bin/python" -m pip install -q "capstone>=5.0.0" "pyelftools>=0.29" || die "Could not install capstone / pyelftools."

say "Reading the keys from the app files (about a minute)..."
cp "$base_apk" "$work/base.apk"
[ -n "$arm_apk" ] && cp "$arm_apk" "$work/arm64.apk"
( cd "$work" && "$work/venv/bin/python" -I "$work/extractor/zeekr_extract_secrets.py" \
    "$work/base.apk" ${arm_apk:+"$work/arm64.apk"} --region "$region" ) \
  || die "Extraction failed. Your app version may be too new; use the 1.5.5 app files (docs/APP_KEYS.md)."
[ -f "$work/zeekr_secrets.json" ] || die "No keys were produced. See docs/APP_KEYS.md."

# --- keep only the six keys, check they are all there --------------------------
out_dir="$(dirname "$out")"
if [ ! -d "$out_dir" ]; then mkdir -p "$out_dir" && chmod 700 "$out_dir"; fi   # only a folder this script creates
umask 077
tmp_out="$work/zeekr-app-keys.json"   # checked first, then moved into place: an existing good copy survives a failure
"$work/venv/bin/python" -I - "$work/zeekr_secrets.json" "$tmp_out" <<'PY'
import json, sys
need = ["hmac_access_key", "hmac_secret_key", "password_public_key", "prod_secret", "vin_key", "vin_iv"]
d = json.load(open(sys.argv[1]))
missing = [k for k in need if not d.get(k)]
if missing:
    sys.exit("Missing keys: " + ", ".join(missing) + ". This app version hides them; use the 1.5.5 app files (docs/APP_KEYS.md).")
json.dump({k: str(d[k]) for k in need}, open(sys.argv[2], "w"), indent=2)
PY
chmod 600 "$tmp_out"
# Copy next to the destination first, then rename: same folder, so the switch is atomic.
staged="$out.tmp.$$"
cp "$tmp_out" "$staged" && chmod 600 "$staged" && mv -f "$staged" "$out" || { rm -f "$staged"; die "Could not write $out"; }

say "Done. Keys saved to $out (readable only by you)."
echo "   Open ZZZKR > Settings > Cloud account > App keys, paste the file's content and press Save keys."
echo "   Keep the file somewhere safe, or delete it once saved in the app. Never share it."
