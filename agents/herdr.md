# herdr: agents working together

[herdr](https://herdr.dev) is a terminal multiplexer that recognises coding agents in its panes. Inside it,
`HERDR_ENV=1` and `HERDR_PANE_ID` are set; outside it, none of this applies. One coordinator agent splits the work and
starts one worker per task, each in its own worktree, branch and herdr workspace.

## Layout

```
opendirectus/                          main checkout, pinned to the integration branch (camVersion)
opendirectus-worktrees/<type>-<name>/  one task worktree per branch, e.g. fix-foo for fix/foo
```

The worktrees sit beside the main checkout, not inside it, so root `eslint .`, `prettier` and vitest never scan them.
The integration branch is `camVersion`. To change it for a clone, run `git config opendirectus.integration <branch>`.

This fork is not in production yet, so for now **there are no PRs**. Workers commit on their task branch. The
coordinator reviews each branch and merges it into `camVersion` locally. Cameron pushes.

## Commands

```sh
scripts/worktree.sh new <type>/<name>     # worktree from local camVersion + api/.env + pnpm install + dist/ copies
scripts/worktree.sh merge <type>/<name>   # --no-ff merge into camVersion, in the main checkout
scripts/worktree.sh rm <type>/<name>      # remove worktree; delete branch once merged
scripts/worktree.sh list | path <type>/<name>

scripts/herdr-task.sh <type>/<name> [--kind claude|opencode|agy|codex] [--model M] [--focus] [-- <prompt>]
```

`herdr-task.sh` creates the worktree (or reuses it) and opens it as a herdr workspace. It starts the agent in that
workspace's root pane and sends the prompt with a standard footer appended. The footer covers: stay in the worktree, use
pnpm, rebuild changed packages, test, lint, commit (or leave uncommitted for unguarded agents), and end with a report.
**The agent's name is the worktree directory** (`fix/foo` → `fix-foo`).

`type` is one of `feat fix chore docs refactor test perf build`.

Workspace packages resolve each other through `dist/`, so a fresh checkout can't run tests until everything is built.
`worktree.sh new` copies every `dist/` from the main checkout, which takes seconds instead of a multi-minute build. That
means **the main checkout's builds must be current**. After merging a change to a package, rebuild it in the main
checkout (`pnpm --filter <pkg> build`).

### Coordinator

```sh
herdr agent list                                    # working | blocked | done | idle | unknown
herdr agent read <name> --source recent-unwrapped --lines 80
herdr agent prompt <name> "..."                     # only once it is idle/done
herdr agent wait <name> --until idle --until done --until blocked --timeout 3600000
```

Flow:

1. Check each task is still open in the code and `git log`; task docs go stale.
2. Launch one worker per task with the cheapest model that fits (below).
3. Run a background `herdr agent wait` over all workers. When one settles, read its final report.
4. Review each branch (`git diff camVersion...<branch>`), ideally with a model other than the writer's. Send findings
   back with `herdr agent prompt`.
5. Merge with `scripts/worktree.sh merge`, run the affected tests on `camVersion`, then `herdr workspace close <id>` and
   `scripts/worktree.sh rm`. Watch for branches that touch the same files and merge those one at a time.
6. Give Cameron a table: branch, what it did, checks, merged or not, anything open.

## Picking the agent and model

| Task                                                     | Launch with                                                             |
| -------------------------------------------------------- | ----------------------------------------------------------------------- |
| Mechanical, fully specified edits; run checks and report | `--kind opencode --model flash`, or `--kind claude --model haiku`       |
| Ordinary scoped fix or feature                           | `--kind opencode` (glm, the default), or `--kind claude --model sonnet` |
| Second opinion, or careful code where GLM struggled      | `--kind opencode --model kimi`                                          |
| Hardest tasks, many files                                | `--kind opencode --model kimi-pro`, or Claude on its default model      |
| Review of another agent's diff                           | any model other than the writer's                                       |

OpenCode Go short names (one shared dollar allowance on the Go plan):

| Name       | Model                        | Req / 5 h | Use for                                     |
| ---------- | ---------------------------- | --------- | ------------------------------------------- |
| `flash`    | `opencode-go/glm-5.3-flash`  | ~6,300    | Doing exactly what it is told               |
| `glm`      | `opencode-go/glm-5.3`        | ~2,600    | Default workhorse                           |
| `kimi`     | `opencode-go/kimi-k2.7-code` | ~1,000    | Different model family; careful (~2.5× glm) |
| `kimi-pro` | `opencode-go/kimi-k3.1-pro`  | ~150      | Hardest tasks only                          |

Skip `kimi-k3` and `grok-4.7`: they cost about what `kimi-pro` does and aren't better. Interactive OpenCode has no
`--model` flag, so the script exports `OPENCODE_CONFIG_CONTENT` in the pane and starts `opencode --standalone`. Without
`--standalone`, the shared background service ignores that environment. Claude workers start with
`--permission-mode auto`.

A small model needs a small, exact prompt: the files, the change, and the command that proves it worked. If writing that
prompt takes as long as the change, do the change.

## Guards

`.claude/hooks/guard-bash.sh` and `guard-paths.sh` run before every Bash and Edit/Write call in Claude Code. Every
worker pane also gets `scripts/agent-bin` first on `PATH`: `git`, `npm`, `yarn`, `bun` and `pnpm` shims that run
`guard-bash.sh` before the real binary. The shims are the only guard OpenCode, Codex and agy get. OpenCode 2.x plugins
(`setup(context)`) have no tool-call hook, so an `.opencode/plugins` guard loads but never fires; checked against
OpenCode 2.4.2 on 2026-11-28. Together they block:

- npm/yarn/bun installs and runs (pnpm only), and the interactive `pnpm changeset`
- force-pushes, anything aimed at the `upstream` remote (directus/directus), and pushing `main` or `camVersion`
- `git commit` and branch switches in the main checkout. Merges are allowed, and so is `git commit` while finishing a
  conflicted merge.
- printing or editing `.env` files, editing `dist/`, `node_modules/`, `coverage/` or `pnpm-lock.yaml`
- recursive deletes in the repo, except build output

Test them with `.claude/hooks/tests/guards.test.sh` and `shims.test.sh`. The shims are a seatbelt, not a sandbox: an
agent that calls `/usr/bin/git` directly goes around them, and nothing outside Claude Code checks edits. OpenCode
workers commit; agy and Codex leave their changes uncommitted, and the coordinator reviews and commits them.

## Rules

- One task, one worktree, one branch. Workers never touch the main checkout.
- Never answer another agent's permission prompt or question. On `blocked`, read the pane and tell Cameron what it's
  waiting for.
- Prompt another agent only to hand it work or pass back review findings. Reading any pane is fine.
- Delegate only work a worker can prove with tests and local data. Anything outward-facing (pushing, MCP servers that
  write, live traffic to shared servers) stays with an agent Cameron is watching.
- Close only what you opened.

## Traps

- Don't pipe `herdr-task.sh` into `head`: SIGPIPE kills it after it creates the worktree and before it starts the agent.
  Redirect to `/dev/null`.
- The guards scan the whole command line, prompt text included. A worker prompt that names a blocked command trips the
  guard on the `herdr-task.sh` call itself, so phrase around it.
- `herdr worktree open` must run from the main checkout (the script does this). From a linked worktree it fails with
  `linked_worktree_source`. Don't use `herdr worktree create`: it puts the checkout elsewhere and skips the setup.
- `herdr agent prompt --wait` doesn't track turns. Wait for `idle`/`done` before sending the next prompt.
