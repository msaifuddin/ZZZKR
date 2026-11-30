#!/usr/bin/env bash
#
# Back up a running ZZZKR Docker install: a consistent copy of the database
# plus .env (it holds APP_SECRET_KEY, without which the saved Zeekr account and
# app keys cannot be decrypted).
#
# Usage (from the project folder):   scripts/backup.sh [how-many-to-keep]
# Writes backups/zzzkr-backup-<time>.tar.gz (mode 600), keeps the newest 14.
# Restore with scripts/restore-backup.sh.
#
# Daily at 03:30 (crontab -e):
#   30 3 * * * cd /path/to/zzzkr && mkdir -p backups && scripts/backup.sh >> backups/backup.log 2>&1

set -euo pipefail
cd "$(dirname "$0")/.."

die() { printf '%s Error: %s\n' "$(date '+%F %T')" "$*" >&2; exit 1; }
# Value of KEY in a dotenv file, without surrounding quotes (as Compose reads it).
env_get() {
  [ -f "$2" ] || return 0
  # The last KEY= line, read the way Compose reads it: quoted values up to the closing quote; unquoted
  # values up to a " #" comment. Surrounding spaces are removed (the app strips them from its key too).
  # Windows line endings are ignored.
  _v="$(sed -n "s/^[[:space:]]*$1[[:space:]]*=//p" "$2" | tail -1 | tr -d '\r' | sed -e 's/^[[:space:]]*//')"
  case "$_v" in
    \"*) _v="${_v#\"}"; _v="${_v%%\"*}"; _v="$(printf '%s' "$_v" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')" ;;
    \'*) _v="${_v#\'}"; _v="${_v%%\'*}"; _v="$(printf '%s' "$_v" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')" ;;
    *) _v="$(printf '%s' "$_v" | sed -e 's/[[:space:]]#.*$//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')" ;;
  esac
  printf '%s\n' "$_v"
}
sha() { if command -v sha256sum >/dev/null; then sha256sum | cut -d' ' -f1; else shasum -a 256 | cut -d' ' -f1; fi; }

keep="${1:-14}"
stamp="$(date +%Y%m%d-%H%M%S)"
name="zzzkr-backup-$stamp"
tmpdb="data/.backup-$stamp-$$.sqlite3"
umask 077

[ -f .env ] || die "no .env in $(pwd)"
mkdir -p backups

# One run at a time.
if command -v flock >/dev/null; then
  exec 9>backups/.lock
  flock -n 9 || die "another backup is running"
fi

tmp="$(mktemp -d)"
partial=""
trap 'rm -rf "$tmp"; rm -f "$tmpdb"; [ -z "$partial" ] || rm -f "$partial"' EXIT

# The key that goes into the archive: APP_SECRET_KEY from .env, else the key file.
key="$(env_get APP_SECRET_KEY .env)"
if [ -z "$key" ] && [ -f data/.secret_key ]; then key="$(tr -d '\n' < data/.secret_key)"; fi
[ -n "$key" ] || die "no APP_SECRET_KEY in .env and no data/.secret_key"

# Inside the container: check it is a live install using that same key, then
# take SQLite's online backup (it includes recent writes still in the WAL).
container_out="$(docker compose exec -T zzzkr python - "/${tmpdb}" <<'PY'
import hashlib, sqlite3, sys
from app.config import load_settings
s = load_settings()
print(s.mode, hashlib.sha256(s.secret_key.encode()).hexdigest())
if s.mode != "live":
    sys.exit(0)
src = sqlite3.connect(f"file:{s.db_path}?mode=ro", uri=True)
dst = sqlite3.connect(sys.argv[1])
src.backup(dst)
dst.execute("PRAGMA journal_mode=DELETE")
dst.close()
src.close()
PY
)" || die "could not run the backup inside the container (is it running? docker compose ps)"

mode="$(printf '%s\n' "$container_out" | tail -1 | cut -d' ' -f1)"
container_key="$(printf '%s\n' "$container_out" | tail -1 | cut -d' ' -f2)"
[ "$mode" = "live" ] || die "the app runs in '$mode' mode; only live data is backed up"
[ "$container_key" = "$(printf '%s' "$key" | sha)" ] || \
  die "the running app uses a different encryption key from .env (edited since start?). Restart it with 'docker compose up -d' or fix .env, then back up again."
[ -s "$tmpdb" ] || die "the database copy is missing or empty"

mkdir -p "$tmp/$name/data"
mv "$tmpdb" "$tmp/$name/data/zzzkr.sqlite3"
cp .env "$tmp/$name/zzzkr.env"
if [ -f data/.secret_key ]; then cp data/.secret_key "$tmp/$name/data/.secret_key"; fi

# Write to a side file and rename it only when complete, so a full disk never leaves a
# partial archive under a backup's name (the side file is removed on exit).
partial="backups/.partial-$name.tar.gz"
tar czf "$partial" -C "$tmp" "$name"
chmod 600 "$partial"
mv "$partial" "backups/$name.tar.gz"
partial=""
echo "$(date '+%F %T') Saved backups/$name.tar.gz"

# Keep the newest $keep archives.
ls -1t backups/zzzkr-backup-*.tar.gz 2>/dev/null | tail -n +"$((keep + 1))" | while read -r old; do
  rm -f "$old"
done
