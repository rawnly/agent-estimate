#!/usr/bin/env node
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { calibrate } from "./calibrate.ts";
import { renderSvg, renderTerminal } from "./chart.ts";
import { Estimator, MissReasonRequiredError } from "./estimator.ts";
import { formatFinished, formatStart, formatStats } from "./format.ts";
import type { Breakdown } from "./record.ts";
import { computeStats, GROUP_BY, type GroupBy } from "./stats.ts";
import { configPath, loadConfig, readLog } from "./store.ts";

const HELP = `ae: calibrated time estimates for coding agents

Usage: ae <command> [options]

Commands:
  start      Calibrate a raw breakdown against the log and start the clock
             --task <text> --type <type> --breakdown inspection=10,implementation=40,validation=15
             [--tags a,b] [--model provider/id:level] [--harness <name>] [--session <id>]
  stop       Stop the clock and append the record
             [--id <id>] [--actual <min>] [--breakdown-actual k=v,...] [--tool-calls <n>]
             [--miss-reason <text>] [--lesson <text>] [--outlier]
  cancel     Log an abandoned task with actual_min null   [--id <id>] [--reason <text>]
  status     List running estimates
  calibrate  Show the ratio a new task would get           --type <type> [--model <model>]
  stats      Accuracy per group                            [--by type|model|type+model|harness]
  chart      Dithered chart of estimate vs actual per task
             [--last 30] [--rows 10] [--svg out.svg] [--light] [--no-color]
  lint       Validate every log line; exits 1 on errors
  config     Print the resolved configuration

Global options:
  --log <path>   Log file (default: $AGENT_ESTIMATE_LOG, then config file, then XDG data dir)
  --json         Machine-readable output
  -v, --version  Print the version

Model and session default to $AGENT_ESTIMATE_MODEL / $AGENT_ESTIMATE_SESSION, then Pi's
$PI_PROVIDER/$PI_MODEL:$PI_REASONING_LEVEL and $PI_SESSION_ID.
Harness defaults to $AGENT_ESTIMATE_HARNESS, then "pi" inside Pi, "claude-code" inside Claude Code.
`;

export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export function parseBreakdown(s: string | undefined): Breakdown | undefined {
  if (!s) return undefined;
  const out: Breakdown = {};
  for (const part of s.split(",")) {
    const [k, v] = part.split("=").map((p) => p.trim());
    const n = Number(v);
    if (!k || !Number.isFinite(n) || n < 0) throw new Error(`bad breakdown step "${part}": use name=minutes`);
    out[k] = n;
  }
  return out;
}

function envModel(env: NodeJS.ProcessEnv): string | undefined {
  if (env.AGENT_ESTIMATE_MODEL) return env.AGENT_ESTIMATE_MODEL;
  if (env.PI_PROVIDER && env.PI_MODEL)
    return `${env.PI_PROVIDER}/${env.PI_MODEL}${env.PI_REASONING_LEVEL ? `:${env.PI_REASONING_LEVEL}` : ""}`;
  return undefined;
}

/** Only harnesses that announce themselves in the environment; anything else stays unknown rather than guessed. */
export function detectHarness(env: NodeJS.ProcessEnv): string | undefined {
  if (env.AGENT_ESTIMATE_HARNESS) return env.AGENT_ESTIMATE_HARNESS;
  if (env.PI_CODING_AGENT === "true") return "pi";
  if (env.CLAUDECODE) return "claude-code";
  return undefined;
}

const num = (s: string | undefined) => {
  if (s == null) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${s}`);
  return n;
};

export interface MainOptions {
  /** Terminal width for charts. */
  columns?: number;
  /** Whether stdout is a terminal (enables color). */
  isTTY?: boolean;
}

export function main(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  opts: MainOptions = {},
): { code: number; out: string } {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      log: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      task: { type: "string" },
      type: { type: "string" },
      tags: { type: "string" },
      breakdown: { type: "string" },
      model: { type: "string" },
      harness: { type: "string" },
      session: { type: "string" },
      id: { type: "string" },
      actual: { type: "string" },
      "breakdown-actual": { type: "string" },
      "tool-calls": { type: "string" },
      "miss-reason": { type: "string" },
      lesson: { type: "string" },
      outlier: { type: "boolean" },
      reason: { type: "string" },
      by: { type: "string" },
      last: { type: "string" },
      rows: { type: "string" },
      svg: { type: "string" },
      light: { type: "boolean" },
      "no-color": { type: "boolean" },
    },
  });
  const cmd = positionals[0];
  if (o.version) return { code: 0, out: o.json ? JSON.stringify({ version: VERSION }, null, 2) : VERSION };
  if (o.help || !cmd) return { code: cmd || o.help ? 0 : 1, out: HELP };

  const config = loadConfig(o.log ? { log: o.log } : {}, env);
  const est = new Estimator(config);
  const session = o.session ?? env.AGENT_ESTIMATE_SESSION ?? env.PI_SESSION_ID ?? null;
  const emit = (data: unknown, text: string) => ({ code: 0, out: o.json ? JSON.stringify(data, null, 2) : text });

  switch (cmd) {
    case "start": {
      const r = est.start({
        task: o.task ?? "",
        type: o.type ?? "",
        tags: o.tags?.split(",").map((t) => t.trim()).filter(Boolean),
        breakdown: parseBreakdown(o.breakdown) ?? {},
        model: o.model ?? envModel(env) ?? null,
        harness: o.harness ?? detectHarness(env) ?? null,
        session_id: session,
      });
      return emit(r, formatStart(r));
    }
    case "stop": {
      const r = est.stop({
        id: o.id,
        session_id: session,
        actual_min: num(o.actual),
        breakdown_actual: parseBreakdown(o["breakdown-actual"]),
        tool_calls: num(o["tool-calls"]),
        miss_reason: o["miss-reason"],
        lesson: o.lesson,
        outlier: o.outlier,
      });
      return emit(r, formatFinished(r));
    }
    case "cancel": {
      const r = est.cancel({ id: o.id, session_id: session, reason: o.reason });
      return emit(r, formatFinished(r));
    }
    case "status": {
      const active = est.active();
      const text = active.length
        ? active
            .map((a) => `${a.id}  ${est.elapsedMin(a)}/${a.record.est_min} min  ${a.record.type}  ${a.record.task}`)
            .join("\n")
        : "No estimate is running.";
      return emit(active, text);
    }
    case "calibrate": {
      if (!o.type) throw new Error("--type is required");
      const c = calibrate(est.records(), { type: o.type, model: o.model ?? envModel(env) }, { minSamples: config.minSamples });
      return emit(c, `ratio ${c.ratio.toFixed(2)} (p25 ${c.p25.toFixed(2)}, p75 ${c.p75.toFixed(2)}), n=${c.n}, basis ${c.basis}, ${c.confidence} confidence`);
    }
    case "stats": {
      const by = (o.by ?? "type") as GroupBy;
      if (!GROUP_BY.includes(by)) throw new Error(`--by must be one of ${GROUP_BY.join(", ")}`);
      const s = computeStats(est.records(), { by, missThreshold: config.missThreshold, lessonRepeat: config.lessonRepeat });
      return emit(s, formatStats(s));
    }
    case "chart": {
      const common = {
        last: num(o.last),
        missThreshold: config.missThreshold,
        theme: o.light ? ("light" as const) : ("dark" as const),
      };
      if (o.svg) {
        writeFileSync(o.svg, renderSvg(est.records(), common));
        return { code: 0, out: `Wrote ${o.svg}` };
      }
      const color = !o["no-color"] && !env.NO_COLOR && (opts.isTTY ?? false);
      return {
        code: 0,
        out: renderTerminal(est.records(), { ...common, rows: num(o.rows), width: opts.columns ?? 80, color }).join("\n"),
      };
    }
    case "lint": {
      const lines = readLog(config.log, config.missThreshold);
      const problems = lines.filter((l) => l.issues.length);
      const errors = problems.reduce((n, l) => n + l.issues.filter((i) => i.level === "error").length, 0);
      const text = [
        ...problems.flatMap((l) => l.issues.map((i) => `${config.log}:${l.line}: ${i.level}: ${i.message}`)),
        `${lines.length} lines, ${errors} errors, ${problems.reduce((n, l) => n + l.issues.length, 0) - errors} warnings`,
      ].join("\n");
      return { ...emit(problems, text), code: errors ? 1 : 0 };
    }
    case "config":
      return emit({ ...config, configFile: configPath(env) }, JSON.stringify({ ...config, configFile: configPath(env) }, null, 2));
    default:
      return { code: 1, out: `unknown command "${cmd}"\n\n${HELP}` };
  }
}

const isEntry = () => {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};
if (isEntry()) {
  try {
    const { code, out } = main(process.argv.slice(2), process.env, {
      columns: process.stdout.columns,
      isTTY: process.stdout.isTTY,
    });
    (code ? process.stderr : process.stdout).write(`${out}\n`);
    process.exitCode = code;
  } catch (e) {
    process.stderr.write(`ae: ${(e as Error).message}\n`);
    process.exitCode = e instanceof MissReasonRequiredError ? 3 : 1;
  }
}
