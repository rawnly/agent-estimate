import type { Confidence, EstimateRecord } from "./record.ts";

export interface CalibrationQuery {
  type: string;
  model?: string | null;
}

export interface CalibrationOptions {
  /** Fewest samples a tier needs before it is used. Default 3. */
  minSamples?: number;
}

export interface Calibration {
  ratio: number;
  p25: number;
  p75: number;
  /** Samples used after dropping outliers. */
  n: number;
  /** Samples dropped as statistical outliers. */
  dropped: number;
  basis: "type+model" | "type" | "all" | "none";
  confidence: Confidence;
}

/** Strip thinking level and annotations so "a/b:high (orchestrator: x)" matches "a/b:low". */
export function normalizeModel(model: string | null | undefined): string | null {
  if (!model) return null;
  return model.replace(/\s*\(.*\)\s*$/, "").replace(/:[a-z]+$/i, "").trim().toLowerCase() || null;
}

/** Linear-interpolated quantile of an ascending array. */
export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

interface Sample {
  ratio: number;
  type: string;
  model: string | null;
}

function samples(records: EstimateRecord[]): Sample[] {
  const out: Sample[] = [];
  for (const r of records) {
    const base = r.raw_est_min ?? r.est_min;
    if (r.outlier || r.actual_min == null || !(base > 0) || !(r.actual_min > 0)) continue;
    out.push({ ratio: r.actual_min / base, type: r.type, model: normalizeModel(r.model) });
  }
  return out;
}

/** Drop ratios whose modified z-score (on log scale) exceeds 3.5. Needs 5+ samples to judge. */
export function dropOutliers(ratios: number[]): { kept: number[]; dropped: number } {
  if (ratios.length < 5) return { kept: ratios, dropped: 0 };
  const logs = ratios.map(Math.log);
  const med = quantile([...logs].sort((a, b) => a - b), 0.5);
  const mad = quantile(logs.map((l) => Math.abs(l - med)).sort((a, b) => a - b), 0.5);
  if (mad === 0) return { kept: ratios, dropped: 0 };
  const kept = ratios.filter((_, i) => Math.abs((0.6745 * (logs[i] - med)) / mad) <= 3.5);
  return { kept, dropped: ratios.length - kept.length };
}

function confidenceFor(n: number, p25: number, p75: number): Confidence {
  const spread = p75 / p25;
  if (n >= 10 && spread <= 3) return "high";
  if (n >= 5 && spread <= 6) return "medium";
  return "low";
}

/**
 * Ratio of actual to raw estimate, from the most specific history with enough samples:
 * same type and model, then same type, then everything.
 */
export function calibrate(
  records: EstimateRecord[],
  query: CalibrationQuery,
  options: CalibrationOptions = {},
): Calibration {
  const min = options.minSamples ?? 3;
  const all = samples(records);
  const model = normalizeModel(query.model);
  const tiers: [Calibration["basis"], Sample[]][] = [
    ["type", all.filter((s) => s.type === query.type)],
    ["all", all],
  ];
  if (model) tiers.unshift(["type+model", all.filter((s) => s.type === query.type && s.model === model)]);

  for (const [basis, tier] of tiers) {
    const { kept, dropped } = dropOutliers(tier.map((s) => s.ratio));
    if (kept.length < min && basis !== "all") continue;
    if (kept.length === 0) break;
    const sorted = [...kept].sort((a, b) => a - b);
    const p25 = quantile(sorted, 0.25);
    const p75 = quantile(sorted, 0.75);
    return {
      ratio: quantile(sorted, 0.5),
      p25,
      p75,
      n: kept.length,
      dropped,
      basis,
      confidence: kept.length < min ? "low" : confidenceFor(kept.length, p25, p75),
    };
  }
  return { ratio: 1, p25: 1, p75: 1, n: 0, dropped: 0, basis: "none", confidence: "low" };
}

export interface ScaledEstimate {
  raw_est_min: number;
  est_min: number;
  range_min: [number, number];
  confidence: Confidence;
  calibration: Calibration;
}

export function scale(raw: number, calibration: Calibration): ScaledEstimate {
  const round = (v: number) => Math.max(1, Math.round(v));
  return {
    raw_est_min: raw,
    est_min: round(raw * calibration.ratio),
    range_min: [round(raw * calibration.p25), round(raw * calibration.p75)],
    confidence: calibration.confidence,
    calibration,
  };
}
