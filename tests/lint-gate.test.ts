import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const setup = [
  ".githooks/pre-commit",
  ".security/lint.py",
  ".cursor/install-lint.sh",
  ".lint/ruff.toml",
  ".lint/eslint.config.mjs",
  ".lint/tsconfig.json",
  ".lint/ts-reader.mjs",
  ".lint/package.json",
  ".lint/package-lock.json",
  "pyrightconfig.json",
  "package.json",
  "tsconfig.json",
];
const timeout = 180_000;
let dir = "";
let base = "";

function git(...args: string[]): string {
  const run = spawnSync(
    "git",
    ["-c", "user.email=lint@example.invalid", "-c", "user.name=Lint Test", "-c", "commit.gpgsign=false", ...args],
    { cwd: dir, encoding: "utf8" },
  );
  expect(run.status, `git ${args.join(" ")}: ${run.stderr}`).toBe(0);
  return run.stdout.trim();
}

function write(files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
}

function commit(files: Record<string, string>): string {
  write(files);
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "change");
  return git("rev-parse", "HEAD");
}

function lint(mode: string, against?: string): { status: number | null; out: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["LOCAL_GATE_BASE"];
  if (against) env["LOCAL_GATE_BASE"] = against;
  const run = spawnSync("python3", [".security/lint.py", mode], { cwd: dir, env, encoding: "utf8" });
  return { status: run.status, out: run.stdout + run.stderr };
}

function commitHook(): { status: number | null; out: string } {
  write({ ".security/metadata.py": "", ".security/scan.py": "" });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lint-hook-home-"));
  fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
  fs.writeFileSync(path.join(home, ".local/bin/gitleaks"), "#!/bin/sh\n", { mode: 0o755 });
  const lintHome = process.env["DIABETES_LINT_HOME"] || path.join(os.homedir(), ".local/share/repo-lint/diabetes-data-mcp");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, DIABETES_LINT_HOME: lintHome };
  const run = spawnSync("sh", [".githooks/pre-commit"], { cwd: dir, env, encoding: "utf8" });
  fs.rmSync(home, { recursive: true, force: true });
  return { status: run.status, out: run.stdout + run.stderr };
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-gate-"));
  git("init", "-q", "-b", "main");
  for (const name of setup) write({ [name]: fs.readFileSync(path.join(root, name), "utf8") });
  commit({
    "src/old.ts": "export const kept = 1; // an old comment\n",
    "tests/helper.ts": "export const helper = 1;\n",
    "bin/tool.sh": "#!/bin/sh\necho ok\n",
  });
  const made = lint("baseline");
  expect(made.status, made.out).toBe(0);
  base = commit({});
}, timeout);

beforeEach(() => {
  git("checkout", "-q", "-f", "-B", "change", base);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the lint step of the gate", () => {
  it("blocks and names every kind of new finding, and leaves out what the baseline holds", { timeout }, () => {
    commit({
      "src/comments.ts": "export const answer = 42; // trailing\n/* block */\n/**\n * doc\n */\nexport const b = 1;\n",
      "src/types.ts": "export const answer: number = 'forty two';\nexport function f(): number {\n  const unused = 1;\n  return 2;\n}\n",
      "src/promise.ts": "export async function f(): Promise<number> {\n  return 1;\n}\nexport function g(): void {\n  f();\n}\n",
      "src/keys.ts": "export const o = { a: 1, a: 2 };\n",
      "src/off.ts": "// @ts-ignore\nexport const answer: number = 'x';\n",
      "src/imports.ts": "export { helper } from '../tests/helper.js';\nexport { x } from '../../Other-Repo/x.js';\n",
      "security/tool.py": "import os\n\n\ndef run():\n    return 1  # note\n",
      "bin/tool.sh": "#!/bin/sh\n# say ok\necho ok\n",
    });
    const run = lint("gate", base);
    expect(run.status, run.out).toBe(1);
    for (const finding of [
      ...[1, 2, 3, 4, 5].map((line) => `comments no-comment src/comments.ts:${line}`),
      "tsc TS2322 src/types.ts:1",
      "tsc TS6133 src/types.ts:3",
      "eslint @typescript-eslint/no-floating-promises src/promise.ts:5",
      "eslint no-dupe-keys src/keys.ts:1",
      "suppress inline-suppression src/off.ts:1",
      "imports no-test-or-fixture-import src/imports.ts:1",
      "imports no-import-outside-repo src/imports.ts:2",
      "ruff F401 security/tool.py:1",
      "comments no-comment security/tool.py:5",
      "comments no-comment bin/tool.sh:2",
    ]) {
      expect(run.out).toContain(`lint BLOCKED: ${finding}`);
    }
    expect(run.out).not.toContain("src/old.ts");
  });

  it("passes a moved baselined comment, allowed comments and text that only looks like a comment", { timeout }, () => {
    commit({
      "src/old.ts": "export const other = 2;\nexport const kept = 1; // an old comment\n",
      "src/strings.ts": 'export const a = "// not one";\nexport const b = `/* nor */ ${a}`;\nexport const c = /\\/\\/x/;\n',
      "src/cli.ts": "#!/usr/bin/env node\n// https://github.com/nodejs/node/issues/12345\nexport const cli = 1;\n",
      "src/licensed.ts": "// Copyright 2026 Someone\n// Licensed under the MIT license\nexport const licensed = 1;\n",
    });
    const run = lint("gate", base);
    expect(run.status, run.out).toBe(0);
  });

  it("refuses a grown baseline and a rule change without a reviewer note", { timeout }, () => {
    const baseline = JSON.parse(fs.readFileSync(path.join(dir, ".lint/baseline.json"), "utf8")) as { findings: Array<{ count: number }> };
    const eslint = fs.readFileSync(path.join(dir, ".lint/eslint.config.mjs"), "utf8");
    commit({
      ".lint/baseline.json": JSON.stringify({ ...baseline, findings: baseline.findings.map((entry) => ({ ...entry, count: entry.count + 1 })) }),
      ".lint/eslint.config.mjs": eslint.replace("'no-dupe-keys': 'error',", "'no-dupe-keys': 'off',"),
    });
    const run = lint("gate", base);
    expect(run.status, run.out).toBe(1);
    expect(run.out).toContain("the baseline grew");
    expect(run.out).toContain("lint-policy-review");
  });

  it("only warns about a finding that main already has or when there is no base", { timeout }, () => {
    const main = commit({ "src/index.ts": "// on main already\nexport const answer = 42;\n" });
    commit({ "bin/note.txt": "unrelated\n" });
    for (const [run, warning] of [
      [lint("gate", main), "but on main too"],
      [lint("gate"), "is not in the baseline"],
    ] as const) {
      expect(run.status, run.out).toBe(0);
      expect(run.out).toContain(warning);
    }
  });

  it("blocks a staged finding in the commit hook, and checks what is staged, not the worktree", { timeout }, () => {
    write({ "src/index.ts": "// staged\nexport const answer = 42;\n" });
    git("add", "src/index.ts");
    write({ "src/index.ts": "export const answer = 42;\n", "src/old.ts": "export const kept = 1; // an old comment\nexport const more = 2;\n" });
    const bad = commitHook();
    expect(bad.status, bad.out).toBe(1);
    expect(bad.out).toContain("comments no-comment src/index.ts:1");
    git("add", "src");
    write({ "src/index.ts": "// unstaged\nexport const answer = 42;\n" });
    const good = commitHook();
    expect(good.status, good.out).toBe(0);
  });
});
