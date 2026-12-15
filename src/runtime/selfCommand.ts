import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * How to start another `keitra` process the same way this one was started:
 * through tsx when running from src/ in development, plain node otherwise.
 */
export function selfCommand(args: string[]): { command: string; args: string[] } {
  const scriptPath = process.argv[1] ?? "";
  const tsxBin = join(PACKAGE_ROOT, "node_modules", ".bin", "tsx");
  const command = scriptPath.endsWith(".ts") && existsSync(tsxBin) ? tsxBin : process.execPath;
  return { command, args: [scriptPath, ...args] };
}
