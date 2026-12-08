import { bar, line, over, PixelGrid, shade, toBraille, type Rgba, type Tone } from "./dither.ts";
import { quantile } from "./calibrate.ts";
import type { EstimateRecord } from "./record.ts";

export type Verdict = "hit" | "over" | "under" | "outlier";

export interface ChartPoint {
  task: string;
  ts: string;
  est: number;
  actual: number;
  verdict: Verdict;
}

export interface ChartOptions {
  /** Most recent finished tasks to show. Default 30. */
  last?: number;
  missThreshold?: number;
  /** Background the colors are composited over. Default dark. */
  theme?: "dark" | "light";
}

const BG: Record<"dark" | "light", Rgba> = { dark: [16, 16, 18, 255], light: [250, 250, 250, 255] };

export const VERDICT_TONE: Record<Verdict, Tone> = { hit: "green", over: "orange", under: "blue", outlier: "red" };
const VERDICT_LABEL: Record<Verdict, string> = {
  hit: "within threshold",
  over: "over",
  under: "under",
  outlier: "outlier",
};

/** Finished tasks in time order, newest `last`, each tagged by how its actual compared to the estimate. */
export function chartPoints(records: EstimateRecord[], { last = 30, missThreshold = 0.3 }: ChartOptions = {}): ChartPoint[] {
  return records
    .filter((r) => r.actual_min != null)
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
    .slice(-last)
    .map((r) => {
      const actual = r.actual_min!;
      const off = (actual - r.est_min) / r.est_min;
      const verdict: Verdict = r.outlier ? "outlier" : Math.abs(off) <= missThreshold ? "hit" : off > 0 ? "over" : "under";
      return { task: r.task, ts: r.ts, est: r.est_min, actual, verdict };
    });
}

/** Log scale in minutes: task times span 1 to 1000+, and a linear axis flattens every short task. */
export class LogScale {
  readonly top: number;
  readonly ticks: number[];

  constructor(max: number) {
    const steps = [1, 2, 5];
    const candidates: number[] = [];
    for (let mag = 1; candidates.at(-1) === undefined || candidates.at(-1)! < max; mag *= 10)
      for (const s of steps) candidates.push(s * mag);
    this.top = candidates.find((c) => c >= max) ?? 1;
    this.ticks = candidates.filter((c) => c <= this.top);
  }

  /** Bottom of the axis. Half a minute, so a 1-minute task still gets a visible bar. */
  static readonly FLOOR = 0.5;

  /** Pixel row (0 = top) for `minutes` in a plot `h` pixels tall. */
  y(minutes: number, h: number): number {
    const span = h - 1;
    const v = Math.max(LogScale.FLOOR, minutes);
    return span - (Math.log(v / LogScale.FLOOR) / Math.log(this.top / LogScale.FLOOR)) * span;
  }
}

/** Paint paired bars: estimate hatched grey, actual dithered in its verdict's tone. */
export function rasterize(points: ChartPoint[], scale: LogScale, w: number, h: number): PixelGrid {
  const g = new PixelGrid(w, h);
  // Guides on decades only; a line per tick turns into noise at braille resolution.
  for (const t of scale.ticks.filter((t) => Math.log10(t) % 1 === 0)) {
    const y = Math.round(scale.y(t, h));
    line(g, 0, y, w - 1, y, shade("grey", 0.4, 0.45), 4);
  }
  const n = points.length;
  if (n === 0) return g;
  const band = w / n;
  const group = Math.max(2, band * 0.72);
  const gap = group / 2 > 3 ? 1 : 0;
  const barW = Math.max(1, (group - gap) / 2);
  points.forEach((p, i) => {
    const x0 = i * band + (band - group) / 2;
    const ex0 = Math.round(x0);
    const ax0 = Math.round(x0 + barW + gap);
    bar(g, ex0, Math.round(x0 + barW) - 1, scale.y(p.est, h), "grey", "hatched", 0.9);
    bar(g, ax0, Math.round(x0 + 2 * barW + gap) - 1, scale.y(p.actual, h), VERDICT_TONE[p.verdict], "gradient");
  });
  return g;
}

export interface ChartSummary {
  n: number;
  hitRate: number | null;
  medianRatio: number | null;
}

export function summarize(points: ChartPoint[]): ChartSummary {
  const ratios = points.filter((p) => p.verdict !== "outlier").map((p) => p.actual / p.est).sort((a, b) => a - b);
  return {
    n: points.length,
    hitRate: points.length ? points.filter((p) => p.verdict === "hit").length / points.length : null,
    medianRatio: ratios.length ? quantile(ratios, 0.5) : null,
  };
}

const summaryParts = (s: ChartSummary) => [
  `hit rate ${s.hitRate == null ? "-" : `${Math.round(s.hitRate * 100)}%`}`,
  `median actual/estimate ${s.medianRatio == null ? "-" : `${s.medianRatio.toFixed(2)}x`}`,
];
const summaryText = (s: ChartSummary) => summaryParts(s).join(" · ");

const visibleWidth = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;

/** Greedily pack parts into lines no wider than `width` (ANSI-aware); a part wider than `width` gets its own line. */
function pack(parts: string[], sep: string, width: number): string[] {
  const lines: string[] = [];
  for (const part of parts) {
    const cur = lines.at(-1);
    if (cur !== undefined && visibleWidth(cur) + sep.length + visibleWidth(part) <= width) lines[lines.length - 1] = cur + sep + part;
    else lines.push(part);
  }
  return lines;
}

const fg = (c: Rgba, s: string) => `\x1b[38;2;${c[0]};${c[1]};${c[2]}m${s}\x1b[39m`;
const fmt = (v: number) => (v >= 1000 ? `${v / 1000}k` : String(v));

export interface TerminalOptions extends ChartOptions {
  /** Total columns available. Default 80. */
  width?: number;
  /** Plot rows (each row is 4 braille dots tall). Default 10. */
  rows?: number;
  /** Emit truecolor ANSI escapes. Default true. */
  color?: boolean;
}

/** Render the chart as braille text lines, with axis labels, dates, legend and summary. */
export function renderTerminal(records: EstimateRecord[], opts: TerminalOptions = {}): string[] {
  const { width = 80, rows = 10, color = true, theme = "dark" } = opts;
  const paint = (c: Rgba, s: string) => (color ? fg(c, s) : s);
  const dim = (s: string) => paint(shade("grey", theme === "dark" ? 0.55 : 0.35), s);

  const gutter = 5;
  const maxCols = Math.max(8, width - gutter - 1);
  const all = chartPoints(records, opts);
  // At least 2 columns (4 dots) per task, so both bars stay visible.
  const points = all.slice(-Math.floor(maxCols / 2));
  if (points.length === 0) return ["No finished estimates to chart yet."];

  const cols = Math.min(maxCols, points.length * 6);
  const scale = new LogScale(Math.max(...points.flatMap((p) => [p.est, p.actual])));
  const grid = rasterize(points, scale, cols * 2, rows * 4);
  const cells = toBraille(grid, BG[theme]);

  // Label each row that holds a tick, keeping the largest tick when several share a row.
  const labels = new Map<number, number>();
  for (const t of scale.ticks) labels.set(Math.floor(Math.round(scale.y(t, rows * 4)) / 4), t);

  const indent = " ".repeat(gutter + 1);
  const out = pack([`Estimate vs actual, last ${points.length} tasks`, "(minutes, log scale)"], " ", width).map(dim);
  cells.forEach((row, r) => {
    const label = labels.has(r) ? fmt(labels.get(r)!) : "";
    out.push(dim(label.padStart(gutter - 1)) + dim(" ┤") + row.map((c) => (c.color ? paint(c.color, c.char) : c.char)).join(""));
  });
  out.push(dim(`${" ".repeat(gutter)}└${"─".repeat(cols)}`));
  const first = points[0].ts.slice(0, 10);
  const lastTs = points.at(-1)!.ts.slice(0, 10);
  out.push(dim(indent + first + (cols > 22 ? lastTs.padStart(cols - first.length) : "")));

  const legend = [
    paint(shade("grey", 0.6), "⣿") + " estimate",
    ...(["hit", "over", "under", "outlier"] as const)
      .filter((v) => v !== "outlier" || points.some((p) => p.verdict === "outlier"))
      .map((v) => paint(shade(VERDICT_TONE[v], 0.6), "⣿") + ` ${VERDICT_LABEL[v]}`),
  ];
  out.push("", ...pack(legend, "   ", width - indent.length).map((l) => indent + l));
  out.push(...pack(summaryParts(summarize(points)), " · ", width - indent.length).map((l) => indent + dim(l)));
  return out;
}

export interface SvgOptions extends ChartOptions {
  width?: number;
  height?: number;
  /** Size of one dither pixel in SVG units. Default 3. */
  dot?: number;
}

const hex = (c: Rgba) => `#${[c[0], c[1], c[2]].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const esc = (s: string) => s.replace(/[<>&"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Render the chart as a standalone SVG: dithered pixels as merged rects, real text for axes and legend. */
export function renderSvg(records: EstimateRecord[], opts: SvgOptions = {}): string {
  const { width = 960, height = 380, dot = 3, theme = "dark" } = opts;
  const points = chartPoints(records, opts);
  const bg = BG[theme];
  const text = hex(shade("grey", theme === "dark" ? 0.7 : 0.25));
  const muted = hex(shade("grey", theme === "dark" ? 0.45 : 0.45));
  const pad = { left: 48, right: 16, top: 40, bottom: 76 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const gw = Math.floor(plotW / dot);
  const gh = Math.floor(plotH / dot);
  const scale = new LogScale(Math.max(1, ...points.flatMap((p) => [p.est, p.actual])));
  const grid = rasterize(points, scale, gw, gh);

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11">`,
    `<rect width="100%" height="100%" fill="${hex(bg)}"/>`,
    `<text x="${pad.left}" y="22" fill="${text}" font-size="13">Estimate vs actual, last ${points.length} tasks (minutes, log scale)</text>`,
    `<g transform="translate(${pad.left} ${pad.top})" shape-rendering="crispEdges">`,
  ];
  for (const r of grid.runs()) {
    const c = over(r.color, bg);
    parts.push(`<rect x="${r.x * dot}" y="${r.y * dot}" width="${r.len * dot}" height="${dot}" fill="${hex(c)}"/>`);
  }
  parts.push("</g>");
  for (const t of scale.ticks)
    parts.push(
      `<text x="${pad.left - 8}" y="${pad.top + scale.y(t, gh) * dot + 4}" fill="${muted}" text-anchor="end">${fmt(t)}</text>`,
    );
  if (points.length) {
    const y = pad.top + gh * dot + 16;
    parts.push(`<text x="${pad.left}" y="${y}" fill="${muted}">${points[0].ts.slice(0, 10)}</text>`);
    parts.push(`<text x="${pad.left + gw * dot}" y="${y}" fill="${muted}" text-anchor="end">${points.at(-1)!.ts.slice(0, 10)}</text>`);
    // Hover a bar pair for its task.
    const band = (gw * dot) / points.length;
    points.forEach((p, i) =>
      parts.push(
        `<rect x="${pad.left + i * band}" y="${pad.top}" width="${band}" height="${gh * dot}" fill="transparent"><title>${esc(
          `${p.task}\nestimate ${p.est} min, actual ${p.actual} min`,
        )}</title></rect>`,
      ),
    );
  }
  const legendY = height - 30;
  const entries: [Tone, string][] = [
    ["grey", "estimate"],
    ...(["hit", "over", "under", "outlier"] as const)
      .filter((v) => v !== "outlier" || points.some((p) => p.verdict === "outlier"))
      .map((v): [Tone, string] => [VERDICT_TONE[v], VERDICT_LABEL[v]]),
  ];
  let x = pad.left;
  for (const [tone, label] of entries) {
    parts.push(`<rect x="${x}" y="${legendY - 9}" width="10" height="10" fill="${hex(over(shade(tone, 0.6), bg))}"/>`);
    parts.push(`<text x="${x + 16}" y="${legendY}" fill="${text}">${label}</text>`);
    x += 28 + label.length * 7;
  }
  parts.push(`<text x="${pad.left}" y="${height - 10}" fill="${muted}">${summaryText(summarize(points))}</text>`);
  parts.push("</svg>");
  return parts.join("\n");
}
