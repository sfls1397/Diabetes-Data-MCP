import { expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ execFileSync: () => { throw new Error("the Keychain must not be read"); } }));

it("http-token prints the environment's token, the one serve accepts, without reading the Keychain", async () => {
  const original = process.argv;
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubEnv("DIABETES_DATA_MCP_TOKEN", "fixture-env-token");
  process.argv = ["node", "cli", "http-token"];
  try {
    await import("../src/cli.js");
    expect(output.mock.calls).toEqual([["fixture-env-token"]]);
  } finally {
    process.argv = original;
    vi.unstubAllEnvs();
    output.mockRestore();
  }
});
