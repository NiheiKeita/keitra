import { execFile } from "node:child_process";

export class HostGitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "HostGitError";
  }
}

/** Runs git on the host with an argument array (never a shell string). */
export function hostGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout, stderr) => {
        if (error) {
          reject(new HostGitError(`git ${args.join(" ")} failed in ${cwd}: ${String(stderr).trim()}`, String(stderr)));
          return;
        }
        resolve(String(stdout));
      },
    );
  });
}
