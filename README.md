# Keitra

[日本語版 README](./README.ja.md)

Terminal-based manager for AI coding agents (Claude Code, Codex CLI) via the
Agent Client Protocol (ACP). See [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)
for the phased implementation plan; the "Phase N" sections further down go
into the rationale and real-world findings behind each part. This section is
the practical "how do I actually use this" guide.

## Quick start

```bash
npm install
npm run build
npm link              # makes the `keitra` command available on your PATH
                       # (or just run `node dist/cli.js <command>` instead)

keitra init            # one-time setup: creates ~/.keitra/{keitra.db,config.yaml}
keitra doctor           # sanity-checks Node version, `claude` CLI, DB

cd /path/to/your/repo
keitra                  # talk to the secretary, like typing `claude`
keitra tui              # the card view of every task
keitra ask "Fix the off-by-one bug in the pagination code"
```

Running `keitra` with no subcommand opens the conversation with the secretary
(starting keitrad in the background if it isn't running). `keitra ask`
does a single task in one shot from the shell: the secretary plans the
task, a branch + git worktree are created, applicable skills are attached,
the working agent (Claude Code by default) runs in that isolated worktree,
and the task is marked DONE/FAILED/WAITING_USER based on real completion
checks — not just "the agent stopped talking".

## Command reference

| Command | What it does |
|---|---|
| `keitra init` | Create `~/.keitra/{keitra.db,config.yaml}` |
| `keitra doctor` | Check Node version, `claude` CLI, DB connectivity |
| `keitra ask "<request>" [--agent claude-code\|codex]` | Plan + run a task end-to-end |
| `keitra task:create "<title>" [-d <desc>] [-p <priority>]` | Create a task manually (with worktree, unless `--no-worktree`) |
| `keitra task:list` | List all tasks |
| `keitra task:list --archived` | List archived tasks |
| `keitra task:show <id> [--events]` | Show a task, optionally its full event history |
| `keitra task:run <id> [--request <text>]` | Run a saved task through the secretary + working agent |
| `keitra task:archive <id>` / `task:unarchive` | Hide/restore a task without deleting its history |
| `keitra task:cancel <id> [-r <reason>]` | Cancel a task and remove its worktree |
| `keitra skill:list` | List the skill catalog (`skills/**/*.md`) |
| `keitra skill:attach <taskId> <skillName>` / `skill:detach` | Manually attach/detach a skill |
| `keitra approval:list <taskId>` | List a task's pending approvals |
| `keitra approval:grant <approvalId>` / `approval:deny` | Resolve a pending approval from another terminal |
| `keitra queue:process` | Resume tasks queued because agent capacity was full |
| `keitra` | Talk to the secretary (starts keitrad if needed) |
| `keitra tui` | Launch the card view of every task |
| `keitra calendar:add <outlook\|google\|icloud> [url]` | Add a published calendar's ICS address to the config and check it can be read |
| `keitra calendar:check [--hours n]` | Read the configured calendars and list what's coming up |
| `keitra agent:test "<message>"` | Low-level: one raw round-trip to Claude Code over ACP |
| `keitra init --repo <path> [--runtime host\|container]` | Write `.keitra/repository.yaml` for a repo (suggests `container` when Docker answers) |
| `keitra daemon start` / `daemon stop` / `daemon status` | Start / stop / inspect keitrad, the background process |
| `keitra chat "<message>"` | Talk to the secretary (needs keitrad); with no message, show the recent conversation |
| `keitra task:diff <id> [--stat]` | Show a container task's verified changes |
| `keitra task:checkout <id> [-b <branch>]` | Create a local branch from the verified result (doesn't switch to it) |
| `keitra outbound:list [taskId]` / `outbound:show <id>` | List / show proposed pushes and PRs |
| `keitra outbound:approve <id>` / `outbound:deny <id>` | Approve and run / decline a proposed push and PR |
| `keitra container:test "<message>"` | Low-level: one round-trip to the agent inside a worker container |

Every command accepts `--data-dir <path>` (default `~/.keitra`) and most
accept `--repo-path <path>` (default: current directory). Run
`keitra <command> --help` for a command's full option list.

Repository-specific settings — which skills apply by default, which test
command gates completion, which paths are off-limits — live in
`<repo>/.keitra/repository.yaml`; see the Phase 4/5/7 sections below for the
format.

## Secretary mode (develop in containers, verify outside, publish to GitHub)

You talk to one secretary. Workers develop in a Docker container per task, Keitra verifies the
result from the outside, and only after your approval does it push and open a pull request.

```bash
docker build -t keitra/worker:latest docker/worker   # worker image (once)
cd /path/to/your/repo
keitra init --repo .        # runtime: container when Docker answers
keitra                      # talk to the secretary; keitrad starts in the background
```

In that screen you just type:

- **Several requests at once:** "fix the login validation, and add tests for the date helper" becomes
  two tasks, each in its own container, running side by side (up to `max_running_agents`; the rest
  wait their turn).
- **"How's it going?":** the secretary answers for every task at once: what's running, what waits on
  you, what finished or failed.
- **When something finishes:** the secretary tells you in the conversation, and a desktop
  notification pops up (macOS, or Linux with `notify-send`; `desktop_notifications: false` turns it off).
- **Your schedule:** with a calendar set up (below), it says "the standup starts in 10 minutes".
- **Approvals:** what waits on you stays above the input line. `/show 3` to read a push/PR proposal,
  `/approve 3` to push and open the PR, `/deny 3` to decline. `/status` shows everything at once
  without waiting for the secretary; also `/tasks`, `/clear`, `/tui`, `/help`, `/exit`.
- **Input:** Tab completes commands, ↑↓ history, ←→ and Ctrl+A/E move, Ctrl+W/U delete, a trailing
  `\` before Enter adds a line. Work in flight and the next calendar event stay at the bottom.

Closing the screen leaves the secretary and the tasks running; `keitra daemon stop` stops them.

How it flows:

1. **Secretary:** takes the conversation and creates tasks with Keitra's tools. It can only call
   `keitra_` tools: it can't edit files or run commands, and there is no tool that approves anything.
2. **Development:** a worker commits inside the task's container. Code goes in as a bundle; the
   container never gets GitHub credentials or a git remote, only model auth (`CLAUDE_CODE_OAUTH_TOKEN`).
3. **Verification:** the result comes out as a bundle into `refs/keitra/incoming/<task id>`, and
   `test_command` is re-run in a separate container with no network, along with the forbidden-path
   check. Failing tests go back to the worker with the log (`auto_retry`).
4. **Review:** the agents in `review.reviewers` review the diff; blocking findings go back to the worker.
5. **GitHub:** the push and PR are prepared as a proposal and the card shows "waiting for approval".
   Only `/approve <id>` typed in the conversation screen, `a` in the TUI (`v` to read it, `d` to
   decline) or `keitra outbound:approve <id>` makes Keitra push and open a draft PR. Saying "go ahead"
   to the secretary is not an approval.

keitrad tells the secretary when a task finishes or needs you, and the secretary reports briefly.
Without keitrad, the TUI and `task:run` work as before.

Example `.keitra/repository.yaml`:

```yaml
runtime: container
test_command: npm test
container:
  setup_command: npm ci
auto_retry:
  max_attempts: 2          # retry up to twice when verification fails (0 turns it off)
review:
  reviewers: [codex, copilot]   # claude-code / codex / copilot / gemini / your own
  block_on: must
publish:
  mode: propose_pr         # none keeps results local
  draft: true
```

Custom reviewer CLIs can only be defined in `~/.keitra/config.yaml` (a repository's config can't
name a host command):

```yaml
reviewers:
  my-reviewer:
    command: my-review-cli
    args: ["--prompt", "{prompt}"]
```

### Calendar

#### Outlook

1. Open Outlook on the web (outlook.office.com or outlook.live.com), then the gear > **Calendar** > **Shared calendars**.
2. Under **Publish a calendar**, pick the calendar and **Can view titles and locations** or **Can view all details**,
   then **Publish**. With "Can view when I'm busy" every event just says Busy, so the secretary can't say what's next.
3. Copy the **ICS** link (not the HTML one).
4. Run this and paste the address when asked. Leaving it off the command line keeps it out of your shell history.

   ```sh
   keitra calendar:add outlook
   ```

   If it can be read, you see how many events are in the next 7 days and what's next, and it's saved to
   `~/.keitra/config.yaml`. If not, nothing is saved. If keitrad is running, restart it (`keitra daemon stop`, then `keitra`).

Work accounts may have calendar publishing turned off by an admin. Outlook's Windows time zone names
("Tokyo Standard Time") are understood. Changes in Outlook can take a while to show up in the ICS feed.

#### Other calendars, or several at once

`keitra calendar:add google` and `keitra calendar:add icloud` work the same way; run it as many times as you like and
all events are read together. For an ICS file or a command, edit `~/.keitra/config.yaml` and check with `keitra calendar:check`:

```yaml
calendar:
  remind_minutes_before: 10
  sources:
    - type: outlook    # added with keitra calendar:add outlook (above)
      url: https://outlook.office365.com/owa/calendar/.../calendar.ics
    - type: google     # Settings > your calendar > "Secret address in iCal format"
      url: https://calendar.google.com/calendar/ical/.../basic.ics
    - type: icloud     # Calendar > share > Public Calendar (webcal:// is fine)
      url: webcal://p01-caldav.icloud.com/published/2/...
    - type: ics        # any .ics file or URL
      path: ~/calendars/work.ics
    - type: command    # anything that prints [{"title","start","end","all_day","location"}] as JSON
      command: /usr/local/bin/my-calendar-export
      args: ["{from}", "{to}"]
```

These addresses work like passwords: keep them in `~/.keitra/config.yaml` only. The secretary sees
event titles and times, never the addresses. Recurring events, time zones and all-day events are
handled; calendars are re-read every `refresh_minutes` (5 by default).

The design is described in [docs/duet-architecture.ja.md](./docs/duet-architecture.ja.md) (Japanese).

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

The input bar is focused on startup: type a request and press `Enter` to
launch it. If a task is selected, input is appended to that task's conversation
and run as a follow-up; otherwise a new task is saved. The left pane shows
agent responses by default, with raw logs available via `Tab`. You can also
click the input bar, task list, or response/log pane to move focus there;
clicking a task row selects that task. Keybindings:
`Enter` focuses the input bar (and sends when the input bar is already focused),
`Esc` moves focus to the task list, `i` returns focus to the input bar,
`n` starts a new unselected task draft, `↑`/`↓` or `j`/`k` select a task,
`r` runs the selected task again, pressing `r` twice quickly or `x` /
`Delete` archives the selected task, `Tab` cycles the 会話/ログ pane between
secretary / agent / raw-event-log views, and `q` or `Ctrl+C` quits.

The TUI never talks to ACP directly — it only polls `KeitraCore`'s
repositories (`taskService.list()`, `events`, `messageService`, `sessions`)
on a fixed 200ms interval via `usePolling()`, and only the last 200 lines of
any log/conversation are kept. This means a flood of ACP events can't make
the UI stutter: React re-renders at most once per tick no matter how fast
the underlying SQLite rows change, satisfying the plan's "batch render,
don't re-render raw events directly" requirement. Because all state lives in
SQLite, restarting the TUI shows exactly where things left off — there is no
separate in-memory TUI state to lose.

Submitting a request from the input bar first saves it as a task and records
the text as a user message in that task's conversation log. The TUI then
spawns `keitra task:run ...` as a **detached, unref'd child process** and
immediately returns — closing the TUI does not kill it, and its progress
becomes visible next time anything polls the DB (in the TUI or via
`task:show`). This is a deliberate scope cut: the plan's Phase 8 goal
("TUIを閉じても担当AIの処理が継続する（Daemon分離）") literally asks for a
daemon, but a real daemon (a supervised long-running process the TUI attaches
to over IPC, surviving reboots, restartable independent of any single `keitra`
invocation) is a substantially bigger undertaking than fits here. The
detached-subprocess approach gets the same *user-visible* behavior — closing
the TUI doesn't stop in-flight work — without that infrastructure. A proper
daemon is likely needed before Phase 9's concurrency limits can be enforced
globally (right now, two separate `keitra ask` processes have no shared view
of "how many agents are currently running").

## Phase 9: concurrency control, Codex, and security

### Concurrency control

```yaml
# ~/.keitra/config.yaml
max_running_agents: 3
max_strong_models: 1
max_tasks_per_repository: 2
```

Turns out no daemon is actually needed for this part: `agent_sessions` in
SQLite is the one piece of state every `keitra` process already agrees on, so
`ConcurrencyGate` enforces these limits correctly across concurrent CLI
invocations just by counting rows with `status IN ('starting','running')`.
`keitra ask` checks the gate right after the worktree/skills are ready
(`PREPARING`); if capacity isn't available, the task **stays** in
`PREPARING` (recorded as `TASK_QUEUED_FOR_CAPACITY`) instead of launching the
agent. Run `keitra queue:process` to scan queued tasks (highest priority
first) and resume whichever now fit under the limits — this stands in for
the daemon-driven auto-resume the plan describes, since there's no background
scheduler (Phase 8) to do it automatically yet.

(MVP note: Keitra always uses one fixed model — Phase 6's "no model
auto-selection" scope cut — so there's no cheap/strong distinction yet;
every running agent counts against both `max_running_agents` and
`max_strong_models`.)

### Codex support

```bash
node dist/cli.js ask "..." --agent codex
```

**No `codex-acp` package exists** (verified: 404 from npm). `codex app-server
--stdio` is Codex's own JSON-RPC protocol, not ACP — different method names
(`thread/start`/`turn/start` instead of `session/new`/`session/prompt`),
different approval-request shape, and a critically different turn-completion
model (the `turn/start` response is just an ack; the real result arrives
later via a `turn/completed` **notification** correlated by `turn.id`).
`codexAdapter.ts` translates all of this to the same `AgentAdapter` interface
`ClaudeCodeAdapter` implements, so `Secretary`/`SecretaryFlow`/
`ApprovalService` work against Codex unmodified. Full protocol research and
the verified request/response transcripts are in
[docs/codex-observed-schema.md](./docs/codex-observed-schema.md). Verified
live against the real `codex` binary (a full initialize → thread/start →
turn/start → streamed response → turn/completed round trip); not yet
exercised through the full `ask` flow end-to-end (real Claude Code secretary
runs in this dev environment take minutes due to onboarding hooks unrelated
to Keitra, and this is orthogonal to the Codex integration itself, which unit
tests cover in detail).

### Security

- **Secret masking**: `ClaudeCodeAdapter`'s JSON Lines transcripts run
  through `maskSecrets()` before being written — API keys (Anthropic, OpenAI,
  GitHub), AWS access key IDs, bearer tokens, and `key=value`-style secrets
  are redacted.
- **Command denylist**: `ApprovalService` checks every Bash-shaped permission
  request against a hard denylist (`rm -rf /`, fork bombs, raw disk writes,
  `curl | sh`-style remote code execution) *before* consulting the
  auto-approve allowlist or asking a human — a match is rejected immediately,
  with no `WAITING_USER` pause and nothing to approve. This is a different
  layer from `approvalPolicy`'s allowlist: the allowlist decides whether to
  *ask*; the denylist decides some things are never allowed regardless of who
  clicks "approve".
- **Path confinement**: `ensureWithinRoot()` is a hard boundary check applied
  to every computed worktree path, so a task can never operate outside the
  configured `worktree_root`, independent of how the path string was built.
