#!/usr/bin/env bash
# Server setup for the sync e2e: collections with sync flags, data, and a limited non-admin user.
# Run against a freshly bootstrapped API; E2E_API (or E2E_PORT) and E2E_TOKEN override the
# defaults, so run.sh can point it at a different port.
set -euo pipefail
API="${E2E_API:-http://localhost:${E2E_PORT:-8077}}"
TOKEN="${E2E_TOKEN:-e2e-token}"
H=(-H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')

req() { # req METHOD PATH JSON -> prints response
	local out
	out=$(curl -s -w '\n%{http_code}' "${H[@]}" -X "$1" "$API$2" ${3:+-d "$3"})
	local code=${out##*$'\n'}
	[[ $code == 2* ]] || { echo "$1 $2 -> $code: ${out%$'\n'*}" >&2; exit 1; }
	printf '%s' "${out%$'\n'*}"
}

req POST /collections '{"collection":"authors","schema":{},"meta":{},"fields":[{"field":"id","type":"integer","schema":{"is_primary_key":true,"has_auto_increment":true},"meta":{"hidden":true}}]}' >/dev/null
req POST /fields/authors '{"field":"name","type":"string","meta":{"sync":["app"]}}' >/dev/null

req POST /collections '{"collection":"articles","schema":{},"meta":{},"fields":[{"field":"id","type":"uuid","schema":{"is_primary_key":true},"meta":{"special":["uuid"],"hidden":true}}]}' >/dev/null
req POST /fields/articles '{"field":"title","type":"string","meta":{"sync":["app"]}}' >/dev/null
req POST /fields/articles '{"field":"published","type":"boolean","schema":{"default_value":false},"meta":{"sync":["app"]}}' >/dev/null
req POST /fields/articles '{"field":"tags","type":"csv","meta":{"special":["cast-csv"],"sync":["app"]}}' >/dev/null
req POST /fields/articles '{"field":"rating","type":"integer","meta":{"sync":["app"]}}' >/dev/null
req POST /fields/articles '{"field":"author","type":"integer","meta":{"special":["m2o"],"sync":["app"]},"schema":{}}' >/dev/null
req POST /relations '{"collection":"articles","field":"author","related_collection":"authors"}' >/dev/null
req POST /fields/articles '{"field":"internal_notes","type":"text","meta":{}}' >/dev/null

req POST /items/authors '[{"name":"Ada"},{"name":"Grace"}]' >/dev/null
req POST /items/articles '[
 {"id":"00000000-0000-4000-8000-000000000001","title":"Hello","published":true,"tags":["a","b"],"rating":5,"author":1,"internal_notes":"secret"},
 {"id":"00000000-0000-4000-8000-000000000002","title":"Draft","published":false,"rating":1,"author":2},
 {"id":"00000000-0000-4000-8000-000000000003","title":"World","published":true,"rating":3,"author":2}
]' >/dev/null

# Reader: sees published articles only, every field except rating; may update titles; reads authors.
policy=$(req POST /policies '{"name":"reader","app_access":false,"admin_access":false}' | jq -r .data.id)
req POST /permissions "{\"policy\":\"$policy\",\"collection\":\"articles\",\"action\":\"read\",\"fields\":[\"id\",\"title\",\"published\",\"tags\",\"author\",\"internal_notes\"],\"permissions\":{\"published\":{\"_eq\":true}}}" >/dev/null
req POST /permissions "{\"policy\":\"$policy\",\"collection\":\"articles\",\"action\":\"update\",\"fields\":[\"title\"],\"permissions\":{\"published\":{\"_eq\":true}}}" >/dev/null
req POST /permissions "{\"policy\":\"$policy\",\"collection\":\"authors\",\"action\":\"read\",\"fields\":[\"*\"]}" >/dev/null
role=$(req POST /roles '{"name":"reader"}' | jq -r .data.id)
req POST /access "{\"role\":\"$role\",\"policy\":\"$policy\"}" >/dev/null
req POST /users "{\"email\":\"reader@example.com\",\"password\":\"reader-password\",\"role\":\"$role\",\"token\":\"reader-token\"}" >/dev/null
echo "setup done; policy $policy"
