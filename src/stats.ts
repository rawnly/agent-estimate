import { normalizeModel, quantile } from "./calibrate.ts";
import { missRatio, type EstimateRecord } from "./record.ts";

export type GroupBy = "type" | "model" | "type+model" | "harness";
export const GROUP_BY: readonly GroupBy[] = ["type", "model", "type+model", "harness"];

export interface GroupStats {
  key: string;
  /** Finished, non-outlier entries. */
  n: number;
  cancelled: number;
  /** Median actual / raw estimate: what calibration learns. */
  calibrationRatio: number | null;
  /** Median actual / calibrated estimate: 1.0 means calibration is working. */
  accuracyRatio: number | null;
  /** Share of finished entries within the miss threshold. */
  hitRate: number | null;
}

export interface Stats {
  total: number;
  groups: GroupStats[];
  repeatedLessons: { lesson: string; count: number }[];
}

const keyOf = (r: EstimateRecord, by: GroupBy) => {
  const model = normalizeModel(r.model) ?? "(unknown model)";
  if (by === "harness") return r.harness ?? "(unknown harness)";
  return by === "type" ? r.type : by === "model" ? model : `${r.type} · ${model}`;
};

const median = (xs: number[]) => (xs.length ? quantile([...xs].sort((a, b) => a - b), 0.5) : null);

export function computeStats(
  records: EstimateRecord[],
  { by = "type", missThreshold = 0.3, lessonRepeat = 3 }: { by?: GroupBy; missThreshold?: number; lessonRepeat?: number } = {},
): Stats {
  const groups = new Map<string, EstimateRecord[]>();
  for (const r of records) groups.set(keyOf(r, by), [...(groups.get(keyOf(r, by)) ?? []), r]);

  const out: GroupStats[] = [...groups].map(([key, rs]) => {
    const done = rs.filter((r) => r.actual_min != null && !r.outlier);
    return {
      key,
      n: done.length,
      cancelled: rs.filter((r) => r.actual_min == null).length,
      calibrationRatio: median(done.map((r) => r.actual_min! / (r.raw_est_min ?? r.est_min))),
      accuracyRatio: median(done.map((r) => r.actual_min! / r.est_min)),
      hitRate: done.length ? done.filter((r) => missRatio(r.est_min, r.actual_min!) <= missThreshold).length / done.length : null,
    };
  });
  out.sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));

  return { total: records.length, groups: out, repeatedLessons: repeatedLessons(records, lessonRepeat) };
}

const tokens = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 3),
  );

const jaccard = (a: Set<string>, b: Set<string>) => {
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter || 1);
};

/** Group lessons that share most of their words; groups at or above `threshold` should become notes. */
export function repeatedLessons(records: EstimateRecord[], threshold = 3): { lesson: string; count: number }[] {
  const clusters: { lesson: string; words: Set<string>; count: number }[] = [];
  for (const r of records) {
    if (!r.lesson?.trim()) continue;
    const words = tokens(r.lesson);
    const hit = clusters.find((c) => jaccard(c.words, words) >= 0.5);
    if (hit) hit.count++;
    else clusters.push({ lesson: r.lesson.trim(), words, count: 1 });
  }
  return clusters.filter((c) => c.count >= threshold).map(({ lesson, count }) => ({ lesson, count }));
}
