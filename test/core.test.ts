import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { detectHarness, main } from "../src/cli.ts";
import {
  calibrate,
  computeStats,
  dropOutliers,
  Estimator,
  findSimilarTasks,
  loadConfig,
  MissReasonRequiredError,
  normalizeModel,
  readLog,
  validateRecord,
  type EstimateRecord,
} from "../src/index.ts";

const rec = (over: Partial<EstimateRecord>): EstimateRecord => ({
  ts: "2026-12-01T10:00:00Z",
  task: "t",
  type: "feature",
  model: "anthropic/sonnet:low",
  raw_est_min: 10,
  est_min: 10,
  actual_min: 10,
  ...over,
});

const tmpLog = () => join(mkdtempSync(join(tmpdir(), "agent-estimate-")), "estimates.jsonl");
const env = (log: string) => ({ AGENT_ESTIMATE_LOG: log, AGENT_ESTIMATE_CONFIG: join(tmpdir(), "nope.json") });

describe("normalizeModel", () => {
  test("drops thinking level and annotations", () => {
    assert.equal(normalizeModel("opencode-go/deepseek:high (orchestrator: x)"), "opencode-go/deepseek");
    assert.equal(normalizeModel("anthropic/claude-sonnet-5-5:medium"), "anthropic/claude-sonnet-5-5");
    assert.equal(normalizeModel(null), null);
  });
});

describe("calibrate", () => {
  test("prefers type+model when it has enough samples", () => {
    const records = [
      ...[2, 3, 4].map((a) => rec({ actual_min: a })),
      ...[20, 30, 40].map((a) => rec({ actual_min: a, model: "other/m:high" })),
    ];
    const c = calibrate(records, { type: "feature", model: "anthropic/sonnet:high" });
    assert.equal(c.basis, "type+model");
    assert.equal(c.n, 3);
    assert.equal(c.ratio, 0.3);
  });

  test("falls back to type, then all, then none", () => {
    const records = [rec({ actual_min: 5 }), rec({ actual_min: 5 }), rec({ actual_min: 5, type: "bugfix" })];
    assert.equal(calibrate(records, { type: "feature", model: "x/y" }).basis, "all");
    assert.equal(calibrate([...records, rec({ actual_min: 5 })], { type: "feature", model: "x/y" }).basis, "type");
    const none = calibrate([], { type: "feature" });
    assert.deepEqual([none.basis, none.ratio, none.confidence], ["none", 1, "low"]);
  });

  test("ignores cancelled and flagged entries, and uses est_min when raw is missing", () => {
    const records = [
      rec({ actual_min: null }),
      rec({ actual_min: 500, outlier: true }),
      ...[1, 2, 3].map(() => rec({ raw_est_min: null, est_min: 4, actual_min: 2 })),
    ];
    const c = calibrate(records, { type: "feature" });
    assert.equal(c.n, 3);
    assert.equal(c.ratio, 0.5);
  });

  test("drops a statistical outlier like an 848-minute stall", () => {
    const ratios = [0.4, 0.5, 0.45, 0.3, 0.6, 16.6];
    assert.deepEqual(dropOutliers(ratios), { kept: [0.4, 0.5, 0.45, 0.3, 0.6], dropped: 1 });
  });
});

describe("findSimilarTasks", () => {
  test("ranks by matching type, tags, and wording while excluding unusable outcomes", () => {
    const similar = rec({ task: "Fix parser timeout", tags: ["parser", "timeout"], actual_min: 12 });
    const sameTypeUnrelated = rec({ task: "Update docs", tags: ["docs"], actual_min: 5 });
    const sharedTagsAcrossTypes = rec({ task: "Document parser timeout guard", type: "docs", tags: ["parser"], actual_min: 8 });
    const matches = findSimilarTasks(
      [
        sameTypeUnrelated,
        sharedTagsAcrossTypes,
        similar,
        rec({ task: "Fix parser timeout", tags: ["parser"], actual_min: null }),
        rec({ task: "Fix parser timeout", tags: ["parser"], outlier: true }),
      ],
      { task: "Fix parser timeout handling", type: "feature", tags: ["parser", "timeout"] },
    );
    assert.deepEqual(matches.map(({ record }) => record.task), ["Fix parser timeout", "Document parser timeout guard"]);
    assert.ok(matches[0].score > matches[1].score);
  });
});

describe("validateRecord", () => {
  test("accepts a valid record, flags missing fields and unexplained misses", () => {
    assert.deepEqual(validateRecord(rec({})).filter((i) => i.level === "error"), []);
    const errors = validateRecord({ ts: "nope", type: "", est_min: 0, actual_min: 1 }).map((i) => i.message);
    assert.ok(errors.some((m) => m.includes("ts")));
    assert.ok(errors.some((m) => m.includes("task")));
    const miss = validateRecord(rec({ actual_min: 20 })).find((i) => i.message.includes("miss_reason"));
    assert.equal(miss?.level, "warning", "an unexplained miss is still usable data");
    assert.ok(!validateRecord(rec({ actual_min: 20, miss_reason: "x" })).some((i) => i.message.includes("miss_reason")));
  });
});

describe("Estimator", () => {
  test("start scales, stop appends, active file is cleared", () => {
    const log = tmpLog();
    writeFileSync(log, [2, 2, 2].map((a) => JSON.stringify(rec({ actual_min: a, miss_reason: "m" }))).join("\n")); // no trailing newline
    let now = new Date("2026-12-08T10:00:00Z");
    const est = new Estimator(loadConfig({ log }, {}), () => now);

    const s = est.start({ task: "x", type: "feature", breakdown: { a: 30, b: 20 }, model: "anthropic/sonnet:low", session_id: "s1" });
    assert.deepEqual([s.raw_est_min, s.est_min, s.calibration.basis], [50, 10, "type+model"]);
    assert.equal(est.active().length, 1);

    now = new Date("2026-12-08T10:12:00Z");
    const r = est.stop({ session_id: "s1", lesson: "l" });
    assert.equal(r.actual_min, 12);
    assert.equal(est.active().length, 0);
    const lines = readLog(log);
    assert.equal(lines.length, 4);
    assert.ok(lines.every((l) => l.record), "every line parses, including the one after a missing newline");
  });

  test("stop refuses a big miss without a reason and keeps the clock running", () => {
    const log = tmpLog();
    let now = new Date("2026-12-08T10:00:00Z");
    const est = new Estimator(loadConfig({ log }, {}), () => now);
    est.start({ task: "x", type: "docs", breakdown: { a: 10 } });
    now = new Date("2026-12-08T11:00:00Z");
    assert.throws(() => est.stop(), MissReasonRequiredError);
    assert.equal(est.active().length, 1);
    assert.equal(est.stop({ miss_reason: "docs site build was slow" }).actual_min, 60);
  });

  test("cancel logs actual_min null", () => {
    const log = tmpLog();
    const est = new Estimator(loadConfig({ log }, {}));
    est.start({ task: "x", type: "docs", breakdown: { a: 10 } });
    const r = est.cancel({ reason: "user changed plans" });
    assert.equal(r.actual_min, null);
    assert.equal(r.miss_reason, "user changed plans");
  });
});

describe("stats", () => {
  test("groups and surfaces repeated lessons", () => {
    const lesson = "full test suite adds about three minutes";
    const records = [
      rec({ lesson }),
      rec({ lesson: "the full test suite adds three minutes" }),
      rec({ lesson: "Full test suite adds ~3 minutes, about three minutes" }),
      rec({ type: "docs", actual_min: null, miss_reason: "x" }),
    ];
    const s = computeStats(records, { by: "type" });
    const feature = s.groups.find((g) => g.key === "feature")!;
    assert.deepEqual([feature.n, feature.hitRate, feature.accuracyRatio], [3, 1, 1]);
    assert.equal(s.groups.find((g) => g.key === "docs")!.cancelled, 1);
    assert.equal(s.repeatedLessons[0]?.count, 3);
  });
});

describe("harness", () => {
  test("detects only harnesses that announce themselves, explicit setting wins", () => {
    assert.equal(detectHarness({ AGENT_ESTIMATE_HARNESS: "codex", PI_CODING_AGENT: "true" }), "codex");
    assert.equal(detectHarness({ PI_CODING_AGENT: "true" }), "pi");
    assert.equal(detectHarness({ CLAUDECODE: "1" }), "claude-code");
    assert.equal(detectHarness({}), undefined);
  });

  test("is recorded, validated, grouped in stats, and ignored by calibration", () => {
    const records = [
      ...[2, 2, 2].map((a) => rec({ actual_min: a, harness: "pi", miss_reason: "m" })),
      ...[8, 8, 8].map((a) => rec({ actual_min: a, harness: "claude-code" })),
    ];
    assert.equal(calibrate(records, { type: "feature", model: "anthropic/sonnet" }).n, 6, "harness does not split tiers");
    const keys = computeStats([...records, rec({})], { by: "harness" }).groups.map((g) => g.key).sort();
    assert.deepEqual(keys, ["(unknown harness)", "claude-code", "pi"]);
    assert.ok(validateRecord(rec({ harness: "" })).some((i) => i.message.includes("harness")));
    assert.ok(!validateRecord(rec({})).some((i) => i.message.includes("harness")), "missing harness is fine");
  });

  test("cli start records the detected harness and --harness overrides it", () => {
    const log = tmpLog();
    const e = { ...env(log), CLAUDECODE: "1" };
    main(["start", "--task", "t", "--type", "docs", "--breakdown", "a=5"], e);
    assert.equal(JSON.parse(main(["stop", "--actual", "5", "--json"], e).out).harness, "claude-code");
    main(["start", "--task", "t", "--type", "docs", "--breakdown", "a=5", "--harness", "codex"], e);
    assert.equal(JSON.parse(main(["stop", "--actual", "5", "--json"], e).out).harness, "codex");
    assert.match(main(["stats", "--by", "harness"], e).out, /claude-code/);
    const bad = main(["stats", "--by", "nope"], e);
    assert.equal(bad.code, 2);
    assert.match(bad.err!, /--by must be one of .*harness/);
  });
});

describe("cli", () => {
  test("start, status, stop with --actual, lint, stats", () => {
    const log = tmpLog();
    const e = env(log);
    const start = main(["start", "--task", "t", "--type", "bugfix", "--breakdown", "inspection=5,implementation=10", "--json"], e);
    assert.equal(JSON.parse(start.out).raw_est_min, 15);
    assert.match(main(["status"], e).out, /bugfix/);
    assert.match(main(["stop", "--actual", "15"], e).out, /actual 15 min/);
    assert.equal(main(["lint"], e).code, 0);
    assert.match(main(["stats"], e).out, /bugfix/);
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1);
  });

  test("lint exits 1 on a broken line", () => {
    const log = tmpLog();
    writeFileSync(log, "{not json\n");
    const r = main(["lint"], env(log));
    assert.equal(r.code, 1);
    assert.match(r.out, /invalid JSON/);
  });

  test("rejects a malformed breakdown", () => {
    const r = main(["start", "--task", "t", "--type", "x", "--breakdown", "a=oops"], env(tmpLog()));
    assert.equal(r.code, 2);
    assert.match(r.err!, /bad breakdown/);
  });

  test("-v and --version print the package version", () => {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.deepEqual(main(["-v"], env(tmpLog())), { code: 0, out: version });
    assert.deepEqual(main(["--version"], env(tmpLog())), { code: 0, out: version });
    assert.deepEqual(main(["-v", "--json"], env(tmpLog())), { code: 0, out: JSON.stringify({ version }, null, 2) });
  });
});

describe("help and usage", () => {
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

  test("bare ae prints concise help to stderr", () => {
    const r = main([], env(tmpLog()));
    assert.equal(r.code, 1);
    assert.equal(r.out, "");
    assert.match(r.err!, /calibrated time estimates/);
    assert.match(r.err!, /ae --help/);
    assert.doesNotMatch(r.err!, /Options/);
  });

  test("-h, --help and help print full help on stdout, plain off a terminal", () => {
    for (const args of [["-h"], ["--help"], ["help"]]) {
      const r = main(args, env(tmpLog()));
      assert.equal(r.code, 0);
      assert.equal(r.err, undefined);
      assert.match(r.out, /Commands/);
      assert.doesNotMatch(r.out, /\x1b\[/);
    }
  });

  test("help is per command, and -h works at the end of a command line", () => {
    const start = main(["start", "--help"], env(tmpLog()));
    assert.equal(start.code, 0);
    assert.match(start.out, /ae start — /);
    assert.match(start.out, /--breakdown/);
    assert.deepEqual(main(["help", "start"], env(tmpLog())), start);
    assert.deepEqual(main(["start", "--task", "t", "-h"], env(tmpLog())), start);
  });

  test("color needs a terminal, and --no-color, NO_COLOR and TERM=dumb switch it off", () => {
    const tty = main(["--help"], env(tmpLog()), { isTTY: true });
    assert.match(tty.out, /\x1b\[1;36mCommands\x1b\[0m/);
    assert.equal(plain(tty.out), main(["--help"], env(tmpLog())).out);
    for (const [args, e] of [
      [["--help", "--no-color"], env(tmpLog())],
      [["--help"], { ...env(tmpLog()), NO_COLOR: "1" }],
      [["--help"], { ...env(tmpLog()), TERM: "dumb" }],
    ] as Array<[string[], NodeJS.ProcessEnv]>) {
      assert.doesNotMatch(main(args, e, { isTTY: true }).out, /\x1b\[/);
    }
  });

  test("an unknown command or flag exits 2 and suggests the nearest command", () => {
    const command = main(["strat"], env(tmpLog()));
    assert.equal(command.code, 2);
    assert.match(command.err!, /strat is not a command\. Did you mean `ae start`\?/);
    const flag = main(["status", "--bogus"], env(tmpLog()));
    assert.equal(flag.code, 2);
    assert.match(flag.err!, /unknown option --bogus/);
    assert.doesNotMatch(flag.err!, /positional argument/);
    assert.match(flag.err!, /Run `ae --help`/);
    assert.match(main(["status", "--log"], env(tmpLog())).err!, /--log needs a value/);
  });

  test("missing required flags exit 2 with that command's usage and an example", () => {
    const start = main(["start", "--task", "t"], env(tmpLog()));
    assert.equal(start.code, 2);
    assert.match(start.err!, /start needs --type, --breakdown/);
    assert.match(start.err!, /Usage: ae start/);
    assert.match(start.err!, /Run `ae start --help`/);
    assert.match(main(["calibrate"], env(tmpLog())).err!, /calibrate needs --type/);
  });

  test("an unknown --type warns on stderr and still records", () => {
    const e = env(tmpLog());
    const r = main(["start", "--task", "t", "--type", "feture", "--breakdown", "a=5"], e);
    assert.equal(r.code, 0);
    assert.match(r.err!, /unknown type "feture", did you mean "feature"\?/);
    assert.equal(main(["status"], e).err, undefined);
  });
});
