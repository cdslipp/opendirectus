#!/usr/bin/env bash
# Start an agent on a task worktree, in its own herdr workspace.
#
#   scripts/herdr-task.sh <type>/<name> [--kind K] [--model M] [--focus] [-- <prompt>]
#
#   --kind   claude (default), opencode, agy, codex
#   --model  claude: haiku | sonnet | opus.  agy/codex: their own model id.
#            opencode: flash | glm (default) | kimi | kimi-pro, or any opencode-go/<id>.
#
# Creates the worktree with scripts/worktree.sh (or reuses it), opens it as a herdr
# workspace, starts the agent in that workspace's root pane, and sends the prompt with
# the standard finish-up footer appended. The agent is named after the worktree directory
# (fix/foo -> fix-foo). Run inside herdr. Workflow and rules: agents/herdr.md
#
# Don't pipe this into `head`: SIGPIPE kills it between creating the worktree and
# starting the agent. Redirect to /dev/null instead.
set -euo pipefail

die() {
	echo "herdr-task: $*" >&2
	exit 1
}

[ "${HERDR_ENV:-}" = 1 ] || die "not inside herdr (HERDR_ENV is unset)"
command -v jq >/dev/null || die "jq is required"

usage="usage: scripts/herdr-task.sh <type>/<name> [--kind claude|opencode|agy|codex] [--model M] [--focus] [-- <prompt>]"
branch=${1:-}
[ -n "$branch" ] || die "$usage"
shift

kind=claude
model=
focus=--no-focus
prompt=
while [ $# -gt 0 ]; do
	case $1 in
		--kind) kind=${2:-}; shift 2 ;;
		--model) model=${2:-}; shift 2 ;;
		--focus) focus=--focus; shift ;;
		--) shift; prompt="$*"; break ;;
		*) die "unknown argument '$1' - $usage" ;;
	esac
done

guarded=1
case $kind in
	claude | opencode) ;;
	agy | codex)
		guarded=0
		echo "herdr-task: note - $kind gets only the PATH shim guards, not the edit guards, so it must not commit" >&2
		;;
	*) die "--kind must be claude, opencode, agy or codex" ;;
esac

# OpenCode Go short names, pinned here because OpenCode's own default keeps changing.
opencode_model() {
	case $1 in
		flash) echo opencode-go/glm-5.3-flash ;;    # mechanical edits, run-and-report
		glm) echo opencode-go/glm-5.3 ;;            # default workhorse
		kimi) echo opencode-go/kimi-k2.7-code ;;    # second opinion, careful code
		kimi-pro) echo opencode-go/kimi-k3.1-pro ;; # hardest tasks only
		*/*) echo "$1" ;;
		*) die "unknown OpenCode model '$1' - use flash, glm, kimi, kimi-pro or opencode-go/<id>" ;;
	esac
}

agent_args=()
opencode_config=
case $kind in
	opencode)
		# Interactive OpenCode has no --model flag. It reads OPENCODE_CONFIG_CONTENT, but
		# only with --standalone: the shared background service never sees this env.
		model=$(opencode_model "${model:-glm}")
		opencode_config="{\"model\":\"$model\"}"
		agent_args=(--standalone)
		;;
	claude)
		# auto mode: no permission prompts for routine work; the guards still apply.
		agent_args=(--permission-mode auto)
		[ -n "$model" ] && agent_args+=(--model "$model")
		;;
	*) [ -n "$model" ] && agent_args=(--model "$model") ;;
esac

script_dir=$(cd "$(dirname "$0")" && pwd)
worktree="$script_dir/worktree.sh"

if ! dir=$("$worktree" path "$branch" 2>/dev/null); then
	"$worktree" new "$branch" >&2
	dir=$("$worktree" path "$branch")
fi
name=$(basename "$dir")

if herdr agent get "$name" >/dev/null 2>&1; then
	die "an agent named '$name' is already running - talk to it with: herdr agent prompt $name \"...\""
fi

# herdr opens worktrees only from the repository's main checkout; from a linked worktree
# it fails with linked_worktree_source.
main_checkout=$(dirname "$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir)")
opened=$(herdr worktree open --cwd "$main_checkout" --path "$dir" --label "$name" "$focus")
pane=$(jq -r '.result.root_pane.pane_id' <<<"$opened")
[ -n "$pane" ] && [ "$pane" != null ] || die "herdr worktree open gave no root pane: $opened"

# Pane environment, set before the agent starts so it inherits it:
# - scripts/agent-bin first on PATH: git/npm/yarn/bun/pnpm shims that run guard-bash.sh,
#   the only guard OpenCode 2.x, Codex and agy honour (OpenCode 2.x plugins cannot
#   intercept tool calls).
# - OPENCODE_CONFIG_CONTENT picks the OpenCode model (see opencode_model above).
pane_env="export PATH='$dir/scripts/agent-bin':\"\$PATH\""
[ -n "$opencode_config" ] && pane_env="$pane_env OPENCODE_CONFIG_CONTENT='$opencode_config'"
herdr pane run "$pane" "$pane_env; echo pane-env-\$((40 + 2))" >/dev/null # match output, not the typed line
herdr pane wait-output "$pane" --match pane-env-42 --timeout 10000 >/dev/null
sleep 1 # let the shell return to its prompt; agent start needs an idle prompt

herdr agent start "$name" --kind "$kind" --pane "$pane" --timeout 60000 -- "${agent_args[@]}" >/dev/null

# Every prompt ends with the same finish-up rules, so no coordinator has to remember them.
# Keep blocked command names out of this text: the guards scan the whole command line.
if [ "$guarded" = 1 ]; then
	finish="commit your work on branch $branch with a conventional commit message (feat:, fix:, chore: and so on). Do not push, merge or open a pull request: the coordinator reviews and merges."
else
	finish="leave your changes uncommitted: the coordinator reviews the diff and commits it."
fi
footer="

---
Ground rules: you are in the task worktree $dir on branch $branch. Stay in it. Use pnpm only. Workspace packages are prebuilt in dist/; after changing a package, rebuild it with pnpm --filter <package> build before testing anything that imports it. Do not run interactive commands, and skip changesets.
When you finish: run the tests for what you changed (pnpm --filter <package> test) and run pnpm exec eslint and pnpm exec prettier --check on the files you touched, then $finish
End with a short report: what changed, the commit SHA if any, each check you ran and its result, and anything left open. If you need a decision only a human can make, stop and ask instead of guessing."

# A TUI can report ready before its input box takes keystrokes, so confirm the prompt
# started work and retry once.
send_first_prompt() {
	herdr agent prompt "$name" "$prompt$footer" --wait --until working --until blocked --until done \
		--timeout 20000 >/dev/null 2>&1
}
if [ -n "$prompt" ]; then
	send_first_prompt || { sleep 3 && send_first_prompt; } \
		|| die "agent started but did not take the prompt; send it with: herdr agent prompt $name \"...\""
fi

cat <<DONE
started: $name ($kind${model:+, $model}) in pane $pane
  dir:    $dir
  read:   herdr agent read $name --source recent-unwrapped --lines 80
  prompt: herdr agent prompt $name "..."
  wait:   herdr agent wait $name --until idle --until done --until blocked
  merge:  scripts/worktree.sh merge $branch
DONE
