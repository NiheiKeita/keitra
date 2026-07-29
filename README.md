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
