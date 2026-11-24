/**
 * Calibrates a provider latency profile from real turns (ADR-0259 §10):
 *
 *   OPENAI_API_KEY=… node scripts/load/calibrate-provider.ts \
 *     [--base-url http://127.0.0.1:8787/v1] [--model ark-deepseek-v4.1-flash] \
 *     [--name <profile>] [--turns 50] [--concurrency 1] [--max-tokens 4096] \
 *     [--api-key-env OPENAI_API_KEY] [--out <file>]
 *
 * It streams `--turns` successful turns (at least 50) against an
 * OpenAI-compatible endpoint, writes the profile to
 * `protocol/load/provider-profiles/<name>.json` on the shared bucket bounds,
 * and prints a summary. The key is read from the environment and never
 * written; the profile records the endpoint without credentials or query.
 */
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { CalibrationError, calibrate, quantile, seriesOf } from "./lib/calibrate.ts"
import { calibratedProfile, formatProfile, profileNameFor } from "./lib/profile.ts"
import { PROTOCOL_LOAD_DIR, parseProviderProfile } from "./lib/scenario.ts"

/** Fewer turns describe one afternoon's noise, not a provider. */
export const MIN_TURNS = 50

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function readBounds(): number[] {
  const table = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "protocol/perf-histogram-buckets.json"), "utf8")
  ) as { unit: string; upperBounds: number[] }
  if (table.unit !== "us") throw new Error(`bucket table unit is ${table.unit}, expected us`)
  return table.upperBounds
}

function positiveInteger(value: string, flag: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer, got "${value}"`)
  }
  return parsed
}

const ms = (us: number) => `${(us / 1000).toFixed(1)} ms`

async function main() {
  const { values } = parseArgs({
    options: {
      "base-url": { type: "string", default: "http://127.0.0.1:8787/v1" },
      model: { type: "string", default: "ark-deepseek-v4.1-flash" },
      name: { type: "string" },
      turns: { type: "string", default: String(MIN_TURNS) },
      concurrency: { type: "string", default: "1" },
      // Generous: a reasoning model can spend 2,000+ tokens before its first
      // text, and a budget it exhausts gives no sample (lib/calibrate.ts).
      "max-tokens": { type: "string", default: "4096" },
      "max-failures": { type: "string" },
      "api-key-env": { type: "string", default: "OPENAI_API_KEY" },
      out: { type: "string" },
    },
    strict: true,
  })
  const turns = positiveInteger(values.turns, "--turns")
  if (turns < MIN_TURNS) throw new Error(`--turns must be at least ${MIN_TURNS}, got ${turns}`)
  const concurrency = positiveInteger(values.concurrency, "--concurrency")
  const maxTokens = positiveInteger(values["max-tokens"], "--max-tokens")
  const maxFailures = values["max-failures"]
    ? Number(values["max-failures"])
    : Math.max(5, Math.ceil(turns / 5))
  const model = values.model
  const name = values.name ?? profileNameFor(model)
  const out = values.out ?? path.join(PROTOCOL_LOAD_DIR, "provider-profiles", `${name}.json`)
  const apiKey = process.env[values["api-key-env"]] || undefined
  const bounds = readBounds()

  console.log(
    `calibrating ${model} at ${values["base-url"]}: ${turns} turns, ${concurrency} at a time`
  )
  const startedAt = new Date()
  let calibration: Awaited<ReturnType<typeof calibrate>>
  try {
    calibration = await calibrate({
      baseUrl: values["base-url"],
      model,
      apiKey,
      turns,
      concurrency,
      maxTokens,
      maxFailures,
      onTurn: (result, index) => {
        const line = result.ok
          ? `${ms(result.sample.firstTextUs)} to first text, ${result.sample.textDeltas} text deltas`
          : `failed: ${result.reason}`
        console.log(`  turn ${index + 1}: ${line}`)
      },
    })
  } catch (error) {
    if (error instanceof CalibrationError) {
      console.error(error.message)
      for (const failure of error.failures) console.error(`  ${failure}`)
      process.exit(1)
    }
    throw error
  }
  const series = seriesOf(calibration.samples)
  const profile = parseProviderProfile(
    calibratedProfile(
      {
        name,
        endpoint: values["base-url"],
        model,
        measuredAt: startedAt.toISOString(),
        ...series,
      },
      bounds
    ),
    out
  )
  writeFileSync(out, formatProfile(profile))

  const reasoning = calibration.samples.reduce((sum, sample) => sum + sample.reasoningDeltas, 0)
  const tokens = calibration.samples.flatMap((sample) =>
    sample.completionTokens === undefined ? [] : [sample.completionTokens]
  )
  console.log(`wrote ${path.relative(REPO_ROOT, out)}`)
  console.log(
    `  first text: p50 ${ms(quantile(series.firstTokenUs, 0.5))}, p95 ${ms(quantile(series.firstTokenUs, 0.95))}`
  )
  if (series.interTokenUs.length > 0) {
    console.log(
      `  between text deltas: p50 ${ms(quantile(series.interTokenUs, 0.5))}, p95 ${ms(quantile(series.interTokenUs, 0.95))}`
    )
  }
  console.log(
    `  text deltas per answer: p50 ${quantile(series.outputTokens, 0.5)}, p95 ${quantile(series.outputTokens, 0.95)}`
  )
  if (tokens.length > 0) {
    console.log(`  provider completion tokens: p50 ${quantile(tokens, 0.5)}`)
  }
  console.log(`  reasoning deltas: ${reasoning} across ${calibration.samples.length} turns`)
  console.log(`  failed turns: ${calibration.failures.length}`)
  for (const failure of calibration.failures) console.log(`    ${failure}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
