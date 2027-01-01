import { tableExists, type DatabaseSync } from "../db/open.js";
import { eachDay, localIso, localParts, offsetMs, TIMEZONE } from "../time.js";
import { loadProfileTimeline, versionIndexAt, wallInstants } from "./profiles.js";
import { assertHm, dateWindow, json, num, QueryError, round } from "./sql.js";
import { treatmentRows } from "./treatments.js";

type Row = Record<string, unknown>;
type Bounds = { start: number; end: number };
type Reading = { date_ms: number; sgv: number };
type Treatment = {
  at: number;
  type: string;
  source: string;
  notes: string;
  pumpId: string;
  insulin: number | null;
  carbs: number | null;
  rate: number | null;
  duration: number | null;
  programmed: number | null;
  extended: boolean;
};
type DistinctTreatment = Treatment & { duplicates: number; conflict: boolean };
type Profile = { start_ms: number; key: number | null; dia: number | null };
type ModeRun = { type: string; start: number; observedThrough: number | null; closed: boolean };
type Cohort = "meal_associated" | "isolated_correction" | "isolated_automatic_correction" | "no_bolus_observed";
type Anchor = { day: string; at: number | null; exclusion?: "skipped_local_time" | "ambiguous_local_time" };
type Outcome = ReturnType<typeof outcomes>;
type Window = ReturnType<typeof evaluate>;

export const SETTINGS_EVIDENCE_TOOL = "get_settings_review_evidence";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PUMP = "pump (tconnectsync)";
const MODE_TYPES = ["exercise", "sleep"];
const INTERVAL_TYPES = ["temp basal", "activity", "temporary target", ...MODE_TYPES];
const POINT_INTERVENTIONS = ["basal suspension", "basal resume", "profile switch"];
const CGM_GAP = 15 * MINUTE;
const CLUSTER = 10 * MINUTE;
const EVENT_SEARCH = 15 * MINUTE;

function minuteArg(args: Row, key: string, fallback: number, min: number, max: number): number {
  const value = args[key] ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new QueryError(`${key} must be an integer from ${min} through ${max}`);
  }
  return value;
}

function findAnchors(days: string[], minutes: number): Anchor[] {
  return days.map(day => {
    const instants = wallInstants(day, minutes * 60);
    if (instants.length === 1) return { day, at: instants[0] };
    return { day, at: null, exclusion: instants.length ? "ambiguous_local_time" : "skipped_local_time" };
  });
}

function rawFields(value: unknown): Row {
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Row;
  } catch {
    return {};
  }
  return {};
}

function normalize(row: Row & { _ms: number }): Treatment {
  const raw = rawFields(row.raw_json);
  const type = String(row.event_type ?? "").trim().toLowerCase();
  const notes = String(row.notes ?? "").trim().toLowerCase();
  return {
    at: row._ms,
    type,
    source: String(row.entered_by ?? "").trim().toLowerCase(),
    notes,
    pumpId: String(raw.pump_event_id ?? "").split(",")[0].trim(),
    insulin: num(row.insulin),
    carbs: num(row.carbs),
    rate: num(row.absolute) ?? num(row.rate),
    duration: num(row.duration_min),
    programmed: num(raw.enteredinsulin),
    extended: (num(raw.splitExt) ?? 0) > 0 || /\bextended bolus\b/.test(notes),
  };
}

function distinctTreatments(rows: Treatment[]): DistinctTreatment[] {
  const result: DistinctTreatment[] = [];
  const byPumpRecord = new Map<string, { row: DistinctTreatment; signature: string }>();
  for (const row of rows) {
    const key = JSON.stringify([row.source, row.type, row.pumpId, row.at]);
    const previous = row.pumpId ? byPumpRecord.get(key) : undefined;
    if (previous) {
      previous.row.duplicates++;
      previous.row.conflict ||= previous.signature !== JSON.stringify(row);
      continue;
    }
    const event = { ...row, duplicates: 0, conflict: false };
    if (row.pumpId) byPumpRecord.set(key, { row: event, signature: JSON.stringify(row) });
    result.push(event);
  }
  return result;
}

function isBolus(row: Treatment): boolean {
  return row.type.includes("bolus") || row.type === "smb" ||
    (!row.type.includes("basal") && (row.insulin ?? 0) > 0);
}

function isPumpRecord(row: Treatment): boolean {
  return row.source === PUMP && (isBolus(row) || row.type === "temp basal" ||
    row.type === "basal suspension" || row.type === "basal resume");
}

function basalBounds(row: Treatment): Bounds | null {
  if (row.source !== PUMP || row.type !== "temp basal" || row.duration == null ||
      row.duration <= 0 || row.duration * MINUTE > DAY || row.rate == null || row.rate < 0) return null;
  return { start: row.at, end: row.at + row.duration * MINUTE };
}

function overlapsIntervention(row: Treatment, frame: Bounds): boolean {
  const startedInside = row.at >= frame.start && row.at < frame.end;
  const overlaps = startedInside || (row.at < frame.start && row.duration != null &&
    row.at + row.duration * MINUTE > frame.start);
  if (row.type === "temp basal") {
    return (overlaps && /\b(?:manual|temp\s*rate(?:\s*(?:and\s*algorithm|start))?)\b/.test(row.notes)) ||
      (startedInside && /\b(?:temp\s*rate\s*end|new\s*profile|pump\s*(?:suspended|resumed|shut\s*down))\b/.test(row.notes));
  }
  return (INTERVAL_TYPES.includes(row.type) && overlaps) || (POINT_INTERVENTIONS.includes(row.type) && startedInside);
}

function modeEndGaps(rows: Treatment[]): Bounds[] {
  const sessions = new Map<string, ModeRun>();
  for (const row of rows) {
    if (row.source !== PUMP || !MODE_TYPES.includes(row.type)) continue;
    const key = JSON.stringify([row.type, row.at, row.pumpId]);
    const mode = sessions.get(key) ?? { type: row.type, start: row.at, observedThrough: null, closed: false };
    if (/\bnot ended\b/.test(row.notes)) {
      const observed = row.at + Math.max(0, row.duration ?? 0) * MINUTE;
      mode.observedThrough = Math.max(mode.observedThrough ?? row.at, observed);
    } else if (row.duration != null && row.duration > 0) {
      mode.closed = true;
    }
    sessions.set(key, mode);
  }

  const latest = new Map<string, { start: number; next: number }>();
  const gaps: Bounds[] = [];
  for (const mode of [...sessions.values()].reverse()) {
    const later = latest.get(mode.type);
    const next = later?.start === mode.start ? later.next : later?.start ?? Infinity;
    if (!mode.closed && mode.observedThrough != null && mode.observedThrough < next) {
      gaps.push({ start: mode.observedThrough, end: next });
    }
    latest.set(mode.type, { start: mode.start, next });
  }
  return gaps;
}

function pumpCoverage(rows: DistinctTreatment[], frame: Bounds) {
  let edge = frame.start;
  let covered = 0;
  let estimate = 0;
  let longestGap = 0;
  let previousRate: number | null = null;
  let conflicting = false;
  for (const row of rows) {
    const bounds = basalBounds(row);
    if (!bounds) continue;
    const start = Math.max(bounds.start, frame.start);
    const end = Math.min(bounds.end, frame.end);
    if (end <= start) continue;
    conflicting ||= row.conflict || (start < edge && previousRate !== row.rate);
    longestGap = Math.max(longestGap, start - edge);
    const additional = Math.max(0, end - Math.max(edge, start));
    covered += additional;
    estimate += (row.rate ?? 0) * additional / (60 * MINUTE);
    if (end > edge) {
      edge = end;
      previousRate = row.rate;
    }
  }
  longestGap = Math.max(longestGap, frame.end - edge);
  return {
    covered: !conflicting && covered >= (frame.end - frame.start) * 0.9 && longestGap <= CGM_GAP,
    covered_minutes: round(covered / MINUTE, 1),
    longest_gap_minutes: round(longestGap / MINUTE, 1),
    basal_evidence: conflicting ? "conflicting" : covered ? "approximate" : "unavailable",
    estimated_recorded_basal_u: !conflicting && covered ? round(estimate, 3) : null,
    bolus_capture: "unverified",
  };
}

function cgmCoverage(readings: Reading[], frame: Bounds) {
  let edge = frame.start;
  let longestGap = 0;
  const slots = new Set<number>();
  for (const r of readings) {
    longestGap = Math.max(longestGap, r.date_ms - edge);
    edge = r.date_ms;
    if (r.date_ms < frame.end) slots.add(Math.floor((r.date_ms - frame.start) / (5 * MINUTE)));
  }
  longestGap = Math.max(longestGap, frame.end - edge);
  const expected = Math.ceil((frame.end - frame.start) / (5 * MINUTE));
  return {
    covered: slots.size >= expected * 0.8 && longestGap <= CGM_GAP,
    readings: readings.length,
    occupied_slots: slots.size,
    expected_slots: expected,
    longest_gap_minutes: round(longestGap / MINUTE, 1),
  };
}

function profiles(db: DatabaseSync): Profile[] {
  if (["profile_versions", "profile_settings", "profile_segments"].some(table => !tableExists(db, table))) return [];
  const signatures = new Map<string, number>();
  return loadProfileTimeline(db).map(version => {
    const profile = version.active_profile ? version.profiles.get(version.active_profile) : undefined;
    if (!profile) return { start_ms: version.start_ms, key: null, dia: null };
    const signature = JSON.stringify(profile);
    if (!signatures.has(signature)) signatures.set(signature, signatures.size + 1);
    return { start_ms: version.start_ms, key: signatures.get(signature) ?? null, dia: profile.dia_hours };
  });
}

function profileFor(timeline: Profile[], frame: Bounds, at: number, lookback: number) {
  const initial = versionIndexAt(timeline, frame.start);
  const atAnchor = versionIndexAt(timeline, at);
  const beforeEnd = versionIndexAt(timeline, frame.end);
  const profile = timeline[atAnchor];
  if (!profile || profile.key == null || !timeline[initial] || timeline[initial].key == null) {
    return { key: null, version_start: null, exclusion: "profile_unavailable" };
  }
  const changed = timeline.slice(initial, beforeEnd + 1).some(row => row.key !== profile.key);
  const shortLookback = profile.dia == null || profile.dia <= 0 || lookback < profile.dia * 60;
  return {
    key: profile.key,
    version_start: new Date(profile.start_ms).toISOString(),
    exclusion: changed ? "profile_change" : shortLookback ? "insulin_lookback_unverified" : null,
  };
}

function countClusters(boluses: Treatment[]): number {
  return boluses.filter((event, index) => index === 0 || event.at - boluses[index - 1].at > CLUSTER).length;
}

function exposureOf(target: DistinctTreatment | undefined) {
  const row = target?.conflict ? undefined : target;
  const carbs = row?.carbs;
  const insulin = row?.insulin;
  const extended = row?.extended ?? false;
  return {
    bolus_delivery: target?.conflict ? "conflicting" : !row ? "no_record" : insulin == null ? "missing" :
      extended ? "partial" : insulin === 0 ? "observed_zero" : insulin > 0 ? "recorded" : "invalid",
    recorded_upfront_u: !row ? null : row.insulin,
    programmed_total_u: row?.programmed ?? null,
    calculator_recommendation: "unavailable",
    meal_correction_split: "unknown",
    recorded_carbs: carbs == null ? "missing" : carbs > 0 ? "positive_entry" :
      carbs < 0 ? "invalid" : row?.source === PUMP ? "zero_or_unavailable_at_export" : "observed_zero",
    carbs_g: carbs != null && carbs > 0 ? carbs : null,
  };
}

function cohortFor(target: Treatment | undefined): Cohort | null {
  if (!target) return "no_bolus_observed";
  if (target.source === PUMP && target.notes === "automatic bolus" && !(target.carbs && target.carbs > 0)) {
    return "isolated_automatic_correction";
  }
  if (target.type === "correction bolus" && !(target.carbs && target.carbs > 0)) return "isolated_correction";
  if (target.carbs != null && target.carbs > 0 &&
      target.type !== "correction bolus" && !target.notes.includes("automatic bolus")) return "meal_associated";
  return null;
}

function outcomes(readings: Reading[], at: number) {
  const baseline = readings.filter(row => row.date_ms <= at).at(-1);
  const followUp = readings.filter(row => row.date_ms >= at);
  const last = followUp.at(-1);
  if (!baseline || !last || at - baseline.date_ms > CGM_GAP) return null;
  let lows = 0;
  let previous: Reading | undefined;
  for (const point of followUp) {
    if (point.sgv < 80 && (!previous || previous.sgv >= 80 || point.date_ms - previous.date_ms > CGM_GAP)) lows++;
    previous = point;
  }
  return {
    baseline_mgdl: baseline.sgv,
    delta_mgdl: last.sgv - baseline.sgv,
    follow_up_readings: followUp.length,
    low_episodes: lows,
  };
}

function evaluate(
  at: number, lookback: number, followUp: number, glucose: Reading[], rows: DistinctTreatment[],
  interventionRows: Treatment[], unknownModeEnds: Bounds[], timeline: Profile[]
) {
  const frame = { start: at - lookback * MINUTE, end: at + followUp * MINUTE };
  const readings = glucose.filter(row => row.date_ms >= frame.start && row.date_ms <= frame.end);
  const treatments = rows.filter(row => row.at >= frame.start && row.at < frame.end);
  const boluses = treatments.filter(isBolus);
  const target = boluses.find(row => row.at >= at && row.at < at + EVENT_SEARCH);
  const cohort = !target && boluses.length ? null : cohortFor(target);
  const exposure = exposureOf(target);
  const profile = profileFor(timeline, frame, at, lookback);
  const cgm = cgmCoverage(readings, frame);
  const pump = pumpCoverage(rows, frame);
  const outcome = cgm.covered ? outcomes(readings, at) : null;
  const exclusions: string[] = [];

  if (!outcome) exclusions.push("cgm_coverage");
  if (!pump.covered) exclusions.push("pump_coverage");
  if (profile.exclusion) exclusions.push(profile.exclusion);
  if (treatments.some(row => row.conflict)) exclusions.push("conflicting_duplicate");
  if (boluses.length > (target ? 1 : 0)) exclusions.push(target ? "possible_stacking" : "bolus_outside_anchor");
  if (treatments.some(row => row !== target && (row.carbs ?? 0) > 0)) exclusions.push("other_carbs");
  if (treatments.some(row => /\b(?:override|declined correction)\b/.test(row.notes))) exclusions.push("override");
  if (interventionRows.some(row => overlapsIntervention(row, frame))) exclusions.push("other_pump_intervention");
  if (unknownModeEnds.some(mode => mode.start < frame.end && mode.end > frame.start)) {
    exclusions.push("mode_end_unverified");
  }
  if (target?.extended) exclusions.push("extended_delivery_uncertain");
  if (exposure.bolus_delivery === "observed_zero") exclusions.push("observed_zero");
  if (["missing", "invalid"].includes(exposure.bolus_delivery)) exclusions.push("bolus_delivery_unavailable");
  if (target && !cohort) exclusions.push("unknown_bolus_purpose");

  const basalDuplicates = rows.filter(row => row.at < frame.start && (basalBounds(row)?.end ?? 0) > frame.start);
  return {
    day: localParts(at).ymd,
    anchor: localIso(at),
    start: localIso(frame.start),
    end: localIso(frame.end),
    event_offset_minutes: target ? round((target.at - at) / MINUTE, 1) : null,
    clock_changes: [(offsetMs(at) - offsetMs(frame.start)) / MINUTE, (offsetMs(frame.end) - offsetMs(at)) / MINUTE],
    cohort,
    cgm,
    pump,
    profile: { key: profile.key, version_start: profile.version_start },
    duplicate_rows: [...treatments, ...basalDuplicates].reduce((sum, row) => sum + row.duplicates, 0),
    bolus_records: boluses.length,
    event_clusters: countClusters(boluses),
    exposure,
    exclusions,
    outcome,
  };
}

function median(values: number[]): number | null {
  const sorted = values.slice().sort((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  if (!sorted.length) return null;
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
}

function summarize(outcomes: NonNullable<Outcome>[]) {
  return {
    n: outcomes.length,
    median_delta_mgdl: median(outcomes.map(row => row.delta_mgdl)),
    windows_with_low: outcomes.filter(row => row.low_episodes > 0).length,
    low_episodes: outcomes.reduce((sum, row) => sum + row.low_episodes, 0),
  };
}

function comparisons(windows: Window[]) {
  const groups = new Map<string, Window[]>();
  for (const window of windows) {
    if (window.exclusions.length || !window.outcome) continue;
    const baseline = Math.floor(window.outcome.baseline_mgdl / 30) * 30;
    const key = JSON.stringify([window.profile.key, baseline, window.clock_changes]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)?.push(window);
  }
  return Array.from(groups.values(), group => {
    const forCohort = (cohort: Cohort) => group.filter(w => w.cohort === cohort);
    const scores = (rows: Window[]) => rows.flatMap(row => row.outcome ? [row.outcome] : []);
    const meals = new Map<number, Window[]>();
    for (const meal of forCohort("meal_associated")) {
      const band = Math.floor((meal.exposure.carbs_g ?? 0) / 15) * 15;
      if (!meals.has(band)) meals.set(band, []);
      meals.get(band)?.push(meal);
    }
    const reference = summarize(scores(forCohort("no_bolus_observed")));
    const compare = (stats: ReturnType<typeof summarize>) => {
      const a = stats.median_delta_mgdl;
      const b = reference.median_delta_mgdl;
      const grade = stats.n >= 2 && reference.n >= 2 ? "matched_descriptive" :
        a != null && b != null ? "lead_only" : "unmatched";
      return { ...stats, grade, difference_from_no_bolus_mgdl: a == null || b == null ? null : a - b };
    };
    const compared = (cohort: Cohort) => {
      return compare(summarize(scores(forCohort(cohort))));
    };
    const template = group[0];
    const baseline = Math.floor((template.outcome?.baseline_mgdl ?? 0) / 30) * 30;
    return {
      profile_key: template.profile.key,
      baseline_band_mgdl: [baseline, baseline + 30],
      clock_changes_minutes: template.clock_changes,
      no_bolus_observed: reference,
      isolated_correction: compared("isolated_correction"),
      isolated_automatic_correction: compared("isolated_automatic_correction"),
      meal_associated: Array.from(meals, ([band, rows]) => {
        return { carb_band_g: [band, band + 15], ...compare(summarize(scores(rows))) };
      }),
    };
  });
}

function freshness(latest: number | null, at: number, maxMinutes: number) {
  return {
    latest: latest == null ? null : new Date(latest).toISOString(),
    lag_minutes: latest == null ? null : round((at - latest) / MINUTE, 1),
    status: latest == null ? "missing" : at - latest > maxMinutes * MINUTE ? "stale" : "recent",
  };
}

function readEvidence(db: DatabaseSync, anchors: Anchor[], lookback: number, followUp: number) {
  const times = anchors.flatMap(anchor => anchor.at == null ? [] : [anchor.at]);
  const start = times[0] - lookback * MINUTE;
  const end = times[times.length - 1] + followUp * MINUTE;
  const glucose = times.length ? db.prepare(
    "SELECT date_ms, sgv FROM sgv WHERE date_ms >= ? AND date_ms <= ? AND sgv > 0 ORDER BY date_ms"
  ).all(start, end) as Reading[] : [];
  const records = times.length ? treatmentRows(db, start - DAY, end + 1, true,
    { intervals: INTERVAL_TYPES, history: MODE_TYPES }).map(normalize) : [];
  const rows = distinctTreatments(records);
  const interventionRows = records.filter(row => INTERVAL_TYPES.includes(row.type) || POINT_INTERVENTIONS.includes(row.type));
  const unknownModeEnds = modeEndGaps(records);
  const timeline = times.length ? profiles(db) : [];
  const byAnchor = new Map(times.map(at => [at,
    evaluate(at, lookback, followUp, glucose, rows, interventionRows, unknownModeEnds, timeline)]));
  const evaluated = [...byAnchor.values()];
  const windows = anchors.map(anchor => (anchor.at == null ? null : byAnchor.get(anchor.at)) ??
    { day: anchor.day, exclusions: [anchor.exclusion ?? "invalid_local_time"] });
  const reasons: Record<string, number> = {};
  for (const window of windows) {
    for (const reason of window.exclusions) reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  const included = evaluated.filter(window => !window.exclusions.length).length;
  const pumpLatest = rows.filter(isPumpRecord).reduce((latest, row) => {
    if (row.conflict) return latest;
    return Math.max(latest, Math.min(end, basalBounds(row)?.end ?? row.at));
  }, -Infinity);
  return {
    source_freshness: times.length ? {
      evaluated_through: new Date(end).toISOString(),
      cgm: freshness(glucose.at(-1)?.date_ms ?? null, end, 20),
      pump: freshness(Number.isFinite(pumpLatest) ? pumpLatest : null, end, 120),
      pump_basis: "observed_treatment_or_commanded_basal_interval",
    } : null,
    denominators: { planned_days: anchors.length, evaluated_windows: evaluated.length, included, excluded: anchors.length - included },
    exclusions: reasons,
    comparisons: comparisons(evaluated),
    windows,
  };
}

export function runSettingsReviewEvidence(db: DatabaseSync, args: Row): string {
  const { from, to } = dateWindow(args, 31);
  const localTime = assertHm(args.time, "time");
  if (localTime == null || localTime === 1440) throw new QueryError("time must be an anchor from 00:00 through 23:59");
  const lookback = minuteArg(args, "lookback_minutes", 360, 60, 720);
  const followUp = minuteArg(args, "follow_up_minutes", 120, 30, 360);
  const days = findAnchors(eachDay(from, to), localTime);
  db.exec("BEGIN DEFERRED");
  try {
    return json({
      request: { date_from: from, date_to: to, time: args.time, timezone: TIMEZONE,
        lookback_minutes: lookback, follow_up_minutes: followUp, event_search_minutes: EVENT_SEARCH / MINUTE },
      ...readEvidence(db, days, lookback, followUp),
      limitations: [
        "Comparisons describe recorded windows. They cannot establish a setting effect or uninterrupted bolus capture.",
        "A profile version is indexed by upload time. Its recorded start is approximate.",
        "No bolus observed means no bolus in the archive under the stated coverage screen. Food intake is unknown.",
        "Commanded basal rate times recorded duration is an approximation. Actual basal delivery and calculator recommendation are unavailable.",
      ],
    });
  } finally {
    db.exec("ROLLBACK");
  }
}
