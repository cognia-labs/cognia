import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { fileURLToPath, pathToFileURL } from "node:url"

import { cliEsbuildOptions, loadEsbuild } from "../build/esbuild-shared.mjs"
import { startPace } from "./squad-tokens-pace.mjs"

const PACE_PORT = 8791
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
export const HELP = `Compare the tokens a single agent and a Squad use for the same work.

node scripts/eval/squad-tokens.mjs --run-dir PATH [options]
  --run-dir PATH      Evidence directory. An existing one is continued
  --per-kind N        Tasks of each of the four kinds (default 10, max 10)
  --groups LIST       single,squad,autonomous,brief (default all)
  --workers N         Runs at a time, each in its own process (default 4, max 6)
  --model ID          Model for every agent (required, or COGNIA_SQUAD_TOKENS_MODEL)
  --base-url URL      OpenAI-compatible endpoint (default http://127.0.0.1:8787/v1)
  --calls-per-minute N
                      Keep all model calls together below the provider's limit.
                      They wait at a relay on port ${PACE_PORT} of this machine
  --timeout-ms N      Deadline of one run (default 900000)
  --commands          Let the agents run shell commands without asking. Start the
                      benchmark inside a sandbox or a container then
  --report            Print the summary of the directory and make no model call

The key comes from COGNIA_SQUAD_TOKENS_API_KEY and is never written to a file.
`

function integer(value, label, fallback, min, max) {
  const number = value === undefined ? fallback : Number(value)
  if (!Number.isInteger(number) || number < min || number > max)
    throw new Error(`${label} must be an integer from ${min} to ${max}`)
  return number
}

export function parseOptions(args, env = process.env) {
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    strict: true,
    options: {
      "run-dir": { type: "string" },
      "per-kind": { type: "string" },
      groups: { type: "string" },
      workers: { type: "string" },
      model: { type: "string" },
      "base-url": { type: "string" },
      "calls-per-minute": { type: "string" },
      "timeout-ms": { type: "string" },
      commands: { type: "boolean" },
      report: { type: "boolean" },
      help: { type: "boolean" },
    },
  })
  if (values.help) return { help: true }
  if (!values["run-dir"]) throw new Error("--run-dir is required")
  const groups = values.groups?.split(",") ?? ["single", "squad", "autonomous", "brief"]
  if (groups.some((group) => !["single", "squad", "autonomous", "brief"].includes(group)))
    throw new Error("--groups names an unknown group")
  const model = values.model ?? env.COGNIA_SQUAD_TOKENS_MODEL
  if (!values.report && !model) throw new Error("--model is required")
  return {
    help: false,
    report: values.report ?? false,
    commands: values.commands ?? false,
    runDir: path.resolve(root, values["run-dir"]),
    groups,
    perKind: integer(values["per-kind"], "--per-kind", 10, 1, 10),
    workers: integer(values.workers, "--workers", 4, 1, 6),
    timeoutMs: integer(values["timeout-ms"], "--timeout-ms", 900_000, 10_000, 3_600_000),
    callsPerMinute: integer(values["calls-per-minute"], "--calls-per-minute", 0, 0, 10_000),
    model: model ?? "",
    baseURL: values["base-url"] ?? "http://127.0.0.1:8787/v1",
  }
}

async function bundle(runDir) {
  const esbuild = await loadEsbuild()
  try {
    await esbuild.build(
      cliEsbuildOptions({
        root,
        entry: path.join(root, "scripts/eval/squad-tokens-runner.ts"),
        outdir: path.join(runDir, "runtime"),
        entryNames: "squad-tokens",
      })
    )
  } finally {
    esbuild.stop()
  }
}

export async function main(args = process.argv.slice(2)) {
  const options = parseOptions(args)
  if (options.help) return void process.stdout.write(HELP)
  const manifest = path.join(options.runDir, "manifest.json")
  if (options.report) {
    const { summarise } = await import("./squad-tokens-report.mjs")
    return void process.stdout.write(summarise(options.runDir))
  }
  if (!process.env.COGNIA_SQUAD_TOKENS_API_KEY)
    throw new Error("Set COGNIA_SQUAD_TOKENS_API_KEY to the key of the endpoint")
  fs.mkdirSync(options.runDir, { recursive: true })
  if (!fs.existsSync(manifest)) {
    await bundle(options.runDir)
    const { groups, perKind, model, timeoutMs, commands, callsPerMinute } = options
    fs.writeFileSync(
      manifest,
      `${JSON.stringify({ groups, perKind, model, timeoutMs, commands, callsPerMinute, startedAt: new Date().toISOString(), node: process.version }, null, 2)}\n`
    )
  }
  const pace = options.callsPerMinute
    ? await startPace({
        baseURL: options.baseURL,
        perMinute: options.callsPerMinute,
        port: PACE_PORT,
      })
    : undefined
  if (pace) options.baseURL = pace.baseURL
  const codes = await Promise.all(
    Array.from(
      { length: options.workers },
      (_, worker) =>
        new Promise((resolve) => {
          const child = spawn(
            process.execPath,
            [fileURLToPath(import.meta.url), "--worker", JSON.stringify({ ...options, worker })],
            {
              stdio: ["ignore", "inherit", "inherit"],
              env: {
                ...process.env,
                COGNIA_SIDECAR_SCRIPT: path.join(root, "sidecar/claude-host.mjs"),
              },
            }
          )
          child.on("exit", (code) => resolve(code ?? 1))
        })
    )
  )
  if (pace) {
    const { calls, turnedAway, waitedMs } = pace.stats
    const seconds = (waitedMs / 1000 / Math.max(1, calls)).toFixed(1)
    console.log(`${calls} calls waited ${seconds} s each for the limit; ${turnedAway} sent again`)
    await pace.close()
  }
  if (codes.some((code) => code !== 0)) process.exitCode = 1
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const work = process.argv[2] === "--worker" ? JSON.parse(process.argv[3]) : undefined
  // Taken out of the environment before the engine and its tools inherit it.
  const key = process.env.COGNIA_SQUAD_TOKENS_API_KEY
  if (work) delete process.env.COGNIA_SQUAD_TOKENS_API_KEY
  const start = work
    ? import(pathToFileURL(path.join(work.runDir, "runtime/squad-tokens.mjs")).href)
        .then(({ runWorker }) => runWorker(work, key))
        .then(() => process.exit(0))
    : main()
  start.catch((error) => {
    console.error(work ? error : error.message)
    process.exit(1)
  })
}
