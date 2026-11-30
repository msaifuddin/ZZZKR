#!/usr/bin/env bash
#
# One-time live setup. After this you just open the app and log in.
#
# You provide: the two Zeekr app files from your phone, in a folder.
#   - the "base" apk  (e.g. base.apk / com.zeekr.global-*.apk)
#   - the "arm64" apk (e.g. split_config.arm64_v8a.apk)
# Get them with a Play Store app like "APK Extractor" (no cable, no adb):
#   open it, pick the Zeekr app, export/share, copy both files to the folder.
#
# Usage:
#   scripts/setup-live.sh <folder-with-the-two-apks>
#
# It extracts the six app keys your phone's Zeekr app uses (one-time, using the
# open-source wysie/zeekr_key_extractor), stores them encrypted on this machine,
# and starts the app in live mode. Then: open the printed address and log in.

set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
apk_dir="${1:-}"
region="${ZEEKR_REGION:-EM}"           # AU accounts: EM keys (SEA/CN keys give "0001 Invalid access key")
port="${PORT:-8081}"
data_dir="${DATA_DIR:-$here/data-live}"
venv="$here/backend/.venv"
py="$venv/bin/python"

say() { printf '\n\033[1;36m==>\033[0m %s\n' "$*"; }
die() { printf '\n\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[ -n "$apk_dir" ] || die "Give the folder with your two Zeekr apk files:  scripts/setup-live.sh ~/Desktop/zeekr-apks"
[ -d "$apk_dir" ] || die "Folder not found: $apk_dir"
[ -x "$py" ] || die "Backend not set up yet. Run:  cd backend && python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt"

# --- find the two apks -------------------------------------------------------
shopt -s nullglob
apks=("$apk_dir"/*.apk "$apk_dir"/*.APK)
[ ${#apks[@]} -ge 1 ] || die "No .apk files in $apk_dir"

base_apk=""; arm_apk=""; base_size=0
for f in "${apks[@]}"; do
  low="$(echo "$(basename "$f")" | tr '[:upper:]' '[:lower:]')"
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

# --- get the extractor (MIT, open source) and its deps -----------------------
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
say "Fetching the key extractor (one-time)..."
# Pinned to the version reviewed for this project: standard library only, no
# network access, no shell commands; its only output is the keys file.
extractor_rev="4fff1aa3f0489f160af91530bd148fecf4607f3b"
git clone -q https://github.com/wysie/zeekr_key_extractor.git "$work/extractor" \
  || die "Could not download the extractor. Check your internet connection."
git -C "$work/extractor" checkout -q "$extractor_rev" \
  || die "Could not find the reviewed extractor version."
# The extractor needs two libraries. Skip if already present (they may have been
# pre-installed). Install with pip, or uv if this venv has no pip.
if ! "$py" -c "import capstone, elftools" 2>/dev/null; then
  say "Installing its two dependencies into the backend environment..."
  if "$py" -m pip --version >/dev/null 2>&1; then
    "$py" -m pip install -q "capstone>=5.0.0" "pyelftools>=0.29" || die "Could not install capstone / pyelftools."
  elif command -v uv >/dev/null 2>&1; then
    uv pip install -q -p "$py" "capstone>=5.0.0" "pyelftools>=0.29" || die "Could not install capstone / pyelftools with uv."
  else
    die "Need pip or uv to install capstone / pyelftools into $venv"
  fi
fi

# --- extract (runs isolated; the apks are untrusted input) -------------------
say "Reading the keys from your app files. This takes a minute..."
cp "$base_apk" "$work/base.apk"
[ -n "$arm_apk" ] && cp "$arm_apk" "$work/arm64.apk"
( cd "$work" && "$py" -I "$work/extractor/zeekr_extract_secrets.py" \
    "$work/base.apk" ${arm_apk:+"$work/arm64.apk"} --region "$region" ) \
  || die "Extraction failed. Your app version may be too new; see 'Which app version' in docs/SETUP_LIVE.md (use 1.5.5)."

secrets_json="$work/zeekr_secrets.json"
[ -f "$secrets_json" ] || die "No keys were produced. See docs/SETUP_LIVE.md."

# --- check all six keys came out ---------------------------------------------
missing="$("$py" - "$secrets_json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
need = ["hmac_access_key","hmac_secret_key","password_public_key","prod_secret","vin_key","vin_iv"]
print(",".join(k for k in need if not d.get(k)))
PY
)"
[ -z "$missing" ] || die "These keys could not be extracted from this app version: $missing
Your Zeekr app is likely a newer build that hides them. See 'Which app version' in docs/SETUP_LIVE.md (use the 1.5.5 app files), then re-run."

# --- import into the encrypted store and keep a secret key -------------------
mkdir -p "$data_dir"
key_file="$data_dir/.secret_key"
if [ ! -f "$key_file" ] && [ -z "${APP_SECRET_KEY:-}" ]; then
  "$py" -c "import secrets;print(secrets.token_urlsafe(48))" > "$key_file"
  chmod 600 "$key_file"
fi

say "Storing the keys encrypted on this machine..."
cd "$here/backend"
DATA_DIR="$data_dir" APP_MODE=live "$py" - "$secrets_json" <<'PY'
import json, sys
from app.config import load_settings
from app.crypto import Crypto, SecretStore
from app.db import Database
from app.adapters.zeekr_cloud import SECRET_KEYS
s = load_settings()
store = SecretStore(Database(s.db_path), Crypto(s.secret_key))
data = json.load(open(sys.argv[1]))
store.set("zeekr_app_secrets", {k: str(data[k]) for k in SECRET_KEYS})
print("  App keys stored.")
PY

say "Done. The app files are not kept; only the keys are, and they are encrypted."

# --- start the app -----------------------------------------------------------
# The Python server serves the web app from frontend/dist; build it if it is not there.
if [ ! -f "$here/frontend/dist/index.html" ]; then
  command -v npm >/dev/null || die "the web app is not built and npm is missing. Install Node.js 22.12+ (https://nodejs.org), then run this again."
  say "Building the web app (one time)"
  (cd "$here/frontend" && npm install --include=dev && npm run build) || die "building the web app failed"
fi
say "Starting the app in live mode on http://127.0.0.1:$port"
echo "   1. Open that address."
echo "   2. Create your admin login with the setup token printed below."
echo "   3. Settings > Cloud account: enter your Zeekr email, password and country AU."
echo "      (The app keys are already loaded; you only type your account.)"
echo "      Press Save account (the keys are saved already), then Test connection."
echo "   4. Then use the Validation checklist."
echo
# exec replaces this shell, so the EXIT trap would not run: remove the app copies and keys file now.
rm -rf "$work"
trap - EXIT
exec env DATA_DIR="$data_dir" APP_MODE=live PORT="$port" HOST=127.0.0.1 "$py" -m app.main
