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

## Phase 6: secretary AI layer

```bash
npm run build
node dist/cli.js ask "Fix the off-by-one bug in the pagination code"
```

This runs the secretary (a read-only ACP session, `skills/secretary/secretary.md`
as its prompt) to turn the request into a structured plan (title, description,
priority, skills, reasoning) as strict JSON, retrying once if the first
response isn't parseable. The plan is persisted immediately — a task is
created, a worktree+branch is set up, selected skills are attached and
injected, everything is recorded as events (`SECRETARY_PLAN_CREATED`,
`WORKTREE_CREATED`, `SKILL_ATTACHED`, ...) — and only then is the working
agent launched in that worktree with the plan's description as its first
prompt. Verified end-to-end against the real bridge: a natural-language bug
report produced a correct code fix, committed to the task's isolated worktree.

## Phase 7: completion detection and notifications

After the working agent's turn ends, `TaskCompletionCoordinator` decides what
happens next — never treating "the agent is waiting for input" as done:

- if any permission request is still pending approval → `WAITING_USER`
  (never `DONE`)
- else if the agent changed a file matching the repo's `forbidden_paths` →
  `FAILED`
- else if the turn's `stopReason` wasn't `end_turn` → `FAILED`
- else if `test_command` (from `.keitra/repository.yaml`) is configured and
  exits non-zero → `FAILED`
- otherwise → `DONE`

Add to a repo's `.keitra/repository.yaml`:
```yaml
test_command: "npm test"
forbidden_paths: ["**/.env", "secrets/**"]
```

Permission requests (ACP `session/request_permission`) go through
`ApprovalService`: known-safe commands (`git status`, `git diff`, `git log`,
`ls`, `cat`, `echo`, `pwd`, `grep`) are auto-approved; anything else moves the
task to `WAITING_USER`, sends a macOS notification (`osascript`), and blocks
until resolved from another terminal:

```bash
node dist/cli.js approval:list <task-id>
node dist/cli.js approval:grant <approval-id>
node dist/cli.js approval:deny <approval-id>
```

(There's no daemon yet — Phase 8 — so the blocked `ask` process must still be
running; it polls the `approvals` table for the decision.) On `DONE`/`FAILED`,
the secretary is asked for a completion summary (per its skill's "完了報告の
形式") which is saved as a message and recorded as `COMPLETION_SUMMARY_CREATED`.

Two real findings from testing against the actual ACP bridge, both documented
in [docs/acp-observed-schema.md](./docs/acp-observed-schema.md):
- ACP's `session/set_mode("plan")` is **not** used for the secretary, even
  though it sounds like the obvious "read-only" mode — it makes Claude Code
  end its turn via a built-in "present plan for approval" tool instead of
  plain text, which breaks the JSON-only output contract. Read-only behavior
  is enforced only via the skill's prompt instructions (a soft MVP trade-off).
- The working agent needs *some* permission-request handler, or any tool call
  requiring approval (e.g. an MCP tool) is auto-denied by `ClaudeCodeAdapter`'s
  default and the agent silently stalls. Phase 6 auto-approves everything
  (acceptable since the agent only touches its own isolated worktree); a real
  approval queue is Phase 7's job.

## Phase 8: Ink TUI

```bash
npm run build
node dist/cli.js tui
```

Layout (per the implementation plan's 5-pane design):

```
┌──────────────────────┬──────────────┐
│ 会話 / ログ          │ タスク一覧   │
├──────────────────────┼──────────────┤
│ タスク詳細           │ Agent一覧    │
├──────────────────────┴──────────────┤
│ 入力欄                              │
└─────────────────────────────────────┘
```

Keybindings: `↑`/`↓` or `j`/`k` select a task, `Tab` cycles the
会話/ログ pane between secretary / agent / raw-event-log views, `i` focuses
the input bar (submit with `Enter`, `Esc` to cancel), `q` or `Ctrl+C` quits.

The TUI never talks to ACP directly — it only polls `KeitraCore`'s
repositories (`taskService.list()`, `events`, `messageService`, `sessions`)
on a fixed 200ms interval via `usePolling()`, and only the last 200 lines of
any log/conversation are kept. This means a flood of ACP events can't make
the UI stutter: React re-renders at most once per tick no matter how fast
the underlying SQLite rows change, satisfying the plan's "batch render,
don't re-render raw events directly" requirement. Because all state lives in
SQLite, restarting the TUI shows exactly where things left off — there is no
separate in-memory TUI state to lose.

Submitting a request from the input bar does **not** run `ask` in the TUI's
own process. It spawns `keitra ask ...` as a **detached, unref'd child
process** and immediately returns — closing the TUI does not kill it, and
its progress becomes visible next time anything polls the DB (in the TUI or
via `task:show`). This is a deliberate scope cut: the plan's Phase 8 goal
("TUIを閉じても担当AIの処理が継続する（Daemon分離）") literally asks for a
daemon, but a real daemon (a supervised long-running process the TUI attaches
to over IPC, surviving reboots, restartable independent of any single `keitra`
invocation) is a substantially bigger undertaking than fits here. The
detached-subprocess approach gets the same *user-visible* behavior — closing
the TUI doesn't stop in-flight work — without that infrastructure. A proper
daemon is likely needed before Phase 9's concurrency limits can be enforced
globally (right now, two separate `keitra ask` processes have no shared view
of "how many agents are currently running").
