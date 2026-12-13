#!/usr/bin/env node
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { calibrate } from "./calibrate.ts";
import { renderSvg, renderTerminal } from "./chart.ts";
import { Estimator, MissReasonRequiredError } from "./estimator.ts";
import { formatFinished, formatStart, formatStats } from "./format.ts";
import { DEFAULT_TASK_TYPES, type Breakdown } from "./record.ts";
import { computeStats, GROUP_BY, type GroupBy } from "./stats.ts";
import { configPath, loadConfig, readLog } from "./store.ts";

export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const DOCS = "https://github.com/rawnly/agent-estimate";

/** Success, crash, bad invocation, and the one failure mode callers branch on. */
export const EXIT = { ok: 0, failure: 1, usage: 2, missReason: 3 } as const;

export interface Result {
  code: number;
  out: string;
  err?: string;
}

/* ------------------------------------------------------------------ help text */

const ESC = {
  title: "\x1b[1m",
  heading: "\x1b[1;36m",
  command: "\x1b[1;32m",
  flag: "\x1b[33m",
  example: "\x1b[2m",
} as const;

type Role = keyof typeof ESC;
type Paint = (role: Role, text: string) => string;

const paintWith = (color: boolean): Paint => (role, text) =>
  color ? `${ESC[role]}${text}\x1b[0m` : text;

export interface CommandSpec {
  name: string;
  summary: string;
  usage: string;
  flags: ReadonlyArray<readonly [string, string]>;
  examples: readonly string[];
}

export const COMMANDS: readonly CommandSpec[] = [
  {
    name: "start",
    summary: "Calibrate a raw breakdown against the log and start the clock",
    usage: "ae start --task <text> --type <type> --breakdown <name=min,...> [options]",
    flags: [
      ["--task <text>", "What you are about to do (required)"],
      ["--type <type>", `${DEFAULT_TASK_TYPES.join(", ")} (required)`],
      ["--breakdown <k=v,...>", "Unscaled minutes per step (required)"],
      ["--tags <a,b>", "Tags that find similar past tasks"],
      ["--model <provider/id>", "Defaults to $AGENT_ESTIMATE_MODEL, then Pi's"],
      ["--harness <name>", "Who runs the task: pi, claude-code, codex, …"],
      ["--session <id>", "Defaults to $AGENT_ESTIMATE_SESSION, then $PI_SESSION_ID"],
    ],
    examples: [
      'ae start --task "add CSV export" --type feature --tags ts,api --breakdown inspection=10,implementation=40,validation=15',
    ],
  },
  {
    name: "stop",
    summary: "Stop the clock and append the record",
    usage: "ae stop [--actual <min>] [options]",
    flags: [
      ["--id <id>", "Estimate to stop (default: newest of this session)"],
      ["--actual <min>", "Measured minutes (default: the clock's elapsed time)"],
      ["--breakdown-actual <k=v,...>", "Measured minutes per step"],
      ["--tool-calls <n>", "How many tool calls it took"],
      ["--miss-reason <text>", "Required when actual is >missThreshold off"],
      ["--lesson <text>", "One reusable thing to remember next time"],
      ["--outlier", "Keep the record out of calibration"],
    ],
    examples: [
      'ae stop --actual 14 --breakdown-actual inspection=3,implementation=8,validation=3',
      'ae stop --actual 40 --miss-reason "full suite adds 3 min"',
    ],
  },
  {
    name: "cancel",
    summary: "Log an abandoned task with actual_min null",
    usage: "ae cancel [--reason <text>] [options]",
    flags: [
      ["--id <id>", "Estimate to cancel (default: newest of this session)"],
      ["--reason <text>", "Why it was abandoned"],
    ],
    examples: ['ae cancel --reason "user changed plans"'],
  },
  {
    name: "status",
    summary: "List running estimates",
    usage: "ae status",
    flags: [],
    examples: ["ae status"],
  },
  {
    name: "calibrate",
    summary: "Show the ratio a new task would get, without starting the clock",
    usage: "ae calibrate --type <type> [--model <model>]",
    flags: [
      ["--type <type>", `${DEFAULT_TASK_TYPES.join(", ")} (required)`],
      ["--model <model>", "Calibrate for this model only"],
    ],
    examples: ["ae calibrate --type feature"],
  },
  {
    name: "stats",
    summary: "Estimation accuracy per group, plus lessons that keep repeating",
    usage: "ae stats [--by <group>]",
    flags: [["--by <group>", `${GROUP_BY.join(", ")} (default: type)`]],
    examples: ["ae stats --by model", "ae stats --by type+model"],
  },
  {
    name: "chart",
    summary: "Dithered chart of estimate vs actual per task",
    usage: "ae chart [--last <n>] [--svg <file>] [options]",
    flags: [
      ["--last <n>", "How many recent tasks to draw"],
      ["--rows <n>", "Height of the terminal chart"],
      ["--svg <file>", "Write a standalone SVG instead of drawing here"],
      ["--light", "Theme for a light terminal background"],
    ],
    examples: ["ae chart", "ae chart --svg chart.svg --last 30"],
  },
  {
    name: "lint",
    summary: "Validate every log line; exits 1 on errors",
    usage: "ae lint",
    flags: [],
    examples: ["ae lint"],
  },
  {
    name: "config",
    summary: "Print the resolved configuration",
    usage: "ae config",
    flags: [],
    examples: ["ae config"],
  },
];

const GLOBAL_FLAGS: ReadonlyArray<readonly [string, string]> = [
  ["--log <path>", "Log file (default: $AGENT_ESTIMATE_LOG, config, then XDG)"],
  ["--json", "Machine-readable output on stdout"],
  ["--no-color", "No color, even on a terminal"],
  ["-h, --help", "Help for ae, or for one command"],
  ["-v, --version", "Print the version"],
];

function optionLines(paint: Paint, flags: CommandSpec["flags"] | typeof GLOBAL_FLAGS): string[] {
  if (!flags.length) return [];
  const width = Math.max(...flags.map(([flag]) => flag.length));
  return flags.map(([flag, description]) => `  ${paint("flag", flag.padEnd(width))}  ${description}`);
}

function sections(paint: Paint, groups: Array<[string, string[]]>): string[] {
  return groups.flatMap(([heading, lines], i) => [
    ...(i ? [""] : []),
    paint("heading", heading),
    ...lines,
  ]);
}

export function renderGlobalHelp(paint: Paint): string[] {
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  return [
    `${paint("title", "ae")} — calibrated time estimates for coding agents`,
    "",
    ...sections(paint, [
      ["Usage", ["  ae <command> [options]", "  ae <command> --help"]],
      ["Commands", COMMANDS.map((c) => `  ${paint("command", c.name.padEnd(width))}  ${c.summary}`)],
      [
        "Examples",
        [
          '  ae start --task "add CSV export" --type feature --breakdown inspection=10,implementation=40,validation=15',
          "  ae status",
          "  ae stop --actual 14",
          "  ae stats --by type",
          "  ae chart --svg chart.svg",
        ].map((line) => paint("example", line)),
      ],
      ["Options", optionLines(paint, GLOBAL_FLAGS)],
      [
        "Environment",
        [
          "  AGENT_ESTIMATE_LOG, AGENT_ESTIMATE_MODEL, AGENT_ESTIMATE_SESSION, AGENT_ESTIMATE_HARNESS,",
          "  AGENT_ESTIMATE_CONFIG. Model and session also read Pi's PI_PROVIDER/PI_MODEL/PI_SESSION_ID.",
        ],
      ],
      ["Color", ["  On when writing to a terminal; off with --no-color, $NO_COLOR or TERM=dumb."]],
      ["Exit codes", ["  0 ok   1 error   2 bad usage   3 a miss_reason is required"]],
    ]),
    "",
    DOCS,
  ];
}

export function renderCommandHelp(spec: CommandSpec, paint: Paint): string[] {
  return [
    `${paint("title", `ae ${spec.name}`)} — ${spec.summary}`,
    "",
    ...sections(paint, [
      ["Usage", [`  ${spec.usage}`]],
      ...(spec.flags.length ? ([["Options", optionLines(paint, spec.flags)]] as Array<[string, string[]]>) : []),
      ["Examples", spec.examples.map((e) => paint("example", `  ${e}`))],
    ]),
    "",
    `Every command takes ${paint("flag", "--log")}, ${paint("flag", "--json")}, ${paint("flag", "--no-color")}, ` +
      `${paint("flag", "-h")} and ${paint("flag", "-v")}. Run \`ae --help\` for all commands.`,
  ];
}

/** What `ae` alone shows: what it is, two examples, and where the full help lives. */
export function renderConciseHelp(paint: Paint): string[] {
  return [
    `${paint("title", "ae")} — calibrated time estimates for coding agents`,
    "",
    ...sections(paint, [
      ["Usage", ["  ae <command> [options]"]],
      [
        "Examples",
        [
          `  ${paint("example", 'ae start --task "add CSV export" --type feature --breakdown inspection=10,implementation=40')}`,
          `  ${paint("example", "ae stop --actual 14")}`,
        ],
      ],
      [
        "Commands",
        [
          `  ${paint("command", "start")}   calibrate a raw breakdown and start the clock`,
          `  ${paint("command", "stop")}    stop the clock and append the record`,
          `  ${paint("command", "stats")}   accuracy per group`,
        ],
      ],
    ]),
    "",
    `Run \`ae --help\` for every command, or \`ae <command> --help\` for one.`,
  ];
}

/* -------------------------------------------------------------- suggestions */

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/** The closest candidate, if it is close enough to be worth suggesting. */
export function suggest(input: string, candidates: readonly string[]): string | undefined {
  let best: { word: string; distance: number } | undefined;
  for (const word of candidates) {
    const distance = editDistance(input.toLowerCase(), word.toLowerCase());
    if (!best || distance < best.distance) best = { word, distance };
  }
  return best && best.distance <= Math.max(2, Math.floor(best.word.length / 3)) ? best.word : undefined;
}

/* ------------------------------------------------------------------- parsing */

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

const num = (s: string | undefined) => {
  if (s == null) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${s}`);
  return n;
};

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

/** Color per stream: a TTY, minus everything that asks for plain text. */
export function colorEnabled(env: NodeJS.ProcessEnv, isTTY: boolean | undefined, noColorFlag: boolean): boolean {
  return !!isTTY && !noColorFlag && !env.NO_COLOR && env.TERM !== "dumb";
}

/** Rewrite node's parseArgs messages as one short sentence, like the rest of the CLI's errors. */
export function rewriteParseError(message: string): string {
  const unknown = /^Unknown option '(--[^']+)'/.exec(message);
  if (unknown) return `unknown option ${unknown[1]}`;
  const missingValue = /^Option '(--?[^' <]+)[^']*' argument missing/.exec(message);
  if (missingValue) return `${missingValue[1]} needs a value`;
  return message;
}

/* ---------------------------------------------------------------------- main */

export interface MainOptions {
  /** Terminal width for charts. */
  columns?: number;
  /** Whether stdout is a terminal (enables color on stdout). */
  isTTY?: boolean;
  /** Whether stderr is a terminal (enables color on stderr). */
  isTTYErr?: boolean;
}

interface Options {
  log?: string;
  json?: boolean;
  help?: boolean;
  version?: boolean;
  task?: string;
  type?: string;
  tags?: string;
  breakdown?: string;
  model?: string;
  harness?: string;
  session?: string;
  id?: string;
  actual?: string;
  "breakdown-actual"?: string;
  "tool-calls"?: string;
  "miss-reason"?: string;
  lesson?: string;
  outlier?: boolean;
  reason?: string;
  by?: string;
  last?: string;
  rows?: string;
  svg?: string;
  light?: boolean;
  "no-color"?: boolean;
}

export function main(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  opts: MainOptions = {},
): Result {
  const text = (lines: string[]) => lines.join("\n");
  const noColor = argv.includes("--no-color");
  const paintOut = paintWith(colorEnabled(env, opts.isTTY, noColor));
  const paintErr = paintWith(colorEnabled(env, opts.isTTYErr, noColor));
  const fail = (message: string, extra: string[] = []): Result => ({
    code: EXIT.usage,
    out: "",
    err: text([`ae: ${message}`, ...(extra.length ? ["", ...extra] : [])]),
  });

  let o: Options;
  let positionals: string[];
  try {
    const parsed = parseArgs({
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
    o = parsed.values as Options;
    positionals = parsed.positionals;
  } catch (e) {
    return fail(rewriteParseError((e as Error).message), ["Run `ae --help` for the list of options."]);
  }

  const cmd = positionals[0];

  // Help wins over everything: `-h` can be stuck on the end of any command line.
  if (o.help || cmd === "help") {
    const target = cmd === "help" ? positionals[1] : cmd;
    if (!target) return { code: EXIT.ok, out: text(renderGlobalHelp(paintOut)) };
    const spec = COMMANDS.find((c) => c.name === target);
    if (spec) return { code: EXIT.ok, out: text(renderCommandHelp(spec, paintOut)) };
    const near = suggest(target, COMMANDS.map((c) => c.name));
    return fail(`${target} is not a command${near ? `. Did you mean \`ae ${near}\`?` : ""}`, [
      "Run `ae --help` to see the commands.",
    ]);
  }
  if (o.version) return { code: EXIT.ok, out: o.json ? JSON.stringify({ version: VERSION }, null, 2) : VERSION };
  if (!cmd) return { code: EXIT.failure, out: "", err: text(renderConciseHelp(paintErr)) };

  const spec = COMMANDS.find((c) => c.name === cmd);
  if (!spec) {
    const near = suggest(cmd, COMMANDS.map((c) => c.name));
    return fail(`${cmd} is not a command${near ? `. Did you mean \`ae ${near}\`?` : ""}`, [
      "Run `ae --help` to see the commands.",
    ]);
  }

  // Everything the user typed becomes numbers or fails here, before any state changes.
  let breakdown: Breakdown | undefined;
  let breakdownActual: Breakdown | undefined;
  let actual: number | undefined;
  let toolCalls: number | undefined;
  let last: number | undefined;
  let rows: number | undefined;
  try {
    breakdown = parseBreakdown(o.breakdown);
    breakdownActual = parseBreakdown(o["breakdown-actual"]);
    actual = num(o.actual);
    toolCalls = num(o["tool-calls"]);
    last = num(o.last);
    rows = num(o.rows);
  } catch (e) {
    return fail((e as Error).message, [`Run \`ae ${cmd} --help\` for the flags of ${cmd}.`]);
  }

  const required: Record<string, Array<[string, unknown]>> = {
    start: [
      ["--task", o.task],
      ["--type", o.type],
      ["--breakdown", o.breakdown],
    ],
    calibrate: [["--type", o.type]],
  };
  const missing = (required[cmd] ?? []).filter(([, value]) => !value).map(([flag]) => flag);
  if (missing.length)
    return fail(`${cmd} needs ${missing.join(", ")}`, [
      `Usage: ${spec.usage}`,
      `Try:   ${spec.examples[0]}`,
      `Run \`ae ${cmd} --help\` for every flag.`,
    ]);
  if (cmd === "stats" && o.by && !(GROUP_BY as readonly string[]).includes(o.by)) {
    const near = suggest(o.by, GROUP_BY);
    return fail(`--by must be one of ${GROUP_BY.join(", ")}${near ? ` (did you mean "${near}"?)` : ""}`, [
      "Run `ae stats --help`.",
    ]);
  }

  const warnings: string[] = [];
  if (o.type && !(DEFAULT_TASK_TYPES as readonly string[]).includes(o.type)) {
    const near = suggest(o.type, DEFAULT_TASK_TYPES);
    warnings.push(
      `ae: unknown type "${o.type}"${near ? `, did you mean "${near}"?` : ""}; recorded as typed (see \`ae --help\`)`,
    );
  }
  const done = (r: Result): Result => (warnings.length ? { ...r, err: [r.err, ...warnings].filter(Boolean).join("\n") } : r);

  const session = o.session ?? env.AGENT_ESTIMATE_SESSION ?? env.PI_SESSION_ID ?? null;

  try {
    const config = loadConfig(o.log ? { log: o.log } : {}, env);
    const est = new Estimator(config);
    const emit = (data: unknown, message: string): Result => ({
      code: EXIT.ok,
      out: o.json ? JSON.stringify(data, null, 2) : message,
    });

    switch (cmd) {
      case "start": {
        const r = est.start({
          task: o.task ?? "",
          type: o.type ?? "",
          tags: o.tags?.split(",").map((t) => t.trim()).filter(Boolean),
          breakdown: breakdown ?? {},
          model: o.model ?? envModel(env) ?? null,
          harness: o.harness ?? detectHarness(env) ?? null,
          session_id: session,
        });
        return done(emit(r, formatStart(r)));
      }
      case "stop": {
        const r = est.stop({
          id: o.id,
          session_id: session,
          actual_min: actual,
          breakdown_actual: breakdownActual,
          tool_calls: toolCalls,
          miss_reason: o["miss-reason"],
          lesson: o.lesson,
          outlier: o.outlier,
        });
        return done(emit(r, formatFinished(r)));
      }
      case "cancel": {
        const r = est.cancel({ id: o.id, session_id: session, reason: o.reason });
        return done(emit(r, formatFinished(r)));
      }
      case "status": {
        const active = est.active();
        const message = active.length
          ? active
              .map((a) => `${a.id}  ${est.elapsedMin(a)}/${a.record.est_min} min  ${a.record.type}  ${a.record.task}`)
              .join("\n")
          : [
              "No estimate is running.",
              `Track one: ${paintOut("flag", 'ae start --task "..." --type feature --breakdown inspection=10,implementation=40')}`,
            ].join("\n");
        return done(emit(active, message));
      }
      case "calibrate": {
        const c = calibrate(est.records(), { type: o.type!, model: o.model ?? envModel(env) }, {
          minSamples: config.minSamples,
        });
        return done(
          emit(
            c,
            `ratio ${c.ratio.toFixed(2)} (p25 ${c.p25.toFixed(2)}, p75 ${c.p75.toFixed(2)}), n=${c.n}, basis ${c.basis}, ${c.confidence} confidence`,
          ),
        );
      }
      case "stats": {
        const by = (o.by ?? "type") as GroupBy;
        const s = computeStats(est.records(), { by, missThreshold: config.missThreshold, lessonRepeat: config.lessonRepeat });
        return done(emit(s, formatStats(s)));
      }
      case "chart": {
        const common = {
          last,
          missThreshold: config.missThreshold,
          theme: o.light ? ("light" as const) : ("dark" as const),
        };
        if (o.svg) {
          writeFileSync(o.svg, renderSvg(est.records(), common));
          return done({ code: EXIT.ok, out: `Wrote ${o.svg}` });
        }
        return done({
          code: EXIT.ok,
          out: renderTerminal(est.records(), {
            ...common,
            rows,
            width: opts.columns ?? 80,
            color: colorEnabled(env, opts.isTTY, !!o["no-color"]),
          }).join("\n"),
        });
      }
      case "lint": {
        const lines = readLog(config.log, config.missThreshold);
        const problems = lines.filter((l) => l.issues.length);
        const errors = problems.reduce((n, l) => n + l.issues.filter((i) => i.level === "error").length, 0);
        const message = [
          ...problems.flatMap((l) => l.issues.map((i) => `${config.log}:${l.line}: ${i.level}: ${i.message}`)),
          `${lines.length} lines, ${errors} errors, ${problems.reduce((n, l) => n + l.issues.length, 0) - errors} warnings`,
        ].join("\n");
        return done({ ...emit(problems, message), code: errors ? EXIT.failure : EXIT.ok });
      }
      case "config":
        return done(
          emit(
            { ...config, configFile: configPath(env) },
            JSON.stringify({ ...config, configFile: configPath(env) }, null, 2),
          ),
        );
      default:
        return fail(`${cmd} is not implemented yet`);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof MissReasonRequiredError) return done({ code: EXIT.missReason, out: "", err: `ae: ${message}` });
    return done({ code: EXIT.failure, out: "", err: `ae: ${message}` });
  }
}

/* ------------------------------------------------------------------- execute */

const isEntry = () => {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};
if (isEntry()) {
  const write = (stream: NodeJS.WriteStream, chunk: string) =>
    chunk && stream.write(chunk.endsWith("\n") ? chunk : `${chunk}\n`);
  try {
    const { code, out, err } = main(process.argv.slice(2), process.env, {
      columns: process.stdout.columns,
      isTTY: process.stdout.isTTY,
      isTTYErr: process.stderr.isTTY,
    });
    write(process.stdout, out);
    write(process.stderr, err ?? "");
    process.exitCode = code;
  } catch (e) {
    write(process.stderr, `ae: ${(e as Error).message}`);
    process.exitCode = EXIT.failure;
  }
}
