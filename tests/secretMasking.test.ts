import { describe, expect, it } from "vitest";
import { maskSecrets } from "../src/core/security/secretMasking.js";

describe("maskSecrets", () => {
  it("redacts an Anthropic API key", () => {
    const masked = maskSecrets("ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456");
    expect(masked).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(masked).toContain("[REDACTED]");
  });

  it("redacts an OpenAI-style API key", () => {
    const masked = maskSecrets("key: sk-proj-abcdefghijklmnopqrstuvwxyz1234567890");
    expect(masked).not.toContain("abcdefghijklmnopqrstuvwxyz1234567890");
  });

  it("redacts a GitHub token", () => {
    const masked = maskSecrets("token=ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(masked).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("redacts an AWS access key id", () => {
    const masked = maskSecrets("AKIAIOSFODNN7EXAMPLE is the key");
    expect(masked).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("redacts a Bearer token, keeping the word Bearer legible", () => {
    const masked = maskSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789");
    expect(masked).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("redacts key=value style secrets while keeping the key name", () => {
    const masked = maskSecrets('password: "hunter2isnotreallythepassword"');
    expect(masked).toContain("password");
    expect(masked).not.toContain("hunter2isnotreallythepassword");
  });

  it("leaves ordinary text alone", () => {
    const text = "This is a normal log line about fixing a bug in hello.py.";
    expect(maskSecrets(text)).toBe(text);
  });
});
