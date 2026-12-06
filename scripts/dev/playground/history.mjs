/**
 * Cross-run stability and flake history for Journey Playground (P3).
 *
 * Strictly compares runs within the same `(journeyId, targetId, source,
 * project, mode)` tuple so local `dev` runs never mix with `ci-static` runs
 * and `chromium` durations never mix with `mobile-pixel-7`.
 *
 * History is stored independently under `<cacheDir>/history/series.json` so it
 * can be pruned or deleted without affecting current execution snapshots.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { SCHEMA_VERSION, parseBoundedJson } from "./schema.mjs"

export const DEFAULT_MAX_HISTORY_POINTS = 20

function seriesKey(entry) {
  return [
    entry.journeyId,
    entry.targetId,
    entry.source,
    entry.project || "default",
    entry.mode,
  ].join("::")
}

function pct(numerator, denominator) {
  if (!denominator) return null
  return Number(((numerator / denominator) * 100).toFixed(1))
}

function computeP95(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.max(0, Math.ceil(sorted.length * 0.95) - 1)
  return sorted[idx]
}

function computeStreak(points) {
  if (points.length === 0) return { status: "unknown", count: 0 }
  const latest = points[points.length - 1].outcome
  let count = 0
  for (let i = points.length - 1; i >= 0; i -= 1) {
    if (points[i].outcome === latest) count += 1
    else break
  }
  return { status: latest, count }
}

/**
 * Compute comparable cross-run stability series from executions + caseResults,
 * optionally merging prior bounded history points. Pure.
 */
export function buildStabilityHistory({
  executions,
  caseResults,
  priorSeries = [],
  maxPoints = DEFAULT_MAX_HISTORY_POINTS,
}) {
  const execByKey = new Map(executions.map((e) => [e.executionKey, e]))
  const grouped = new Map()

  const ensureGroup = (meta) => {
    const key = seriesKey(meta)
    let group = grouped.get(key)
    if (!group) {
      group = {
        seriesKey: key,
        journeyId: meta.journeyId,
        targetId: meta.targetId,
        source: meta.source,
        project: meta.project || "",
        mode: meta.mode,
        pointsByExec: new Map(),
      }
      grouped.set(key, group)
    }
    return group
  }

  for (const prev of priorSeries) {
    if (!prev?.journeyId || !prev?.targetId || !prev?.source || !prev?.mode) continue
    const group = ensureGroup(prev)
    for (const point of prev.points ?? []) {
      if (point?.executionKey) group.pointsByExec.set(point.executionKey, point)
    }
  }

  for (const cr of caseResults) {
    if (cr.selectionStatus !== "ran") continue
    const ex = execByKey.get(cr.executionKey)
    if (!ex || !ex.revisionVerified) continue
    const attempts = cr.attempts ?? []
    const durationMs = attempts.reduce((sum, a) => sum + Number(a.durationMs ?? 0), 0)
    const firstAttemptStatus = attempts[0]?.status ?? "unknown"
    const group = ensureGroup({
      journeyId: cr.journeyId,
      targetId: cr.targetId,
      source: cr.source,
      project: cr.project,
      mode: ex.mode,
    })
    group.pointsByExec.set(ex.executionKey, {
      executionKey: ex.executionKey,
      testedSha: ex.testedSha || "",
      prNumber: ex.prNumber ?? null,
      outcome: cr.outcome,
      firstAttemptStatus,
      durationMs,
      createdAt: ex.createdAt,
    })
  }

  const out = []
  for (const group of grouped.values()) {
    const ordered = [...group.pointsByExec.values()]
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(-maxPoints)

    const totalRuns = ordered.length
    const passedRuns = ordered.filter((p) => p.outcome === "passed").length
    const flakyRuns = ordered.filter((p) => p.outcome === "flaky").length
    const failedRuns = ordered.filter(
      (p) => p.outcome === "failed" || p.outcome === "interrupted"
    ).length
    const firstPassRuns = ordered.filter((p) => p.firstAttemptStatus === "passed").length

    out.push({
      seriesKey: group.seriesKey,
      journeyId: group.journeyId,
      targetId: group.targetId,
      source: group.source,
      project: group.project,
      mode: group.mode,
      totalRuns,
      passedRuns,
      flakyRuns,
      failedRuns,
      passRate: pct(passedRuns + flakyRuns, totalRuns),
      firstPassRate: pct(firstPassRuns, totalRuns),
      flakyRate: pct(flakyRuns, totalRuns),
      p95DurationMs: computeP95(ordered.map((p) => p.durationMs)),
      recentStreak: computeStreak(ordered),
      points: ordered,
    })
  }

  return out.sort((a, b) => a.seriesKey.localeCompare(b.seriesKey, "en"))
}

export function loadPersistedHistory(cacheDir) {
  const file = path.join(cacheDir, "history", "series.json")
  if (!existsSync(file)) return []
  try {
    const parsed = parseBoundedJson(readFileSync(file, "utf8"))
    if (parsed?.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.series)) return []
    return parsed.series
  } catch {
    return []
  }
}

export function savePersistedHistory(cacheDir, series) {
  const dir = path.join(cacheDir, "history")
  mkdirSync(dir, { recursive: true })
  const target = path.join(dir, "series.json")
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(
    tmp,
    JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        updatedAt: new Date().toISOString(),
        series,
      },
      null,
      2
    ),
    "utf8"
  )
  renameSync(tmp, target)
  return target
}
