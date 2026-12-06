import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  cliCommand,
  parseClaudeResult,
  parseCodexEvents,
  parsePorcelain,
  parseRunOptions,
  parseSidecarReadyMs,
  parseTasks,
  renderReport,
  reviewScope,
  summarizeMeasures,
} from "./lib.mjs"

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
  assert.doesNotThrow(() => parseTasks({ tasks: [task({ area: "rust", hiddenTests: [] })] }))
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
