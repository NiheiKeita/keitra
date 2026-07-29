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
