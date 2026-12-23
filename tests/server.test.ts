import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabaseReadOnly } from "../src/db/open.js";
import { verifyAuthHeader } from "../src/mcp/httpAuth.js";
import { resolveConfig } from "../src/config.js";
import { createFixture } from "./fixture.js";

describe("read-only open", () => {
  it("rejects writes against the fixture archive", () => {
    const { db } = createFixture();
    expect(() => db.exec(`INSERT INTO meta (key, value) VALUES ('x', 'y')`)).toThrow(/readonly/i);
    expect(() => db.exec(`DELETE FROM sgv`)).toThrow(/readonly/i);
  });

  it("refuses to create a missing archive", () => {
    const missing = path.join(os.tmpdir(), `diabetes-missing-${process.pid}.sqlite`);
    expect(() => openDatabaseReadOnly(missing)).toThrow(/not found/i);
    expect(fs.existsSync(missing)).toBe(false);
  });
});

describe("bearer auth", () => {
  it("accepts an exact bearer token and rejects everything else", () => {
    expect(verifyAuthHeader("Bearer secret-token", "secret-token")).toBe(true);
    expect(verifyAuthHeader("bearer secret-token", "secret-token")).toBe(true);
    expect(verifyAuthHeader("Bearer secret-token-x", "secret-token")).toBe(false);
    expect(verifyAuthHeader("Basic secret-token", "secret-token")).toBe(false);
    expect(verifyAuthHeader(undefined, "secret-token")).toBe(false);
  });
});

describe("config", () => {
  it("prefers the environment, then the saved archive so an upgrade never loses it, then the archive under the home folder", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "diabetes-home-"));
    const env = { DIABETES_DATA_MCP_HOME: home, HOME: home };
    expect(resolveConfig({ env, warn: () => {} }).dbPath).toBe(path.join(home, ".diabetes-data", "diabetes.sqlite"));
    const saved = path.join(home, "existing-archive.sqlite");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ dbPath: saved }));
    expect(resolveConfig({ env }).dbPath).toBe(saved);
    expect(resolveConfig({ env: { ...env, DIABETES_DATA_MCP_DB_PATH: "/tmp/override.sqlite", DIABETES_DATA_MCP_SERVER_PORT: "9000" } }))
      .toMatchObject({ dbPath: "/tmp/override.sqlite", serverPort: 9000 });
  });
});
