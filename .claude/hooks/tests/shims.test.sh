#!/usr/bin/env bash
# Checks scripts/agent-bin: the PATH shims must refuse what guard-bash.sh blocks and run
# everything else unchanged.   .claude/hooks/tests/shims.test.sh
set -uo pipefail
WT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
MAIN=$(dirname "$(git -C "$WT" rev-parse --path-format=absolute --git-common-dir)")
export PATH="$WT/scripts/agent-bin:$PATH"
hash -r
fails=0

expect() { # expect <ok|BLOCK> <dir> <cmd...>
	local want=$1 dir=$2 got=ok
	shift 2
	out=$(cd "$dir" && "$@" 2>&1)
	grep -q 'BLOCKED by' <<<"$out" && got=BLOCK
	if [ "$got" = "$want" ]; then echo "pass  $want  $*"; else echo "FAIL  expected $want, got $got  $*"; fails=$((fails + 1)); fi
}

expect BLOCK "$WT" npm install
expect BLOCK "$WT" yarn add left-pad
expect BLOCK "$WT" git push --force origin nothing
expect BLOCK "$WT" git push upstream nothing
expect BLOCK "$WT" pnpm changeset
expect ok "$WT" git status --short
expect ok "$WT" pnpm --version
[ "$MAIN" != "$WT" ] && expect BLOCK "$MAIN" git commit -m x --allow-empty --dry-run

[ "$(command -v git)" = "$WT/scripts/agent-bin/git" ] || { echo "FAIL  shim not first on PATH"; fails=$((fails + 1)); }

[ "$fails" = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
