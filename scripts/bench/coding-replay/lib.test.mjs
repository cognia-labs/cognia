import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  cliCommand,
  compareCogniaRuns,
  parseCogniaResult,
  parseClaudeResult,
  parseCodexEvents,
  parsePorcelain,
  parseRunOptions,
  parseSidecarReadyMs,
  parseTasks,
  renderReport,
  replayHistory,
  rustReferenceTests,
  reviewScope,
  summarizeMeasures,
} from "./lib.mjs"
import { reserveResult } from "./run.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))

const task = (overrides = {}) => ({
  id: "sample-task",
  commit: "abcdef1234",
  area: "lib",
  kind: "fix",
  prompt: "Fix the thing that is broken in a way a user would describe it.",
  scope: ["lib/a/b.ts"],
  hiddenTests: ["lib/a/b.test.ts"],
  verify: ["node scripts/test/jest.mjs lib/a/b.test.ts"],
  ...overrides,
})

test("the shipped task list is valid and spans every area", () => {
  const tasks = parseTasks(JSON.parse(fs.readFileSync(path.join(here, "tasks.json"), "utf8")))
  assert.ok(tasks.length >= 10)
  assert.deepEqual(
    new Set(tasks.map((entry) => entry.area)),
    new Set(["frontend", "lib", "sidecar", "rust"])
  )
})

test("parseTasks rejects malformed and duplicate tasks", () => {
  assert.throws(() => parseTasks({}), /tasks array/)
  assert.throws(() => parseTasks({ tasks: [task({ id: "Bad Id" })] }), /kebab-case/)
  assert.throws(() => parseTasks({ tasks: [task(), task()] }), /duplicate/)
  assert.throws(() => parseTasks({ tasks: [task({ commit: "HEAD" })] }), /hex revision/)
  assert.throws(() => parseTasks({ tasks: [task({ prompt: "short" })] }), /too short/)
  assert.throws(() => parseTasks({ tasks: [task({ hiddenTests: [] })] }), /hidden tests/)
  assert.throws(
    () => parseTasks({ tasks: [task({ hiddenTests: ["lib/a/b.test.ts", "lib/a/c.test.ts"] })] }),
    /verify.*lib\/a\/c\.test\.ts/
  )
  const rust = task({ area: "rust", hiddenTests: [], referenceTest: "boundary" })
  assert.doesNotThrow(() => parseTasks({ tasks: [rust] }))
  assert.throws(
    () => parseTasks({ tasks: [{ ...rust, referenceTest: undefined }] }),
    /referenceTest/
  )
})

test("a run names its lane, engine, model and endpoint explicitly", () => {
  assert.throws(() => parseRunOptions(["--lane", "app"]), /--engine/)
  assert.throws(
    () => parseRunOptions(["--lane", "cli", "--engine", "codex", "--endpoint", "x"]),
    /--model is required/
  )
  assert.throws(
    () => parseRunOptions(["--lane", "cli", "--engine", "codex", "--model", "m"]),
    /--endpoint is required/
  )
  assert.throws(() => parseRunOptions(["--model"]), /needs a value/)
  assert.deepEqual(
    parseRunOptions([
      "--lane",
      "cli",
      "--engine",
      "claude-code",
      "--model",
      "m",
      "--endpoint",
      "local-login",
      "--task",
      "a",
      "--task",
      "b",
      "--keep-worktree",
    ]),
    {
      tasks: ["a", "b"],
      lane: "cli",
      engine: "claude-code",
      model: "m",
      endpoint: "local-login",
      keep: true,
    }
  )
})

test("the CLI lane runs each engine's own CLI on the same prompt and model", () => {
  assert.deepEqual(cliCommand({ engine: "claude-code", model: "m", prompt: "p", cwd: "/w" }), {
    command: "claude",
    args: [
      "-p",
      "p",
      "--model",
      "m",
      "--output-format",
      "json",
      "--permission-mode",
      "acceptEdits",
    ],
    cwd: "/w",
  })
  assert.deepEqual(cliCommand({ engine: "codex", model: "m", prompt: "p", cwd: "/w" }).args, [
    "exec",
    "--json",
    "-m",
    "m",
    "-s",
    "workspace-write",
    "-C",
    "/w",
    "p",
  ])
  assert.throws(() => cliCommand({ engine: "other", model: "m", prompt: "p", cwd: "/w" }))
})

test("Claude's JSON result yields cost, turns and tokens", () => {
  const stdout = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 7,
    total_cost_usd: 0.42,
    usage: {
      input_tokens: 100,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 50,
      output_tokens: 300,
    },
  })
  assert.deepEqual(parseClaudeResult(`noise\n${stdout}\n`), {
    ok: true,
    costUsd: 0.42,
    turns: 7,
    inputTokens: 1050,
    outputTokens: 300,
  })
  assert.equal(parseClaudeResult("not json").ok, false)
  assert.equal(
    parseClaudeResult(JSON.stringify({ subtype: "error_max_turns", is_error: true })).ok,
    false
  )
})

test("Codex's JSONL events yield turns and tokens, and a failure", () => {
  const events = [
    { type: "thread.started" },
    { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 4 } },
    "garbage",
    { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 1 } },
  ]
  const stdout = events
    .map((event) => (typeof event === "string" ? event : JSON.stringify(event)))
    .join("\n")
  assert.deepEqual(parseCodexEvents(stdout), {
    ok: true,
    costUsd: null,
    turns: 2,
    inputTokens: 15,
    outputTokens: 5,
  })
  assert.equal(parseCodexEvents(JSON.stringify({ type: "turn.failed" })).ok, false)
})

test("scope review counts sources, their tests and hidden tests, and ignores changesets", () => {
  const review = reviewScope(
    ["lib/a/b.ts", "lib/a/b.test.ts", ".changeset/x.md", "lib/other.ts"],
    task()
  )
  assert.deepEqual(review, {
    inScope: ["lib/a/b.ts", "lib/a/b.test.ts"],
    outOfScope: ["lib/other.ts"],
    touchedScope: true,
  })
  assert.equal(reviewScope([], task()).touchedScope, false)
})

test("porcelain parsing keeps renamed targets and skips their sources", () => {
  assert.deepEqual(parsePorcelain(" M lib/a.ts\0R  lib/new.ts\0lib/old.ts\0?? lib/c.ts\0"), [
    "lib/a.ts",
    "lib/new.ts",
    "lib/c.ts",
  ])
})

test("measures are grouped under their names without the namespace", () => {
  assert.deepEqual(
    summarizeMeasures([
      { name: "workflow-ai:chat:dispatch:history-read", duration: 30 },
      { name: "workflow-ai:chat:dispatch:history-read", duration: 10 },
      { name: "workflow-ai:chat:dispatch:history-read", duration: 20 },
      { name: "workflow-ai:app:composer-ready", duration: 1210.4 },
      { name: "other", duration: 1 },
      { name: "workflow-ai:bad", duration: Number.NaN },
    ]),
    {
      "app:composer-ready": { count: 1, p50Ms: 1210, maxMs: 1210 },
      "chat:dispatch:history-read": { count: 3, p50Ms: 20, maxMs: 30 },
    }
  )
})

test("the report has one row per run and a pass count", () => {
  const base = {
    task: "t",
    lane: "cli",
    engine: "codex",
    model: "m",
    interventions: 0,
    durationMs: 90_000,
    metrics: { costUsd: null, inputTokens: 1, outputTokens: 2 },
    scope: { inScope: ["a"], outOfScope: [], touchedScope: true },
  }
  const report = renderReport([
    { ...base, verify: { passed: true } },
    {
      ...base,
      lane: "app",
      verify: { passed: false },
      scope: { inScope: [], outOfScope: ["x"], touchedScope: false },
    },
  ])
  assert.match(
    report,
    /\| t \| app \| codex \| m \| fail \| \+1 outside \| 0 \| 1\.5 \| – \| 1\/2 \|/
  )
  assert.match(report, /\| t \| cli \| codex \| m \| pass \| in scope \|/)
  assert.match(report, /1\/2 runs passed/)
})

test("the native log yields the most recent sidecar spawn → ready time", () => {
  const log = [
    "[INFO cognia_sidecar::supervisor] sidecar ready 812 ms after spawn",
    "[INFO other] noise",
    "[INFO cognia_sidecar::supervisor] sidecar ready 640 ms after spawn",
  ].join("\n")
  assert.equal(parseSidecarReadyMs(log), 640)
  assert.equal(parseSidecarReadyMs("nothing here"), null)
})

test("Cognia replay requires a lane-specific mode and verifies the exact deployed identity", () => {
  const args = [
    "--lane",
    "cognia",
    "--engine",
    "ai-sdk",
    "--model",
    "m",
    "--provider",
    "local",
    "--endpoint",
    "http://localhost:9999/v1/",
    "--worktree-root",
    "/replays",
    "--experiment",
    "trial",
    "--engine-mode",
  ]
  assert.throws(() => parseRunOptions([...args, "pure"]), /engine-mode/)
  assert.throws(
    () => parseRunOptions([...args.slice(0, 3), "claude-agent-sdk", ...args.slice(4), "minimal"]),
    /engine-mode/
  )
  assert.throws(
    () => parseRunOptions([...args.slice(0, -3), "--engine-mode", "minimal"]),
    /experiment/
  )
  const options = parseRunOptions([...args, "minimal"])
  assert.throws(
    () => parseRunOptions([...args, "minimal", "--task", "a", "--task", "a"]),
    /duplicate task/
  )
  const cmd = cliCommand({
    ...options,
    cwd: "/project",
    prompt: "diagnose",
    cliPath: "/host/main.mjs",
  })
  assert.equal(cmd.command, process.execPath)
  assert.equal(cmd.args[0], "/host/main.mjs")
  for (const [key, value] of [
    ["engine-mode", "minimal"],
    ["engine", "ai-sdk"],
    ["provider", "local"],
    ["expect-endpoint", options.endpoint],
    ["model", "m"],
  ]) {
    assert.equal(cmd.args[cmd.args.indexOf("--" + key) + 1], value)
  }
  assert.equal(options.endpoint, "http://localhost:9999/v1")
  assert.ok(cmd.args.includes("--require-trusted-workspace"))
  const result = {
    type: "result",
    is_error: false,
    workspaceRestricted: false,
    engine: "ai-sdk",
    engineMode: "minimal",
    model: "m",
    provider: "local",
    endpoint: options.endpoint,
    usage: { inputTokens: 60, cacheReadTokens: 30, cacheCreationTokens: 10, outputTokens: 8 },
    pruneCount: 2,
    interventions: 1,
    costUsd: 0.013,
    costSource: "estimated",
  }
  const parsed = parseCogniaResult(JSON.stringify(result), options, 0)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.cacheHitRatio, 0.3)
  assert.equal(parsed.inputTokens, 100)
  assert.equal(parsed.costUsd, 0.013)
  assert.equal(parsed.costSource, "estimated")
  assert.equal(parsed.pruneCount, 2)
  for (const key of ["engine", "engineMode", "provider", "model", "endpoint"]) {
    assert.equal(
      parseCogniaResult(JSON.stringify({ ...result, [key]: "wrong" }), options, 0).ok,
      false
    )
  }
  assert.equal(parseCogniaResult("bad", options, 0).ok, false)
  assert.equal(
    parseCogniaResult(JSON.stringify({ ...result, workspaceRestricted: true }), options, 0).ok,
    false
  )
  assert.equal(parseCogniaResult(JSON.stringify(result), options, 1).ok, false)
  assert.equal(
    parseCogniaResult(JSON.stringify({ ...result, usage: {}, costUsd: null }), options, 0).costUsd,
    null
  )
})

test("incomplete or invalid usage cannot be presented as a cheap successful call", () => {
  const options = {
    engine: "ai-sdk",
    engineMode: "minimal",
    provider: "p",
    model: "m",
    endpoint: "e",
  }
  const parse = (usage) =>
    parseCogniaResult(
      JSON.stringify({
        ...options,
        type: "result",
        is_error: false,
        workspaceRestricted: false,
        costUsd: 0.02,
        costSource: "estimated",
        usage,
      }),
      options,
      0
    )
  for (const usage of [
    { inputTokens: 15, outputTokens: 7, incomplete: true },
    { inputTokens: 0, outputTokens: 0 },
    { inputTokens: 12, outputTokens: 3, cacheReadTokens: -1 },
    { inputTokens: 1.5, outputTokens: 2 },
    { inputTokens: 12 },
  ]) {
    const metrics = parse(usage)
    assert.equal(metrics.ok, true)
    assert.equal(metrics.inputTokens, null)
    assert.equal(metrics.costUsd, null)
    assert.equal(metrics.cacheHitRatio, null)
  }
  const cached = parse({ inputTokens: 0, cacheReadTokens: 120, outputTokens: 5 })
  assert.equal(cached.inputTokens, 120)
  assert.equal(cached.cacheHitRatio, 1)
})

test("extract just the hidden Rust tests, including on a shallow checkout", () => {
  const source = "fn production() {}\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn boundary() {}\n}\n"
  const cases = rustReferenceTests(source)
  assert.match(cases, /mod replay_reference_tests/)
  assert.match(cases, /fn boundary/)
  assert.doesNotMatch(cases, /fn production/)
  assert.throws(() => rustReferenceTests("fn production() {}"), /Missing Rust reference tests/)
})

function matrix(count = 2) {
  const tasks = Array.from({ length: count }, (_, i) => task({ id: "task-" + i }))
  const runs = []
  for (const [engine, engineMode] of [
    ["claude-agent-sdk", "pure"],
    ["claude-agent-sdk", "enhanced"],
    ["ai-sdk", "enhanced"],
    ["ai-sdk", "minimal"],
  ])
    for (const { id, commit } of tasks)
      for (const round of [1, 2]) {
        const minimal = engineMode === "minimal"
        runs.push({
          lane: "cognia",
          experiment: "trial",
          model: "m",
          provider: "p",
          endpoint: "e",
          engine,
          engineMode,
          task: id,
          commit,
          round,
          metrics: {
            ok: true,
            costSource: "estimated",
            costUsd: minimal ? 0.8 : 1,
            inputTokens: minimal ? 80 : 100,
          },
          verify: { passed: true },
        })
      }
  return { tasks, runs }
}

test("the comparison requires balanced rounds and never turns missing usage into savings", () => {
  const { tasks, runs } = matrix()
  const score = compareCogniaRuns(runs, tasks)
  assert.equal(score.passed, true)
  assert.equal(score.arms.length, 4)
  assert.equal(compareCogniaRuns(runs.slice(1), tasks).passed, null)
  assert.equal(compareCogniaRuns([...runs, runs[0]], tasks).passed, null)
  assert.equal(
    compareCogniaRuns([...runs.slice(1), { ...runs[0], endpoint: "different" }], tasks).passed,
    null
  )
  for (const key of ["experiment", "provider", "model"]) {
    assert.equal(
      compareCogniaRuns([...runs.slice(1), { ...runs[0], [key]: "other" }], tasks).passed,
      null
    )
  }
  assert.equal(
    compareCogniaRuns(
      runs.map((run) => ({ ...run, experiment: undefined })),
      tasks
    ).passed,
    null
  )
  assert.equal(
    compareCogniaRuns(
      [...runs.slice(1), { ...runs[0], metrics: { ...runs[0].metrics, costUsd: null } }],
      tasks
    ).passed,
    null
  )
  runs.at(-1).verify.passed = false
  assert.equal(compareCogniaRuns(runs, tasks).passed, false)
  runs.at(-1).metrics.costUsd = null
  assert.equal(compareCogniaRuns(runs, tasks).passed, null)
})

test("the 80-cell G5 gate admits the exact 20% saving and rejects a smaller saving", () => {
  const { tasks, runs } = matrix(10)
  assert.equal(compareCogniaRuns(runs, tasks).passed, true)
  runs.at(-1).metrics.costUsd += 0.000001
  assert.equal(compareCogniaRuns(runs, tasks).passed, false)
})

test("G5 rejects zero inputs, unknown pricing and mismatched references even in a balanced matrix", () => {
  const { tasks, runs } = matrix()
  const original = runs.at(-1)
  for (const patch of [
    { commit: "ef0123456" },
    { metrics: { ...original.metrics, inputTokens: 0, costUsd: 0 } },
    { metrics: { ...original.metrics, costSource: "unknown", costUsd: 0 } },
  ]) {
    assert.equal(
      compareCogniaRuns([...runs.slice(0, -1), { ...original, ...patch }], tasks).passed,
      null
    )
  }
  assert.equal(
    compareCogniaRuns(
      runs.map((r) => ({ ...r, round: r.round - 1 })),
      tasks
    ).passed,
    null
  )
})

test("a restarted experiment skips finished cells, including failed checks, and refuses conflicts before dispatch", () => {
  const { tasks, runs } = matrix()
  const first = runs[0]
  first.verify.passed = false
  const previous = replayHistory([first, { ...first, experiment: "unrelated" }], tasks, first)
  assert.equal(previous(tasks[0], 1), first)
  assert.equal(previous(tasks[0], 2), undefined)
  assert.equal(previous(tasks[1], 1), undefined)
  assert.equal(replayHistory([first], tasks, runs.at(-1))(tasks[0], 1), undefined)
  for (const bad of [
    [first, first],
    [{ ...first, endpoint: "other" }],
    [{ ...first, commit: "987654321" }],
    [{ ...first, metrics: { reason: "unverified_deployment" } }],
  ])
    assert.throws(() => replayHistory(bad, tasks, first), /experiment/)
})

test("a pending paid cell survives interruption without exposing partial JSON to reports", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-results-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { tasks, runs } = matrix()
  const first = runs[0]
  const save = reserveResult(dir, tasks[0], first, 1)
  assert.throws(() => reserveResult(dir, tasks[0], first, 2), /already/)
  assert.equal(
    fs.readdirSync(dir).some((path) => path.endsWith(".json")),
    false
  )
  const file = save(first)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), first)
  assert.throws(() => reserveResult(dir, tasks[0], first, 3), /already/)
  const second = reserveResult(dir, tasks[0], runs[1], 4)
  assert.notEqual(second(runs[1]), file)
  assert.equal(fs.readdirSync(dir).length, 2)
})

test("Rust verification resolves the selected checkout manifest with the main Cargo configuration", async () => {
  const { rustVerificationPlan } = await import("./run.mjs")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay rust "))
  try {
    const source = path.resolve(here, "../../..")
    for (const file of [
      "Cargo.toml",
      ".cargo/config.toml",
      "rust-toolchain.toml",
      "src-tauri/scripts/macos-lld-linker.sh",
      "src-tauri/scripts/dev-codesign.sh",
    ]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.copyFileSync(path.join(source, file), path.join(dir, file))
    }
    const tasks = parseTasks(JSON.parse(fs.readFileSync(path.join(here, "tasks.json"), "utf8")))
    const rust = tasks.filter((task) => task.area === "rust")
    assert.ok(rust.length)
    for (const task of rust) {
      for (const command of task.verify) {
        const plan = rustVerificationPlan(command, dir, {})
        if (process.platform === "win32" || !fs.existsSync("/usr/bin/env")) {
          assert.equal(plan.cwd, fs.realpathSync(dir))
          continue
        }
        assert.equal(plan.cwd, fs.realpathSync(source))
        assert.deepEqual(plan.args, [
          "test",
          "--manifest-path",
          path.join(fs.realpathSync(dir), "Cargo.toml"),
          ...command.split(" ").slice(2),
        ])
      }
    }
    assert.equal(rustVerificationPlan("cargo test && echo done", dir, {}), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
