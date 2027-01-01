import type { DatabaseSync } from "../db/open.js";
import { tableColumns } from "../db/open.js";
import { parseTimestamp } from "../time.js";
import { num } from "./sql.js";

type Row = Record<string, unknown>;
const DAY_MS = 86_400_000;

export function treatmentRows(
  db: DatabaseSync, startMs: number, endMs: number, withRaw = false,
  carry: { intervals?: readonly string[]; history?: readonly string[] } = {}
): (Row & { _ms: number })[] {
  const effective = tableColumns(db, "treatments").has("insulin_effective") ? ", insulin_effective" : "";
  const lower = new Date(startMs - DAY_MS).toISOString();
  const upper = new Date(endMs + DAY_MS).toISOString();
  const intervals = carry.intervals ?? [];
  const history = carry.history ?? [];
  const filters: string[] = [];
  const carryArgs: string[] = [];
  if (intervals.length) {
    filters.push(`OR (LOWER(event_type) IN (${intervals.map(() => "?").join(",")})
      AND created_at < ? AND julianday(created_at) + duration_min / 1440.0 >= julianday(?))`);
    carryArgs.push(...intervals, lower, new Date(startMs).toISOString());
  }
  if (history.length) {
    filters.push(`OR (LOWER(event_type) IN (${history.map(() => "?").join(",")}) AND created_at < ?)`);
    carryArgs.push(...history, lower);
  }
  const rows = db
    .prepare(
      `SELECT id, created_at, timestamp_ms, event_type, insulin, carbs, duration_min, rate, percent, absolute,
              entered_by, notes${effective}${withRaw ? ", raw_json" : ""}
       FROM treatments
       WHERE (created_at >= ? AND created_at < ?) ${filters.join(" ")}
       ORDER BY created_at`
    )
    .all(lower, upper, ...carryArgs) as Row[];
  const out: (Row & { _ms: number })[] = [];
  for (const r of rows) {
    const ms = parseTimestamp(r.created_at) ?? num(r.timestamp_ms);
    if (ms == null || ms >= endMs) continue;
    if (ms < startMs) {
      const type = String(r.event_type).toLowerCase();
      const active = intervals.includes(type) && ms + (num(r.duration_min) ?? 0) * 60_000 > startMs;
      if (!active && !history.includes(type)) continue;
    }
    out.push({ ...r, _ms: ms });
  }
  out.sort((a, b) => a._ms - b._ms);
  return out;
}
