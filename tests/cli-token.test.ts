import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ execFileSync: () => "fixture-keychain-token\n" }));

it("http-token prints the environment's token, the one serve accepts, without reading the Keychain", async () => {
  const original = process.argv;
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dn-token-"));
  vi.stubEnv("DIABETES_DATA_MCP_TOKEN", "fixture-env-token");
  vi.stubEnv("DIABETES_DATA_MCP_HOME", home);
  process.argv = ["node", "cli", "http-token"];
  try {
    await import("../src/cli.js");
    expect(output.mock.calls).toEqual([["fixture-env-token"]]);
  } finally {
    process.argv = original;
    vi.unstubAllEnvs();
    output.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
