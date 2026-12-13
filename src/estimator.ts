import { randomBytes } from "node:crypto";
import { calibrate, scale, type ScaledEstimate } from "./calibrate.ts";
import { missRatio, type Breakdown, type EstimateRecord } from "./record.ts";
import { findSimilarTasks, type SimilarTask } from "./similar.ts";
import { appendRecord, readActive, readRecords, writeActive, type ActiveEstimate, type Config } from "./store.ts";

export interface StartInput {
  task: string;
  type: string;
  tags?: string[];
  /** Unscaled per-step minutes; the raw estimate is their sum. */
  breakdown: Breakdown;
  model?: string | null;
  harness?: string | null;
  session_id?: string | null;
}

export interface StartResult extends ScaledEstimate {
  similar_tasks: SimilarTask[];
  id: string;
  started_at: string;
}

export interface StopInput {
  id?: string;
  session_id?: string | null;
  /** Override the measured wall-clock minutes. */
  actual_min?: number;
  breakdown_actual?: Breakdown;
  tool_calls?: number;
  miss_reason?: string;
  lesson?: string;
  outlier?: boolean;
}

export class MissReasonRequiredError extends Error {
  readonly est: number;
  readonly actual: number;
  constructor(est: number, actual: number, threshold: number) {
    super(
      `actual ${actual} min is ${Math.round(missRatio(est, actual) * 100)}% off the ${est} min estimate ` +
        `(limit ${threshold * 100}%): pass miss_reason naming the concrete cause`,
    );
    this.est = est;
    this.actual = actual;
  }
}

const sum = (b: Breakdown) => Object.values(b).reduce((a, v) => a + v, 0);

export class Estimator {
  readonly config: Config;
  private readonly now: () => Date;
  constructor(config: Config, now: () => Date = () => new Date()) {
    this.config = config;
    this.now = now;
  }

  records(): EstimateRecord[] {
    return readRecords(this.config.log, this.config.missThreshold);
  }

  active(): ActiveEstimate[] {
    return readActive(this.config.log);
  }

  /** Calibrate the raw breakdown against history and start the clock. */
  start(input: StartInput): StartResult {
    if (!input.task?.trim()) throw new Error("task is required");
    if (!input.type) throw new Error("type is required");
    const raw = sum(input.breakdown ?? {});
    if (!(raw > 0)) throw new Error("breakdown must contain at least one positive step");

    const records = this.records();
    const scaled = scale(raw, calibrate(records, input, { minSamples: this.config.minSamples }));
    const similar_tasks = findSimilarTasks(records, input);
    const entry: ActiveEstimate = {
      id: randomBytes(4).toString("hex"),
      started_at: this.now().toISOString(),
      record: {
        session_id: input.session_id ?? null,
        model: input.model ?? null,
        harness: input.harness ?? null,
        task: input.task.trim(),
        type: input.type,
        tags: input.tags ?? [],
        raw_est_min: scaled.raw_est_min,
        est_min: scaled.est_min,
        range_min: scaled.range_min,
        confidence: scaled.confidence,
        breakdown_est: input.breakdown,
      },
    };
    writeActive(this.config.log, [...this.active(), entry]);
    return { ...scaled, similar_tasks, id: entry.id, started_at: entry.started_at };
  }

  /** Pick by id, else the newest estimate of the session, else the newest overall. */
  find(id?: string, session_id?: string | null): ActiveEstimate {
    const active = this.active();
    if (active.length === 0) throw new Error("no estimate is running");
    if (id) {
      const hit = active.find((a) => a.id === id);
      if (!hit) throw new Error(`no running estimate with id ${id}`);
      return hit;
    }
    const mine = session_id ? active.filter((a) => a.record.session_id === session_id) : [];
    return (mine.length ? mine : active).at(-1)!;
  }

  elapsedMin(entry: ActiveEstimate): number {
    return Math.max(1, Math.round((this.now().getTime() - Date.parse(entry.started_at)) / 60_000));
  }

  /** Stop the clock and append the finished record. Throws MissReasonRequiredError instead of logging a silent miss. */
  stop(input: StopInput = {}): EstimateRecord {
    const entry = this.find(input.id, input.session_id);
    const actual = input.actual_min ?? this.elapsedMin(entry);
    const est = entry.record.est_min;
    if (missRatio(est, actual) > this.config.missThreshold && !input.miss_reason?.trim())
      throw new MissReasonRequiredError(est, actual, this.config.missThreshold);

    const record: EstimateRecord = {
      ts: this.now().toISOString(),
      ...entry.record,
      actual_min: actual,
      ...(input.breakdown_actual ? { breakdown_actual: input.breakdown_actual } : {}),
      ...(input.tool_calls != null ? { tool_calls: input.tool_calls } : {}),
      ...(input.miss_reason ? { miss_reason: input.miss_reason } : {}),
      ...(input.lesson ? { lesson: input.lesson } : {}),
      ...(input.outlier ? { outlier: true } : {}),
    };
    this.finish(entry, record);
    return record;
  }

  /** Log an abandoned task with actual_min null so it stays visible but never calibrates. */
  cancel(input: { id?: string; session_id?: string | null; reason?: string; tool_calls?: number } = {}): EstimateRecord {
    const entry = this.find(input.id, input.session_id);
    const record: EstimateRecord = {
      ts: this.now().toISOString(),
      ...entry.record,
      actual_min: null,
      miss_reason: input.reason?.trim() || "cancelled",
      ...(input.tool_calls != null ? { tool_calls: input.tool_calls } : {}),
    };
    this.finish(entry, record);
    return record;
  }

  private finish(entry: ActiveEstimate, record: EstimateRecord): void {
    appendRecord(this.config.log, record);
    writeActive(
      this.config.log,
      this.active().filter((a) => a.id !== entry.id),
    );
  }
}
