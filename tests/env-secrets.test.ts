import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadOrCreateHttpAuthToken } from "../src/mcp/httpAuth.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NAMES = ["API_SECRET", "BRIDGE_USER_NAME", "BRIDGE_PASSWORD", "TCONNECT_EMAIL", "TCONNECT_PASSWORD",
  "PUMP_SERIAL_NUMBER", "NS_SECRET"];

let dir: string;
let log: string;

function fakeKeychain(empty: string[] = []) {
  fs.writeFileSync(path.join(dir, "security"), `#!/bin/sh
s=; a=
while [ $# -gt 0 ]; do case "$1" in -s) s=$2; shift ;; -a) a=$2; shift ;; esac; shift; done
printf '%s/%s\\n' "$s" "$a" >> "${log}"
case " ${empty.join(" ")} " in *" $s/$a "*) printf keychain-private-error >&2; exit 44 ;; esac
printf 'keychain-%s/%s\\n' "$s" "$a"
`);
  fs.chmodSync(path.join(dir, "security"), 0o700);
}

function probe(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\nfor n in ${NAMES.join(" ")}; do eval "v=\\\${$n-UNSET}"; printf '%s=%s\\n' "$n" "$v"; done\n`);
  fs.chmodSync(file, 0o700);
}

function parse(out: string): Record<string, string> {
  return Object.fromEntries(out.split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1)];
  }));
}

function keychainReads(): string[] {
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
}

function baseEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const n of NAMES) delete env[n];
  return { ...env, PATH: `${dir}:/usr/bin:/bin`, ...extra };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "diabetes-env-secrets-"));
  log = path.join(dir, "keychain-reads");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("nightscout/diabetes-nightscout-server", () => {
  function run(extra: Record<string, string>, config = "") {
    fs.mkdirSync(path.join(dir, "runtime/nightscout"), { recursive: true });
    fs.writeFileSync(path.join(dir, "runtime/nightscout/server.js"), "");
    fs.writeFileSync(path.join(dir, "nc"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(dir, "nc"), 0o700);
    fs.writeFileSync(path.join(dir, "config.env"), config);
    probe(path.join(dir, "node-probe"));
    return spawnSync("/bin/sh", [path.join(ROOT, "nightscout/diabetes-nightscout-server")], {
      env: baseEnv({ NODE_BIN: path.join(dir, "node-probe"), DIABETES_NIGHTSCOUT_HOME: dir, ...extra }), encoding: "utf8"
    });
  }

  it("takes API_SECRET from the environment without a Keychain read, else from the Keychain, and never starts without one", () => {
    fakeKeychain(["diabetes-sqlite/api-secret"]);
    const injected = run({ API_SECRET: "env-fixture-api" });
    expect([injected.status, parse(injected.stdout).API_SECRET]).toEqual([0, "env-fixture-api"]);
    expect(keychainReads()).toEqual([]);

    const missing = run({});
    expect(missing.status).toBe(2);
    expect(missing.stdout).not.toContain("API_SECRET=");

    fakeKeychain();
    for (const extra of [{}, { API_SECRET: "" }] as Record<string, string>[]) {
      const result = run(extra);
      expect([result.status, parse(result.stdout).API_SECRET]).toEqual([0, "keychain-diabetes-sqlite/api-secret"]);
    }
  });

  it("never takes a secret from config.env", () => {
    fakeKeychain();
    const result = run({}, "API_SECRET=config-fixture\nBRIDGE_ENABLE=1\nBRIDGE_USER_NAME=config-fixture\n");
    const seen = parse(result.stdout);
    expect(seen.API_SECRET).toBe("keychain-diabetes-sqlite/api-secret");
    expect(seen.BRIDGE_USER_NAME).toBe("keychain-diabetes-nightscout/dexcom-username");
  });

  it("takes each bridge credential from the environment first, the Keychain for the rest, and exits 2 when one is missing everywhere", () => {
    const injected = { API_SECRET: "env-fixture-api", BRIDGE_USER_NAME: "env-fixture-user" };
    fakeKeychain(["diabetes-nightscout/dexcom-username"]);
    const result = run(injected, "BRIDGE_ENABLE=1\n");
    expect(result.status).toBe(0);
    expect(parse(result.stdout)).toMatchObject({
      BRIDGE_USER_NAME: "env-fixture-user", BRIDGE_PASSWORD: "keychain-diabetes-nightscout/dexcom-password" });
    expect(keychainReads()).toEqual(["diabetes-nightscout/dexcom-password"]);
    fakeKeychain(["diabetes-nightscout/dexcom-password"]);
    expect(run(injected, "BRIDGE_ENABLE=1\n").status).toBe(2);
  });

  it("keeps injected bridge credentials away from Nightscout while the bridge is off", () => {
    fakeKeychain();
    const result = run({ API_SECRET: "env-fixture-api", BRIDGE_USER_NAME: "env-fixture-user", BRIDGE_PASSWORD: "env-fixture-pass" });
    expect(result.status).toBe(0);
    const seen = parse(result.stdout);
    expect(seen.BRIDGE_USER_NAME).toBe("UNSET");
    expect(seen.BRIDGE_PASSWORD).toBe("UNSET");
    expect(keychainReads()).toEqual([]);
  });
});

describe("tconnectsync/diabetes-tconnectsync", () => {
  const TANDEM = { TCONNECT_EMAIL: "env-fixture-email", TCONNECT_PASSWORD: "env-fixture-pass",
    PUMP_SERIAL_NUMBER: "env-fixture-serial", NS_SECRET: "env-fixture-ns" };

  function run(extra: Record<string, string>) {
    fs.mkdirSync(path.join(dir, "venv/bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "venv/bin/tconnectsync"), "#!/bin/sh\nexit 99\n");
    fs.chmodSync(path.join(dir, "venv/bin/tconnectsync"), 0o700);
    probe(path.join(dir, "venv/bin/python"));
    return spawnSync("/bin/sh", [path.join(ROOT, "tconnectsync/diabetes-tconnectsync")], {
      env: baseEnv({ DIABETES_TCONNECTSYNC_HOME: dir, ...extra }), encoding: "utf8"
    });
  }

  it("uses every value from the environment even when the Keychain is empty", () => {
    fakeKeychain(["diabetes-tconnectsync/tconnect-email", "diabetes-tconnectsync/tconnect-password",
      "diabetes-tconnectsync/pump-serial-number", "diabetes-sqlite/api-secret"]);
    const result = run(TANDEM);
    expect(result.status).toBe(0);
    const seen = parse(result.stdout);
    for (const [name, value] of Object.entries(TANDEM)) expect(seen[name]).toBe(value);
    expect(keychainReads()).toEqual([]);
  });

  it("reads the Keychain as today for each value unset or empty", () => {
    fakeKeychain();
    const result = run({ TCONNECT_EMAIL: "env-fixture-email", TCONNECT_PASSWORD: "" });
    expect(result.status).toBe(0);
    const seen = parse(result.stdout);
    expect(seen.TCONNECT_EMAIL).toBe("env-fixture-email");
    expect(seen.TCONNECT_PASSWORD).toBe("keychain-diabetes-tconnectsync/tconnect-password");
    expect(seen.PUMP_SERIAL_NUMBER).toBe("keychain-diabetes-tconnectsync/pump-serial-number");
    expect(seen.NS_SECRET).toBe("keychain-diabetes-sqlite/api-secret");
    expect(keychainReads()).toEqual(["diabetes-tconnectsync/tconnect-password",
      "diabetes-tconnectsync/pump-serial-number", "diabetes-sqlite/api-secret"]);
  });

  it("exits 2 when a value is missing everywhere, reporting only the failed stage", () => {
    fakeKeychain(["diabetes-tconnectsync/pump-serial-number"]);
    const result = run({});
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toMatchObject({ stage: "credential lookup", category: "auth" });
  });
});

describe("MCP HTTP server token", () => {
  const exec = (() => Buffer.from("keychain-fixture-token\n")) as never;

  it("uses DIABETES_DATA_MCP_TOKEN from the environment without touching the Keychain", () => {
    const result = loadOrCreateHttpAuthToken({ env: { DIABETES_DATA_MCP_TOKEN: "env-fixture-token" }, execFileSync: exec, log: () => {} });
    expect(result).toEqual({ token: "env-fixture-token", generated: false });
  });

  it("reads the Keychain as today when the variable is unset or empty", () => {
    const keychain = (() => Buffer.from("keychain-fixture-token\n")) as never;
    for (const env of [{}, { DIABETES_DATA_MCP_TOKEN: " " }]) {
      expect(loadOrCreateHttpAuthToken({ env, execFileSync: keychain, log: () => {} }))
        .toEqual({ token: "keychain-fixture-token", generated: false });
    }
  });

  it("only a missing Keychain item (exit 44) makes a new token; a locked or failing Keychain is an error in bounded time", () => {
    for (const status of [44, 36, 51, 1, undefined]) {
      const commands: string[] = [];
      let timeout: unknown;
      const exec = ((_file: string, args: string[], options: { timeout?: number }) => {
        commands.push(args[0]);
        if (args[0] !== "find-generic-password") return Buffer.from("");
        timeout = options.timeout;
        throw Object.assign(new Error("security failed FAKE_KEYCHAIN_TOKEN"), { status });
      }) as never;
      let outcome = "";
      try {
        outcome = String(loadOrCreateHttpAuthToken({ env: {}, execFileSync: exec, log: () => {} }).generated);
      } catch (error) {
        outcome = String(error);
      }
      expect(commands).toEqual(status === 44 ? ["find-generic-password", "-i"] : ["find-generic-password"]);
      expect(outcome).toMatch(status === 44 ? /^true$/ : /Keychain read failed/);
      expect(outcome).not.toContain("FAKE");
      expect(timeout).toBeGreaterThan(0);
    }
  });
});

describe("Nightscout prove credentials", () => {
  function run(extra: Record<string, string>) {
    fs.mkdirSync(path.join(dir, "runtime/nightscout"), { recursive: true });
    fs.writeFileSync(path.join(dir, "lsof"), "#!/bin/sh\nprintf 'COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\\nx x x x x x x x 127.0.0.1:27017\\n'\n");
    fs.writeFileSync(path.join(dir, "curl"), `#!/bin/sh
case " $* " in *" -K - "*) cat >> "${dir}/headers" ;; esac
printf '401'
`);
    fs.writeFileSync(path.join(dir, "node-probe"), "#!/bin/sh\ncat >/dev/null\n");
    for (const executable of ["lsof", "curl", "node-probe"]) fs.chmodSync(path.join(dir, executable), 0o700);
    return spawnSync("/bin/sh", [path.join(ROOT, "nightscout/prove.sh")], {
      env: baseEnv({ NODE_BIN: path.join(dir, "node-probe"), DIABETES_NIGHTSCOUT_HOME: dir, ...extra }),
      encoding: "utf8",
      timeout: 30_000
    });
  }

  it("sends the environment's secret hashed without a Keychain read, falls back when it is empty, and stops before HTTP when it is missing", () => {
    const headers = path.join(dir, "headers");
    fakeKeychain();
    expect(run({ API_SECRET: "fixture-env-secret" }).status).toBe(0);
    expect(keychainReads()).toEqual([]);
    expect(fs.readFileSync(headers, "utf8")).toContain("c5730c5c7fb9f1cf5d8a45bf619b4a1e3f00f55e");
    expect(run({ API_SECRET: "" }).status).toBe(0);
    expect(keychainReads()).toEqual(["diabetes-sqlite/api-secret"]);
    fs.rmSync(headers);
    fakeKeychain(["diabetes-sqlite/api-secret"]);
    expect(run({ API_SECRET: "" }).status).toBe(1);
    expect(fs.existsSync(headers)).toBe(false);
  });

  it("takes the secret from infisical-run when the environment and the Keychain have none, and asks it only once", () => {
    const asked = path.join(dir, "infisical-asked");
    const stub = (supply: string) => fs.writeFileSync(path.join(dir, "infisical-run"),
      `#!/bin/sh\nprintf '%s\\n' "$1" >> "${asked}"\nshift 2\n${supply} exec "$@"\n`, { mode: 0o700 });
    fakeKeychain(["diabetes-sqlite/api-secret"]);
    stub("API_SECRET=fixture-env-secret");
    expect(run({ API_SECRET: "" }).status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "headers"), "utf8")).toContain("c5730c5c7fb9f1cf5d8a45bf619b4a1e3f00f55e");
    stub("");
    expect(run({ API_SECRET: "" }).status).toBe(1);
    expect(fs.readFileSync(asked, "utf8")).toBe("diabetes-nightscout\ndiabetes-nightscout\n");
  });
});

it("proves the sync prefers NIGHTSCOUT_URL and NIGHTSCOUT_API_SECRET, each on its own", () => {
  const out = execFileSync("python3", [path.join(ROOT, "tests/test_env_secrets.py")], { encoding: "utf8", stdio: "pipe" });
  expect(out).toBe("");
});
