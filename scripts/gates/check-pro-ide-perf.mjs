#!/usr/bin/env node
/**
 * The Pro IDE performance gates (compatibility.mdx, "Performance gates").
 *
 * The real-binary E2E (`lib/plugin/ide/real-code-server.e2e.test.ts`) runs once
 * per code-server profile and writes `target/pro-ide-perf/<profile>.json`.
 * This checks every profile's result:
 *
 *   - absolute ceilings on any platform: cold readiness at most 60 s, idle RSS
 *     of the host's process tree at most 2 GiB (about 10x and 3x the macOS
 *     baseline: they catch a broken run, not a regression), empty broker RPC
 *     p95 at most 30 ms, relay overhead p95 over loopback at most 75 ms, no
 *     relay sample with a failed or differing response, and no lifecycle event
 *     lost from a burst within the event bus's declared capacity;
 *   - against the committed baseline for the same platform, profile and
 *     code-server version: cold readiness may regress by at most 20% and 2 s,
 *     idle RSS by at most 20% and 150 MiB.
 *
 * "At most 20% and 2 s" means both: a slow baseline does not buy a larger
 * absolute regression, and a fast one does not fail on noise below 20%.
 *
 * A profile whose result is missing, or that took no samples, fails. A result
 * with no matching baseline cannot be evaluated against one: its regression
 * gates say so and do not fail; the ceilings still apply. Record a baseline
 * with `--write-baseline` from a run on that platform.
 *
 * Usage:
 *   pnpm audit:pro-ide-perf [--results <dir>]
 *   pnpm audit:pro-ide-perf --write-baseline
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
export const DEFAULT_RESULTS = join(REPO_ROOT, "target", "pro-ide-perf")
export const BASELINE_FILE = join(REPO_ROOT, "scripts", "gates", "pro-ide-perf-baseline.json")

/** The profiles the E2E runs; each writes its own result. */
export const PROFILES = ["managed", "native"]

/** Regression budgets: relative to the baseline, and capped in absolute units. */
export const REGRESSION_GATES = [
  { metric: "coldReadinessMs", label: "cold readiness", ratio: 0.2, max: 2000, unit: "ms" },
  { metric: "idleRssMb", label: "idle RSS", ratio: 0.2, max: 150, unit: "MiB" },
]

/** Absolute ceilings, independent of any baseline or platform. */
export const ABSOLUTE_GATES = [
  { metric: "coldReadinessMs", label: "cold readiness", max: 60_000, unit: "ms" },
  { metric: "idleRssMb", label: "idle RSS", max: 2048, unit: "MiB" },
  { metric: "emptyRpcP95Ms", label: "empty broker RPC p95", max: 30, unit: "ms" },
  { metric: "relayOverheadP95Ms", label: "relay overhead p95", max: 75, unit: "ms" },
  { metric: "relayFailedSamples", label: "relay samples failed", max: 0, unit: "samples" },
  { metric: "eventLoss", label: "lifecycle events lost", max: 0, unit: "events" },
]

/** A relay sample may come back faster than loopback; its overhead is kept as measured. */
const SIGNED_METRICS = new Set(["relayOverheadP95Ms"])
const METRICS = [...new Set(ABSOLUTE_GATES.map((gate) => gate.metric))]
const SAMPLE_KINDS = ["emptyRpc", "relayOverhead", "eventBurst"]

/** Every field present and every sample count positive, or why not. */
export function validateResult(result) {
  if (!result || typeof result !== "object") return ["result is not an object"]
  const problems = []
  if (typeof result.platform !== "string" || result.platform.length === 0) {
    problems.push("result has no platform")
  }
  if (!PROFILES.includes(result.profile)) problems.push("result has no known profile")
  if (typeof result.codeServer !== "string" || result.codeServer.length === 0) {
    problems.push("result has no code-server version")
  }
  for (const metric of METRICS) {
    const value = result[metric]
    const signed = SIGNED_METRICS.has(metric)
    if (typeof value !== "number" || !Number.isFinite(value) || (!signed && value < 0)) {
      problems.push(`${metric} is missing or not a ${signed ? "finite" : "non-negative"} number`)
    }
  }
  for (const kind of SAMPLE_KINDS) {
    const count = result.samples?.[kind]
    if (!Number.isInteger(count) || count <= 0) problems.push(`no ${kind} samples`)
  }
  return problems
}

/**
 * Check one profile's run against the ceilings and its baseline.
 *
 * Returns `{ failures, lines }`: `lines` is the report, one per gate.
 */
export function evaluate(result, baselines) {
  const failures = []
  const lines = []
  const baseline = baselines?.[result.platform]?.[result.profile]
  for (const gate of ABSOLUTE_GATES) {
    const value = result[gate.metric]
    const ok = value <= gate.max
    lines.push(`${ok ? "ok  " : "FAIL"} ${gate.label}: ${value} ${gate.unit} (max ${gate.max})`)
    if (!ok) failures.push(`${gate.label} ${value} ${gate.unit} exceeds ${gate.max} ${gate.unit}`)
  }
  const missing = !baseline
    ? `no ${result.platform} ${result.profile} baseline`
    : baseline.codeServer !== result.codeServer
      ? `the ${result.platform} ${result.profile} baseline is for code-server ${baseline.codeServer}`
      : null
  for (const gate of REGRESSION_GATES) {
    const value = result[gate.metric]
    if (missing) {
      lines.push(`n/a  ${gate.label} regression: ${value} ${gate.unit} (not evaluable: ${missing})`)
      continue
    }
    const base = baseline[gate.metric]
    const budget = Math.min(base * gate.ratio, gate.max)
    const regression = value - base
    const ok = regression <= budget
    lines.push(
      `${ok ? "ok  " : "FAIL"} ${gate.label} regression: ${value} ${gate.unit} vs baseline ${base} (budget +${Math.round(budget)})`
    )
    if (!ok) {
      failures.push(
        `${gate.label} regressed by ${Math.round(regression)} ${gate.unit} (budget ${Math.round(budget)} ${gate.unit}: ${gate.ratio * 100}% of ${base}, at most ${gate.max})`
      )
    }
  }
  return { failures, lines }
}

/** The baseline file with `result` recorded for its platform and profile. */
export function withBaseline(baselines, result) {
  return {
    ...baselines,
    [result.platform]: {
      ...baselines?.[result.platform],
      [result.profile]: {
        codeServer: result.codeServer,
        ...Object.fromEntries(REGRESSION_GATES.map((gate) => [gate.metric, result[gate.metric]])),
      },
    },
  }
}

function argument(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

export function main(args = process.argv.slice(2), log = console.log) {
  const dir = argument(args, "--results") ?? DEFAULT_RESULTS
  const results = []
  let failed = false
  for (const profile of PROFILES) {
    const file = join(dir, `${profile}.json`)
    if (!existsSync(file)) {
      log(
        `pro-ide perf: ${file} not found: the ${profile} profile took no samples. Run the real-binary E2E first (pnpm test:pro-ide:e2e).`
      )
      failed = true
      continue
    }
    const result = JSON.parse(readFileSync(file, "utf8"))
    const problems = validateResult(result)
    if (result.profile !== undefined && result.profile !== profile) {
      problems.push(`${file} holds the ${result.profile} profile`)
    }
    if (problems.length > 0) {
      log(`pro-ide perf: ${file} is not a perf result:\n  ${problems.join("\n  ")}`)
      failed = true
      continue
    }
    results.push(result)
  }
  if (failed) return 1
  const baselines = existsSync(BASELINE_FILE) ? JSON.parse(readFileSync(BASELINE_FILE, "utf8")) : {}
  if (args.includes("--write-baseline")) {
    const recorded = results.reduce(withBaseline, baselines)
    writeFileSync(BASELINE_FILE, `${JSON.stringify(recorded, null, 2)}\n`)
    log(`pro-ide perf: recorded the ${results[0].platform} baselines in ${BASELINE_FILE}`)
    return 0
  }
  const failures = []
  for (const result of results) {
    const evaluated = evaluate(result, baselines)
    log(
      `pro-ide perf (${result.platform}, ${result.profile}, code-server ${result.codeServer}; ${SAMPLE_KINDS.map((kind) => `${result.samples[kind]} ${kind}`).join(", ")}):`
    )
    for (const line of evaluated.lines) log(`  ${line}`)
    failures.push(...evaluated.failures.map((failure) => `${result.profile}: ${failure}`))
  }
  if (failures.length > 0) {
    log(`\n${failures.length} gate(s) failed:\n  ${failures.join("\n  ")}`)
    return 1
  }
  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main()
}
