import type { DatabaseSync } from "../db/open.js";
import { tableColumns } from "../db/open.js";
import { parseTimestamp } from "../time.js";
import { num } from "./sql.js";

type Row = Record<string, unknown>;
const DAY_MS = 86_400_000;

export function treatmentRows(db: DatabaseSync, startMs: number, endMs: number, withRaw = false): (Row & { _ms: number })[] {
  const effective = tableColumns(db, "treatments").has("insulin_effective") ? ", insulin_effective" : "";
  const rows = db
    .prepare(
      `SELECT id, created_at, timestamp_ms, event_type, insulin, carbs, duration_min, rate, percent, absolute,
              entered_by, notes${effective}${withRaw ? ", raw_json" : ""}
       FROM treatments
       WHERE created_at >= ? AND created_at < ?
       ORDER BY created_at`
    )
    .all(new Date(startMs - DAY_MS).toISOString(), new Date(endMs + DAY_MS).toISOString()) as Row[];
  const out: (Row & { _ms: number })[] = [];
  for (const r of rows) {
    const ms = parseTimestamp(r.created_at) ?? num(r.timestamp_ms);
    if (ms == null || ms < startMs || ms >= endMs) continue;
    out.push({ ...r, _ms: ms });
  }
  out.sort((a, b) => a._ms - b._ms);
  return out;
}
