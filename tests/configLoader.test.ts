import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, writeDefaultConfig } from "../src/core/config/configLoader.js";

describe("configLoader", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keitra-config-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes and loads a default config", () => {
    const configPath = join(dir, "config.yaml");
    const written = writeDefaultConfig(configPath, dir);
    expect(written.max_running_agents).toBe(3);

    const loaded = loadConfig(configPath, dir);
    expect(loaded).toEqual(written);
  });

  it("falls back to defaults when the file is missing", () => {
    const configPath = join(dir, "missing.yaml");
    const loaded = loadConfig(configPath, dir);
    expect(loaded.branch_prefix).toBe("keitra");
  });

  it("has container defaults that forward only the Claude OAuth token", () => {
    const loaded = loadConfig(join(dir, "missing.yaml"), dir);
    expect(loaded.container.auth_env).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(loaded.container.default_image).toBe("keitra/worker:latest");
  });
});
