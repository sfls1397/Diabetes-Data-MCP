import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const PLUGIN = path.resolve(__dirname, "../scripts/mocha-retry-report.cjs");

type FakeTest = { state?: string; currentRetry: () => number; fullTitle: () => string };

function fresh() {
  const load = createRequire(__filename);
  delete load.cache[PLUGIN];
  return load(PLUGIN).mochaHooks as { afterEach(this: { currentTest?: FakeTest }): void; afterAll(): void };
}

function test(state: string | undefined, retry: number, title: string): FakeTest {
  return { state, currentRetry: () => retry, fullTitle: () => title };
}

function printed(hooks: ReturnType<typeof fresh>, tests: Array<FakeTest | undefined>) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  for (const currentTest of tests) hooks.afterEach.call({ currentTest });
  hooks.afterAll();
  return log.mock.calls.map((call) => String(call[0]));
}

afterEach(() => vi.restoreAllMocks());

describe("mocha retry report", () => {
  it("names only a test that passed on its retry, on one gate-warning line", () => {
    const lines = printed(fresh(), [
      test(undefined, 0, "carbs TEST-CARB-004"),
      test("passed", 1, "carbs\n  TEST-CARB-004"),
      test("passed", 0, "entries steady"),
      test("failed", 1, "fails every attempt"),
      undefined
    ]);
    expect(lines).toEqual([
      "gate-warning: Nightscout test passed only on retry: carbs TEST-CARB-004",
      "Nightscout tests passed only on retry: 1",
    ]);
  });
});
