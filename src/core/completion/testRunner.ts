import { exec } from "node:child_process";

export interface TestRunResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  passed: boolean;
}

/** Runs `command` in `cwd` (a shell command, e.g. "npm test") and captures its result. */
export function runTestCommand(command: string, cwd: string): Promise<TestRunResult> {
  return new Promise((resolve) => {
    exec(command, { cwd }, (error, stdout, stderr) => {
      const exitCode = error && "code" in error && typeof error.code === "number" ? error.code : error ? 1 : 0;
      resolve({ command, exitCode, stdout, stderr, passed: exitCode === 0 });
    });
  });
}
