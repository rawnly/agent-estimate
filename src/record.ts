/** One line of the estimates log (JSONL). Compatible with logs written by hand before this package existed. */
export interface EstimateRecord {
  ts: string;
  session_id?: string | null;
  model?: string | null;
  /** Agent harness that ran the task, e.g. "pi" or "claude-code". Recorded for stats, not used to calibrate. */
  harness?: string | null;
  task: string;
  type: string;
  tags?: string[];
  /** Agent's unscaled estimate, before calibration. */
  raw_est_min?: number | null;
  /** Calibrated estimate shown to the user. */
  est_min: number;
  range_min?: [number, number];
  confidence?: Confidence;
  breakdown_est?: Breakdown;
  /** null when the task was cancelled. */
  actual_min: number | null;
  breakdown_actual?: Breakdown;
  tool_calls?: number;
  miss_reason?: string;
  lesson?: string;
  /** Exclude from calibration (e.g. the run stalled for reasons unrelated to the work). */
  outlier?: boolean;
}

export type Breakdown = Record<string, number>;
export type Confidence = "low" | "medium" | "high";

export const DEFAULT_TASK_TYPES = [
  "bugfix",
  "feature",
  "refactor",
  "research",
  "review",
  "config",
  "docs",
] as const;

export interface RecordIssue {
  level: "error" | "warning";
  message: string;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Validate a parsed log line. `missThreshold` enforces the miss_reason rule on finished records. */
export function validateRecord(value: unknown, missThreshold = 0.3): RecordIssue[] {
  const issues: RecordIssue[] = [];
  const err = (message: string) => issues.push({ level: "error", message });
  const warn = (message: string) => issues.push({ level: "warning", message });

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    err("record is not a JSON object");
    return issues;
  }
  const r = value as Record<string, unknown>;

  if (typeof r.ts !== "string" || Number.isNaN(Date.parse(r.ts))) err("ts must be an ISO-8601 date");
  if (typeof r.task !== "string" || r.task.trim() === "") err("task is required");
  if (typeof r.type !== "string" || r.type === "") err("type is required");
  else if (!(DEFAULT_TASK_TYPES as readonly string[]).includes(r.type)) warn(`unknown type "${r.type}"`);
  if (!isNum(r.est_min) || r.est_min <= 0) err("est_min must be a positive number");
  if (r.actual_min !== null && (!isNum(r.actual_min) || r.actual_min < 0))
    err("actual_min must be a non-negative number or null");
  if (r.raw_est_min != null && (!isNum(r.raw_est_min) || r.raw_est_min <= 0))
    err("raw_est_min must be a positive number");
  if (r.raw_est_min == null) warn("raw_est_min missing: calibration falls back to est_min");
  if (r.model == null) warn("model missing: entry only counts toward type-level calibration");
  if (r.harness != null && (typeof r.harness !== "string" || r.harness === ""))
    err("harness must be a non-empty string");
  if (r.tags != null && (!Array.isArray(r.tags) || r.tags.some((t) => typeof t !== "string")))
    err("tags must be an array of strings");
  if (r.range_min != null) {
    const range = r.range_min;
    if (!Array.isArray(range) || range.length !== 2 || !range.every(isNum) || range[0] > range[1])
      err("range_min must be [low, high]");
  }
  for (const key of ["breakdown_est", "breakdown_actual"]) {
    const b = r[key];
    if (b == null) continue;
    if (typeof b !== "object" || Array.isArray(b) || !Object.values(b).every(isNum))
      err(`${key} must map step names to minutes`);
  }

  if (isNum(r.est_min) && r.est_min > 0 && isNum(r.actual_min)) {
    if (missRatio(r.est_min, r.actual_min) > missThreshold && !r.miss_reason)
      warn(`actual ${r.actual_min} is more than ${missThreshold * 100}% off estimate ${r.est_min} without miss_reason`);
  }
  if (r.actual_min === null && !r.miss_reason) warn("cancelled entry has no miss_reason");
  return issues;
}

export const missRatio = (est: number, actual: number) => Math.abs(actual - est) / est;
