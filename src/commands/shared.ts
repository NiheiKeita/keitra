import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// This file is src/commands/shared.ts (or dist/commands/shared.js), two levels
// below the package root, so `<here>/../../skills` is `<root>/skills` either way.
export const DEFAULT_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
