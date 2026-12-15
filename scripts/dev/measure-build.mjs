#!/usr/bin/env node
// Run the command unchanged. Report numeric samples only: never save its
// arguments, environment, output, process names or trace tags.
import { execFile, spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { ownedProcessIds } from "../smoke/tui/live-evidence.mjs"
import { parseTraceText } from "./analyze-next-trace.mjs"

const runPs = promisify(execFile)

export function sampleTree(snapshot, rootPid, elapsedMs, processes) {
  const owned = new Set(ownedProcessIds(snapshot, rootPid))
  let rssBytes = 0
  let cpuPercent = 0
  let processCount = 0
  for (const line of snapshot.split("\n")) {
    const [pid, , kib, cpu] = line.trim().split(/\s+/).map(Number)
    if (!owned.has(pid) || !Number.isFinite(kib) || !Number.isFinite(cpu)) continue
    const bytes = kib * 1024
    const entry = processes.get(pid) ?? { firstSeenMs: elapsedMs, peakRssBytes: 0 }
    entry.lastSeenMs = elapsedMs
    entry.peakRssBytes = Math.max(entry.peakRssBytes, bytes)
    processes.set(pid, entry)
    rssBytes += bytes
    cpuPercent += cpu
    processCount++
  }
  if (!processCount) return null
  return { elapsedMs, rssBytes, cpuPercent: Math.round(cpuPercent * 10) / 10, processCount }
}

const PHASES = new Set([
  "next-build",
  "start-dev-server",
  "clean",
  "discover-routes",
  "webpack-compilation",
  "turbopack-build",
  "static-check",
  "static-generation",
  "output-export-full-static-export",
])

// Next emits a JSON array per line. Read only requested traces and keep
// durations for phases that started in this run, including overlapping spans.
async function readPhases(file, started, durationMs) {
  if (!file || !fs.existsSync(file)) return []
  const phases = []
  const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of lines) {
    for (const event of parseTraceText(line)) {
      if (!PHASES.has(event?.name) || !Number.isFinite(event.duration)) continue
      const elapsedMs = event.startTime - started
      if (elapsedMs >= 0 && elapsedMs <= durationMs)
        phases.push({ name: event.name, elapsedMs, durationMs: event.duration / 1000 })
    }
  }
  return phases.sort((a, b) => a.elapsedMs - b.elapsedMs)
}

function parseOptions(argv) {
  const args = [...argv]
  if (args[0] === "--") args.shift()
  const options = { intervalMs: 250 }
  while (args[0]?.startsWith("--")) {
    const flag = args.shift()
    if (flag === "--") break
    if (flag === "--interval-ms") options.intervalMs = Number(args.shift())
    else if (flag === "--output") options.output = args.shift()
    else if (flag === "--next-trace") options.nextTrace = args.shift()
    else throw new Error("Unknown measurement option")
  }
  if (
    !Number.isInteger(options.intervalMs) ||
    options.intervalMs < 50 ||
    options.intervalMs > 60_000
  )
    throw new Error("--interval-ms must be an integer between 50 and 60000")
  if (!args.length)
    throw new Error(
      "Usage: pnpm build:measure -- [--interval-ms 250] [--output file] [--next-trace file] -- command [args...]"
    )
  return { ...options, command: args.shift(), args }
}

async function main() {
  const { command, args, intervalMs, output, nextTrace } = parseOptions(process.argv.slice(2))
  const started = Date.now()
  const file = output ?? path.join(".cache", "build-measurements", `${started}-${process.pid}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const samples = []
  const processes = new Map()
  let missedSamples = 0
  let samplerError = process.platform === "win32" ? "UNSUPPORTED_PLATFORM" : null
  let peakRssBytes = null
  let peakCpuPercent = null
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const child = spawn(command, args, { stdio: "inherit", detached: process.platform !== "win32" })
  const done = new Promise((resolve) => {
    child.once("error", (error) =>
      resolve({
        exitCode: error.code === "ENOENT" ? 127 : 126,
        signal: null,
        spawnError: error.code,
      })
    )
    child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }))
  })
  // The POSIX child owns a new process group. Forward interruptions to
  // all its workers, then persist evidence before mirroring the exit signal.
  const forward = (signal) => {
    if (!child.pid) return
    if (process.platform === "win32") child.kill(signal)
    else process.kill(-child.pid, signal)
  }
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"]
  for (const signal of signals) process.on(signal, forward)
  async function sample(atMs) {
    let ps
    try {
      ps = await runPs("ps", ["-axo", "pid=,ppid=,rss=,pcpu="], {
        env: { PATH: process.env.PATH, LC_ALL: "C" },
        timeout: 2000,
      })
    } catch (error) {
      samplerError = error.code ?? "PS_FAILED"
      return
    }
    const point = sampleTree(ps.stdout, child.pid, atMs, processes)
    if (!point) {
      missedSamples++
      return
    }
    samples.push(point)
    peakRssBytes = Math.max(peakRssBytes ?? 0, point.rssBytes)
    peakCpuPercent = Math.max(peakCpuPercent ?? 0, point.cpuPercent)
  }
  // Avoid overlapping process-table scans and measuring sampler shutdown
  // as part of the command's duration.
  let active
  function tick() {
    if (!child.pid || samplerError) return
    if (active) missedSamples++
    else
      active = sample(elapsed()).finally(() => {
        active = null
      })
  }
  const timer = setInterval(tick, intervalMs)
  tick()
  const status = await done
  const durationMs = elapsed()
  clearInterval(timer)
  for (const signal of signals) process.off(signal, forward)
  await active
  const phases = await readPhases(nextTrace, started, durationMs)
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      startedAt: new Date(started).toISOString(),
      platform: process.platform,
      arch: process.arch,
      durationMs,
      ...status,
      intervalMs,
      samplerError,
      missedSamples,
      peakRssBytes,
      peakCpuPercent,
      samples,
      processes: [...processes.values()],
      phases,
    }) + "\n"
  )
  console.error(
    `[build:measure] ${file} (${durationMs} ms, ${samples.length} samples${samplerError ? ", " + samplerError : ""})`
  )
  if (status.signal) process.kill(process.pid, status.signal)
  else process.exitCode = status.exitCode
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
