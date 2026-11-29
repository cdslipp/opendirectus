# shellcheck shell=bash
# Sourced by the guard hooks and scripts/worktree.sh. One place for the layout:
#
#   opendirectus/                          main checkout, pinned to the integration branch
#   opendirectus-worktrees/<type>-<name>/  one task worktree per branch
#
# The integration branch defaults to camVersion; override per clone with
#   git config opendirectus.integration <branch>
# See agents/herdr.md.

integration_branch() {
	git -C "${1:-.}" config --get opendirectus.integration 2>/dev/null || echo camVersion
}

# checkout_root <path> [cwd]: git toplevel containing <path>; the file need not exist yet.
checkout_root() {
	local p=$1 cwd=${2:-$PWD}
	case "$p" in /*) ;; *) p="$cwd/$p" ;; esac
	while [ ! -d "$p" ] && [ "$p" != / ]; do p=$(dirname "$p"); done
	git -C "$p" rev-parse --show-toplevel 2>/dev/null || printf '%s\n' "${CLAUDE_PROJECT_DIR:-$PWD}"
}

# is_main_checkout <dir>: true for the repository's main checkout (not a linked worktree).
is_main_checkout() {
	local gd cd
	gd=$(git -C "$1" rev-parse --path-format=absolute --git-dir 2>/dev/null) || return 1
	cd=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
	[ "$gd" = "$cd" ]
}

# main_checkout <dir>: path of the repository's main checkout.
main_checkout() {
	dirname "$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)"
}

# worktrees_home <dir>: where task worktrees live, a sibling of the main checkout.
worktrees_home() {
	local main
	main=$(main_checkout "$1")
	echo "$(dirname "$main")/$(basename "$main")-worktrees"
}
