import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const ROOT = path.resolve(__dirname, "..");
const WRAPPER = path.join(ROOT, "nightscout/diabetes-nightscout-server");

it("keeps extended outages from accumulating a sign-in delay and caps repeated refusals", async () => {
  const attach = createRequire(import.meta.url)("../nightscout/compat/dexcom-deadline.cjs");
  type Response = { config: { url: string } };
  const hooks: { accept?: (response: Response) => unknown; reject?: (error: unknown) => Promise<never> } = {};
  const client = { interceptors: {
    request: { use: () => undefined },
    response: { use: (accept: typeof hooks.accept, reject: typeof hooks.reject) => Object.assign(hooks, { accept, reject }) }
  } };
  const retry = attach(client)((attempt: number) => 256 * (2 ** Math.min(attempt, 20) - 1));
  expect(retry(21)).toBe(150_000);
  const refusal = { config: { url: "/Services/General/AuthenticatePublisherAccount" }, response: { status: 500 } };
  await expect(hooks.reject?.(refusal)).rejects.toBe(refusal);
  expect(retry(21)).toBe(256);
  for (let attempt = 1; attempt < 20; attempt++) {
    await expect(hooks.reject?.(refusal)).rejects.toBe(refusal);
  }
  expect(retry(21)).toBe(3_600_000);
  hooks.accept?.({ config: { url: "/Services/General/LoginPublisherAccountById" } });
  expect(retry(21)).toBe(150_000);
});

it("the Nightscout wrapper refuses to start without its runtime or with a database that is not on this Mac", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dn-"));
  const start = () => run("/bin/sh", [WRAPPER], {
    env: { PATH: "/usr/bin:/bin", DIABETES_NIGHTSCOUT_HOME: home, NODE_BIN: process.execPath }
  }).catch((e) => e);
  try {
    expect((await start()).code).toBe(1);
    fs.mkdirSync(path.join(home, "runtime/nightscout"), { recursive: true });
    fs.writeFileSync(path.join(home, "runtime/nightscout/server.js"), "");
    fs.writeFileSync(path.join(home, "config.env"), "MONGODB_URI=mongodb://10.0.0.5:27017/Nightscout\n");
    expect((await start()).code).toBe(64);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it("the Nightscout runtime installer refuses a Node older than its dependencies need, before downloading anything", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dn-node-"));
  const node = path.join(home, "node");
  fs.writeFileSync(node, "#!/bin/sh\necho 20.11.0\n", { mode: 0o755 });
  try {
    const failed = await run("/bin/sh", [path.join(ROOT, "nightscout/install-runtime.sh"), node], {
      env: { PATH: "/usr/bin:/bin", HOME: home }
    }).catch((e) => e);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toMatch(/Node \d+\.\d+\.\d+\+ required, found 20\.11\.0/);
    expect(fs.existsSync(path.join(home, ".diabetes-data"))).toBe(false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it("installs the two synchronous SQLite jobs as Interactive and Nightscout and its MongoDB as Standard, because macOS slows the disk reads of a lower tier until tool calls time out and the archive goes stale on a busy Mac", () => {
  for (const [label, tier] of [["com.diabetes-mcp.server", "Interactive"], ["com.diabetes-sqlite.sync", "Interactive"], ["com.diabetes-nightscout.server", "Standard"], ["com.diabetes-nightscout.mongod", "Standard"]]) {
    const plist = fs.readFileSync(path.join(ROOT, `examples/${label}.plist`), "utf8");
    expect(plist, label).toMatch(new RegExp(`<key>ProcessType</key>\\s*<string>${tier}</string>`));
  }
});

const HAS_PLUTIL = fs.existsSync("/usr/bin/plutil");

describe("install-launchagents.sh", () => {
  type Env = { home: string; bin: string; log: string; state: string; examples: string };

  function fakeMini(): Env {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dn-la-"));
    const bin = path.join(home, "stub-bin");
    const state = path.join(home, "launchd-state");
    const log = path.join(home, "launchctl.log");
    const examples = path.join(home, "examples");
    fs.mkdirSync(bin);
    fs.mkdirSync(state);
    fs.cpSync(path.join(ROOT, "examples"), examples, { recursive: true });
    fs.mkdirSync(path.join(home, "dist"));
    fs.writeFileSync(path.join(home, "dist/cli.js"), "");
    fs.mkdirSync(path.join(home, ".diabetes-data/nightscout/runtime/mongodb/bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".diabetes-data/nightscout/runtime/mongodb/bin/mongod"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(bin, "launchctl"),
      [
        "#!/bin/sh",
        'echo "$*" >> "$LC_LOG"',
        'job="$LC_STATE/${2##*/}"',
        'case "$1" in',
        '  print) if [ -f "$job.unloading" ]; then rm -f "$job.unloading" "$job"; exit 0; fi; test -f "$job" ;;',
        '  bootout) test ! -f "$job" || : > "$job.unloading" ;;',
        '  bootstrap) b=${3##*/}; job="$LC_STATE/${b%.plist}"',
        '    test ! -f "$job" || exit 5',
        '    if [ -n "${LC_BUSY_ONCE:-}" ] && [ ! -f "$job.busy" ]; then : > "$job.busy"; exit 5; fi',
        '    : > "$job" ;;',
        "  kickstart) exit 0 ;;",
        "  *) exit 1 ;;",
        "esac",
        ""
      ].join("\n"),
      { mode: 0o755 }
    );
    return { home, bin, log, state, examples };
  }

  async function install(e: Env, node: string, which: string, extra: Record<string, string> = {}) {
    fs.writeFileSync(e.log, "");
    await run("/bin/sh", [path.join(e.examples, "install-launchagents.sh"), node, which], {
      env: { PATH: `${e.bin}:/usr/bin:/bin`, HOME: e.home, LC_LOG: e.log, LC_STATE: e.state, ...extra }
    });
    return fs.readFileSync(e.log, "utf8").trim().split("\n").filter(Boolean);
  }

  it.skipIf(!HAS_PLUTIL)("waits for Nightscout before triggering the minute sync on bundled install and upgrade", async () => {
    const e = fakeMini();
    const ready = path.join(e.state, "http-ready");
    const label = "com.diabetes-sqlite.sync";
    try {
      fs.writeFileSync(path.join(e.bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(e.bin, "curl"), [
        "#!/bin/sh",
        'for arg do url=$arg; done',
        'test "$url" = "http://127.0.0.1:8425/api/v1/status.json" || exit 2',
        '/usr/bin/lockf -s -k -t 0 "$HOME/.diabetes-data/sync.lock" true && echo "sync tick unblocked" >> "$LC_LOG"',
        'if [ -n "${LC_NIGHTSCOUT_DOWN:-}" ] || [ ! -f "$LC_STATE/http-ready" ]; then',
        '  touch "$LC_STATE/http-ready"',
        '  echo "Nightscout HTTP 503" >> "$LC_LOG"',
        '  printf 503',
        'else',
        '  echo "Nightscout HTTP 401" >> "$LC_LOG"',
        '  printf 401',
        'fi',
        ""
      ].join("\n"), { mode: 0o755 });

      for (const operation of ["bootstrap", "kickstart"]) {
        const log = await install(e, process.execPath, "bundled");
        const nightscout = log.findIndex((l) => l.startsWith(operation) && l.includes("com.diabetes-nightscout.server"));
        const mongo = log.findIndex((l) => l.startsWith(operation) && l.includes("com.diabetes-nightscout.mongod"));
        const sync = log.findIndex((l) => l.startsWith(operation) && l.includes(label));
        expect(mongo).toBeGreaterThanOrEqual(0);
        expect(nightscout).toBeGreaterThan(mongo);
        expect(log.indexOf("Nightscout HTTP 503")).toBeGreaterThan(nightscout);
        expect(log.indexOf("Nightscout HTTP 401")).toBeGreaterThan(log.indexOf("Nightscout HTTP 503"));
        expect(sync).toBeGreaterThan(log.indexOf("Nightscout HTTP 401"));
        expect(log).not.toContain("sync tick unblocked");
        fs.unlinkSync(ready);
      }

      await expect(install(e, process.execPath, "bundled", { LC_NIGHTSCOUT_DOWN: "1" })).rejects.toMatchObject({ code: 1 });
      const failed = fs.readFileSync(e.log, "utf8");
      expect(failed).toContain("Nightscout HTTP 503");
      expect(failed).not.toContain(label);
    } finally {
      fs.rmSync(e.home, { recursive: true, force: true });
    }
  });

  it.skipIf(!HAS_PLUTIL)("leaves an unchanged plist byte-identical and untouched on reinstall, restarting in place with no bootout or bootstrap, because every bootstrap makes launchd rescan every agent with Background Task Management", async () => {
    const e = fakeMini();
    const plist = path.join(e.home, "Library/LaunchAgents/com.diabetes-nightscout.server.plist");
    const first = await install(e, process.execPath, "nightscout");
    expect(first.filter((l) => l.startsWith("bootstrap"))).toHaveLength(2);
    const xml = fs.readFileSync(plist, "utf8");
    expect(xml).toMatch(/<array>\s*<string>\/bin\/sh<\/string>/);
    const mongod = fs.readFileSync(path.join(path.dirname(plist), "com.diabetes-nightscout.mongod.plist"), "utf8");
    expect(mongod).toMatch(/<string>--bind_ip<\/string>\s*<string>127\.0\.0\.1<\/string>/);
    const before = fs.statSync(plist);

    const second = await install(e, process.execPath, "nightscout");
    const after = fs.statSync(plist);
    expect(fs.readFileSync(plist, "utf8")).toBe(xml);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(second.some((l) => /^(bootout|bootstrap)/.test(l))).toBe(false);
    expect(second).toContain(`kickstart -k gui/${process.getuid?.()}/com.diabetes-nightscout.server`);
    expect(second).toContain(`kickstart -k gui/${process.getuid?.()}/com.diabetes-nightscout.mongod`);
    expect(fs.readdirSync(path.dirname(plist)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    fs.rmSync(e.home, { recursive: true, force: true });
  });

  it.skipIf(!HAS_PLUTIL)("keeps a plist whose program runs behind a wrapper and takes only ProcessType from the example, so a reinstall never strips the wrapper that supplies the credentials", async () => {
    const e = fakeMini();
    const plist = path.join(e.home, "Library/LaunchAgents/com.diabetes-nightscout.server.plist");
    await install(e, process.execPath, "nightscout");
    const wrapped = fs
      .readFileSync(plist, "utf8")
      .replace("<array>", "<array>\n    <string>/usr/local/bin/wrapper</string>\n    <string>--</string>")
      .replace("<string>Standard</string>", "<string>Background</string>");
    fs.writeFileSync(plist, wrapped);

    await install(e, process.execPath, "nightscout");
    const kept = fs.readFileSync(plist, "utf8");
    expect(kept).toMatch(/<string>\/usr\/local\/bin\/wrapper<\/string>\s*<string>--<\/string>\s*<string>\/bin\/sh<\/string>/);
    expect(kept).toMatch(/<key>ProcessType<\/key>\s*<string>Standard<\/string>/);

    const again = await install(e, process.execPath, "nightscout");
    expect(fs.readFileSync(plist, "utf8")).toBe(kept);
    expect(again.some((l) => /^(bootout|bootstrap)/.test(l))).toBe(false);
    fs.rmSync(e.home, { recursive: true, force: true });
  }, 30_000);

  it.skipIf(!HAS_PLUTIL)("does not fire a scheduled-only job early on an unchanged reinstall", async () => {
    const e = fakeMini();
    fs.mkdirSync(path.join(e.home, ".diabetes-data/tconnectsync/venv/bin"), { recursive: true });
    fs.writeFileSync(path.join(e.home, ".diabetes-data/tconnectsync/venv/bin/tconnectsync"), "#!/bin/sh\n", { mode: 0o755 });
    await install(e, process.execPath, "tconnectsync");
    const second = await install(e, process.execPath, "tconnectsync");
    expect(second.some((l) => /^(bootout|bootstrap|kickstart)/.test(l))).toBe(false);
    fs.rmSync(e.home, { recursive: true, force: true });
  });

  it.skipIf(!HAS_PLUTIL)("reloads a changed plist, waiting for the old job to unload and retrying a bootstrap launchd refuses, so the agent is never left unloaded", async () => {
    const e = fakeMini();
    const plist = path.join(e.home, "Library/LaunchAgents/com.diabetes-nightscout.server.plist");
    await install(e, process.execPath, "nightscout");
    const otherNode = path.join(e.bin, "node");
    fs.symlinkSync(process.execPath, otherNode);
    await install(e, otherNode, "nightscout", { LC_BUSY_ONCE: "1" });
    expect(fs.readFileSync(plist, "utf8")).toContain(`<string>${otherNode}</string>`);
    expect(fs.readdirSync(e.state).sort()).toEqual(
      ["com.diabetes-nightscout.mongod", "com.diabetes-nightscout.server", "com.diabetes-nightscout.server.busy"]);
    fs.rmSync(e.home, { recursive: true, force: true });
  }, 30_000);
});
