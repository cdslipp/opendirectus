#!/usr/bin/env bash
# Run the theatre Directus (port 8056 by default) with the env file setup.sh wrote. The admin app is
# served at /admin when it's built (pnpm --filter @directus/app build), otherwise the API alone.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

env="${THEATRE_DIR:-$here}/.env"
[[ -e "$env" ]] || { echo "no $env: run setup.sh first" >&2; exit 1; }
serve_app=false
[[ -e "$root/app/dist/index.html" ]] && serve_app=true

cd "$root/api"
exec env NODE_ENV=development SERVE_APP="$serve_app" CONFIG_PATH="$env" pnpm exec tsx src/start.ts
