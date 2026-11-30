#!/usr/bin/env bash
# Fresh local Directus for the theatre example: env file, bootstrap, schema, seed data, permissions,
# two member users and collaborative editing (for presence). Run once; `setup.sh --reset` deletes the database and uploads and starts over.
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
mkdir -p "$dir/uploads"
if [[ ! -e "$env" ]]; then write_env "$env" "$dir" "${THEATRE_PORT:-8056}"; fi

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
allow() { # allow POLICY COLLECTION ACTION [FILTER] [FIELDS]
	req POST /permissions "{\"policy\":\"$1\",\"collection\":\"$2\",\"action\":\"$3\",\"fields\":${5:-$(synced "$2")},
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

echo "member role, policy and users"
member=$(req POST /policies '{"name":"Member","icon":"theater_comedy","app_access":false,"admin_access":false}' | jq -r .data.id)
for c in venues people show_credits performances; do allow "$member" "$c" read; done
# Presence only accepts focus on a field the user may read and update. The new performance form reports
# its focus as the show's `performances` field, so members get that alias on top of the synced fields.
show_fields=$(synced shows | jq -c '. + ["performances"]')
allow "$member" shows read null "$show_fields"
allow "$member" shows update null "$show_fields"
for c in show_credits performances; do
	for action in create update delete; do allow "$member" "$c" "$action"; done
done
# The names behind the initials in presence. Never the email address: that's personal data.
allow "$member" directus_users read null '["id","first_name","last_name"]'
role=$(req POST /roles '{"name":"Member","icon":"theater_comedy"}' | jq -r .data.id)
req POST /access "{\"role\":\"$role\",\"policy\":\"$member\"}" >/dev/null
user() { # user EMAIL PASSWORD FIRST_NAME LAST_NAME
	req POST /users "{\"email\":\"$1\",\"password\":\"$2\",\"first_name\":\"$3\",\"last_name\":\"$4\",\"role\":\"$role\"}" >/dev/null
}
user member@example.com member-password Demo Member
user member2@example.com member2-password Second Person

# Presence uses the collaborative editing WebSocket, which is off until the project setting turns it on.
req PATCH /settings '{"collaborative_editing_enabled":true}' >/dev/null

echo "done: start it with examples/theatre/directus/start.sh ($API, admin@example.com / admin-password)"
