/**
 * Pure logic of the coding daily-driver replay benchmark (ADR-0268 §15):
 * task validation, the commands a run issues, the metrics read back from the
 * two CLI lanes, scope review and the evidence report. Everything with side
 * effects (git, processes, the desktop bridge) lives in `run.mjs`.
 */

export const ENGINES = ["claude-code", "codex"]
export const LANES = ["app", "cli"]
export const AREAS = ["frontend", "lib", "sidecar", "rust"]

/** Validate the task list and return its tasks; throws on the first malformed one. */
export function parseTasks(document) {
  if (!document || !Array.isArray(document.tasks)) throw new Error("tasks.json needs a tasks array")
  const seen = new Set()
  for (const task of document.tasks) {
    const where = `task ${task?.id ?? "<no id>"}`
    if (typeof task?.id !== "string" || !/^[a-z0-9-]+$/.test(task.id))
      throw new Error(`${where}: id must be kebab-case`)
    if (seen.has(task.id)) throw new Error(`${where}: duplicate id`)
    seen.add(task.id)
    if (typeof task.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(task.commit))
      throw new Error(`${where}: commit must be a hex revision`)
    if (!AREAS.includes(task.area)) throw new Error(`${where}: area must be one of ${AREAS}`)
    if (!["fix", "feature"].includes(task.kind)) throw new Error(`${where}: kind is fix or feature`)
    if (typeof task.prompt !== "string" || task.prompt.trim().length < 40)
      throw new Error(`${where}: prompt is too short to be a task`)
    for (const key of ["scope", "hiddenTests", "verify"]) {
      if (!Array.isArray(task[key]) || task[key].some((item) => typeof item !== "string"))
        throw new Error(`${where}: ${key} must be a list of strings`)
    }
    if (task.scope.length === 0) throw new Error(`${where}: scope names at least one path`)
    if (task.verify.length === 0) throw new Error(`${where}: verify names at least one command`)
    if (task.area !== "rust" && task.hiddenTests.length === 0)
      throw new Error(`${where}: a non-Rust task is graded by hidden tests`)
  }
  return document.tasks
}

/** Options of one run; the endpoint and model are always explicit (no defaults). */
export function parseRunOptions(argv) {
  const options = { tasks: [], lane: null, engine: null, model: null, endpoint: null, keep: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`)
      index += 1
      return next
    }
    if (arg === "--task") options.tasks.push(value())
    else if (arg === "--lane") options.lane = value()
    else if (arg === "--engine") options.engine = value()
    else if (arg === "--model") options.model = value()
    else if (arg === "--endpoint") options.endpoint = value()
    else if (arg === "--keep-worktree") options.keep = true
    else throw new Error(`unknown option ${arg}`)
  }
  if (!LANES.includes(options.lane)) throw new Error(`--lane must be one of ${LANES}`)
  if (!ENGINES.includes(options.engine)) throw new Error(`--engine must be one of ${ENGINES}`)
  if (!options.model) throw new Error("--model is required: name the model you confirmed")
  if (!options.endpoint)
    throw new Error("--endpoint is required: name the endpoint you confirmed (e.g. local-login)")
  return options
}

/** The CLI-lane command for a task: the same prompt, the same model, the engine's own CLI. */
export function cliCommand({ engine, model, prompt, cwd }) {
  if (engine === "claude-code") {
    return {
      command: "claude",
      args: [
        "-p",
        prompt,
        "--model",
        model,
        "--output-format",
        "json",
        "--permission-mode",
        "acceptEdits",
      ],
      cwd,
    }
  }
  if (engine === "codex") {
    return {
      command: "codex",
      args: ["exec", "--json", "-m", model, "-s", "workspace-write", "-C", cwd, prompt],
      cwd,
    }
  }
  throw new Error(`unknown engine ${engine}`)
}

const number = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null)

/** Read `claude -p --output-format json`'s result object. */
export function parseClaudeResult(stdout) {
  let result
  try {
    result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "")
  } catch {
    return { ok: false, costUsd: null, turns: null, inputTokens: null, outputTokens: null }
  }
  const usage = result?.usage ?? {}
  return {
    ok: result?.is_error !== true && result?.subtype === "success",
    costUsd: number(result?.total_cost_usd),
    turns: number(result?.num_turns),
    inputTokens:
      number(usage.input_tokens) === null
        ? null
        : (usage.input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0),
    outputTokens: number(usage.output_tokens),
  }
}

/** Read `codex exec --json`'s JSONL events: the turn's usage and whether it failed. */
export function parseCodexEvents(stdout) {
  let inputTokens = null
  let outputTokens = null
  let turns = 0
  let failed = false
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event?.type === "turn.completed") {
      turns += 1
      inputTokens = (inputTokens ?? 0) + (number(event.usage?.input_tokens) ?? 0)
      outputTokens = (outputTokens ?? 0) + (number(event.usage?.output_tokens) ?? 0)
    }
    if (event?.type === "turn.failed" || event?.type === "error") failed = true
  }
  return { ok: !failed && turns > 0, costUsd: null, turns, inputTokens, outputTokens }
}

/**
 * Which changed paths stay inside the task's scope. Hidden tests and the
 * test files next to scoped sources count as in scope; changesets are ignored.
 */
export function reviewScope(changedPaths, task) {
  const allowed = new Set([...task.scope, ...task.hiddenTests])
  const isTestOfScope = (path) =>
    task.scope.some((source) => {
      const stem = source.replace(/\.(tsx?|mjs|rs)$/, "")
      return path.startsWith(`${stem}.test.`)
    })
  const inScope = []
  const outOfScope = []
  for (const path of changedPaths) {
    if (path.startsWith(".changeset/")) continue
    if (allowed.has(path) || isTestOfScope(path)) inScope.push(path)
    else outOfScope.push(path)
  }
  return { inScope, outOfScope, touchedScope: task.scope.every((path) => inScope.includes(path)) }
}

/** Parse `git status --porcelain=v1 -z` into repo-relative paths. */
export function parsePorcelain(output) {
  const paths = []
  const entries = output.split("\0").filter(Boolean)
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    const status = entry.slice(0, 2)
    paths.push(entry.slice(3))
    // A rename or copy carries its source path as the next entry.
    if (status.startsWith("R") || status.startsWith("C")) index += 1
  }
  return paths
}

/** The `workflow-ai:` measures a desktop run reads back, grouped by name. */
export function summarizeMeasures(entries) {
  const byName = new Map()
  for (const entry of entries) {
    if (typeof entry?.name !== "string" || !entry.name.startsWith("workflow-ai:")) continue
    if (!Number.isFinite(entry.duration)) continue
    const name = entry.name.slice("workflow-ai:".length)
    const list = byName.get(name) ?? []
    list.push(entry.duration)
    byName.set(name, list)
  }
  const summary = {}
  for (const [name, durations] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...durations].sort((a, b) => a - b)
    summary[name] = {
      count: sorted.length,
      p50Ms: Math.round(sorted[Math.floor((sorted.length - 1) / 2)]),
      maxMs: Math.round(sorted.at(-1)),
    }
  }
  return summary
}

/**
 * The sidecar's spawn → ready time from the native log
 * (`crates/cognia-sidecar/src/supervisor.rs`): the most recent start, or
 * `null` when the log has none.
 */
export function parseSidecarReadyMs(logText) {
  let latest = null
  for (const match of logText.matchAll(/sidecar ready (\d+) ms after spawn/g))
    latest = Number(match[1])
  return latest
}

const cell = (value) => (value === null || value === undefined ? "–" : String(value))

/** The evidence ledger's table for a set of results, one row per run. */
export function renderReport(results) {
  const rows = [
    "| Task | Lane | Engine | Model | Verify | Scope | Interventions | Minutes | Cost (USD) | Tokens in/out |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ]
  for (const result of [...results].sort(
    (a, b) => a.task.localeCompare(b.task) || a.lane.localeCompare(b.lane)
  )) {
    const scope = result.scope.outOfScope.length
      ? `+${result.scope.outOfScope.length} outside`
      : result.scope.touchedScope
        ? "in scope"
        : "scope untouched"
    rows.push(
      `| ${result.task} | ${result.lane} | ${result.engine} | ${result.model} | ${
        result.verify.passed ? "pass" : "fail"
      } | ${scope} | ${cell(result.interventions)} | ${(result.durationMs / 60000).toFixed(1)} | ${cell(
        result.metrics.costUsd
      )} | ${cell(result.metrics.inputTokens)}/${cell(result.metrics.outputTokens)} |`
    )
  }
  const passed = results.filter((result) => result.verify.passed).length
  rows.push("", `${passed}/${results.length} runs passed their verification.`)
  return rows.join("\n")
}
