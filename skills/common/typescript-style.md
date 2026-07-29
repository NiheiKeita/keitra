---
name: typescript-style
description: TypeScript style conventions for this project
pathRules:
  - "src/**/*.ts"
---

# TypeScript style

- Do not use `any`. Validate external input with zod.
- Prefer named exports; avoid default exports.
- Keep files under `src/core/` free of any TUI (Ink/React) imports.
