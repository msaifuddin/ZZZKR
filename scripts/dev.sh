#!/usr/bin/env bash
# Run the backend (demo mode) and the Vite dev server together.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
(cd "$root/backend" && HOST="${HOST:-127.0.0.1}" APP_MODE="${APP_MODE:-demo}" DATA_DIR="$root/data" .venv/bin/python -m app.main) &
backend=$!
trap 'kill $backend' EXIT
cd "$root/frontend" && npm run dev
