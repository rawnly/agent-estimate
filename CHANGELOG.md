# Changelog

## [0.2.0]

- Records the harness that ran each task (`harness` field): `pi` from the extension, auto-detected `pi` / `claude-code` in the CLI, `--harness` or `AGENT_ESTIMATE_HARNESS` otherwise. New `stats --by harness`. Calibration does not use it yet.

## [0.1.0]

- First release: calibrated estimates with type/model fallback and outlier filtering, CLI, Pi `estimate` tool and `/estimates` command, harness-neutral skill, log lint and stats.
