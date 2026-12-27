import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { compare, percentile, perSolved, summarise, summary } from "./squad-tokens-report.mjs"
import { main, parseOptions } from "./squad-tokens.mjs"

const row = (task, group, tokens, solved = true, more = {}) => ({
  task,
  kind: task.split("-")[0],
  group,
  solved,
  status: "completed",
  elapsedMs: 10_000,
  calls: 2,
  unmeasured: 0,
  input: tokens,
  cacheRead: 0,
  cacheWritten: 0,
  output: 0,
  phases: {},
  tools: {},
  answer: "",
  ...more,
})

test("options: defaults, bounds and what is required", () => {
  const options = parseOptions(["--run-dir", "x", "--model", "m"], {})
  assert.deepEqual(options.groups, ["single", "squad", "autonomous", "brief"])
  assert.equal(options.perKind, 10)
  assert.equal(options.workers, 4)
  assert.equal(parseOptions(["--run-dir", "x"], { COGNIA_SQUAD_TOKENS_MODEL: "m" }).model, "m")
  assert.throws(() => parseOptions(["--model", "m"], {}), /--run-dir/)
  assert.throws(() => parseOptions(["--run-dir", "x"], {}), /--model/)
  assert.throws(() => parseOptions(["--run-dir", "x", "--model", "m", "--workers", "9"], {}), /6/)
  assert.throws(
    () => parseOptions(["--run-dir", "x", "--model", "m", "--groups", "pair"], {}),
    /group/
  )
  // A report makes no call, so it needs no model.
  assert.equal(parseOptions(["--run-dir", "x", "--report"], {}).report, true)
  assert.equal(options.commands, false)
})

test("a run without a key is refused before anything is written", async () => {
  const dir = path.join(os.tmpdir(), `squad-tokens-test-${process.pid}`)
  const key = process.env.COGNIA_SQUAD_TOKENS_API_KEY
  delete process.env.COGNIA_SQUAD_TOKENS_API_KEY
  try {
    await assert.rejects(main(["--run-dir", dir, "--model", "m"]), /COGNIA_SQUAD_TOKENS_API_KEY/)
    assert.equal(fs.existsSync(dir), false)
  } finally {
    if (key !== undefined) process.env.COGNIA_SQUAD_TOKENS_API_KEY = key
  }
})

test("tokens per solved task count the runs that failed", () => {
  assert.equal(perSolved([row("a-1", "squad", 100), row("a-2", "squad", 300, false)]), 400)
  assert.equal(perSolved([row("a-1", "squad", 100, false)]), null)
})

test("percentiles are values that were measured", () => {
  assert.equal(percentile([3, 1, 2], 0.5), 2)
  assert.equal(percentile([1, 2, 3, 4], 0.95), 4)
  assert.equal(percentile([], 0.5), null)
})

test("a comparison uses only the tasks both groups did", () => {
  const records = [
    ...[1, 2, 3].flatMap((n) => [row(`a-${n}`, "brief", 70), row(`a-${n}`, "squad", 100)]),
    row("a-4", "squad", 9_000),
  ]
  const result = compare(records, "brief", "squad")
  assert.equal(result.tasks, 3)
  assert.ok(Math.abs(result.tokens + 0.3) < 1e-9)
  assert.ok(result.tokensInterval.every((value) => Math.abs(value + 0.3) < 1e-9))
  assert.equal(result.solved, 0)
  assert.equal(compare(records, "brief", "single"), null)
})

test("the summary names what was not solved, and why", () => {
  const text = summary([
    row("a-1", "squad", 100),
    row("a-2", "squad", 100, false),
    row("a-3", "squad", 100, false, { status: "failed", reason: "TimeoutError" }),
    row("a-1", "brief", 100, true, { tools: { team_read_memory: 3 }, asked: { bash: 1 } }),
  ])
  assert.match(text, /\| squad \| 1\/3 \| 0\.3k/)
  assert.match(text, /\| brief \| 1\/1 .*\| 3 \| 0 \|/)
  assert.match(text, /a-2 squad: completed, wrong answer/)
  assert.match(text, /a-3 squad: failed, TimeoutError/)
  assert.match(text, /## Waited for a person\n\n- a-1 brief: bash\n/)
})

test("records of every worker are read together", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "squad-tokens-test-"))
  try {
    fs.writeFileSync(
      path.join(dir, "records-0.jsonl"),
      `${JSON.stringify(row("a-1", "squad", 100))}\n`
    )
    fs.writeFileSync(
      path.join(dir, "records-1.jsonl"),
      `${JSON.stringify(row("a-2", "squad", 200))}\n`
    )
    assert.match(summarise(dir), /\| squad \| 2\/2 \| 0\.1k|\| squad \| 2\/2 \| 0\.2k/)
    assert.doesNotMatch(summarise(dir), /Set aside/)
    // A run the provider failed is told of, and never counted.
    fs.writeFileSync(
      path.join(dir, "unserved-0.jsonl"),
      `${JSON.stringify(row("a-1", "squad", 9_000, false))}\n`
    )
    assert.match(summarise(dir), /\| squad \| 2\/2 [\s\S]*Set aside[\s\S]*squad 1, autonomous 0/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
