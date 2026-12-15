// The general Playwright summary deliberately discards attachment bodies.
// Keep only benchmark JSON, never screenshots, logs or fixture diagnostics.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"

export function collectJourneys(report, project, commit) {
  const required = ["chat-render-perf", "chat-render-perf-stream", "remote-stream-perf"]
  if (project === "chromium") {
    required.push("share-import-navigation", "public-share-body", "public-share-visits")
  }
  const measurements = {}
  let build
  function visit(suite) {
    for (const child of suite.suites ?? []) visit(child)
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        const result = test.results.at(-1)
        if (result?.status !== "passed") continue
        for (const { name, body } of result.attachments) {
          if (!required.includes(name)) continue
          const value = JSON.parse(Buffer.from(body, "base64").toString("utf8"))
          const visits = name === "public-share-visits"
          if (visits && (!Array.isArray(value) || value.length !== 4)) {
            throw new Error("Expected one cold and three warm visits")
          }
          for (const sample of visits ? value : [value]) {
            if (visits && sample.scenario !== "encrypted-share-v1") {
              throw new Error("Expected encrypted share visits")
            }
            const identity = JSON.parse(sample.boot?.build ?? sample.build ?? "null")
            build ??= identity
            if (
              !identity ||
              identity.commit !== commit ||
              identity.variant !== "web" ||
              !identity.e2e ||
              identity.sameOriginHost ||
              !isDeepStrictEqual(identity, build)
            ) {
              throw new Error(`Unexpected build for ${name}`)
            }
          }
          measurements[name] = value
        }
      }
    }
  }
  visit(report)
  for (const name of required) {
    if (!measurements[name]) throw new Error(`missing measurement for ${name}`)
  }
  return { project, build, measurements }
}

function journeyMetrics({ measurements }) {
  const chat = measurements["chat-render-perf"]
  const boot = measurements["chat-render-perf-stream"].boot
  const metrics = {
    "chat.openMs": chat.openMs,
    "chat.heapBytes": chat.jsHeapUsedBytes,
    "chat.editableMs": boot.editableMs,
    "chat.composerReadyMs": boot.composerReadyMs,
    "share.importMs": measurements["share-import-navigation"]?.durationMs,
  }
  const visits = measurements["public-share-visits"]
  if (visits) {
    for (const key of [
      "visibleMs",
      "worstTaskMs",
      "resourceCount",
      "heapBytes",
      "jsCount",
      "jsTransfer",
      "flightBytes",
    ]) {
      const [cold, ...warm] = visits.map((sample) => sample[key])
      metrics[`share.cold.${key}`] = cold
      if (warm.every(Number.isFinite))
        metrics[`share.warmMedian.${key}`] = warm.sort((a, b) => a - b)[1]
    }
  }
  return metrics
}

export function compareJourneys(current, base) {
  const compatible =
    base?.project === current.project &&
    base.build.variant === current.build.variant &&
    base.build.e2e === current.build.e2e &&
    base.build.sameOriginHost === current.build.sameOriginHost &&
    isDeepStrictEqual(
      base.measurements["chat-render-perf"].dataset,
      current.measurements["chat-render-perf"].dataset
    ) &&
    base.measurements["public-share-visits"]?.every((s) => s.scenario === "encrypted-share-v1") !==
      false
  const previous = compatible ? journeyMetrics(base) : {}
  const metrics = {}
  for (const [key, value] of Object.entries(journeyMetrics(current))) {
    if (Number.isFinite(value)) {
      metrics[key] = { value, delta: Number.isFinite(previous[key]) ? value - previous[key] : null }
    }
  }
  return {
    project: current.project,
    commit: current.build.commit,
    baseCommit: compatible ? base.build.commit : null,
    metrics,
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href &&
  process.argv[2] === "--compare"
) {
  for (const project of ["chromium", "mobile-pixel-7"]) {
    const read = (dir) => {
      const path = join(dir, `frontend-perf-${project}`, "measurements.json")
      return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null
    }
    const current = read(process.argv[3])
    if (!current) {
      console.log(`### ${project} — no completed measurement\n`)
      continue
    }
    if (current.project !== project || current.build.commit !== process.argv[5])
      throw new Error("Unexpected journey artifact")
    const result = compareJourneys(current, read(process.argv[4]))
    console.log(
      `### ${project} · ${result.commit} · baseline ${result.baseCommit ?? "unavailable"}\n`
    )
    console.log("| Metric | Current | Delta |\n| --- | ---: | ---: |")
    for (const [key, { value, delta }] of Object.entries(result.metrics)) {
      console.log(`| ${key} | ${value.toFixed(1)} | ${delta?.toFixed(1) ?? "—"} |`)
    }
    console.log()
  }
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, project, commit] = process.argv
  console.log(
    JSON.stringify(
      collectJourneys(JSON.parse(readFileSync(file, "utf8")), project, commit),
      null,
      2
    )
  )
}
