#!/usr/bin/env bash
# PreToolUse guard for Edit/Write/NotebookEdit, run by Claude Code and (via
# .opencode/plugins/guards.js) by OpenCode. Exit 2 blocks the write. See agents/herdr.md.
set -uo pipefail

input=$(cat)
raw_path=$(printf '%s' "$input" | jq -r '.tool_input.file_path // empty')
[ -z "$raw_path" ] && exit 0

. "$(dirname "$0")/lib/repo.sh"
root=$(checkout_root "$raw_path" "$(printf '%s' "$input" | jq -r '.cwd // empty')")
case "$raw_path" in
	"$root"/*) rel="${raw_path#"$root"/}" ;;
	./*) rel="${raw_path#./}" ;;
	*) rel="$raw_path" ;;
esac

block() {
	cat >&2 <<MSG
BLOCKED by .claude/hooks/guard-paths.sh

  path:   $rel
  reason: $1

$2
MSG
	exit 2
}

case "$rel" in
	.env | .env.* | */.env | */.env.*)
		case "$rel" in
			*.env.example) ;;
			*) block "This file holds live credentials." \
				"Agents never edit secrets. Tell Cameron the variable and value to set." ;;
		esac
		;;
	node_modules/* | */node_modules/* | dist/* | */dist/* | coverage/* | */coverage/*)
		block "This is build output or a dependency." \
			"The next build or install overwrites it. Change the source that produces it."
		;;
	pnpm-lock.yaml | */pnpm-lock.yaml)
		block "The lockfile is written by pnpm, not by hand." \
			"Run 'pnpm install' or 'pnpm add' and let pnpm update it."
		;;
esac

exit 0
