import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Estimator, MissReasonRequiredError, type StartResult } from "./estimator.ts";
import { formatFinished, formatStart, formatStats } from "./format.ts";
import type { EstimateRecord } from "./record.ts";
import { computeStats } from "./stats.ts";
import { loadConfig, readRecords } from "./store.ts";
import { renderTerminal } from "./chart.ts";

const Minutes = Type.Record(Type.String(), Type.Number({ minimum: 0 }), {
  description: "Step name to minutes, e.g. {inspection: 10, implementation: 40, validation: 15}",
});

const ACTIONS = ["start", "stop", "cancel", "status", "stats"] as const;

const Params = Type.Object({
  // StringEnum emits a plain `enum` (friendlier to some providers than anyOf/const); Unsafe restores the static type.
  action: Type.Unsafe<(typeof ACTIONS)[number]>(StringEnum(ACTIONS)),
  task: Type.Optional(Type.String({ description: "start: short task summary" })),
  type: Type.Optional(
    Type.String({ description: "start: bugfix | feature | refactor | research | review | config | docs" }),
  ),
  tags: Type.Optional(Type.Array(Type.String(), { description: "start: tags such as language or area" })),
  breakdown: Type.Optional(Minutes),
  breakdown_actual: Type.Optional(Minutes),
  id: Type.Optional(Type.String({ description: "stop/cancel: estimate id; defaults to this session's latest" })),
  actual_min: Type.Optional(Type.Number({ description: "stop: override measured minutes" })),
  miss_reason: Type.Optional(Type.String({ description: "stop: concrete cause when >30% off; cancel: why" })),
  lesson: Type.Optional(Type.String({ description: "stop: reusable lesson for future estimates" })),
  outlier: Type.Optional(Type.Boolean({ description: "stop: exclude from calibration (stall unrelated to the work)" })),
});

const CHART_ENTRY = "agent-estimate-chart";
type ChartEntry = { last?: number };

type Details = { action: string; started?: StartResult; record?: EstimateRecord; error?: string };

/** Tool calls in this session branch since the estimate started, excluding the estimate tool itself. */
function toolCallsSince(ctx: ExtensionContext, startedAt: string): number {
  const since = Date.parse(startedAt);
  return ctx.sessionManager.getBranch().filter((e: any) => {
    const m = e.type === "message" ? e.message : undefined;
    return m?.role === "toolResult" && m.toolName !== "estimate" && m.timestamp >= since;
  }).length;
}

export default function estimateExtension(pi: ExtensionAPI) {
  const estimator = () => new Estimator(loadConfig());

  pi.registerTool({
    name: "estimate",
    label: "Estimate",
    description:
      "Calibrated time estimates. start: give the unscaled per-step breakdown in minutes of agent execution time; " +
      "the tool scales it by the history in the log and starts the clock. stop: logs the actual time " +
      "(and refuses a >30% miss without miss_reason). cancel: logs an abandoned task. status/stats: inspect.",
    promptSnippet: "Start, stop or cancel a calibrated time estimate for a non-trivial task",
    promptGuidelines: [
      "Call estimate with action start before a non-trivial task (more than ~2 tool calls), once clarifying questions are answered; tell the user the estimate, range and confidence it returns.",
      "Call estimate with action stop when the task is done (or cancel if abandoned), then tell the user estimate vs actual in one line.",
    ],
    parameters: Params,

    async execute(_id, p, _signal, _onUpdate, ctx) {
      const est = estimator();
      const session_id = ctx.sessionManager.getSessionId();
      const done = (text: string, details: Details) => ({ content: [{ type: "text" as const, text }], details });
      try {
        switch (p.action) {
          case "start": {
            const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}:${ctx.thinkingLevel ?? "off"}` : null;
            const r = est.start({
              task: p.task ?? "",
              type: p.type ?? "",
              tags: p.tags,
              breakdown: p.breakdown ?? {},
              model,
              harness: "pi",
              session_id,
            });
            return done(formatStart(r), { action: "start", started: r });
          }
          case "stop": {
            const entry = est.find(p.id, session_id);
            const r = est.stop({
              id: entry.id,
              actual_min: p.actual_min,
              breakdown_actual: p.breakdown_actual,
              tool_calls: toolCallsSince(ctx, entry.started_at),
              miss_reason: p.miss_reason,
              lesson: p.lesson,
              outlier: p.outlier,
            });
            return done(formatFinished(r), { action: "stop", record: r });
          }
          case "cancel": {
            const entry = est.find(p.id, session_id);
            const r = est.cancel({ id: entry.id, reason: p.miss_reason, tool_calls: toolCallsSince(ctx, entry.started_at) });
            return done(formatFinished(r), { action: "cancel", record: r });
          }
          case "status": {
            const active = est.active();
            const text = active.length
              ? active.map((a) => `${a.id}: ${est.elapsedMin(a)}/${a.record.est_min} min, ${a.record.task}`).join("\n")
              : "No estimate is running.";
            return done(text, { action: "status" });
          }
          case "stats": {
            const { missThreshold, lessonRepeat } = est.config;
            return done(formatStats(computeStats(est.records(), { by: "type+model", missThreshold, lessonRepeat })), {
              action: "stats",
            });
          }
        }
      } catch (e) {
        // A missing miss_reason is a recoverable model error, not a crash: say exactly what to resend.
        const message = (e as Error).message;
        if (e instanceof MissReasonRequiredError) return done(message, { action: p.action, error: message });
        throw e;
      }
    },
  });

  // The chart is a transcript entry, not a message: the model never sees it, and it re-renders at the current width.
  pi.registerEntryRenderer<ChartEntry>(CHART_ENTRY, (entry, _options, theme) => {
    const { config } = estimator();
    const records = readRecords(config.log, config.missThreshold);
    const last = entry.data?.last;
    return {
      render: (width: number) =>
        [
        "",
        ...renderTerminal(records, { width, last, missThreshold: config.missThreshold, theme: theme.appearance }),
        "",
        ...formatStats(computeStats(records, { by: "type+model", missThreshold: config.missThreshold })).split("\n"),
        "",
        ].map((line) => truncateToWidth(line, width)),
      invalidate: () => {},
    };
  });

  pi.registerCommand("estimates", {
    description: "Chart estimate vs actual per task, then accuracy by type and model. Optional: number of tasks",
    handler: async (args) => {
      const last = Number.parseInt(args.trim(), 10);
      pi.appendEntry<ChartEntry>(CHART_ENTRY, { last: Number.isFinite(last) && last > 0 ? last : undefined });
    },
  });
}
