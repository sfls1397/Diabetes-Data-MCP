import { describe, expect, it } from "vitest";
import { dayRangeMs, parseHm, parseTimestamp } from "../src/time.js";

describe("America/Chicago day math", () => {
  it("handles the spring-forward day as 23 hours", () => {
    const { startMs, endMs } = dayRangeMs("2026-03-08", "2026-03-08");
    expect(new Date(startMs).toISOString()).toBe("2026-03-08T06:00:00.000Z");
    expect((endMs - startMs) / 3_600_000).toBe(23);
  });

  it("reads 24:00 as the end of the day and refuses malformed times", () => {
    expect(["06:00", "24:00", "24:30", "7:5"].map(parseHm)).toEqual([360, 1440, null, null]);
  });

  it("parses Nightscout timestamps as UTC when no zone is given", () => {
    expect(parseTimestamp("2025-11-03T09:00:00-06:00")).toBe(Date.parse("2025-11-03T15:00:00Z"));
    expect(parseTimestamp("2025-11-03T15:00:00")).toBe(Date.parse("2025-11-03T15:00:00Z"));
    expect(parseTimestamp("2025-11-03T15:00:00.000Z")).toBe(Date.parse("2025-11-03T15:00:00Z"));
    expect(parseTimestamp("")).toBeNull();
  });
});
