#!/usr/bin/env node
/**
 * Coding daily-driver replay benchmark (ADR-0268 §15).
 *
 *   node scripts/bench/coding-replay/run.mjs list | check
 *   node scripts/bench/coding-replay/run.mjs run --task <id> [--task <id>…]
 *        --lane app|cli --engine claude-code|codex --model <id> --endpoint <label>
 *   node scripts/bench/coding-replay/run.mjs run --lane cognia --engine ai-sdk
 *        --engine-mode minimal --provider <id> --model <id> --endpoint <base-url> --rounds 2 --experiment <name>
 *        --worktree-root <trusted-disposable-root>
 *   node scripts/bench/coding-replay/run.mjs report [--experiment <name>]
 *
 * A run checks the task's parent commit out in one temporary worktree, has the
 * agent do the task (the desktop app through the agent-debug bridge, or the
 * engine's own CLI on the same model), overlays the reference commit's tests,
 * runs the verify commands and writes one result file under
 * `.cache/coding-replay/results/`. The worktree is removed afterwards: one
 * replay worktree exists at a time.
 *
 * The model and endpoint have no defaults on purpose: every run is confirmed
 * with the person first and the result records what was used. Restart the
 * same Cognia experiment to resume recorded rounds. An unfinished .pending
 * file means a request may already have been billed. Inspect it before retrying.
 */
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { verificationPlan } from "../../dev/cargo-worktree.mjs"

import {
  cliCommand,
  compareCogniaRuns,
  parseClaudeResult,
  parseCogniaResult,
  rustReferenceTests,
  parseCodexEvents,
  parseSidecarReadyMs,
  parsePorcelain,
  parseRunOptions,
  parseTasks,
  renderReport,
  replayHistory,
  reviewScope,
  summarizeMeasures,
} from "./lib.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../../..")
const cacheDir = path.join(repoRoot, ".cache", "coding-replay")
const resultsDir = path.join(cacheDir, "results")
/** Long enough for an hour-sized task; a run past it is recorded as a failure. */
const TASK_TIMEOUT_MS = 75 * 60 * 1000

function loadTasks() {
  return parseTasks(JSON.parse(fs.readFileSync(path.join(here, "tasks.json"), "utf8")))
}

function git(args, cwd = repoRoot) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`)
  return result.stdout
}

/** Check historical fixtures before starting a paid replay. */
function checkReferences(tasks) {
  for (const task of tasks) {
    git(["cat-file", "-e", task.commit + "^"])
    for (const file of [...task.scope, ...task.hiddenTests])
      git(["cat-file", "-e", task.commit + ":" + file])
    if (task.area !== "rust") continue
    const tests = rustReferenceTests(git(["show", task.commit + ":" + task.scope[0]]))
    if (
      !tests.includes("fn " + task.referenceTest + "(") ||
      /fn (answerable_approval|auth_fingerprint)\(/.test(tests)
    )
      throw new Error("Invalid hidden Rust reference module for " + task.id)
  }
}

// Only simple Cargo commands have an unambiguous argv. Leave shell syntax
// in the disposable checkout, without forcing it into the main Cargo cache.
export function rustVerificationPlan(command, cwd, env = process.env) {
  if (!/^cargo (?:test|check|clippy)(?: [\w.:-]+)*$/.test(command)) return null
  return verificationPlan(cwd, command.split(" ").slice(1), repoRoot, env)
}

function shell(command, cwd, cargo, referenceTest) {
  const started = Date.now()
  const result = spawnSync(cargo ? "cargo" : command, cargo?.args ?? [], {
    cwd: cargo?.cwd ?? cwd,
    shell: !cargo,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: cargo?.env ?? process.env,
  })
  return {
    command,
    exitCode: result.status ?? -1,
    durationMs: Date.now() - started,
    ...(referenceTest
      ? {
          ranReferenceTest:
            result.stdout?.includes("replay_reference_tests::" + referenceTest + " ... ok") ===
            true,
        }
      : {}),
    tail: `${result.stdout ?? ""}${result.stderr ?? ""}`.split("\n").slice(-40).join("\n"),
  }
}

/** The one replay worktree, checked out at the task's parent commit. */
function prepareWorktree(task, options) {
  const root = options.worktreeRoot ? fs.realpathSync(options.worktreeRoot) : os.tmpdir()
  const dir = path.join(root, `cognia-replay-${task.id}-${randomUUID().slice(0, 8)}`)
  git(["worktree", "add", "--detach", dir, `${task.commit}^`])
  try {
    // Dependencies come from the shared pnpm store, never a symlink into the
    // main checkout (a pnpm 11 install would then write into the shared tree).
    const install = shell("pnpm install --frozen-lockfile --offline --ignore-scripts", dir)
    if (install.exitCode !== 0) throw new Error(`install failed in ${dir}:\n${install.tail}`)
    if (task.area === "sidecar") {
      const sidecar = shell(
        "pnpm install --frozen-lockfile --offline --ignore-scripts",
        path.join(dir, "sidecar")
      )
      if (sidecar.exitCode !== 0) throw new Error(`sidecar install failed:\n${sidecar.tail}`)
    }
    return dir
  } catch (error) {
    if (!options.keep) removeWorktree(dir)
    throw error
  }
}

function removeWorktree(dir) {
  try {
    git(["worktree", "remove", "--force", dir])
  } catch (error) {
    console.warn(`[coding-replay] could not remove ${dir}: ${error.message}`)
  }
}

function changedPaths(dir) {
  return parsePorcelain(git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], dir))
}

/** Overlay the reference commit's tests, then run every verify command. */
function verify(task, dir) {
  for (const file of task.hiddenTests) {
    const content = git(["show", `${task.commit}:${file}`])
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  if (task.area === "rust") {
    const file = task.scope[0]
    fs.appendFileSync(
      path.join(dir, file),
      rustReferenceTests(git(["show", task.commit + ":" + file]))
    )
  }
  const commands = task.verify.map((command) =>
    shell(
      command,
      dir,
      task.area === "rust" ? rustVerificationPlan(command, dir) : null,
      task.referenceTest
    )
  )
  const referencePassed =
    task.area !== "rust" || commands.some(({ ranReferenceTest }) => ranReferenceTest)
  return {
    passed: referencePassed && commands.every((command) => command.exitCode === 0),
    commands,
  }
}

function runProcess(command, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: process.env })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    const timer = setTimeout(() => child.kill("SIGTERM"), TASK_TIMEOUT_MS)
    child.on("error", () => {
      clearTimeout(timer)
      resolve({ code: -1, stdout: "", stderr: "Could not start agent CLI" })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

async function runCliLane(task, options, dir) {
  const { command, args, cwd } = cliCommand({
    ...options,
    cliPath: path.join(repoRoot, "cli", "dist", "cognia-agent.mjs"),
    prompt: task.prompt,
    cwd: dir,
  })
  const outcome = await runProcess(command, args, cwd)
  if (options.lane === "cognia") {
    const metrics = parseCogniaResult(outcome.stdout, options, outcome.code)
    return { metrics, interventions: metrics.interventions ?? null, measures: {} }
  }
  const metrics =
    options.engine === "claude-code"
      ? parseClaudeResult(outcome.stdout)
      : parseCodexEvents(outcome.stdout)
  // The CLI lane runs unattended under its own auto-accept mode.
  return {
    metrics: { ...metrics, ok: metrics.ok && outcome.code === 0 },
    interventions: 0,
    measures: {},
  }
}

/**
 * The desktop lane: open the worktree as the project, start a thread, send
 * the prompt, approve whatever the agent asks (each approval is one
 * intervention), and read the performance measures back.
 */
async function runAppLane(task, dir) {
  const { connectTauriSession } = await import("../../tauri/agent-debug-client.mjs")
  const session = await connectTauriSession({ windows: ["main"], canWrite: true })
  let interventions = 0
  try {
    const page = session.page()
    await session.withWriter(async () => {
      // The same event the OS deep-link handler emits: open the folder as a
      // workspace project (`lib/navigation/desktop-deeplink-dispatch.ts`).
      await page.evaluate(
        (url) => {
          const internals = globalThis.__TAURI_INTERNALS__
          return internals.invoke("plugin:event|emit", {
            event: "deep-link://received",
            payload: [url],
          })
        },
        `cognia://workspace?path=${encodeURIComponent(dir)}`
      )
      await page
        .getByRole("button", { name: /^New (chat|conversation)$/ })
        .first()
        .click({ timeout: 30_000 })
      const composer = page.getByLabel("Message", { exact: true })
      await composer.fill(task.prompt, { timeout: 30_000 })
      await page.getByRole("button", { name: "Send", exact: true }).click()
    })
    const deadline = Date.now() + TASK_TIMEOUT_MS
    // A turn is over when the Stop control is gone and nothing waits on an answer.
    for (;;) {
      if (Date.now() > deadline) throw new Error("the desktop turn did not finish in time")
      const approve = page.getByRole("button", { name: /^(Allow|Approve|Allow once)$/ })
      if ((await approve.count()) > 0) {
        await session.withWriter(() => approve.first().click())
        interventions += 1
        continue
      }
      const stop = page.getByRole("button", { name: "Stop", exact: true })
      if ((await stop.count()) === 0) break
      await page.waitForTimeout(2000)
    }
    const entries = await page.evaluate(() =>
      performance
        .getEntriesByType("measure")
        .map((entry) => ({ name: entry.name, duration: entry.duration }))
    )
    const measures = summarizeMeasures(entries)
    const sidecarReadyMs = readSidecarReadyMs()
    if (sidecarReadyMs !== null) {
      measures["boot:sidecar-ready"] = { count: 1, p50Ms: sidecarReadyMs, maxMs: sidecarReadyMs }
    }
    return {
      metrics: { ok: true, costUsd: null, turns: null, inputTokens: null, outputTokens: null },
      interventions,
      measures,
    }
  } finally {
    await session.detach()
  }
}

/** The desktop's native log, from the agent-debug session record. */
function readSidecarReadyMs() {
  try {
    const session = JSON.parse(
      fs.readFileSync(path.join(repoRoot, ".cache", "tauri-agent-debug", "session.json"), "utf8")
    )
    return parseSidecarReadyMs(fs.readFileSync(session.logFile, "utf8"))
  } catch {
    return null
  }
}

/** Reserve before dispatch. A crash must neither publish partial JSON nor silently bill twice. */
export function reserveResult(directory, task, options, started) {
  fs.mkdirSync(directory, { recursive: true })
  const suffix =
    options.lane === "cognia"
      ? `${options.engineMode}-${options.round}-${createHash("sha256").update(options.experiment).digest("hex")}`
      : started
  const file = path.join(directory, `${task.id}-${options.lane}-${options.engine}-${suffix}.json`)
  const pending = file + ".pending"
  try {
    fs.writeFileSync(pending, JSON.stringify({ experiment: options.experiment, started }), {
      flag: "wx",
    })
  } catch (error) {
    if (error.code !== "EEXIST") throw error
    throw new Error(`Replay already started. Inspect the unfinished trial at ${pending}`)
  }
  // Another runner may have published a complete result since we read the history.
  if (fs.existsSync(file)) {
    fs.unlinkSync(pending)
    throw new Error(`Replay already recorded at ${file}`)
  }
  return (result) => {
    fs.writeFileSync(pending, `${JSON.stringify(result, null, 2)}\n`)
    fs.renameSync(pending, file)
    return file
  }
}

async function runTask(task, options) {
  const dir = prepareWorktree(task, options)
  const started = Date.now()
  try {
    const save = reserveResult(resultsDir, task, options, started)
    const lane =
      options.lane === "app" ? await runAppLane(task, dir) : await runCliLane(task, options, dir)
    const durationMs = Date.now() - started
    const scope = reviewScope(changedPaths(dir), task)
    const verification = verify(task, dir)
    verification.testsPassed = verification.passed
    verification.passed &&= lane.metrics.ok && scope.touchedScope
    const result = {
      task: task.id,
      commit: task.commit,
      lane: options.lane,
      engine: options.engine,
      engineMode: options.engineMode,
      provider: options.provider,
      round: options.round,
      experiment: options.experiment,
      model: options.model,
      endpoint: options.endpoint,
      ranAt: new Date(started).toISOString(),
      durationMs,
      interventions: lane.interventions,
      metrics: lane.metrics,
      measures: lane.measures,
      scope,
      verify: verification,
    }
    const file = save(result)
    console.log(`[coding-replay] ${task.id}: ${verification.passed ? "pass" : "fail"} → ${file}`)
    return result
  } finally {
    if (options.keep) console.log(`[coding-replay] kept ${dir}`)
    else removeWorktree(dir)
  }
}

function readResults() {
  if (!fs.existsSync(resultsDir)) return []
  return fs
    .readdirSync(resultsDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => JSON.parse(fs.readFileSync(path.join(resultsDir, file), "utf8")))
}

async function main(argv) {
  const [command, ...rest] = argv
  if (command === "check") {
    const tasks = loadTasks()
    checkReferences(tasks)
    console.log("Verified parent commits, paths and reference tests for " + tasks.length + " tasks")
    return 0
  }
  if (command === "list") {
    for (const task of loadTasks()) console.log(`${task.id}\t${task.area}\t${task.commit}`)
    return 0
  }
  if (command === "report") {
    const runs = readResults().filter((run) => !rest.length || run.experiment === rest[1])
    if (rest.length && (rest[0] !== "--experiment" || rest.length !== 2))
      throw new Error("report accepts --experiment <name>")
    console.log(renderReport(runs))
    if (rest.length || runs.some((run) => run.lane === "cognia")) {
      const { arms, passed } = compareCogniaRuns(runs, loadTasks())
      for (const arm of arms)
        console.log(
          arm.engine,
          arm.engineMode,
          "pass rate",
          (100 * arm.passRate).toFixed(1) + "%",
          "mean input",
          arm.inputTokens,
          "mean USD",
          arm.costUsd
        )
      console.log(
        "G5",
        passed === null
          ? "unverified (missing or unmatched samples or usage)"
          : passed
            ? "pass"
            : "fail"
      )
    }
    return 0
  }
  if (command === "run") {
    const options = parseRunOptions(rest)
    if (
      options.lane === "cognia" &&
      !fs.existsSync(path.join(repoRoot, "cli", "dist", "cognia-agent.mjs"))
    )
      throw new Error("Build the Cognia CLI before replay")
    const tasks = loadTasks()
    const selected = options.tasks.length
      ? options.tasks.map((id) => {
          const task = tasks.find((candidate) => candidate.id === id)
          if (!task) throw new Error(`unknown task ${id}`)
          return task
        })
      : tasks
    checkReferences(selected)
    const previous = options.lane === "cognia" ? replayHistory(readResults(), tasks, options) : null
    let failures = 0
    for (let round = 1; round <= (options.rounds ?? 1); round++) {
      for (const task of selected) {
        const recorded = previous?.(task, round)
        if (recorded) console.log(`[coding-replay] ${task.id}, round ${round}: already recorded`)
        const result = recorded ?? (await runTask(task, { ...options, round }))
        if (!result.verify.passed) failures += 1
        if (result.metrics.reason) throw new Error("Stopping replay: " + result.metrics.reason)
      }
    }
    return failures === 0 ? 0 : 1
  }
  console.error(
    "usage: run.mjs list | check | report | run --lane app|cli|cognia --engine … --model … --endpoint …"
  )
  return 2
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`[coding-replay] ${error.message}`)
      process.exit(1)
    }
  )
}
