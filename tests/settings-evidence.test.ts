import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { callTool } from "../src/mcp/queries.js";
import { createMcpServer } from "../src/mcp/server.js";
import { SCHEMA_SQL } from "./fixture.js";

const TOOL = "get_settings_review_evidence";
const INITIAL_ARGS = { date_from: "2025-02-01", date_to: "2025-02-06", time: "12:00" };
const PUMP = "Pump (tconnectsync)";
const MINUTE = 60_000;

function archive() {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec(`
    CREATE TABLE profile_versions (id TEXT, start_ms INTEGER, start_date TEXT, active_profile TEXT,
      entered_by TEXT, profile_names TEXT, first_seen_at TEXT, updated_at TEXT, source_deleted_at TEXT);
    CREATE TABLE profile_settings (version_id TEXT, profile_name TEXT, units TEXT, timezone TEXT,
      dia_hours REAL, carbs_hr REAL, delay_min REAL);
    CREATE TABLE profile_segments (version_id TEXT, profile_name TEXT, kind TEXT, start_sec INTEGER,
      end_sec INTEGER, time TEXT, value REAL);
    INSERT INTO profile_versions VALUES ('version-a', 1735689600000, '2025-01-01T00:00:00Z', 'Example',
      NULL, '["Example"]', NULL, NULL, NULL);
    INSERT INTO profile_settings VALUES ('version-a', 'Example', 'mg/dl', 'America/Chicago', 5, NULL, NULL);
    INSERT INTO profile_segments VALUES ('version-a', 'Example', 'basal', 0, 86400, '00:00', 1);
  `);
  return db;
}

function treatment(db: DatabaseSync, id: string, iso: string, eventType: string, fields: Record<string, unknown> = {}) {
  const source = typeof fields.enteredBy === "string" ? fields.enteredBy : PUMP;
  const raw = { _id: id, eventType, ...fields, enteredBy: source };
  db.prepare(`INSERT INTO treatments (id, created_at, event_type, insulin, carbs, duration_min, rate,
    entered_by, notes, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, iso, eventType, typeof fields.insulin === "number" ? fields.insulin : null,
    typeof fields.carbs === "number" ? fields.carbs : null,
    typeof fields.duration === "number" ? fields.duration : null,
    typeof fields.rate === "number" ? fields.rate : null,
    source, typeof fields.notes === "string" ? fields.notes : null, JSON.stringify(raw)
  );
}

function recordWindow(db: DatabaseSync, center: string, endGlucose: number, basal = true) {
  const at = Date.parse(center);
  const add = db.prepare("INSERT OR IGNORE INTO sgv (date_ms, date_string, sgv) VALUES (?, ?, ?)");
  for (let minute = -360; minute <= 120; minute += 5) {
    const ms = at + minute * MINUTE;
    add.run(ms, new Date(ms).toISOString(), minute < 60 ? 135 : endGlucose);
  }
  if (basal) treatment(db, `basal-${center}`, new Date(at - 360 * MINUTE).toISOString(),
    "Temp Basal", { duration: 480, rate: 0.75, pump_event_id: `basal-${center}` });
}

function date(day: number, time = "18:00"): string {
  return `2025-02-0${day}T${time}:00Z`;
}

function report(db: DatabaseSync, args = INITIAL_ARGS) {
  return JSON.parse(callTool(db, TOOL, args, ""));
}

describe("settings-review evidence", () => {
  it("finds the independently scored six-window comparison and keeps duplicate rows out of denominators", () => {
    const db = archive();
    try {
      [95, 105, 90, 100, 130, 140].forEach((glucose, i) => recordWindow(db, date(i + 1), glucose));
      treatment(db, "meal-1", date(1), "Combo Bolus", { insulin: 2, carbs: 30, pump_event_id: "meal-1" });
      treatment(db, "copy-1", "2025-02-01T12:00:00-06:00", "Combo Bolus", { insulin: 2, carbs: 30, pump_event_id: "meal-1" });
      treatment(db, "meal-2", date(2), "Combo Bolus", { insulin: 2, carbs: 34 });
      treatment(db, "correction-1", date(3), "Correction Bolus", { insulin: 1, enteredBy: "Synthetic typed source" });
      treatment(db, "correction-2", date(4), "Correction Bolus", { insulin: 1, enteredBy: "Synthetic typed source" });
      const result = report(db);
      expect(result.denominators).toEqual({ planned_days: 6, evaluated_windows: 6, included: 6, excluded: 0 });
      expect(result.windows[0]).toMatchObject({
        cohort: "meal_associated", duplicate_rows: 1, event_clusters: 1,
        profile: { version_start: "2025-01-01T00:00:00.000Z" },
        exposure: { calculator_recommendation: "unavailable", meal_correction_split: "unknown" },
        pump: { covered_minutes: 480, basal_evidence: "approximate", estimated_recorded_basal_u: 6 },
      });
      expect(result.comparisons).toMatchObject([{
        meal_associated: [{ carb_band_g: [30, 45], n: 2, median_delta_mgdl: -35, grade: "matched_descriptive" }],
        isolated_correction: { n: 2, median_delta_mgdl: -40, difference_from_no_bolus_mgdl: -40 },
        no_bolus_observed: { n: 2, median_delta_mgdl: 0 },
      }]);
      expect(result.windows[4].exposure).toMatchObject({ bolus_delivery: "no_record", recorded_upfront_u: null });
      expect(report(db)).toEqual(result);
    } finally {
      db.close();
    }
  });

  it("separates stale treatment coverage from fresh CGM, an unknown correction, zero, override, and stacking", () => {
    const db = archive();
    try {
      [1, 2, 3, 4, 5].forEach(day => recordWindow(db, date(day), 80, day < 5));
      treatment(db, "unknown", date(1), "Combo Bolus", { insulin: 1, carbs: 0, notes: "Standard Bolus" });
      treatment(db, "override", date(2), "Correction Bolus", { insulin: 1, notes: "(Override)" });
      treatment(db, "zero", date(3), "Correction Bolus", { insulin: 0 });
      treatment(db, "stack-a", date(4, "17:30"), "Combo Bolus", { insulin: 1 });
      treatment(db, "stack-b", date(4), "Correction Bolus", { insulin: 1 });
      treatment(db, "stack-c", date(4, "18:05"), "Correction Bolus", { insulin: 1 });
      const result = report(db, { ...INITIAL_ARGS, date_to: "2025-02-05" });
      expect(result.exclusions).toMatchObject({ unknown_bolus_purpose: 1, override: 1, observed_zero: 1,
        possible_stacking: 1, pump_coverage: 1 });
      expect(result.windows[0].exposure.recorded_carbs).toBe("zero_or_unavailable_at_export");
      expect(result.windows[2].exposure).toMatchObject({ bolus_delivery: "observed_zero", recorded_upfront_u: 0 });
      expect(result.windows[3].event_clusters).toBe(2);
      expect(result.windows[4].cgm.covered).toBe(true);
      expect(result.windows[4].pump.covered).toBe(false);
      expect(result.source_freshness).toMatchObject({ cgm: { status: "recent" }, pump: { status: "stale" } });
    } finally {
      db.close();
    }
  });

  it("does not assign conflicting copies, neighboring carbs or inferred extended delivery to an isolated correction", () => {
    const db = archive();
    try {
      [1, 2, 3].forEach(day => recordWindow(db, date(day), 105));
      treatment(db, "conflict-a", date(1), "Correction Bolus", { insulin: 1, pump_event_id: "same" });
      treatment(db, "conflict-b", date(1), "Correction Bolus", { insulin: 2, pump_event_id: "same" });
      treatment(db, "correction-with-carbs", date(2), "Correction Bolus", { insulin: 1 });
      treatment(db, "carbs", date(2, "18:07"), "Carb Correction", { carbs: 15 });
      treatment(db, "extension", date(3), "Combo Bolus", { insulin: 1, carbs: 30, enteredinsulin: 2, splitExt: 50 });
      const result = report(db, { ...INITIAL_ARGS, date_to: "2025-02-03" });
      expect(result.exclusions).toMatchObject({ conflicting_duplicate: 1, other_carbs: 1, extended_delivery_uncertain: 1 });
      expect(result.denominators.included).toBe(0);
      expect(result.windows[2].exposure).toMatchObject({
        bolus_delivery: "partial", recorded_upfront_u: 1, programmed_total_u: 2,
      });
    } finally {
      db.close();
    }
  });

  it.each([
    ["Temp Basal", "TempRate", "2025-02-01T19:00:00Z", 60, true],
    ["Temp Basal", "TempRateAndAlgorithm", "2025-02-01T11:30:00Z", 60, true],
    ["Exercise", "Exercise", "2025-02-01T11:30:00Z", 60, true],
    ["Sleep", "Sleep (Scheduled)", "2025-01-30T11:00:00Z", 3600, true],
    ["Sleep", "Sleep (Manual)", "2025-02-01T11:30:00Z", 30, false],
    ["Temp Basal", "Algorithm", "2025-02-01T19:00:00Z", 60, false],
  ])("checks overlapping %s (%s) against the actual time frame", (type, notes, starts, duration, excludes) => {
    const db = archive();
    try {
      recordWindow(db, date(1), 110);
      treatment(db, "activity", starts, type, { notes, duration, rate: 0.75 });
      const result = report(db, { ...INITIAL_ARGS, date_to: "2025-02-01" });
      expect(result.denominators.included).toBe(excludes ? 0 : 1);
      expect(result.windows[0].exclusions.includes("other_pump_intervention")).toBe(excludes);
    } finally {
      db.close();
    }
  });

  it.each([
    ["Sleep", 240, "other_pump_intervention"],
    ["Exercise", 240, "other_pump_intervention"],
    ["Sleep", null, "mode_end_unverified"],
    ["Exercise", 60, null],
  ])("uses the final %s interval even if its provisional row remains in the archive", (type, duration, exclusion) => {
    const db = archive();
    try {
      recordWindow(db, date(1), 110);
      const starts = "2025-02-01T11:00:00Z";
      treatment(db, "provisional", starts, type, { notes: `${type} - Not Ended`, duration: 15, pump_event_id: "41" });
      if (duration != null) treatment(db, "final", starts, type, { notes: type, duration, pump_event_id: "41,42" });
      const result = report(db, { ...INITIAL_ARGS, date_to: "2025-02-01" });
      expect(result.denominators.included).toBe(exclusion ? 0 : 1);
      expect(result.windows[0].exclusions).toEqual(exclusion ? [exclusion] : []);
    } finally {
      db.close();
    }
  });

  it("carries a late local anchor through midnight and accounts for ambiguous and skipped DST clocks", () => {
    const db = archive();
    try {
      recordWindow(db, "2025-03-09T05:30:00Z", 75);
      const spring = report(db, { date_from: "2025-03-08", date_to: "2025-03-08", time: "23:30" });
      expect(spring.windows[0]).toMatchObject({ start: "2025-03-08T17:30:00-06:00",
        end: "2025-03-09T01:30:00-06:00", cohort: "no_bolus_observed",
        outcome: { low_episodes: 1, follow_up_readings: 25 } });
      expect(report(db, { date_from: "2025-03-09", date_to: "2025-03-09", time: "02:30" }).exclusions)
        .toEqual({ skipped_local_time: 1 });
      expect(report(db, { date_from: "2025-11-02", date_to: "2025-11-02", time: "01:30" }).exclusions)
        .toEqual({ ambiguous_local_time: 1 });
    } finally {
      db.close();
    }
  });

  it("keeps the settings-review tool outside the HTTP tool inventory and dispatch", async () => {
    const db = archive();
    const server = createMcpServer(db, "", "http");
    const client = new Client({ name: "http-evidence-fixture", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect((await client.listTools()).tools.map(tool => tool.name)).not.toContain(TOOL);
      const rejected = await client.callTool({ name: TOOL, arguments: INITIAL_ARGS });
      expect(rejected.content).toEqual([{ type: "text", text: expect.stringContaining("Unknown tool") }]);
      expect(rejected.isError).toBeUndefined();
    } finally {
      await Promise.all([client.close(), server.close()]);
      db.close();
    }
  });

  it("distinguishes tool errors, an empty read, and a stdio handshake timeout", async () => {
    const db = archive();
    const server = createMcpServer(db, "", "stdio");
    const client = new Client({ name: "evidence-fixture", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const silent = new StdioClientTransport({
      command: process.execPath,
      args: ["-e", "process.stdin.resume()"],
    });
    const stalled = new Client({ name: "stalled-evidence-fixture", version: "1" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect((await client.listTools()).tools.find(tool => tool.name === TOOL)?.annotations?.readOnlyHint).toBe(true);
      await expect(client.callTool({ name: TOOL, arguments: { ...INITIAL_ARGS, time: "bogus" } }))
        .resolves.toMatchObject({ isError: true });
      const empty = await client.callTool({ name: TOOL, arguments: { ...INITIAL_ARGS, date_to: "2025-02-01" } });
      expect(empty.isError).toBeUndefined();
      expect(empty.content).toEqual([{ type: "text", text: expect.stringContaining('"included": 0') }]);
      await expect(stalled.connect(silent, { timeout: 100 })).rejects.toThrow(/timed out/i);
    } finally {
      await Promise.all([stalled.close(), silent.close(), client.close(), server.close()]);
      db.close();
    }
  });
});
