import { describe, expect, it } from "vitest";
import {
  buildCreateArgs,
  buildExecArgs,
  ContainerPolicyError,
  ContainerRuntime,
  type CommandResult,
  type ContainerSpec,
  type DockerExecutor,
} from "../src/core/container/containerRuntime.js";
import { agentCommandInContainer } from "../src/core/container/containerAgent.js";
import { assertForwardable, selectAuthEnv } from "../src/core/container/containerEnv.js";
import { maskSecrets } from "../src/core/security/secretMasking.js";

function spec(overrides: Partial<ContainerSpec> = {}): ContainerSpec {
  return {
    name: "keitra-task-abc",
    image: "keitra/worker:latest",
    taskId: "abc",
    mounts: [{ hostPath: "/repo", containerPath: "/src", readOnly: true }],
    network: "default",
    memory: "4g",
    cpus: 2,
    pidsLimit: 512,
    ...overrides,
  };
}

class FakeDocker implements DockerExecutor {
  calls: string[][] = [];
  constructor(private readonly respond: (args: string[]) => CommandResult = () => ok("")) {}
  async run(args: string[]): Promise<CommandResult> {
    this.calls.push(args);
    return this.respond(args);
  }
}

function ok(stdout: string): CommandResult {
  return { stdout, stderr: "", exitCode: 0 };
}

describe("buildCreateArgs", () => {
  it("always adds the hardening flags and labels", () => {
    const args = buildCreateArgs(spec());
    expect(args).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--security-opt", "no-new-privileges"]));
    expect(args).toContain("--pids-limit");
    expect(args).toContain("keitra.task-id=abc");
    expect(args).toContain("type=bind,source=/repo,target=/src,readonly");
    expect(args.slice(-3)).toEqual(["keitra/worker:latest", "sleep", "infinity"]);
    expect(args).not.toContain("--privileged");
  });

  it("disables networking when asked", () => {
    expect(buildCreateArgs(spec({ network: "none" }))).toEqual(
      expect.arrayContaining(["--network", "none"]),
    );
  });

  it("refuses to mount the Docker socket", () => {
    expect(() =>
      buildCreateArgs(
        spec({ mounts: [{ hostPath: "/var/run/docker.sock", containerPath: "/var/run/docker.sock", readOnly: false }] }),
      ),
    ).toThrow(ContainerPolicyError);
  });

  it("refuses to mount the host root or system paths", () => {
    expect(() =>
      buildCreateArgs(spec({ mounts: [{ hostPath: "/", containerPath: "/host", readOnly: true }] })),
    ).toThrow(ContainerPolicyError);
    expect(() =>
      buildCreateArgs(spec({ mounts: [{ hostPath: "/repo", containerPath: "/etc", readOnly: true }] })),
    ).toThrow(ContainerPolicyError);
  });

  it("rejects names that could be parsed as flags", () => {
    expect(() => buildCreateArgs(spec({ name: "--privileged" }))).toThrow(ContainerPolicyError);
  });
});

describe("buildExecArgs", () => {
  it("forwards env by name only, never by value", () => {
    const args = buildExecArgs("c1", ["claude-code-acp"], { interactive: true, forwardEnv: ["CLAUDE_CODE_OAUTH_TOKEN"] });
    expect(args).toEqual(["exec", "-i", "-w", "/workspace", "-e", "CLAUDE_CODE_OAUTH_TOKEN", "c1", "claude-code-acp"]);
    expect(args.join(" ")).not.toContain("=");
  });
});

describe("agentCommandInContainer", () => {
  it("runs the Claude Code ACP bridge through docker exec -i", () => {
    const { command, args } = agentCommandInContainer("claude-code", "keitra-task-1", []);
    expect(command).toBe("docker");
    expect(args).toEqual(["exec", "-i", "-w", "/workspace", "keitra-task-1", "claude-code-acp"]);
  });

  it("runs Codex app-server for the codex agent", () => {
    const { args } = agentCommandInContainer("codex", "keitra-task-1", []);
    expect(args.slice(-3)).toEqual(["codex", "app-server", "--stdio"]);
  });
});

describe("containerEnv", () => {
  it("never forwards GitHub, SSH or git credentials", () => {
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "GIT_ASKPASS", "AWS_SECRET_ACCESS_KEY"]) {
      expect(() => assertForwardable(name)).toThrow(ContainerPolicyError);
    }
  });

  it("selects only allowed vars that are actually set", () => {
    expect(
      selectAuthEnv(["CLAUDE_CODE_OAUTH_TOKEN", "OTHER"], { CLAUDE_CODE_OAUTH_TOKEN: "x" }),
    ).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it("refuses a config that tries to forward a GitHub token", () => {
    expect(() => selectAuthEnv(["GITHUB_TOKEN"], { GITHUB_TOKEN: "x" })).toThrow(ContainerPolicyError);
  });

  it("masks an OAuth token if it ever reaches a log line", () => {
    const line = `{"env":"CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-abcdefghijklmnopqrstuvwxyz123456"}`;
    expect(maskSecrets(line)).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });
});

describe("ContainerRuntime", () => {
  it("reports an unreachable daemon without throwing", async () => {
    const runtime = new ContainerRuntime(
      new FakeDocker(() => ({ stdout: "", stderr: "Cannot connect to the Docker daemon", exitCode: 1 })),
    );
    expect(await runtime.isAvailable()).toEqual({ ok: false, detail: "Cannot connect to the Docker daemon" });
  });

  it("treats removing a missing container as success", async () => {
    const runtime = new ContainerRuntime(
      new FakeDocker(() => ({ stdout: "", stderr: "Error: No such container: x", exitCode: 1 })),
    );
    await expect(runtime.remove("x")).resolves.toBeUndefined();
  });

  it("parses managed containers", async () => {
    const docker = new FakeDocker(() => ok("keitra-task-a\ta\trunning\nkeitra-task-b\tb\texited\n"));
    const runtime = new ContainerRuntime(docker);
    expect(await runtime.listManaged()).toEqual([
      { name: "keitra-task-a", taskId: "a", state: "running" },
      { name: "keitra-task-b", taskId: "b", state: "exited" },
    ]);
    expect(docker.calls[0]).toContain("label=keitra.managed=true");
  });
});
