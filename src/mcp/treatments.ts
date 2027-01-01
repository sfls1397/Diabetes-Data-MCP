import type { DatabaseSync } from "../db/open.js";
import { tableColumns } from "../db/open.js";
import { parseTimestamp } from "../time.js";
import { num } from "./sql.js";

type Row = Record<string, unknown>;
const DAY_MS = 86_400_000;

export function treatmentRows(
  db: DatabaseSync, startMs: number, endMs: number, withRaw = false, carryTypes: readonly string[] = []
): (Row & { _ms: number })[] {
  const effective = tableColumns(db, "treatments").has("insulin_effective") ? ", insulin_effective" : "";
  const carryFilter = carryTypes.length
    ? `OR (LOWER(event_type) IN (${carryTypes.map(() => "?").join(",")})
        AND created_at < ? AND julianday(created_at) + duration_min / 1440.0 >= julianday(?))`
    : "";
  const lower = new Date(startMs - DAY_MS).toISOString();
  const upper = new Date(endMs + DAY_MS).toISOString();
  const carryArgs = carryTypes.length ? [...carryTypes, lower, new Date(startMs).toISOString()] : [];
  const rows = db
    .prepare(
      `SELECT id, created_at, timestamp_ms, event_type, insulin, carbs, duration_min, rate, percent, absolute,
              entered_by, notes${effective}${withRaw ? ", raw_json" : ""}
       FROM treatments
       WHERE (created_at >= ? AND created_at < ?) ${carryFilter}
       ORDER BY created_at`
    )
    .all(lower, upper, ...carryArgs) as Row[];
  const out: (Row & { _ms: number })[] = [];
  for (const r of rows) {
    const ms = parseTimestamp(r.created_at) ?? num(r.timestamp_ms);
    if (ms == null || ms >= endMs) continue;
    if (ms < startMs && !(carryTypes.includes(String(r.event_type).toLowerCase()) &&
        ms + (num(r.duration_min) ?? 0) * 60_000 > startMs)) continue;
    out.push({ ...r, _ms: ms });
  }
  out.sort((a, b) => a._ms - b._ms);
  return out;
}
