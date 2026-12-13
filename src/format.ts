import type { StartResult } from "./estimator.ts";
import type { EstimateRecord } from "./record.ts";
import type { Stats } from "./stats.ts";

const pct = (v: number | null) => (v == null ? "-" : `${Math.round(v * 100)}%`);
const x = (v: number | null) => (v == null ? "-" : `${v.toFixed(2)}x`);

export function formatStart(r: StartResult): string {
  const c = r.calibration;
  const basis =
    c.basis === "none"
      ? "no history yet, ratio 1.0"
      : `ratio ${c.ratio.toFixed(2)} from ${c.n} ${c.basis} entries${c.dropped ? `, ${c.dropped} outliers dropped` : ""}`;
  const similar = r.similar_tasks.length
    ? [
        "Similar completed tasks:",
        ...r.similar_tasks.map(({ record, score }) =>
          `  ${Math.round(score * 100)}%  ${record.task} — ${record.actual_min} min actual / ${record.raw_est_min ?? record.est_min} min raw`,
        ),
      ]
    : [];
  return [
    `Estimate ${r.est_min} min (range ${r.range_min[0]}-${r.range_min[1]}, ${r.confidence} confidence).`,
    `Raw ${r.raw_est_min} min, ${basis}.`,
    ...similar,
    `Clock started, id ${r.id}.`,
  ].join("\n");
}

export function formatFinished(r: EstimateRecord): string {
  if (r.actual_min == null) return `Cancelled "${r.task}" (estimate was ${r.est_min} min): ${r.miss_reason}.`;
  const delta = r.actual_min - r.est_min;
  return `Logged "${r.task}": estimate ${r.est_min} min, actual ${r.actual_min} min (${delta >= 0 ? "+" : ""}${delta}).${
    r.miss_reason ? ` Miss: ${r.miss_reason}.` : ""
  }`;
}

export function formatStats(s: Stats): string {
  const rows = s.groups.map((g) =>
    [g.key, String(g.n), String(g.cancelled), x(g.calibrationRatio), x(g.accuracyRatio), pct(g.hitRate)],
  );
  const head = ["group", "done", "cancelled", "actual/raw", "actual/est", "hit rate"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  const out = [`${s.total} entries`, "", line(head), ...rows.map(line)];
  if (s.repeatedLessons.length) {
    out.push("", "Lessons repeated often enough to become a note:");
    for (const l of s.repeatedLessons) out.push(`  ${l.count}x  ${l.lesson}`);
  }
  return out.join("\n");
}
