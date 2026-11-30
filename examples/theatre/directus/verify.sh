#!/usr/bin/env bash
# Check the theatre backend end to end: setup.sh into a temp directory (port 8057, so a running dev
# instance is left alone), start the API, and assert what guests and members get from /local-first.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

tmp="$(mktemp -d)"
trap 'stop_api; rm -rf "$tmp"' EXIT
THEATRE_DIR="$tmp" THEATRE_PORT=8057 bash "$here/setup.sh"
start_api "$tmp/.env" "$tmp/api.log"
API=http://localhost:8057

failed=0
check() { # check DESCRIPTION EXPECTED ACTUAL
	if [[ "$2" == "$3" ]]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; failed=1; fi
}
get() { curl -sf ${2:+-H "Authorization: Bearer $2"} "$API$1"; } # get PATH [TOKEN]

member=$(curl -sf -H 'Content-Type: application/json' -d '{"email":"member@example.com","password":"member-password"}' \
	"$API/auth/login" | jq -r .data.access_token)

guest_changes=$(get '/local-first/app/changes?since=0')
guest_shows=$(get /local-first/app/rows/shows)
guest_credits=$(get /local-first/app/rows/show_credits)
guest_people=$(get /local-first/app/rows/people)
member_changes=$(get '/local-first/app/changes?since=0' "$member")
member_shows=$(get /local-first/app/rows/shows "$member")
member_people=$(get /local-first/app/rows/people "$member")

check "guest changes: only published shows upserted" '["published","published","published"]' \
	"$(jq -c '[.data.changes[] | select(.collection == "shows" and .action == "upsert") | .item.status]' <<<"$guest_changes")"
check "guest changes: draft show arrives as a delete" '["delete"]' \
	"$(jq -c '[.data.changes[] | select(.key == "30000000-0000-4000-8000-000000000004") | .action]' <<<"$guest_changes")"
check "guest rows/shows: published only" '["published","published","published"]' \
	"$(jq -c '[.data.items[].status]' <<<"$guest_shows")"
check "guest rows/show_credits: none of the draft's" 16 "$(jq '.data.items | length' <<<"$guest_credits")"
check "guest rows/people: all ten" 10 "$(jq '.data.items | length' <<<"$guest_people")"
check "member rows/shows: draft included" '["draft","published","published","published"]' \
	"$(jq -c '[.data.items[].status] | sort' <<<"$member_shows")"
check "member changes: draft upserted" '["upsert"]' \
	"$(jq -c '[.data.changes[] | select(.key == "30000000-0000-4000-8000-000000000004") | .action]' <<<"$member_changes")"

all="$guest_changes$guest_shows$guest_people$member_changes$member_shows$member_people"
check "budget never in /local-first" 0 "$(grep -c '"budget"\|48500' <<<"$all" || true)"
check "email never in /local-first" 0 "$(grep -c '"email"\|@example.com' <<<"$all" || true)"
check "collaborative editing is on" true \
	"$(get /settings theatre-admin-token | jq .data.collaborative_editing_enabled)"
check "member reads other members' names" '["Demo","Second"]' \
	"$(get '/users?fields=first_name&sort=first_name' "$member" |
		jq -c '[.data[].first_name | select(. == "Demo" or . == "Second")]')"
other=$(curl -gsf -H 'Authorization: Bearer theatre-admin-token' \
	"$API/users?filter[email][_eq]=member2@example.com&fields=id" | jq -r '.data[0].id')
code() { curl -gs -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $member" "$API$1"; } # code PATH, as member
check "member reads another user's name" 200 "$(code "/users/$other?fields=first_name,last_name")"
check "member may not read another user's email" 403 "$(code "/users/$other?fields=email")"
check "member may not filter users by email" 403 "$(code '/users?filter[email][_eq]=member2@example.com&fields=id')"
everyone=$(get '/users?fields=*' "$member")
check "no email in anything a member gets from /users" 0 "$(grep -c '"email"\|@example.com' <<<"$everyone" || true)"
check "guest reads no users" 403 "$(curl -s -o /dev/null -w '%{http_code}' "$API/users")"
check "admin still sees the budget" 48500 \
	"$(get /items/shows/30000000-0000-4000-8000-000000000001 theatre-admin-token | jq -c .data.budget)"

status() { curl -s -o /dev/null -w '%{http_code}' -X "$1" -H 'Content-Type: application/json' ${4:+-H "Authorization: Bearer $4"} -d "$3" "$API$2"; }
check "member may create a performance" 200 \
	"$(status POST /items/performances '{"show":"30000000-0000-4000-8000-000000000004","starts_at":"2027-10-24T14:00:00"}' "$member")"
check "member may not edit a venue" 403 "$(status PATCH /items/venues/10000000-0000-4000-8000-000000000001 '{"name":"x"}' "$member")"
check "guest may not edit a show" 403 "$(status PATCH /items/shows/30000000-0000-4000-8000-000000000001 '{"title":"x"}')"

exit "$failed"
