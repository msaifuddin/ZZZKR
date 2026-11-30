#!/usr/bin/env bash
#
# Restore a ZZZKR backup into this project folder (./data and .env).
# Works with archives from scripts/backup.sh and with a moved install's export.
#
# Usage (from the project folder, app stopped):
#   scripts/restore-backup.sh zzzkr-backup-<time>.tar.gz [--force]
#
# Every check runs before anything is changed. --force replaces an existing
# database; the old files are moved to data/replaced-<time>-XXXX/ first, never
# deleted.

set -euo pipefail
cd "$(dirname "$0")/.."

die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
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
# Set KEY=VALUE in a dotenv file, adding the line when it is missing.
env_set() {
  # Anything beyond plain characters is written single-quoted, which Compose reads literally (no $ or # handling).
  # awk reads the value from the environment, so characters like & | and backslashes are written as they are.
  set -- "$1" "$2" "$3"
  case "$2" in
    *"'"*) die "the value for $1 contains a single quote; set it in .env by hand" ;;
    *[!A-Za-z0-9_./:,*@+=-]*) set -- "$1" "'$2'" "$3" ;;
  esac
  if grep -Eq "^[[:space:]]*$1[[:space:]]*=" "$3"; then
    K="$1" V="$2" awk 'BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"] } $0 ~ "^[[:space:]]*" k "[[:space:]]*=" { print k "=" v; next } { print }' "$3" > "$3.tmp" &&
      cat "$3.tmp" > "$3" && rm -f "$3.tmp"
  else
    # Start on a new line even when the file's last line has no newline.
    if [ -s "$3" ] && [ -n "$(tail -c 1 "$3")" ]; then printf '\n' >> "$3"; fi
    printf '%s=%s\n' "$1" "$2" >> "$3"
  fi
}

archive="${1:-}"
force="${2:-}"
[ -n "$archive" ] && [ -f "$archive" ] || die "usage: scripts/restore-backup.sh <backup.tar.gz> [--force]"
umask 077

# The app must be stopped. If Docker is installed but the check itself fails
# (no permission on the Docker socket, broken compose file), stop rather than guess.
# The container is named "zzzkr" (docker-compose.yml), so ask Docker directly: this works with or
# without .env (moving .env aside does not stop a running container). Plain `docker ps` lists running,
# paused and restarting containers, all of which still use the database.
if command -v docker >/dev/null 2>&1; then
  running="$(docker ps --filter 'name=^/zzzkr$' -q 2>&1)" || \
    die "could not check whether the app is running: $running"
  [ -z "$running" ] || die "the app is running. Stop it first: docker stop zzzkr"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
tar xzf "$archive" -C "$tmp"
src="$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -1)"
[ -n "$src" ] && [ -f "$src/data/zzzkr.sqlite3" ] || die "no data/zzzkr.sqlite3 inside $archive"

# The key the backup's secrets were encrypted with: APP_SECRET_KEY from its
# zzzkr.env, else its data/.secret_key.
backup_key="$(env_get APP_SECRET_KEY "$src/zzzkr.env")"
if [ -z "$backup_key" ] && [ -f "$src/data/.secret_key" ]; then backup_key="$(tr -d '\n' < "$src/data/.secret_key")"; fi
[ -n "$backup_key" ] || die "the backup has no encryption key (zzzkr.env or data/.secret_key); its Zeekr account could not be read"

# An existing .env decides the key the app will use (APP_SECRET_KEY wins over
# the key file). It must match the backup's.
if [ -f .env ]; then
  current_key="$(env_get APP_SECRET_KEY .env)"
  if [ -n "$current_key" ] && [ "$current_key" != "$backup_key" ]; then
    die ".env has a different APP_SECRET_KEY from the backup. Put the backup's key in .env (or remove .env to use the backup's), then run this again."
  fi
fi

# Who the container runs as (PUID/PGID). Without root the files end up owned by
# you, so that must be the same user.
target_env=".env"; [ -f .env ] || target_env="$src/zzzkr.env"
puid="$(env_get PUID "$target_env")"; pgid="$(env_get PGID "$target_env")"
if [ "$(id -u)" != "0" ] && [ -f .env ] && [ -n "$puid" ] && [ "$puid" != "$(id -u)" ]; then
  die ".env runs the app as PUID=$puid but you are $(id -u). Run this as root (sudo), or set PUID/PGID in .env to $(id -u)/$(id -g)."
fi

existing="$(find data -maxdepth 1 \( -name 'zzzkr.sqlite3*' -o -name 'companion.sqlite3*' \) 2>/dev/null || true)"
if [ -n "$existing" ] && [ "$force" != "--force" ]; then
  die "data/ already has a database. Re-run with --force to replace it (the old files are kept in data/replaced-<time>-XXXX/)."
fi

# The key is written into .env only when .env has none (an existing .env without one, or a backup whose
# key came from data/.secret_key). Such a key must be writable; check now, before anything changes.
key_target=".env"; [ -f .env ] || key_target="$src/zzzkr.env"
if [ -z "$(env_get APP_SECRET_KEY "$key_target")" ]; then
  case "$backup_key" in *"'"*) die "the backup's key contains a single quote; add APP_SECRET_KEY to .env by hand, then run this again" ;; esac
fi

# ---- all checks passed: from here on, files change -------------------------

if [ -n "$existing" ]; then
  aside="$(mktemp -d "data/replaced-$(date +%Y%m%d-%H%M%S)-XXXX")"
  printf '%s\n' "$existing" | while read -r f; do mv "$f" "$aside"/; done
  if [ -f data/.secret_key ]; then mv data/.secret_key "$aside"/; fi
  echo "Old data moved to $aside"
fi

if [ -f .env ]; then
  echo "Keeping the existing .env"
  chmod 600 .env   # it holds the encryption key
  [ -n "$(env_get APP_SECRET_KEY .env)" ] || env_set APP_SECRET_KEY "$backup_key" .env
  if [ "$(env_get APP_MODE .env)" != "live" ]; then
    env_set APP_MODE live .env   # the backup is live data; demo mode would open a different database
    echo "Set APP_MODE=live in .env (it was not live, so the restored data would not have been shown)"
  fi
else
  if [ -f "$src/zzzkr.env" ]; then cp "$src/zzzkr.env" .env; else cp .env.example .env; fi
  chmod 600 .env
  env_set APP_MODE live .env
  # Keep the backup's own key line as it was written (its quoting included); only add one when it had none.
  [ -n "$(env_get APP_SECRET_KEY .env)" ] || env_set APP_SECRET_KEY "$backup_key" .env
  env_set COOKIE_SECURE true .env
  env_set TRUSTED_PROXIES '*' .env
  echo "Created .env from the backup"
fi

# Container user: you when not root; otherwise whatever .env says (default 1000).
if [ "$(id -u)" != "0" ]; then
  env_set PUID "$(id -u)" .env
  env_set PGID "$(id -g)" .env
fi
puid="$(env_get PUID .env)"; pgid="$(env_get PGID .env)"
[ -n "$puid" ] || { puid=1000; env_set PUID 1000 .env; }
[ -n "$pgid" ] || { pgid="$puid"; env_set PGID "$pgid" .env; }

mkdir -p data && chmod 700 data   # the database holds locations: readable only by the app's user
cp "$src/data/zzzkr.sqlite3" data/zzzkr.sqlite3
chmod 600 data/zzzkr.sqlite3
if [ "$(id -u)" = "0" ]; then chown -R "$puid:$pgid" data; fi

cat <<EOF

Restored into $(pwd)/data (app runs as $puid:$pgid).

Next:
  1. In .env set ZZZKR_DOMAIN and PUBLIC_URL to this server's HTTPS address.
     Behind Caddy or Tailscale keep COOKIE_SECURE=true and TRUSTED_PROXIES=*.
  2. docker compose --profile https up -d --build      (plain 'up -d --build' behind Tailscale)
  3. Sign in with your existing account. The car link, history and settings come back as they were.
  4. On the phone: install the app again from the new address and turn notifications back on
     (Settings > Alerts > This device). Push subscriptions belong to the old address.
EOF
