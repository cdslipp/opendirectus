#!/usr/bin/env bash
# Task worktrees: one task, one branch, one checkout.
#
#   opendirectus/                          main checkout, pinned to the integration branch
#   opendirectus-worktrees/<type>-<name>/  one per task, branched from the integration branch
#
# The worktrees sit beside the main checkout, not inside it, so the root eslint, prettier
# and vitest runs never see them. Rationale and the agent workflow: agents/herdr.md
set -euo pipefail
. "$(dirname "$0")/../.claude/hooks/lib/repo.sh"

usage() {
	cat <<'USAGE'
usage: scripts/worktree.sh <command>

  new <type>/<name>        Create a task worktree on a new branch from the local
                           integration branch, copy .worktreeinclude files into it,
                           pnpm install, and copy every built dist/ from the main checkout.
                           An existing local branch is checked out instead.
  path <type>/<name>       Print a task worktree's directory.
  list                     Show every checkout and its branch.
  merge <type>/<name>      Merge a task branch into the integration branch, in the main
                           checkout (--no-ff). Refuses if either tree has uncommitted work.
  rm <type>/<name>         Remove a clean task worktree; delete its branch once merged.
USAGE
}

die() {
	echo "worktree: $*" >&2
	exit 1
}

HERE=$(cd "$(dirname "$0")" && pwd)
MAIN=$(main_checkout "$HERE")
HOME_DIR=$(worktrees_home "$HERE")
INTEGRATION=$(integration_branch "$MAIN")

task_dir() { echo "$HOME_DIR/${1//\//-}"; }

check_name() {
	[[ $1 =~ ^(feat|fix|chore|docs|refactor|test|perf|build)/[a-z0-9][a-z0-9._-]*$ ]] \
		|| die "branch must be <feat|fix|chore|docs|refactor|test|perf|build>/<short-name>, got '$1'"
}

# Copy the gitignored files listed in .worktreeinclude (plain paths and shell globs).
copy_includes() {
	local from=$1 to=$2 line file rel
	[ -f "$from/.worktreeinclude" ] || return 0
	while IFS= read -r line || [ -n "$line" ]; do
		line=${line%%#*}
		line=${line//[[:space:]]/}
		[ -z "$line" ] && continue
		for file in "$from"/$line; do
			[ -f "$file" ] || continue
			rel=${file#"$from"/}
			mkdir -p "$(dirname "$to/$rel")"
			cp -p "$file" "$to/$rel"
			echo "  copied $rel"
		done
	done <"$from/.worktreeinclude"
}

# Workspace packages resolve each other through dist/, so tests fail in a fresh checkout
# until everything is built. A full build takes minutes; copying the main checkout's
# builds takes seconds. A worker that changes a package rebuilds that one package.
copy_builds() {
	local from=$1 to=$2 d n=0
	while IFS= read -r d; do
		d=${d#"$from"/}
		[ -d "$to/$(dirname "$d")" ] || continue
		rm -rf "${to:?}/$d"
		cp -a --reflink=auto "$from/$d" "$to/$d"
		n=$((n + 1))
	done < <(find "$from" -path "$from/node_modules" -prune -o -path '*/node_modules' -prune \
		-o -type d -name dist -print -prune)
	echo "  copied $n dist/ builds from $from"
}

cmd_new() {
	local branch=${1:-}
	check_name "$branch"
	local dir
	dir=$(task_dir "$branch")
	[ -e "$dir" ] && die "$dir already exists"
	mkdir -p "$HOME_DIR"

	if git -C "$MAIN" show-ref --verify --quiet "refs/heads/$branch"; then
		git -C "$MAIN" worktree add "$dir" "$branch"
	else
		# --no-track: a bare push or pull must never target the integration branch.
		git -C "$MAIN" worktree add --no-track -b "$branch" "$dir" "$INTEGRATION"
	fi

	copy_includes "$MAIN" "$dir"
	(cd "$dir" && pnpm install --frozen-lockfile --prefer-offline)
	copy_builds "$MAIN" "$dir"
	# pnpm links a workspace package's bin only if its target exists, and dist/ arrived after
	# the first install, so link again now (offline, a second or two).
	(cd "$dir" && pnpm install --frozen-lockfile --offline >/dev/null)

	cat <<DONE

ready: $dir
  branch: $branch (from $INTEGRATION)
  merge:  scripts/worktree.sh merge $branch
DONE
}

cmd_path() {
	local branch=${1:-} dir
	check_name "$branch"
	dir=$(task_dir "$branch")
	[ -d "$dir" ] || die "no worktree for $branch (expected $dir)"
	echo "$dir"
}

clean() { [ -z "$(git -C "$1" status --porcelain --untracked-files=normal)" ]; }

cmd_merge() {
	local branch=${1:-} dir
	check_name "$branch"
	git -C "$MAIN" show-ref --verify --quiet "refs/heads/$branch" || die "no branch $branch"
	[ "$(git -C "$MAIN" branch --show-current)" = "$INTEGRATION" ] \
		|| die "main checkout is not on $INTEGRATION"
	clean "$MAIN" || die "main checkout has uncommitted changes"
	dir=$(task_dir "$branch")
	if [ -d "$dir" ]; then clean "$dir" || die "$dir has uncommitted changes - commit them first"; fi
	git -C "$MAIN" merge --no-ff --no-edit "$branch"
	echo "merged $branch into $INTEGRATION; remove it with: scripts/worktree.sh rm $branch"
}

cmd_rm() {
	local branch=${1:-} dir
	check_name "$branch"
	dir=$(task_dir "$branch")
	if [ -d "$dir" ]; then
		clean "$dir" || die "$dir has uncommitted changes"
		git -C "$MAIN" worktree remove "$dir"
		echo "removed $dir"
	fi
	if git -C "$MAIN" merge-base --is-ancestor "$branch" "$INTEGRATION" 2>/dev/null; then
		git -C "$MAIN" branch -d "$branch"
	else
		echo "kept branch $branch: not merged into $INTEGRATION"
	fi
}

case ${1:-} in
	new) cmd_new "${2:-}" ;;
	path) cmd_path "${2:-}" ;;
	list) git -C "$MAIN" worktree list ;;
	merge) cmd_merge "${2:-}" ;;
	rm) cmd_rm "${2:-}" ;;
	-h | --help | help | '') usage ;;
	*) usage >&2; exit 1 ;;
esac
