#!/usr/bin/env bash
# PreToolUse guard for Bash, run by Claude Code and (via .opencode/plugins/guards.js) by
# OpenCode. Exit 2 blocks the command. See agents/herdr.md.
set -uo pipefail

input=$(cat)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // empty')
[ -z "$cmd" ] && exit 0

# Strip heredoc bodies before scanning: text that *mentions* a blocked command (a commit
# message, a doc) is data, not a command.
scan=$(printf '%s\n' "$cmd" | awk '
  {
    if (skip) { if ($0 == delim || $0 ~ "^[ \t]*" delim "[ \t]*$") skip = 0; next }
    line = $0
    if (match(line, /<<-?[ \t]*'"'"'?"?[A-Za-z_][A-Za-z0-9_]*'"'"'?"?/)) {
      d = substr(line, RSTART, RLENGTH)
      gsub(/^<<-?[ \t]*/, "", d); gsub(/['"'"'"]/, "", d)
      delim = d; skip = 1
    }
    print line
  }
')
[ -z "${scan//[[:space:]]/}" ] && exit 0

block() {
	cat >&2 <<MSG
BLOCKED by .claude/hooks/guard-bash.sh

  reason:  $1

$2
MSG
	exit 2
}

has() { printf '%s' "$scan" | grep -Eq "$1"; }

. "$(dirname "$0")/lib/repo.sh"
cwd=$(printf '%s' "$input" | jq -r '.cwd // empty')
here=${cwd:-${CLAUDE_PROJECT_DIR:-$PWD}}
integration=$(integration_branch "$here")
moves_dir=0
has '(^|[;&|[:space:]])cd[[:space:]]|git[[:space:]]+-C[[:space:]]' && moves_dir=1
in_main=0
[ "$moves_dir" = 0 ] && is_main_checkout "$here" && in_main=1

# --- wrong package manager -------------------------------------------------
if has '(^|[;&|[:space:]])(npm|yarn|bun)[[:space:]]+(i|install|add|ci|run|exec)([[:space:]]|$)'; then
	block "This monorepo uses pnpm only." \
		"Use pnpm: pnpm install, pnpm --filter @directus/api test, pnpm add -w <pkg>.
A second package manager writes a second lockfile. See AGENTS.md > Common Commands."
fi

# --- interactive commands that hang a worker pane --------------------------
if has '(^|[;&|[:space:]])pnpm[[:space:]]+changeset([[:space:]]|$)'; then
	block "'pnpm changeset' is interactive and hangs an agent pane." \
		"This fork does not release yet, so skip the changeset. If one is wanted, write the
.changeset/<name>.md file directly."
fi

# --- force push ------------------------------------------------------------
if has 'git[[:space:]]+push([[:space:]]|.*)(--force([^-]|$)|--force-with-lease|-f([[:space:]]|$)|[[:space:]]\+[A-Za-z0-9_/.-]+)'; then
	block "Force-pushing can destroy work that is already on the server." \
		"Merge the integration branch into yours instead of rebasing a pushed branch."
fi

# --- anything aimed at upstream Directus -----------------------------------
if has 'git[[:space:]]+push[[:space:]]+([^;&|]*[[:space:]])?upstream([[:space:]]|$)' \
	|| has 'gh[[:space:]].*(directus/directus)'; then
	block "'upstream' is directus/directus, the real Directus project." \
		"Nothing from this fork goes there from an agent. Push only to origin."
fi

# --- pushing shared branches -----------------------------------------------
if has "git[[:space:]]+push[[:space:]].*origin[[:space:]]+(main|$integration)([[:space:]]|$)"; then
	block "main and $integration are shared branches; agents don't push them." \
		"Cameron pushes the integration branch. Commit on your task branch and report back."
fi

# --- committing or switching branch in the main checkout -------------------
# The main checkout stays on the integration branch and only takes merges. Finishing a
# conflicted merge with 'git commit' is allowed (MERGE_HEAD exists).
if [ "$in_main" = 1 ] && has 'git[[:space:]]+commit([[:space:]]|$)' \
	&& ! git -C "$here" rev-parse -q --verify MERGE_HEAD >/dev/null; then
	block "The main checkout is pinned to '$integration' and takes only merges." \
		"Do the work in a task worktree:
  scripts/worktree.sh new <type>/<name>     or     scripts/herdr-task.sh <type>/<name>
then merge it here with: scripts/worktree.sh merge <type>/<name>"
fi

if [ "$in_main" = 1 ]; then
	switch_to=$(printf '%s' "$scan" | grep -Eo 'git[[:space:]]+(switch|checkout)[[:space:]]+[^;&|]*' | head -1)
	target=$(printf '%s' "$switch_to" | awk '{print $3}')
	if printf '%s' "$switch_to" | grep -Eq '[[:space:]](-c|-C|--create|-b|-B|--orphan|--detach)([[:space:]]|$)' \
		|| { [ -n "$target" ] && [ "$target" != "$integration" ] && [ "${target#-}" = "$target" ] \
			&& git -C "$here" show-ref --verify --quiet "refs/heads/$target"; }; then
		block "The main checkout stays on '$integration'." \
			"Give the branch its own worktree: scripts/worktree.sh new <type>/<name>"
	fi
fi

# --- printing secrets ------------------------------------------------------
# Reads only: `cat > x.env` (a write) is fine, and so is the committed `.env.example`.
if has '(cat|less|more|head|tail|bat|strings|xxd|od)[[:space:]]+[^|;&>]*\.env(\.[A-Za-z0-9_-]+)?([[:space:]]|$)' \
	&& ! has '\.env\.example([[:space:]]|$)'; then
	block "That would print live credentials into the transcript." \
		"To check whether a variable is set without revealing it: grep -c '^VARNAME=' api/.env"
fi

# --- recursive deletes inside the repo -------------------------------------
if has 'rm[[:space:]]+(-[a-zA-Z]*r[a-zA-Z]*[[:space:]]+)+' \
	&& ! has '(^|[[:space:]/])(node_modules|dist|coverage|\.turbo|temp-extension-[^[:space:]]*)(/|[[:space:]]|$)' \
	&& ! has '(/tmp/|\$TMPDIR|\$\{?CLAUDE_[A-Z_]*\}?)'; then
	block "Recursive delete inside the repository." \
		"Remove files with 'git rm <path>' so the removal shows in the diff. Recursive deletes of
node_modules, dist and coverage are allowed."
fi

exit 0
