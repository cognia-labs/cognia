/**
 * Pure logic of the coding daily-driver replay benchmark (ADR-0268 §15):
 * task validation, the commands a run issues, the metrics read back from the
 * two CLI lanes, scope review and the evidence report. Everything with side
 * effects (git, processes, the desktop bridge) lives in `run.mjs`.
 */

const modes = { "ai-sdk": ["enhanced", "minimal"], "claude-agent-sdk": ["enhanced", "pure"] }
export const ENGINES = ["claude-code", "codex", ...Object.keys(modes)]
export const LANES = ["app", "cli", "cognia"]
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
    if (
      task.area === "rust" &&
      (typeof task.referenceTest !== "string" || !/^[a-z_][a-z0-9_]*$/.test(task.referenceTest))
    )
      throw new Error(`${where}: referenceTest must name a Rust regression test`)
    if (task.area !== "rust" && task.hiddenTests.length === 0)
      throw new Error(`${where}: a non-Rust task is graded by hidden tests`)
    for (const file of task.hiddenTests)
      if (!task.verify.some((command) => command.split(/\s+/).includes(file)))
        throw new Error(`${where}: verify must run ${file}`)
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
    else if (arg === "--provider") options.provider = value()
    else if (arg === "--engine-mode") options.engineMode = value()
    else if (arg === "--experiment") options.experiment = value()
    else if (arg === "--worktree-root") options.worktreeRoot = value()
    else if (arg === "--rounds") options.rounds = Number(value())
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
  if (options.lane === "cognia") {
    if (new Set(options.tasks).size !== options.tasks.length)
      throw new Error("Cognia replay cannot schedule duplicate tasks in a round")
    if (!modes[options.engine]?.includes(options.engineMode))
      throw new Error("Cognia needs a supported --engine-mode for its --engine")
    if (!options.experiment?.trim()) throw new Error("Cognia requires --experiment")
    if (!options.provider) throw new Error("Cognia requires --provider")
    if (!options.worktreeRoot)
      throw new Error("Cognia requires a dedicated, trusted --worktree-root")
    if (options.endpoint !== "provider-default") {
      const url = new URL(options.endpoint)
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error("Expected a provider base URL without credentials or a query")
      options.endpoint = url.origin + url.pathname.replace(/\/+$/, "")
    }
  } else if (modes[options.engine] || options.engineMode || options.provider)
    throw new Error("Use --lane cognia for Cognia engines and modes")
  if (options.rounds !== undefined && (!Number.isSafeInteger(options.rounds) || options.rounds < 1))
    throw new Error("--rounds must be a positive integer")
  return options
}

/** The CLI-lane command for a task: the same prompt, the same model, the engine's own CLI. */
export function cliCommand({
  engine,
  model,
  prompt,
  cwd,
  engineMode,
  provider,
  endpoint,
  cliPath,
}) {
  if (Object.hasOwn(modes, engine)) {
    return {
      command: process.execPath,
      cwd,
      args: [
        cliPath,
        "run",
        prompt,
        "--cwd",
        cwd,
        "--engine",
        engine,
        "--engine-mode",
        engineMode,
        "--model",
        model,
        "--provider",
        provider,
        "--expect-endpoint",
        endpoint,
        "--require-trusted-workspace",
        "--no-session",
        "--yes",
        "--output-format",
        "json",
      ],
    }
  }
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
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0
const knownCost = ({ costSource, costUsd }) =>
  (costSource === "estimated" || costSource === "reported") &&
  Number.isFinite(costUsd) &&
  costUsd >= 0

/** Never attribute another model's usage to the requested comparison arm. */
export function parseCogniaResult(stdout, options, exitCode) {
  let result
  try {
    result = JSON.parse(stdout.trim())
  } catch {
    return { ok: false, reason: "invalid_json" }
  }
  if (
    result?.type !== "result" ||
    result.workspaceRestricted !== false ||
    !["engine", "engineMode", "model", "provider", "endpoint"].every(
      (k) => result[k] === options[k]
    )
  )
    return { ok: false, reason: "unverified_deployment" }
  const { usage } = result
  const cache = usage?.cacheReadTokens
  const writes = usage?.cacheCreationTokens
  // A missing step can leave plausible positive totals for the other steps.
  // A fully cached request still counts even when its fresh input is zero.
  const total =
    usage &&
    !usage.incomplete &&
    tokenCount(usage.inputTokens) &&
    tokenCount(usage.outputTokens) &&
    (cache === undefined || tokenCount(cache)) &&
    (writes === undefined || tokenCount(writes))
      ? usage.inputTokens + (cache ?? 0) + (writes ?? 0)
      : null
  const inputTokens = tokenCount(total) && total > 0 ? total : null
  const priced = inputTokens !== null && knownCost(result)
  return {
    ok: exitCode === 0 && result.is_error === false && result.ok !== false,
    inputTokens,
    outputTokens: inputTokens === null ? null : usage.outputTokens,
    cacheReadTokens: inputTokens === null ? null : (cache ?? null),
    cacheCreationTokens: inputTokens === null ? null : (writes ?? null),
    cacheHitRatio: inputTokens && cache !== undefined ? cache / inputTokens : null,
    costUsd: priced ? result.costUsd : null,
    costSource: priced ? result.costSource : "unknown",
    pruneCount: number(result.pruneCount),
    interventions: number(result.interventions),
    permissionRequests: number(result.permissionRequests),
    turns: number(result.num_turns),
    runId: result.runId,
    effort: result.effort,
    permissionMode: result.permissionMode,
  }
}

/** Both Rust fixtures put all regression tests in a final private test module.
 * Append a freshly named sibling so the candidate cannot replace the grader. */
export function rustReferenceTests(source) {
  const marker = "#[cfg(test)]\nmod tests {"
  const start = source.lastIndexOf(marker)
  if (start < 0 || !source.trimEnd().endsWith("}")) throw new Error("Missing Rust reference tests")
  return "\n" + source.slice(start).replace("mod tests {", "mod replay_reference_tests {")
}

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
    "| Task | Lane | Engine | Model | Verify | Scope | Interventions | Minutes | Cost (USD) | Tokens in/out | Endpoint | Round | Cache read % | Prunes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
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
      `| ${result.task} | ${result.lane} | ${result.engine}${result.engineMode ? " (" + result.engineMode + ")" : ""} | ${result.model} | ${
        result.verify.passed ? "pass" : "fail"
      } | ${scope} | ${cell(result.interventions)} | ${(result.durationMs / 60000).toFixed(1)} | ${cell(
        result.metrics.costUsd
      )}${result.metrics.costSource === "estimated" ? " (est.)" : ""} | ${cell(result.metrics.inputTokens)}/${cell(result.metrics.outputTokens)} | ${cell(result.endpoint)} | ${cell(result.round)} | ${result.metrics.cacheHitRatio == null ? "–" : (result.metrics.cacheHitRatio * 100).toFixed(1)} | ${cell(result.metrics.pruneCount)} |`
    )
  }
  const passed = results.filter((result) => result.verify.passed).length
  rows.push("", `${passed}/${results.length} runs passed their verification.`)
  return rows.join("\n")
}

const cellKey = ({ engine, engineMode }, task, round) =>
  JSON.stringify([engine, engineMode, task, round])

/** For both resume and grading, one experiment fixes the deployment and reference tasks. */
function indexExperiment(runs, tasks, options) {
  const commits = new Map(tasks.map((task) => [task.id, task.commit]))
  const recorded = new Map()
  for (const run of runs) {
    const key = cellKey(run, run.task, run.round)
    if (
      ["experiment", "provider", "model", "endpoint"].some(
        (field) => !options[field] || run[field] !== options[field]
      ) ||
      !Object.hasOwn(modes, run.engine) ||
      !modes[run.engine].includes(run.engineMode) ||
      !Number.isSafeInteger(run.round) ||
      run.round < 1 ||
      !run.commit ||
      run.commit !== commits.get(run.task) ||
      !run.metrics ||
      run.metrics.reason ||
      typeof run.verify?.passed !== "boolean" ||
      recorded.has(key)
    )
      return null
    recorded.set(key, run)
  }
  return recorded
}

/** A failed verification is still a completed trial. Never retry it for a better score. */
export function replayHistory(results, tasks, options) {
  const runs = results.filter((r) => r.lane === "cognia" && r.experiment === options.experiment)
  const recorded = indexExperiment(runs, tasks, options)
  if (!recorded) throw new Error("Conflicting or invalid results in this experiment")
  return (task, round) => recorded.get(cellKey(options, task.id, round))
}

/** Compare matched task/round pairs. An incomplete matrix is never evidence of a saving. */
export function compareCogniaRuns(results, tasks) {
  const runs = results.filter((r) => r.lane === "cognia")
  const incomplete = { passed: null, arms: [] }
  if (!runs.length || !indexExperiment(runs, tasks, runs[0])) return incomplete
  const rounds = new Set(runs.map((r) => r.round))
  // Every cell is unique, has a known task and belongs to one of the four arms.
  if (rounds.size < 2 || runs.length !== rounds.size * tasks.length * 4) return incomplete
  const arms = []
  for (const [engine, allowed] of Object.entries(modes)) {
    for (const engineMode of allowed) {
      const arm = runs.filter((r) => r.engine === engine && r.engineMode === engineMode)
      const mean = (field, valid) =>
        arm.every(({ metrics }) => valid(metrics))
          ? arm.reduce((sum, { metrics }) => sum + metrics[field], 0) / arm.length
          : null
      arms.push({
        engine,
        engineMode,
        passRate: arm.filter((r) => r.verify.passed).length / arm.length,
        inputTokens: mean(
          "inputTokens",
          ({ inputTokens }) => tokenCount(inputTokens) && inputTokens > 0
        ),
        costUsd: mean("costUsd", knownCost),
      })
    }
  }
  const standard = arms.find((r) => r.engine === "ai-sdk" && r.engineMode === "enhanced")
  const minimal = arms.find((r) => r.engineMode === "minimal")
  const known = ["inputTokens", "costUsd"].every(
    (field) => standard[field] > 0 && arms.every((arm) => arm[field] !== null)
  )
  return {
    arms,
    passed: known
      ? minimal.passRate >= standard.passRate &&
        minimal.inputTokens <= standard.inputTokens * 0.8 &&
        // Summing twenty 0.8 USD cells yields a mean of 0.8000000000000002.
        minimal.costUsd <= standard.costUsd * (0.8 + Number.EPSILON * runs.length)
      : null,
  }
}
