import { execFile } from "node:child_process";

/** Label put on every container Keitra creates, so stray ones can be found and cleaned up. */
export const TASK_LABEL = "keitra.task-id";
export const MANAGED_LABEL = "keitra.managed";

/** Paths inside the container. Host paths never leak into the agent's view. */
export const CONTAINER_WORKSPACE = "/workspace";
/** Read-only drop-off from the host: the seed bundle and injected .keitra files. */
export const CONTAINER_IN = "/in";
/** Writable pick-up for the host: the result bundle. Nothing here is trusted. */
export const CONTAINER_OUT = "/out";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Runs the `docker` CLI. Injected so tests never need a Docker daemon.
 * Arguments are always passed as an array (never through a shell).
 */
export interface DockerExecutor {
  run(args: string[], opts?: { input?: string; timeoutMs?: number }): Promise<CommandResult>;
}

export class DockerCliExecutor implements DockerExecutor {
  constructor(private readonly dockerCommand = "docker") {}

  run(args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<CommandResult> {
    return new Promise((resolve) => {
      const child = execFile(
        this.dockerCommand,
        args,
        { maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs ?? 0 },
        (error, stdout, stderr) => {
          const exitCode =
            error && "code" in error && typeof error.code === "number" ? error.code : error ? 1 : 0;
          resolve({ stdout: String(stdout), stderr: String(stderr), exitCode });
        },
      );
      if (opts.input !== undefined) {
        child.stdin?.end(opts.input);
      }
    });
  }
}

export type ContainerNetwork = "default" | "none";

export interface Mount {
  hostPath: string;
  containerPath: string;
  readOnly: boolean;
}

export interface ContainerSpec {
  name: string;
  image: string;
  taskId: string;
  mounts: Mount[];
  network: ContainerNetwork;
  memory: string;
  cpus: number;
  pidsLimit: number;
  /** Plain (non-secret) env such as GIT_AUTHOR_NAME. Secrets are passed per exec, never at create time. */
  env?: Record<string, string>;
}

export class ContainerPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContainerPolicyError";
  }
}

const FORBIDDEN_MOUNT_SOURCES = [/docker\.sock$/, /^\/var\/run\/docker/, /^\/run\/docker/];
const FORBIDDEN_MOUNT_TARGETS = [/^\/$/, /^\/proc/, /^\/sys/, /^\/dev/, /^\/etc/];

/** Rejects specs that would let the container reach the host's Docker or core system paths. */
export function validateContainerSpec(spec: ContainerSpec): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(spec.name)) {
    throw new ContainerPolicyError(`invalid container name: ${spec.name}`);
  }
  for (const mount of spec.mounts) {
    if (FORBIDDEN_MOUNT_SOURCES.some((p) => p.test(mount.hostPath))) {
      throw new ContainerPolicyError(`mounting ${mount.hostPath} into a worker container is forbidden`);
    }
    if (FORBIDDEN_MOUNT_TARGETS.some((p) => p.test(mount.containerPath))) {
      throw new ContainerPolicyError(`mount target ${mount.containerPath} is forbidden`);
    }
    if (mount.hostPath === "/" || !mount.hostPath.startsWith("/")) {
      throw new ContainerPolicyError(`mount source must be an absolute, non-root path: ${mount.hostPath}`);
    }
    if (mount.hostPath.includes(",") || mount.containerPath.includes(",")) {
      throw new ContainerPolicyError(`mount paths must not contain commas: ${mount.hostPath}`);
    }
  }
  if (spec.env) {
    for (const key of Object.keys(spec.env)) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) {
        throw new ContainerPolicyError(`invalid env name: ${key}`);
      }
    }
  }
}

/** Builds the `docker create` argument list. Hardening flags are always present. */
export function buildCreateArgs(spec: ContainerSpec): string[] {
  validateContainerSpec(spec);
  const args = [
    "create",
    "--name",
    spec.name,
    "--label",
    `${MANAGED_LABEL}=true`,
    "--label",
    `${TASK_LABEL}=${spec.taskId}`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(spec.pidsLimit),
    "--memory",
    spec.memory,
    "--cpus",
    String(spec.cpus),
  ];
  if (spec.network === "none") {
    args.push("--network", "none");
  }
  for (const mount of spec.mounts) {
    const ro = mount.readOnly ? ",readonly" : "";
    args.push("--mount", `type=bind,source=${mount.hostPath},target=${mount.containerPath}${ro}`);
  }
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    args.push("--env", `${key}=${value}`);
  }
  args.push(spec.image, "sleep", "infinity");
  return args;
}

export interface ExecOptions {
  workdir?: string;
  /** Names of env vars to forward from Keitra's own environment (`-e NAME`, value never on argv). */
  forwardEnv?: string[];
  interactive?: boolean;
}

/** Builds the `docker exec` argument list. Forwarded env vars are passed by name only. */
export function buildExecArgs(name: string, command: string[], opts: ExecOptions = {}): string[] {
  const args = ["exec"];
  if (opts.interactive) args.push("-i");
  args.push("-w", opts.workdir ?? CONTAINER_WORKSPACE);
  for (const key of opts.forwardEnv ?? []) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) {
      throw new ContainerPolicyError(`invalid env name: ${key}`);
    }
    args.push("-e", key);
  }
  args.push(name, ...command);
  return args;
}

export function containerNameFor(taskId: string): string {
  return `keitra-task-${taskId}`;
}

export class ContainerError extends Error {
  constructor(
    message: string,
    readonly result?: CommandResult,
  ) {
    super(message);
    this.name = "ContainerError";
  }
}

/** Thin wrapper over the docker CLI. Every call goes through a DockerExecutor. */
export class ContainerRuntime {
  constructor(private readonly docker: DockerExecutor = new DockerCliExecutor()) {}

  async isAvailable(): Promise<{ ok: boolean; detail: string }> {
    const result = await this.docker.run(["version", "--format", "{{.Server.Version}}"], {
      timeoutMs: 10_000,
    });
    if (result.exitCode === 0) return { ok: true, detail: `server ${result.stdout.trim()}` };
    return { ok: false, detail: (result.stderr || result.stdout).trim() || "docker daemon unreachable" };
  }

  async create(spec: ContainerSpec): Promise<string> {
    const result = await this.docker.run(buildCreateArgs(spec));
    if (result.exitCode !== 0) {
      throw new ContainerError(`docker create failed: ${result.stderr.trim()}`, result);
    }
    return result.stdout.trim();
  }

  async start(name: string): Promise<void> {
    await this.mustRun(["start", name], "docker start");
  }

  async exec(name: string, command: string[], opts: ExecOptions = {}): Promise<CommandResult> {
    return this.docker.run(buildExecArgs(name, command, opts));
  }

  async execOrThrow(name: string, command: string[], opts: ExecOptions = {}): Promise<CommandResult> {
    const result = await this.exec(name, command, opts);
    if (result.exitCode !== 0) {
      throw new ContainerError(
        `command failed in ${name}: ${command.join(" ")}: ${result.stderr.trim()}`,
        result,
      );
    }
    return result;
  }

  /** Copies a host file into the container. */
  async copyIn(name: string, hostPath: string, containerPath: string): Promise<void> {
    await this.mustRun(["cp", hostPath, `${name}:${containerPath}`], "docker cp");
  }

  async remove(name: string): Promise<void> {
    const result = await this.docker.run(["rm", "-f", name]);
    if (result.exitCode !== 0 && !/No such container/i.test(result.stderr)) {
      throw new ContainerError(`docker rm failed: ${result.stderr.trim()}`, result);
    }
  }

  /** Cuts a running container off the network (used before running tests). */
  async disconnectNetwork(name: string, network = "bridge"): Promise<void> {
    await this.mustRun(["network", "disconnect", "--force", network, name], "docker network disconnect");
  }

  async exists(name: string): Promise<boolean> {
    const result = await this.docker.run(["inspect", "--format", "{{.Name}}", name]);
    return result.exitCode === 0;
  }

  /** Lists containers Keitra created, with their task id label. */
  async listManaged(): Promise<Array<{ name: string; taskId: string; state: string }>> {
    const result = await this.docker.run([
      "ps",
      "-a",
      "--filter",
      `label=${MANAGED_LABEL}=true`,
      "--format",
      `{{.Names}}\t{{.Label "${TASK_LABEL}"}}\t{{.State}}`,
    ]);
    if (result.exitCode !== 0) {
      throw new ContainerError(`docker ps failed: ${result.stderr.trim()}`, result);
    }
    return result.stdout
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        const [name = "", taskId = "", state = ""] = line.split("\t");
        return { name, taskId, state };
      });
  }

  private async mustRun(args: string[], label: string): Promise<CommandResult> {
    const result = await this.docker.run(args);
    if (result.exitCode !== 0) {
      throw new ContainerError(`${label} failed: ${result.stderr.trim()}`, result);
    }
    return result;
  }
}
