# Keitra

Terminal-based manager for AI coding agents (Claude Code, Codex CLI) via the
Agent Client Protocol (ACP). See [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)
for the phased implementation plan.

## Development

```bash
npm install
npm test        # run unit tests
npm run typecheck
npm run lint
npm run build
```

## Phase 1: CLI bootstrap

```bash
npm run build
node dist/cli.js init      # creates ~/.keitra/{keitra.db,config.yaml}
node dist/cli.js doctor    # checks Node version, claude CLI, DB connectivity
```

Use `--data-dir <path>` on either command to use a directory other than `~/.keitra`.

## Phase 2: ACP client (Claude Code)

```bash
npm run build
node dist/cli.js agent:test "1+1は?"
```

This spawns `@zed-industries/claude-code-acp` as a child process, speaks
JSON-RPC 2.0 over stdio, and streams the response. Every `session/update`
notification for the session is logged to
`~/.keitra/logs/<sessionId>.jsonl`. See
[docs/acp-observed-schema.md](./docs/acp-observed-schema.md) for the
real message shapes this was built against.

Note: the ACP bridge refuses to start if it detects `CLAUDECODE=1` in its
environment (i.e. it thinks it's nested inside another Claude Code session).
`ClaudeCodeAdapter`/`AcpClient` always strip that and related `CLAUDE_CODE_*`
env vars from the child process, so this works even when Keitra itself is
being run from inside a Claude Code session.

## Phase 3: task and event management

```bash
npm run build
node dist/cli.js task:create "Fix login bug" -d "users cannot log in with SSO"
node dist/cli.js task:list
node dist/cli.js task:show <task-id>
node dist/cli.js task:show <task-id> --events   # full, time-ordered event history
node dist/cli.js task:cancel <task-id> -r "duplicate of #10"
```

Every status/priority change and cancellation is recorded as an append-only
row in `task_events` (UPDATE/DELETE are rejected by SQLite triggers). Invalid
status transitions (e.g. `QUEUED` → `DONE`) throw `InvalidTransitionError`
before anything is written. `TaskService.resolveInstructions()` implements
the instruction-priority rule (`user_direct` > `task_description` >
`repository_default` > `secretary`) and records both the raw instructions and
the resolution as events.

## Phase 4: Git worktree management

```bash
npm run build
node dist/cli.js task:create "Fix login bug" --repo-path /path/to/repo
# -> creates branch keitra/task-<id>-<slug> and a worktree at
#    <worktree_root>/<repo-name>/TASK-<id>, recorded as WORKTREE_CREATED
node dist/cli.js task:cancel <task-id> --repo-path /path/to/repo
# -> removes the worktree, records WORKTREE_REMOVED, clears branch/worktree
#    fields on the task
```

Pass `--no-worktree` to `task:create` to skip worktree creation. Worktree
creation is idempotent (re-running against an existing worktree/branch is a
no-op) and safe against a dirty repository (uncommitted changes in the main
checkout don't block creating a worktree elsewhere). Per-repository settings
(`base_branch`, `default_skills`, `path_rules`) live in
`<repo>/.keitra/repository.yaml`.

## Phase 5: skill management and injection

```bash
npm run build
node dist/cli.js skill:list                      # loads skills/**/*.md, prints the catalog
node dist/cli.js task:create "Fix login bug" --repo-path /path/to/repo
# -> if the repo's .keitra/repository.yaml lists default_skills, they are
#    attached automatically and written into the new worktree's .keitra/
node dist/cli.js skill:attach <task-id> <skill-name> -r "why"
node dist/cli.js skill:detach <task-id> <skill-name> -r "why"
```

Skills are Markdown files with YAML frontmatter (`skills/common/typescript-style.md`
is a working example). `skillSelector` picks skills in priority order —
explicit user selection, then the repository's `default_skills`, then
`path_rules` matched against changed files — without duplicates. Every
attach/detach is recorded in `task_skills` (full history, nothing is deleted)
and emits `SKILL_ATTACHED`/`SKILL_DETACHED` events. `skillInjector` writes
`.keitra/task.md`, `.keitra/runtime-instructions.md`, and one file per
attached skill into the task's worktree.
