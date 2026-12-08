# Changelog

## [0.3.0]

- `agent-estimate chart`: ordered-dither chart of estimate vs actual per task, in the terminal (truecolor braille) or as SVG (`--svg`). Engine ported from dither-kit-rs.
- Pi `/estimates [n]` now shows the chart above the stats table.
- Pi dev dependencies bumped to 1.8.

## [0.2.0]

- Records the harness that ran each task (`harness` field): `pi` from the extension, auto-detected `pi` / `claude-code` in the CLI, `--harness` or `AGENT_ESTIMATE_HARNESS` otherwise. New `stats --by harness`. Calibration does not use it yet.

## [0.1.0]

- First release: calibrated estimates with type/model fallback and outlier filtering, CLI, Pi `estimate` tool and `/estimates` command, harness-neutral skill, log lint and stats.
