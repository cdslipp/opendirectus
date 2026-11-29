#!/usr/bin/env bash
# Repeatable end-to-end test for @directus/local-first.
#
# Everything the API needs comes from a throwaway env file in a temp directory (CONFIG_PATH points
# at it; api/.env is never read or written): a fresh sqlite database is bootstrapped, the API is
# started on E2E_PORT (default 8077), e2e/setup.sh seeds collections with sync flags, data and a
# limited reader user through the REST API, the built CLI generates a schema from it, and
# e2e/client.mjs drives a local node:sqlite database through pull, write and push. The API and the
# temp directory are always cleaned up; the script exits with the client's status.
#
# Needs the api and this package built first (pnpm install, then pnpm build, or at least
# pnpm --filter @directus/api build and pnpm --filter @directus/local-first build): the API runs
# from source through tsx, but it and the client import the workspace packages' dist files.
set -euo pipefail

port="${E2E_PORT:-8077}"
api="http://localhost:$port"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
pkg="$root/packages/local-first"

tmp="$(mktemp -d)"
api_pid=""
status=1

cleanup() {
	if [[ -n "$api_pid" ]] && kill -0 "$api_pid" 2>/dev/null; then
		# The API runs in its own process group (setsid), so one kill reaches pnpm, tsx and node.
		kill -- "-$api_pid" 2>/dev/null || kill "$api_pid" 2>/dev/null || true
		wait "$api_pid" 2>/dev/null || true
	fi
	rm -rf "$tmp"
}
trap cleanup EXIT

cat >"$tmp/.env" <<EOF
KEY=$(openssl rand -hex 16)
SECRET=$(openssl rand -hex 32)
DB_CLIENT=sqlite3
DB_FILENAME=$tmp/directus.db
ADMIN_EMAIL=e2e@example.com
ADMIN_PASSWORD=e2e-password
ADMIN_TOKEN=e2e-token
PORT=$port
PUBLIC_URL=$api/
TELEMETRY=false
EOF

echo "bootstrapping the throwaway database"
(cd "$root/api" && CONFIG_PATH="$tmp/.env" pnpm cli bootstrap)

echo "starting the API on $port"
setsid bash -c 'cd "$1" && exec env NODE_ENV=development SERVE_APP=false CONFIG_PATH="$2" pnpm exec tsx src/start.ts' \
	_ "$root/api" "$tmp/.env" >"$tmp/api.log" 2>&1 &
api_pid=$!

echo "waiting for $api/server/ping"
up=""
for _ in $(seq 1 120); do
	if curl -sf "$api/server/ping" >/dev/null; then
		up=1
		break
	fi
	if ! kill -0 "$api_pid" 2>/dev/null; then
		echo "the API exited during startup" >&2
		break
	fi
	sleep 1
done
if [[ "$up" != 1 ]]; then
	echo "--- last api log lines ---" >&2
	tail -n 50 "$tmp/api.log" >&2
	exit 1
fi

echo "seeding collections, data and the reader user"
E2E_API="$api" bash "$pkg/e2e/setup.sh"

echo "generating the schema with the CLI"
DIRECTUS_TOKEN=e2e-token node "$pkg/dist/bin.js" --target app --out "$tmp/schema" --url "$api"

echo "running the client"
status=0
E2E_API="$api" E2E_SCHEMA="$tmp/schema/schema.json" node "$pkg/e2e/client.mjs" || status=$?
exit "$status"
