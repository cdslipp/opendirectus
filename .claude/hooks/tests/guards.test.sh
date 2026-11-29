#!/usr/bin/env bash
# Checks the guard hooks against commands and paths they must allow or block.
#   .claude/hooks/tests/guards.test.sh        (from a task worktree)
set -uo pipefail
HOOKS=$(cd "$(dirname "$0")/.." && pwd)
WT=$(git -C "$HOOKS" rev-parse --show-toplevel)
MAIN=$(dirname "$(git -C "$WT" rev-parse --path-format=absolute --git-common-dir)")
fails=0

run() { # run <expect ok|BLOCK> <script> <json>
	local got=ok
	printf '%s' "$3" | "$HOOKS/$2" >/dev/null 2>&1
	[ $? = 2 ] && got=BLOCK
	if [ "$got" = "$1" ]; then echo "pass  $1  $4"; else echo "FAIL  expected $1, got $got  $4"; fails=$((fails + 1)); fi
}
cmd() { run "$1" guard-bash.sh "$(jq -nc --arg c "$3" --arg d "$2" '{cwd:$d,tool_input:{command:$c}}')" "[$(basename "$2")] $3"; }
path() { run "$1" guard-paths.sh "$(jq -nc --arg p "$2" --arg d "$WT" '{cwd:$d,tool_input:{file_path:$p}}')" "path ${2#"$WT"/}"; }

cmd ok "$WT" 'pnpm --filter @directus/api test'
cmd BLOCK "$WT" 'npm install'
cmd BLOCK "$WT" 'pnpm changeset'
cmd BLOCK "$WT" 'git push --force origin x'
cmd BLOCK "$WT" 'git push origin +x'
cmd ok "$WT" 'git push -u origin fix/foo'
cmd BLOCK "$WT" 'git push upstream fix/foo'
cmd BLOCK "$WT" 'git push origin camVersion'
cmd BLOCK "$WT" 'gh pr create --repo directus/directus'
cmd ok "$WT" "git commit -m 'fix: x'"
cmd ok "$WT" "cat <<'X'
npm install and git push --force are only text here
X"
cmd ok "$WT" "grep -c '^KEY=' api/.env"
cmd BLOCK "$WT" 'cat api/.env'
cmd ok "$WT" 'cat > /tmp/x/e2e.env'
cmd BLOCK "$WT" 'head -n 3 api/.env.local'
cmd ok "$WT" 'cat api/.env.example'
cmd BLOCK "$WT" 'rm -rf api/src'
cmd ok "$WT" 'rm -rf node_modules'

if [ "$MAIN" != "$WT" ]; then
	cmd BLOCK "$MAIN" "git commit -m x"
	cmd ok "$MAIN" 'git merge --no-ff fix/foo'
	cmd ok "$MAIN" "cd $WT && git commit -m x"
	cmd BLOCK "$MAIN" 'git switch -c foo'
	cmd BLOCK "$MAIN" 'git checkout main'
	cmd ok "$MAIN" 'git checkout -- file.ts'
fi

path BLOCK "$WT/api/.env"
path ok "$WT/api/.env.example"
path BLOCK "$WT/api/dist/x.js"
path BLOCK "$WT/pnpm-lock.yaml"
path ok "$WT/api/src/app.ts"
path ok "$WT/new/dir/file.ts"

[ "$fails" = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
