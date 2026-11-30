#!/usr/bin/env bash
# Fresh local Directus for the theatre example: env file, bootstrap, schema, seed data, permissions
# and a member user. Run once; `setup.sh --reset` deletes the database and uploads and starts over.
# THEATRE_DIR and THEATRE_PORT (default: this directory, 8056) put the instance elsewhere, for verify.sh.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

dir="${THEATRE_DIR:-$here}"
env="$dir/.env"

# The app's own .env (examples/theatre/.env), for the default instance only: the Vite plugin and
# `pnpm check` generate the app's schema from this Directus with it. DIRECTUS_TOKEN has no PUBLIC_
# prefix, so SvelteKit never exposes it to the browser; it's the static admin token write_env sets.
app_env="$here/../.env"
if [[ -z "${THEATRE_DIR:-}" && ! -e "$app_env" ]]; then
	printf 'PUBLIC_DIRECTUS_URL=http://localhost:%s\nDIRECTUS_TOKEN=theatre-admin-token\n' "${THEATRE_PORT:-8056}" >"$app_env"
	echo "wrote $app_env"
fi

if [[ "${1:-}" == --reset ]]; then rm -rf "$dir/data.db" "$dir/uploads"; fi
if [[ -e "$dir/data.db" ]]; then
	echo "$dir/data.db exists, nothing to do (setup.sh --reset starts over)"
	exit 0
fi
if [[ ! -e "$env" ]]; then write_env "$env" "$dir" "${THEATRE_PORT:-8056}"; fi
mkdir -p "$dir/uploads"

cli "$env" bootstrap
cli "$env" schema apply --yes "$here/snapshot.json"

trap stop_api EXIT
start_api "$env" "$dir/api.log"
API="$(env_value "$env" PUBLIC_URL)"
TOKEN="$(env_value "$env" ADMIN_TOKEN)"

echo "seeding"
for c in venues people shows show_credits performances; do
	req POST "/items/$c" "$(jq -c ".$c" "$here/seed.json")" >/dev/null
done

# Every permission is limited to the fields synced to the app, so email and budget stay server only.
synced() { jq -c --arg c "$1" '[.fields[] | select(.collection == $c and ((.meta.sync // []) | index("app"))) | .field]' "$here/snapshot.json"; }
allow() { # allow POLICY COLLECTION ACTION [FILTER]
	req POST /permissions "{\"policy\":\"$1\",\"collection\":\"$2\",\"action\":\"$3\",\"fields\":$(synced "$2"),
		\"permissions\":${4:-null}}" >/dev/null
}
published='{"status":{"_eq":"published"}}'
show_published='{"show":{"status":{"_eq":"published"}}}'

echo "public read permissions"
public=abf8a154-5b1c-4a46-ac9c-7300570f4f17 # the built-in Public policy
allow "$public" venues read
allow "$public" people read
allow "$public" shows read "$published"
allow "$public" show_credits read "$show_published"
allow "$public" performances read "$show_published"

echo "member role, policy and user"
member=$(req POST /policies '{"name":"Member","icon":"theater_comedy","app_access":false,"admin_access":false}' | jq -r .data.id)
for c in venues people shows show_credits performances; do allow "$member" "$c" read; done
allow "$member" shows update
for c in show_credits performances; do
	for action in create update delete; do allow "$member" "$c" "$action"; done
done
role=$(req POST /roles '{"name":"Member","icon":"theater_comedy"}' | jq -r .data.id)
req POST /access "{\"role\":\"$role\",\"policy\":\"$member\"}" >/dev/null
req POST /users "{\"email\":\"member@example.com\",\"password\":\"member-password\",\"first_name\":\"Demo\",\"last_name\":\"Member\",\"role\":\"$role\"}" >/dev/null

echo "done: start it with examples/theatre/directus/start.sh ($API, admin@example.com / admin-password)"
