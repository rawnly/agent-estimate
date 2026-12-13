# agent-estimate

Calibrated time estimates for coding agents.

The agent gives an unscaled breakdown before it starts. agent-estimate scales it by how long similar past tasks really took, with the same model where there is enough history, and records the actual time when the task ends. Over time the estimates converge on reality, and the log shows which models and task types are off and why.

It ships four things in one package:

| Part | For |
|---|---|
| `ae` CLI | any agent that can run a shell: Claude Code, Codex, Pi, scripts |
| Pi extension | an `estimate` tool that fills in model, session and tool-call count, plus `/estimates` (chart + stats) |
| `estimate` skill | the procedure, harness-neutral: when to estimate, how to stop, the miss rule |
| Library | `import { Estimator, calibrate, computeStats } from "agent-estimate"` |

## Install

Pi (extension + skill):

```bash
pi install npm:agent-estimate
```

Any other agent: install the CLI and point the agent at the skill.

```bash
npm i -g agent-estimate
# Claude Code: copy the skill
cp -r "$(npm root -g)/agent-estimate/skills/estimate" ~/.claude/skills/
```

Or add to your `AGENTS.md` / `CLAUDE.md`: "Before a non-trivial task, follow the estimate skill (`ae --help`)."

## How it works

```
start  → raw = sum(breakdown)
         ratio = median(actual / raw) over past finished tasks:
                 same type + model (≥3 samples) → same type → everything → 1.0
         est = raw × ratio, range = raw × [p25, p75]
         clock starts (state in <log>.active.json, so start and stop can be separate processes)
stop   → actual = wall-clock minutes (or --actual)
         refused if |actual − est| / est > 30% and no miss_reason
         record appended to the log
```

- **Outliers.** With 5+ samples, ratios whose modified z-score on a log scale exceeds 3.5 are dropped, so one stalled 14-hour run does not wreck a tier. Mark known stalls with `outlier: true` to exclude them outright.
- **Models.** `anthropic/claude-sonnet-5-5:low` and `:high` count as the same model; thinking level and trailing `(…)` annotations are ignored when matching.
- **Harness.** Each record notes the harness that ran it (`pi`, `claude-code`, or whatever `--harness` / `AGENT_ESTIMATE_HARNESS` says; unknown harnesses stay empty). It shows up in `stats --by harness` but does not split calibration tiers yet, because the per-harness samples are too few.
- **Confidence.** high: 10+ samples and p75/p25 ≤ 3. medium: 5+ and ≤ 6. low otherwise.

## Chart

`ae chart` draws estimate vs actual for the most recent tasks as an ordered-dither bar chart: the estimate is a hatched grey bar, the actual a dithered bar coloured by verdict (green within the miss threshold, orange over, blue under, red for flagged outliers). The y axis is logarithmic, because task times range from 1 minute to many hours.

- In a terminal it draws truecolor braille dots (2×4 per cell), which works in any truecolor terminal.
- `--svg chart.svg` writes a standalone SVG for sharing. Hover a bar pair to see its task.
- In Pi, `/estimates [n]` shows the chart and the stats table in the transcript; the model does not see it.

![Estimate vs actual chart](docs/chart.png)

The dither engine (Bayer thresholds, OKLCH tone ramps, fills, braille packing) is a TypeScript port of `dither-core` and `dither-ratatui` from [dither-kit-rs](https://github.com/DeepanshuMishraa/dither-kit-rs) by Deepanshu Mishra (MIT/Apache-2.0), itself inspired by [dither-kit](https://github.com/Boring-Software-Inc/dither-kit).

## CLI

```
ae start --task "..." --type feature --tags ts,api --breakdown inspection=10,implementation=40,validation=15
ae status
ae stop [--actual 14] [--breakdown-actual inspection=3,implementation=8] [--miss-reason "..."] [--lesson "..."] [--outlier]
ae cancel --reason "user changed plans"
ae calibrate --type feature [--model provider/id]
ae stats [--by type|model|type+model|harness]
ae chart [--last 30] [--rows 10] [--svg chart.svg] [--light] [--no-color]
ae lint
ae config
```

The binary is `ae`; the npm package is still `agent-estimate`. Every command takes `--json` (machine-readable output on stdout), `--log <path>`, `--no-color`, `-h`/`--help` and `-v`/`--version`.

- `ae <command> --help` (or `ae help <command>`) shows that command's flags and examples; `ae --help` lists everything.
- `ae` alone prints a short description with two examples.
- Output goes to stdout, everything else (errors, warnings, help for a bare `ae`) to stderr, so `ae status --json | jq` works.
- Exit codes: `0` ok, `1` error or lint findings, `2` bad usage (unknown command or flag, missing or unparseable flag), `3` a `miss_reason` is required.
- Color only when writing to a terminal, and off with `--no-color`, `NO_COLOR`, or `TERM=dumb`.
- An unknown command or flag suggests the nearest one, and never guesses on your behalf.

Model and session default to `AGENT_ESTIMATE_MODEL` / `AGENT_ESTIMATE_SESSION`, then Pi's `PI_PROVIDER`/`PI_MODEL`/`PI_REASONING_LEVEL` and `PI_SESSION_ID`. Harness defaults to `AGENT_ESTIMATE_HARNESS`, then `pi` when `PI_CODING_AGENT=true`, then `claude-code` when `CLAUDECODE` is set.

## Configuration

`~/.config/agent-estimate/config.json` (or `$AGENT_ESTIMATE_CONFIG`):

```json
{
  "log": "~/notes/estimates.jsonl",
  "minSamples": 3,
  "missThreshold": 0.3,
  "lessonRepeat": 3
}
```

Precedence: CLI flags > `AGENT_ESTIMATE_LOG` > config file > default `~/.local/share/agent-estimate/estimates.jsonl`.

## Log format

One JSON object per line:

```json
{"ts":"2026-12-07T20:46:00+01:00","session_id":"…","model":"anthropic/claude-sonnet-5-5:low","harness":"pi","task":"add CSV export","type":"feature","tags":["ts"],"raw_est_min":80,"est_min":36,"range_min":[12,60],"confidence":"low","breakdown_est":{"inspection":10,"implementation":55,"validation":15},"actual_min":30,"breakdown_actual":{"inspection":4,"implementation":20,"validation":6},"tool_calls":22,"lesson":"…"}
```

`actual_min: null` means cancelled. `raw_est_min` may be missing in hand-written entries; calibration then uses `est_min`. `ae lint` reports anything malformed.

## Development

```bash
mise run install # npm ci with the pinned Node
mise run ci      # typecheck, tests, build + CLI smoke test, npm pack --dry-run
mise tasks       # every task
pi -e . -p "call the estimate tool with action status"   # smoke-test the extension
```

CI (`.github/workflows/ci.yml`) runs `mise run ci` on Node 22.19 (the engines floor) and 24. It never publishes.

## License

MIT
