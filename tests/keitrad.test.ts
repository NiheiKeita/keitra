import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeitraCore } from "../src/core/keitraCore.js";
import type { TaskStatus } from "../src/core/domain/status.js";
import { Keitrad, DaemonAlreadyRunningError, type TaskExecutor } from "../src/daemon/keitrad.js";
import { daemonPaths, daemonRunning, sendDaemonRequest, type DaemonPaths } from "../src/daemon/daemonClient.js";

/** A pid that certainly belonged to a process that has exited. */
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid!;
}

class FakeExecutor implements TaskExecutor {
  runs: Array<{ taskId: string; repoPath: string; request?: string }> = [];
  resumes: string[] = [];
  release: () => void = () => {};
  private gate = new Promise<void>((resolve) => (this.release = resolve));
  async run(taskId: string, opts: { request?: string; repoPath: string }): Promise<void> {
    this.runs.push({ taskId, repoPath: opts.repoPath, request: opts.request });
    await this.gate;
  }
  async resume(taskId: string): Promise<void> {
    this.resumes.push(taskId);
    await this.gate;
  }
}

describe("keitrad", () => {
  let dir: string;
  let core: KeitraCore;
  let paths: DaemonPaths;
  let executor: FakeExecutor;
  let daemon: Keitrad | null;
  let repositoryId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keitrad-"));
    core = KeitraCore.init(dir);
    paths = daemonPaths(dir);
    executor = new FakeExecutor();
    daemon = null;
    repositoryId = core.repositories.ensure(dir, "app").id;
  });

  afterEach(async () => {
    executor.release();
    if (daemon) {
      await daemon.stop();
      await daemon.idle();
    }
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function taskIn(status: TaskStatus, ownerPid: number | null, title: string = status): string {
    const task = core.taskService.create({ repositoryId, title, description: "" });
    const paths: Partial<Record<TaskStatus, TaskStatus[]>> = {
      QUEUED: [],
      ANALYZING: ["ANALYZING"],
      PREPARING: ["ANALYZING", "PREPARING"],
      WORKING: ["ANALYZING", "PREPARING", "WORKING"],
      TESTING: ["ANALYZING", "PREPARING", "WORKING", "TESTING"],
      REVIEWING: ["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING"],
      WAITING_USER: ["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING", "WAITING_USER"],
      PUBLISHING: ["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING", "WAITING_USER", "PUBLISHING"],
    };
    for (const to of paths[status] ?? []) {
      core.taskService.transition(task.id, to, {
        actor: "test",
        waitingKind: to === "WAITING_USER" ? "approval" : undefined,
      });
    }
    core.db.prepare(`UPDATE tasks SET owner_pid = ? WHERE id = ?`).run(ownerPid, task.id);
    return task.id;
  }

  function queueForCapacity(taskId: string): void {
    core.events.append({ event: "TASK_QUEUED_FOR_CAPACITY", taskId, actor: "system", data: { reason: "full" } });
  }

  function newDaemon(tickMs = 60_000): Keitrad {
    daemon = new Keitrad(core, paths, executor, { tickMs });
    return daemon;
  }

  it("settles tasks whose runner died and leaves live and queued ones alone", () => {
    const dead = deadPid();
    const orphan = taskIn("WORKING", dead, "orphan");
    const session = core.sessions.create({ taskId: orphan, agent: "claude-code" });
    core.sessions.updateStatus(session.id, "running");
    const live = taskIn("WORKING", process.ppid, "live");
    const queued = taskIn("PREPARING", dead, "queued");
    queueForCapacity(queued);
    const publishing = taskIn("PUBLISHING", dead, "publishing");
    const action = core.outboundActions.create({
      taskId: publishing,
      kind: "create_pr",
      payloadJson: "{}",
      payloadHash: "h",
      proposedBy: "secretary",
    });
    core.outboundActions.decide(action.id, "proposed", "approved", "user", "h");
    core.outboundActions.setStatus(action.id, "approved", "executing");

    const report = newDaemon().recover();

    expect(report.failed).toEqual([orphan]);
    expect(report.leftQueued).toEqual([queued]);
    expect(report.publishingInterrupted).toEqual([publishing]);
    expect(core.taskService.get(orphan).status).toBe("FAILED");
    expect(core.sessions.getById(session.id).status).toBe("crashed");
    expect(core.messageService.history(orphan).at(-1)?.content).toContain("途中で止まりました");
    expect(core.taskService.get(live).status).toBe("WORKING");
    expect(core.taskService.get(queued).status).toBe("PREPARING");
    const interrupted = core.taskService.get(publishing);
    expect(interrupted.status).toBe("WAITING_USER");
    expect(interrupted.waitingKind).toBe("input");
    // Back to approved, not re-run by itself: the user decides after checking GitHub.
    expect(core.outbound.get(action.id).status).toBe("approved");
  });

  it("refuses to start twice for one data directory", async () => {
    writeFileSync(paths.pidPath, String(process.ppid));
    await expect(newDaemon().start()).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
    daemon = null;
  });

  it("answers over its socket and runs a task the TUI hands it", async () => {
    await newDaemon().start();
    expect(daemonRunning(paths)).toBe(true);
    expect(await sendDaemonRequest(paths, { type: "ping" })).toMatchObject({ ok: true, pid: process.pid });

    const taskId = taskIn("QUEUED", null);
    const reply = await sendDaemonRequest(paths, { type: "run_task", taskId, request: "fix it" });
    expect(reply).toMatchObject({ ok: true });
    expect(executor.runs).toEqual([{ taskId, repoPath: dir, request: "fix it" }]);

    const again = await sendDaemonRequest(paths, { type: "run_task", taskId });
    expect(again).toMatchObject({ ok: false });
    expect(executor.runs).toHaveLength(1);

    const status = await sendDaemonRequest(paths, { type: "status" });
    expect(status).toMatchObject({ ok: true, running: [taskId] });

    executor.release();
    await daemon!.idle();
    expect(daemon!.runningTaskIds()).toEqual([]);
  });

  it("never runs a push/PR the user hasn't approved", async () => {
    await newDaemon().start();
    const taskId = taskIn("WAITING_USER", null);
    const action = core.outboundActions.create({
      taskId,
      kind: "create_pr",
      payloadJson: "{}",
      payloadHash: "h",
      proposedBy: "secretary",
    });
    const reply = await sendDaemonRequest(paths, { type: "execute_outbound", id: action.id });
    expect(reply).toMatchObject({ ok: false });
    expect(core.outbound.get(action.id).status).toBe("proposed");
    // The socket has no way to approve at all.
    expect(await sendDaemonRequest(paths, { type: "approve_outbound", id: action.id } as never)).toMatchObject({
      ok: false,
    });
  });

  it("resumes a task waiting for capacity once there is room", () => {
    const taskId = taskIn("PREPARING", deadPid());
    queueForCapacity(taskId);
    const keitrad = newDaemon();

    // Fill every slot: nothing starts.
    const blockers = Array.from({ length: core.config.max_running_agents }, () => {
      const s = core.sessions.create({ taskId, agent: "claude-code" });
      return core.sessions.updateStatus(s.id, "running");
    });
    keitrad.tick();
    expect(executor.resumes).toEqual([]);

    for (const s of blockers) core.sessions.updateStatus(s.id, "stopped");
    keitrad.tick();
    expect(executor.resumes).toEqual([taskId]);
    keitrad.tick();
    expect(executor.resumes).toEqual([taskId]);
  });

  it("cleans up its socket and pid file on stop", async () => {
    await newDaemon().start();
    await daemon!.stop();
    expect(existsSync(paths.socketPath)).toBe(false);
    expect(existsSync(paths.pidPath)).toBe(false);
    expect(await sendDaemonRequest(paths, { type: "ping" })).toBeNull();
  });
});
