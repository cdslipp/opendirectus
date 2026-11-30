#!/usr/bin/env bash
# Regenerate snapshot.json: build the data model through the REST API on a throwaway Directus (the
# way the Data Model UI would), then export it with `directus schema snapshot --format json`.
# The README's Data model table is the contract; every field is `sync: ["app"]` except people.email
# and shows.budget (server only) and the o2m aliases on shows (no column).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

tmp="$(mktemp -d)"
trap 'stop_api; rm -rf "$tmp"' EXIT
write_env "$tmp/.env" "$tmp" 8058
API=http://localhost:8058
TOKEN=theatre-admin-token

cli "$tmp/.env" bootstrap
start_api "$tmp/.env" "$tmp/api.log"

S='"sync":["app"]'
collection() { # collection NAME ICON TEMPLATE: a collection with a hidden uuid primary key
	req POST /collections "{\"collection\":\"$1\",\"schema\":{},\"meta\":{\"icon\":\"$2\",\"display_template\":\"$3\"},
		\"fields\":[{\"field\":\"id\",\"type\":\"uuid\",\"schema\":{\"is_primary_key\":true,\"length\":36},
		\"meta\":{\"special\":[\"uuid\"],\"interface\":\"input\",\"readonly\":true,\"hidden\":true,$S}}]}" >/dev/null
}
field() { req POST "/fields/$1" "$2" >/dev/null; } # field COLLECTION JSON
m2o() { # m2o COLLECTION FIELD RELATED TEMPLATE ON_DELETE [ONE_FIELD] [REQUIRED]
	local one=null
	[[ -n "${6:-}" ]] && one="\"$6\""
	field "$1" "{\"field\":\"$2\",\"type\":\"uuid\",\"meta\":{\"special\":[\"m2o\"],\"interface\":\"select-dropdown-m2o\",
		\"options\":{\"template\":\"$4\"},\"display\":\"related-values\",\"display_options\":{\"template\":\"$4\"},
		\"required\":${7:-false},$S}}"
	req POST /relations "{\"collection\":\"$1\",\"field\":\"$2\",\"related_collection\":\"$3\",
		\"schema\":{\"on_delete\":\"$5\"},\"meta\":{\"one_field\":$one}}" >/dev/null
}
o2m() { # o2m COLLECTION ALIAS TEMPLATE: the alias side of an m2o, for the item page
	field "$1" "{\"field\":\"$2\",\"type\":\"alias\",\"meta\":{\"special\":[\"o2m\"],\"interface\":\"list-o2m\",
		\"options\":{\"template\":\"$3\"},\"display\":\"related-values\",\"display_options\":{\"template\":\"$3\"}}}"
}
string() { # string COLLECTION FIELD [OPTIONS] [REQUIRED]
	field "$1" "{\"field\":\"$2\",\"type\":\"string\",\"meta\":{\"interface\":\"input\",\"options\":${3:-null},\"required\":${4:-false},$S}}"
}
slug() { # slug COLLECTION: a unique, slugified string
	field "$1" "{\"field\":\"slug\",\"type\":\"string\",\"schema\":{\"is_unique\":true},
		\"meta\":{\"interface\":\"input\",\"options\":{\"slug\":true,\"trim\":true},\"required\":true,$S}}"
}
text() { # text COLLECTION FIELD INTERFACE
	field "$1" "{\"field\":\"$2\",\"type\":\"text\",\"meta\":{\"interface\":\"$3\",$S}}"
}
integer() { field "$1" "{\"field\":\"$2\",\"type\":\"integer\",\"meta\":{\"interface\":\"input\",$S}}"; }
when() { # when COLLECTION FIELD TYPE
	field "$1" "{\"field\":\"$2\",\"type\":\"$3\",\"meta\":{\"interface\":\"datetime\",\"display\":\"datetime\",$S}}"
}

collection venues place '{{name}} ({{city}})'
string venues name null true
slug venues
string venues city
integer venues capacity
text venues address input-multiline
text venues description input-rich-text-md

collection people person '{{full_name}}'
string people full_name null true
slug people
string people pronouns '{"placeholder":"she/her, they/them…"}'
text people bio input-rich-text-md
field people '{"field":"email","type":"string","meta":{"interface":"input","options":{"iconRight":"mail"},"note":"Server only: never synced"}}'

collection shows theater_comedy '{{title}}'
string shows title null true
slug shows
field shows "{\"field\":\"status\",\"type\":\"string\",\"schema\":{\"default_value\":\"draft\",\"is_nullable\":false},
	\"meta\":{\"interface\":\"select-dropdown\",\"options\":{\"choices\":[{\"text\":\"Draft\",\"value\":\"draft\"},{\"text\":\"Published\",\"value\":\"published\"}]},
	\"display\":\"labels\",\"display_options\":{\"choices\":[{\"text\":\"Draft\",\"value\":\"draft\",\"foreground\":\"#18222F\",\"background\":\"#D3DAE4\"},
	{\"text\":\"Published\",\"value\":\"published\",\"foreground\":\"#FFFFFF\",\"background\":\"#6644FF\"}]},\"width\":\"half\",$S}}"
text shows description input-rich-text-md
when shows opening_date date
when shows closing_date date
m2o shows venue venues '{{name}}' 'SET NULL'
o2m shows credits '{{person.full_name}}: {{role}}'
o2m shows performances '{{starts_at}}'
field shows '{"field":"budget","type":"decimal","schema":{"numeric_precision":10,"numeric_scale":2},"meta":{"interface":"input","options":{"iconLeft":"attach_money"},"note":"Server only: never synced"}}'

collection show_credits badge '{{person.full_name}}: {{role}}'
m2o show_credits show shows '{{title}}' CASCADE credits true
m2o show_credits person people '{{full_name}}' CASCADE '' true
string show_credits role null true
field show_credits "{\"field\":\"department\",\"type\":\"string\",\"meta\":{\"interface\":\"select-dropdown\",
	\"options\":{\"choices\":[{\"text\":\"Cast\",\"value\":\"Cast\"},{\"text\":\"Creative\",\"value\":\"Creative\"},{\"text\":\"Production\",\"value\":\"Production\"}]},
	\"display\":\"labels\",\"width\":\"half\",$S}}"
integer show_credits billing_order

collection performances event '{{show.title}}: {{starts_at}}'
m2o performances show shows '{{title}}' CASCADE performances true
field performances "{\"field\":\"starts_at\",\"type\":\"dateTime\",\"meta\":{\"interface\":\"datetime\",\"display\":\"datetime\",\"required\":true,$S}}"
m2o performances venue venues '{{name}}' 'SET NULL'
field performances "{\"field\":\"sold_out\",\"type\":\"boolean\",\"schema\":{\"default_value\":false,\"is_nullable\":false},
	\"meta\":{\"special\":[\"cast-boolean\"],\"interface\":\"boolean\",\"display\":\"boolean\",\"width\":\"half\",$S}}"
text performances notes input-multiline

cli "$tmp/.env" schema snapshot --yes --format json "$here/snapshot.json"
(cd "$root" && pnpm exec prettier --write examples/theatre/directus/snapshot.json >/dev/null)
echo "wrote $here/snapshot.json"
