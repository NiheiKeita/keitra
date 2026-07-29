import { describe, expect, it } from "vitest";
import { ensureWithinRoot, PathEscapeError } from "../src/core/security/pathGuard.js";

describe("ensureWithinRoot", () => {
  it("allows a path nested under the root", () => {
    expect(() => ensureWithinRoot("/data/worktrees/repo/TASK-1", "/data/worktrees")).not.toThrow();
  });

  it("allows the root itself", () => {
    expect(() => ensureWithinRoot("/data/worktrees", "/data/worktrees")).not.toThrow();
  });

  it("throws for a path that escapes the root via ../", () => {
    expect(() => ensureWithinRoot("/data/worktrees/../../etc/passwd", "/data/worktrees")).toThrow(
      PathEscapeError,
    );
  });

  it("throws for a sibling directory that merely shares a prefix", () => {
    // /data/worktrees-evil is NOT under /data/worktrees, even though the string starts the same way.
    expect(() => ensureWithinRoot("/data/worktrees-evil/x", "/data/worktrees")).toThrow(PathEscapeError);
  });

  it("throws for a completely unrelated absolute path", () => {
    expect(() => ensureWithinRoot("/etc/passwd", "/data/worktrees")).toThrow(PathEscapeError);
  });
});
