import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeitraCore } from "../src/core/keitraCore.js";
import { chatUnavailableReason, gitTopLevel, registerRepo } from "../src/runtime/chatSession.js";
import { desktopNotifier, LinuxNotifier } from "../src/core/notify/desktopNotifier.js";
import { MacNotifier } from "../src/core/notify/macNotifier.js";
import { NoopNotifier } from "../src/core/notify/notifier.js";

describe("starting the conversation", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "keitra-start-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("registers the git repository you start in, from any folder inside it", () => {
    const repo = join(dir, "my-app");
    mkdirSync(join(repo, "src"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    const core = KeitraCore.init(join(dir, "data"));
    try {
      expect(gitTopLevel(join(repo, "src"))).toBe(repo);
      expect(registerRepo(core, join(repo, "src"))).toEqual({ path: repo, name: "my-app" });
      expect(registerRepo(core, dir)).toBeNull();
      expect(core.repositories.list().map((r) => r.name)).toEqual(["my-app"]);
    } finally {
      core.close();
    }
  });

  it("says why the secretary can't answer", () => {
    expect(chatUnavailableReason({ ok: true, started: true, chat: true, logPath: "/l" })).toBeNull();
    expect(chatUnavailableReason({ ok: false, started: false, chat: false, logPath: "/l" })).toContain("/l");
    expect(chatUnavailableReason({ ok: true, started: false, chat: false, logPath: "/l" })).toContain("--no-chat");
  });

  it("picks the desktop notifier for the platform", () => {
    expect(desktopNotifier(true, "darwin")).toBeInstanceOf(MacNotifier);
    expect(desktopNotifier(true, "linux")).toBeInstanceOf(LinuxNotifier);
    expect(desktopNotifier(true, "win32")).toBeInstanceOf(NoopNotifier);
    expect(desktopNotifier(false, "darwin")).toBeInstanceOf(NoopNotifier);
  });
});
