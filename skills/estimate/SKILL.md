---
name: estimate
description: Calibrated time estimates for agent tasks. Use before starting any non-trivial task (more than ~2 tool calls) once clarifying questions are answered, and again when the task ends or is abandoned. Estimates are minutes of agent execution time, scaled by how long past tasks really took.
---

# Estimate

Every non-trivial task gets an estimate before work starts and a logged actual when it ends. The log calibrates future estimates, so log every task you estimated, including cancelled ones.

Estimates are **minutes of agent execution time** (tool latency, test runs, external waits), never human time.

## Pick the interface

- If an `estimate` tool is available (Pi with the agent-estimate extension), use it. It fills in model, session and tool-call count for you.
- Otherwise use the CLI: `npx -y agent-estimate <command>` (or `agent-estimate` if installed globally). Pass `--model provider/id:thinking`, `--session <id>` and `--harness <name>` (e.g. `codex`) when the environment does not already set `AGENT_ESTIMATE_MODEL` / `AGENT_ESTIMATE_SESSION` / `AGENT_ESTIMATE_HARNESS`. Pi and Claude Code are detected automatically.

## 1. Start

Break the task into steps and estimate each at your natural, unscaled pace. Do not pre-shrink or pad; calibration does that.

Tool: `estimate` with `action: "start"`, `task`, `type`, `tags`, `breakdown: {inspection, implementation, validation}`.

CLI:
```
agent-estimate start --task "add CSV export" --type feature --tags ts,api \
  --breakdown inspection=10,implementation=40,validation=15
```

`type` is one of bugfix, feature, refactor, research, review, config, docs.

Tell the user what it returns: estimated duration, range, confidence. Add no buffer of your own.

## 2. Stop or cancel

When done: `action: "stop"` (CLI `agent-estimate stop`), optionally with `breakdown_actual` and a `lesson` worth reusing.

If actual is more than 30% off, stop refuses until you pass `miss_reason` naming a concrete cause ("full test suite took 9 min", not "took longer"). If the run stalled for reasons unrelated to the work (rate limits, a hung orchestrator), also pass `outlier: true` (CLI `--outlier`) so it does not skew calibration.

Abandoned: `action: "cancel"` with the reason (CLI `agent-estimate cancel --reason "..."`).

Then tell the user estimate vs actual in one line, plus the reason for any miss.

## Rules

- One running estimate per task; `status` lists running ones.
- Only the main agent starts and stops estimates. Sub-agents report their timing in the reply.
- Never put secrets or personal data in task, tags or lessons.
- `agent-estimate chart --svg <file>` renders estimate vs actual per task; attach it when reporting on estimation accuracy.
- `agent-estimate stats` shows lessons that repeated 3+ times: write them down where future agents will read them.
