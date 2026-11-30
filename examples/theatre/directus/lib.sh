# Shared helpers for the theatre Directus scripts. Source it; it sets $root (repo), $here (this dir).
# The API always runs from source with CONFIG_PATH pointing at our own env file; api/.env is never used.

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
api_pid=""

# write_env FILE DIR PORT: a fresh env file with random KEY and SECRET, the database in DIR.
write_env() {
	cat >"$1" <<EOF
KEY=$(openssl rand -hex 16)
SECRET=$(openssl rand -hex 32)
DB_CLIENT=sqlite3
DB_FILENAME=$2/data.db
STORAGE_LOCAL_ROOT=$2/uploads
PORT=$3
PUBLIC_URL=http://localhost:$3
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=admin-password
ADMIN_TOKEN=theatre-admin-token
CORS_ENABLED=true
CORS_ORIGIN=http://localhost:5173
CORS_CREDENTIALS=true
WEBSOCKETS_ENABLED=true
TELEMETRY=false
EOF
}

# env_value FILE NAME: one value from an env file.
env_value() { sed -n "s/^$2=//p" "$1" | tail -n 1; }

# cli ENV_FILE ARGS...: the Directus CLI against that env file.
cli() {
	local env="$1"
	shift
	(cd "$root/api" && CONFIG_PATH="$env" pnpm --silent cli "$@")
}

# start_api ENV_FILE LOG: start the API in the background (own process group) and wait for /server/ping.
start_api() {
	local url
	url="$(env_value "$1" PUBLIC_URL)"
	setsid bash -c 'cd "$1" && exec env NODE_ENV=development SERVE_APP=false CONFIG_PATH="$2" pnpm exec tsx src/start.ts' \
		_ "$root/api" "$1" >"$2" 2>&1 &
	api_pid=$!
	for _ in $(seq 1 120); do
		curl -sf "$url/server/ping" >/dev/null && return 0
		kill -0 "$api_pid" 2>/dev/null || break
		sleep 1
	done
	echo "the API did not start; last log lines:" >&2
	tail -n 40 "$2" >&2
	return 1
}

stop_api() {
	if [[ -n "$api_pid" ]] && kill -0 "$api_pid" 2>/dev/null; then
		kill -- "-$api_pid" 2>/dev/null || kill "$api_pid" 2>/dev/null || true
		wait "$api_pid" 2>/dev/null || true
	fi
	api_pid=""
}

# req METHOD PATH [JSON]: an admin REST call against $API with $TOKEN; prints the body, fails on non-2xx.
req() {
	local out code
	out=$(curl -s -w '\n%{http_code}' -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
		-X "$1" "$API$2" ${3:+--data-binary "$3"})
	code=${out##*$'\n'}
	[[ $code == 2* ]] || {
		echo "$1 $2 -> $code: ${out%$'\n'*}" >&2
		return 1
	}
	printf '%s' "${out%$'\n'*}"
}
