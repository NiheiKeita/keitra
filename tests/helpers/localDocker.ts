import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync } from "node:fs";
import type { CommandResult, DockerExecutor } from "../../src/core/container/containerRuntime.js";

const execFileAsync = promisify(execFile);

/**
 * Stands in for Docker: `docker exec` runs the command on the host, with the
 * container's /workspace, /in and /out mapped to temp directories. This lets
 * the whole seed → work → export → import round trip run without a daemon.
 */
export class LocalDocker implements DockerExecutor {
  calls: string[][] = [];
  readonly containers = new Set<string>();
  /** A fixed mapping, or one per container (worker and verify containers need their own /workspace). */
  constructor(private readonly mapping: Record<string, string> | ((container: string) => Record<string, string>)) {}

  private map: Record<string, string> = {};

  private translate(value: string): string {
    // Only whole leading path segments, so "/workspace/.git/info" keeps its "/info".
    return value.replace(/(^|[\s'"])(\/[a-z]+)(?=\/|$|[\s'"])/g, (match, lead: string, dir: string) =>
      dir in this.map ? lead + this.map[dir] : match,
    );
  }

  async run(args: string[]): Promise<CommandResult> {
    this.calls.push(args);
    if (args[0] === "create") {
      this.containers.add(args[args.indexOf("--name") + 1]!);
      return { stdout: "container-id\n", stderr: "", exitCode: 0 };
    }
    if (args[0] === "rm") {
      this.containers.delete(args[args.length - 1]!);
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (args[0] === "inspect") {
      const known = this.containers.has(args[args.length - 1]!);
      return known
        ? { stdout: "", stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "Error: No such container", exitCode: 1 };
    }
    if (args[0] !== "exec") return { stdout: "", stderr: "", exitCode: 0 };
    // exec [-i] -w <dir> [-e NAME]... <container> <command...>
    let i = 1;
    if (args[i] === "-i") i++;
    const workdir = args[i + 1]!;
    i += 2;
    while (args[i] === "-e") i += 2;
    this.map = typeof this.mapping === "function" ? this.mapping(args[i]!) : this.mapping;
    const cwd = this.translate(workdir);
    const [command, ...rest] = args.slice(i + 1).map((a) => this.translate(a));
    mkdirSync(cwd, { recursive: true });
    try {
      const { stdout, stderr } = await execFileAsync(command!, rest, { cwd });
      return { stdout, stderr, exitCode: 0 };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", exitCode: typeof e.code === "number" ? e.code : 1 };
    }
  }
}
