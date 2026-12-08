import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { validateRecord, type EstimateRecord, type RecordIssue } from "./record.ts";

export interface Config {
  /** Path of the JSONL log. */
  log: string;
  /** Fewest samples a calibration tier needs. */
  minSamples: number;
  /** Relative miss above which stop requires a miss_reason. */
  missThreshold: number;
  /** Times a lesson must repeat before stats suggests promoting it to a note. */
  lessonRepeat: number;
}

const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_ESTIMATE_CONFIG) return expandHome(env.AGENT_ESTIMATE_CONFIG);
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "agent-estimate", "config.json");
}

/** Precedence: explicit overrides > environment > config file > defaults. */
export function loadConfig(overrides: Partial<Config> = {}, env: NodeJS.ProcessEnv = process.env): Config {
  let file: Partial<Config> = {};
  const path = configPath(env);
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      throw new Error(`agent-estimate: cannot parse config ${path}: ${(e as Error).message}`);
    }
  }
  const defaults: Config = {
    log: join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "agent-estimate", "estimates.jsonl"),
    minSamples: 3,
    missThreshold: 0.3,
    lessonRepeat: 3,
  };
  const merged = { ...defaults, ...file, ...(env.AGENT_ESTIMATE_LOG ? { log: env.AGENT_ESTIMATE_LOG } : {}), ...overrides };
  return { ...merged, log: resolve(expandHome(merged.log)) };
}

export interface LogLine {
  line: number;
  raw: string;
  record?: EstimateRecord;
  issues: RecordIssue[];
}

export function readLog(path: string, missThreshold = 0.3): LogLine[] {
  if (!existsSync(path)) return [];
  const out: LogLine[] = [];
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((raw, i) => {
      if (raw.trim() === "") return;
      try {
        const value = JSON.parse(raw);
        const issues = validateRecord(value, missThreshold);
        out.push({ line: i + 1, raw, issues, record: issues.some((x) => x.level === "error") ? undefined : value });
      } catch (e) {
        out.push({ line: i + 1, raw, issues: [{ level: "error", message: `invalid JSON: ${(e as Error).message}` }] });
      }
    });
  return out;
}

/** Valid records only; broken lines are reported by `lint`, not fatal here. */
export const readRecords = (path: string, missThreshold?: number) =>
  readLog(path, missThreshold).flatMap((l) => (l.record ? [l.record] : []));

export function appendRecord(path: string, record: EstimateRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const needsNewline = existsSync(path) && !readFileSync(path, "utf8").endsWith("\n") && readFileSync(path, "utf8") !== "";
  appendFileSync(path, `${needsNewline ? "\n" : ""}${JSON.stringify(record)}\n`);
}

/** An estimate whose clock is running. Persisted so start and stop can run in different processes. */
export interface ActiveEstimate {
  id: string;
  started_at: string;
  record: Omit<EstimateRecord, "ts" | "actual_min">;
}

export const activePath = (logPath: string) => `${logPath}.active.json`;

export function readActive(logPath: string): ActiveEstimate[] {
  const path = activePath(logPath);
  if (!existsSync(path)) return [];
  return JSON.parse(readFileSync(path, "utf8")) as ActiveEstimate[];
}

export function writeActive(logPath: string, active: ActiveEstimate[]): void {
  const path = activePath(logPath);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(active, null, 2)}\n`);
  renameSync(tmp, path);
}
