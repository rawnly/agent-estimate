import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { main } from "../src/cli.ts";
import { chartPoints, LogScale, PixelGrid, rasterize, renderSvg, renderTerminal, shade, toBraille, type EstimateRecord } from "../src/index.ts";

const rec = (est: number, actual: number | null, over: Partial<EstimateRecord> = {}): EstimateRecord => ({
  ts: "2026-12-01T10:00:00Z",
  task: "t",
  type: "feature",
  est_min: est,
  actual_min: actual,
  ...over,
});

const visibleWidth = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;

describe("dither engine", () => {
  test("braille packs 2x4 dots per cell like dither-ratatui", () => {
    const g = new PixelGrid(2, 4);
    g.set(0, 0, [255, 255, 255, 255]);
    g.set(1, 3, [255, 255, 255, 255]);
    const [[cell]] = toBraille(g, [0, 0, 0, 255]);
    assert.equal(cell.char, "\u2881");
    assert.deepEqual(cell.color, [255, 255, 255, 255]);
  });

  test("tone ramps get brighter and stay in gamut", () => {
    const lum = (c: readonly number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    for (const tone of ["green", "blue", "orange", "grey"] as const) {
      assert.ok(lum(shade(tone, 0.2)) < lum(shade(tone, 0.8)), tone);
      assert.ok(shade(tone, 0.5).every((v) => v >= 0 && v <= 255));
    }
  });

  test("runs merge identical neighbours", () => {
    const g = new PixelGrid(5, 1);
    for (const x of [0, 1, 2, 4]) g.set(x, 0, [1, 2, 3, 255]);
    assert.deepEqual([...g.runs()].map((r) => [r.x, r.len]), [[0, 3], [4, 1]]);
  });
});

describe("chart data", () => {
  test("keeps finished tasks in time order and tags each verdict", () => {
    const points = chartPoints(
      [
        rec(10, 10, { ts: "2026-12-03T00:00:00Z" }),
        rec(10, 30, { ts: "2026-12-01T00:00:00Z" }),
        rec(10, null),
        rec(10, 2, { ts: "2026-12-02T00:00:00Z" }),
        rec(10, 900, { ts: "2026-12-04T00:00:00Z", outlier: true }),
      ],
      {},
    );
    assert.deepEqual(points.map((p) => p.verdict), ["over", "under", "hit", "outlier"]);
    assert.equal(chartPoints([rec(1, 1), rec(1, 1), rec(1, 1)], { last: 2 }).length, 2);
  });

  test("log scale rounds up to a 1-2-5 step and maps minutes to rows", () => {
    const s = new LogScale(848);
    assert.equal(s.top, 1000);
    assert.deepEqual(s.ticks, [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]);
    assert.equal(s.y(1000, 101), 0);
    assert.equal(s.y(0.5, 101), 100);
    assert.ok(s.y(1, 101) < 100, "a 1-minute task still gets height");
  });

  test("bars light pixels, taller for bigger values", () => {
    const g = rasterize([{ task: "a", ts: "", est: 2, actual: 100, verdict: "over" }], new LogScale(100), 20, 40);
    const topLit = (x0: number, x1: number) => {
      // Guide lines are faint (alpha < 200) and span the full width; bars are not.
      for (let y = 0; y < 40; y++) for (let x = x0; x <= x1; x++) if ((g.get(x, y)?.[3] ?? 0) > 200) return y;
      return 40;
    };
    assert.ok(topLit(13, 17) < topLit(3, 7), "actual bar (right) is taller than estimate bar (left)");
  });
});

describe("renderers", () => {
  const records = Array.from({ length: 40 }, (_, i) =>
    rec(10 + i, i % 3 ? 5 + i : 200, { ts: new Date(Date.UTC(2026, 10, 1 + i)).toISOString(), task: `task <${i}> & "x"` }),
  );

  test("terminal lines never exceed the width, with or without color", () => {
    for (const width of [40, 80, 132])
      for (const color of [true, false]) {
        const lines = renderTerminal(records, { width, color });
        assert.ok(lines.every((l) => visibleWidth(l) <= width), `width ${width} color ${color}`);
        assert.equal(lines.some((l) => l.includes("\x1b")), color);
      }
  });

  test("terminal shows axis labels, dates and the summary", () => {
    const out = renderTerminal(records, { width: 100, color: false }).join("\n");
    assert.match(out, /100 ┤/);
    assert.match(out, /2026-11-\d\d/);
    assert.match(out, /hit rate \d+%/);
    assert.equal(renderTerminal([], {})[0], "No finished estimates to chart yet.");
  });

  test("svg is standalone, escapes task names and has one hover target per task", () => {
    const svg = renderSvg(records, { last: 25 });
    assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    assert.equal((svg.match(/<title>/g) ?? []).length, 25);
    assert.ok(!svg.includes("task <"), "task names are escaped");
    assert.ok(svg.trimEnd().endsWith("</svg>"));
  });

  test("cli chart writes an svg or prints plain text when not a tty", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-estimate-chart-"));
    const log = join(dir, "log.jsonl");
    const env = { AGENT_ESTIMATE_LOG: log, AGENT_ESTIMATE_CONFIG: join(dir, "none.json") };
    main(["start", "--task", "t", "--type", "docs", "--breakdown", "a=5"], env);
    main(["stop", "--actual", "5"], env);
    const svg = join(dir, "c.svg");
    assert.equal(main(["chart", "--svg", svg], env).code, 0);
    assert.ok(existsSync(svg) && readFileSync(svg, "utf8").includes("</svg>"));
    const text = main(["chart"], env, { columns: 60, isTTY: false }).out;
    assert.ok(!text.includes("\x1b"));
    assert.match(text, /last 1 tasks/);
  });
});
