/**
 * Pure, browser-safe view model for the Journey Playground.
 *
 * Served to the workbench as an ES module (`/model.mjs`) and imported by the
 * CLI (`github.mjs` → `pnpm playground trace`) and the CI step summary
 * (`scripts/ci/report/playground-aggregate.mjs`), so the default attempt, the
 * status colours and the commands a reader is told to run never drift between
 * the three. No Node or DOM imports.
 */

/** Status tone per value domain. Anything not listed renders neutral. */
const TONES = {
  outcome: {
    passed: "ok",
    "expected-failure": "ok",
    flaky: "warn",
    failed: "err",
    interrupted: "err",
  },
  attempt: { passed: "ok", failed: "err", timedOut: "err", interrupted: "err" },
  conclusion: {
    success: "ok",
    failure: "err",
    cancelled: "warn",
    partial: "warn",
    "in-progress": "info",
  },
  trigger: { triggered: "ok", "in-progress": "info", missing: "warn" },
  completeness: { complete: "ok", partial: "warn" },
  selection: { ran: "ok", "shard-missing": "warn", unmapped: "warn" },
  availability: {
    "cached-local": "ok",
    downloadable: "info",
    expired: "warn",
    missing: "warn",
    unauthorized: "err",
  },
  relation: { direct: "ok", related: "info", unmapped: "warn" },
}

export function toneOf(domain, value) {
  return TONES[domain]?.[value] ?? "neutral"
}

/** Why a mapped target has no attempts in an execution, in reader terms. */
const SELECTION_HINTS = {
  "path-filtered": "The workflow's path filter skipped this run.",
  "incremental-unselected": "The incremental Jest plan did not select this file.",
  "tag-unselected": "The run's tag or project selection did not include this test.",
  "shard-missing": "The shard that would have run this test is missing from the run.",
  unmapped: "No test in the report matches this target.",
  unknown: "The run has not reported this target yet.",
}

export function selectionHint(selectionStatus) {
  return SELECTION_HINTS[selectionStatus] ?? ""
}

const OUTCOME_SEVERITY = {
  failed: 4,
  interrupted: 4,
  flaky: 3,
  passed: 1,
  "expected-failure": 1,
}

function severity(outcome) {
  return OUTCOME_SEVERITY[outcome] ?? 0
}

function isFailing(outcome) {
  return severity(outcome) >= 4
}

/** Roll-up statuses shared by journeys and checkpoints. */
const STATUS = {
  failed: { tone: "err", label: "Failing" },
  flaky: { tone: "warn", label: "Flaky" },
  passed: { tone: "ok", label: "Passing" },
  none: { tone: "neutral", label: "No evidence yet" },
  pending: { tone: "neutral", label: "Not run yet" },
  gap: { tone: "warn", label: "No mapped evidence" },
}

function statusOf(key) {
  return { key, ...STATUS[key] }
}

function statusFromSeverity(value) {
  return value >= 4 ? "failed" : value === 3 ? "flaky" : value >= 1 ? "passed" : "none"
}

/** Sidebar and overview filter choices, in display order. */
export const STATUS_FILTERS = [
  { key: "all", label: "All" },
  { key: "failed", label: "Failing", tone: "err" },
  { key: "flaky", label: "Flaky", tone: "warn" },
  { key: "passed", label: "Passing", tone: "ok" },
  { key: "none", label: "No evidence", tone: "neutral" },
]

/** The three evidence lanes a checkpoint can be proven on. */
export const LANES = [
  { key: "storybook", label: "Storybook", short: "S", kinds: ["storybook"], source: "storybook" },
  { key: "e2e", label: "Product E2E", short: "E", kinds: ["playwright"], source: "product-e2e" },
  { key: "jest", label: "Jest & visual", short: "J", kinds: ["jest", "visual"], source: "jest" },
]

export function caseKey(caseResult) {
  return `${caseResult.targetId}::${caseResult.project || "default"}`
}

/** The requested retry, else the first failing attempt, else attempt #0. */
export function selectDefaultAttempt(caseResult, requestedRetry = null) {
  const attempts = caseResult.attempts ?? []
  if (attempts.length === 0) return null
  if (requestedRetry !== null && requestedRetry !== undefined) {
    return attempts.find((a) => a.retryIndex === Number(requestedRetry)) ?? null
  }
  return attempts.find((a) => a.status === "failed" || a.status === "timedOut") ?? attempts[0]
}

/** The most severe case first; ties keep report order. */
export function selectDefaultCase(caseResults) {
  let best = null
  for (const cr of caseResults) {
    if (!best || severity(cr.outcome) > severity(best.outcome)) best = cr
  }
  return best
}

/** Case-result source for a checkpoint evidence kind. */
const SOURCE_OF_KIND = {
  playwright: "product-e2e",
  storybook: "storybook",
  visual: "storybook",
  jest: "jest",
}

function evidenceKey(source, targetId) {
  return `${source}:${targetId}`
}

/**
 * Latest outcome of every target that actually ran, per journey.
 * `index.executions` is newest first, so the lowest rank is the newest run;
 * when one target ran in several projects of the same run, the worst wins.
 *
 * @returns {Map<string, Map<string, {outcome: string, executionKey: string, rank: number}>>}
 */
export function latestOutcomes(index) {
  const rankOf = new Map(index.executions.map((e, i) => [e.executionKey, i]))
  const byJourney = new Map()
  for (const cr of index.caseResults) {
    if (cr.selectionStatus !== "ran") continue
    const rank = rankOf.get(cr.executionKey)
    if (rank === undefined) continue
    let targets = byJourney.get(cr.journeyId)
    if (!targets) {
      targets = new Map()
      byJourney.set(cr.journeyId, targets)
    }
    const key = evidenceKey(cr.source, cr.targetId)
    const prev = targets.get(key)
    if (
      !prev ||
      rank < prev.rank ||
      (rank === prev.rank && severity(cr.outcome) > severity(prev.outcome))
    ) {
      targets.set(key, { outcome: cr.outcome, executionKey: cr.executionKey, rank })
    }
  }
  return byJourney
}

/** Latest outcome of the target a checkpoint evidence reference points at, if it ran. */
export function evidenceOutcome(journeyOutcomes, ref) {
  if (!ref.targetId || !journeyOutcomes) return null
  return journeyOutcomes.get(evidenceKey(SOURCE_OF_KIND[ref.kind], ref.targetId)) ?? null
}

function worstOf(journeyOutcomes) {
  let worst = null
  for (const entry of journeyOutcomes?.values() ?? []) {
    if (
      !worst ||
      severity(entry.outcome) > severity(worst.outcome) ||
      (severity(entry.outcome) === severity(worst.outcome) && entry.rank < worst.rank)
    ) {
      worst = entry
    }
  }
  return worst
}

/** Roll a journey's latest target outcomes up into one status. */
export function journeyStatus(journeyOutcomes) {
  const worst = worstOf(journeyOutcomes)
  return statusOf(statusFromSeverity(worst ? severity(worst.outcome) : 0))
}

/**
 * Each lane of a checkpoint: its references, the worst latest outcome among
 * them, and its state — `ran`, `pending` (mapped, never run), `gap` (only
 * unmapped references) or `absent` (nothing on this lane).
 */
export function checkpointLanes(checkpoint, journeyOutcomes) {
  return LANES.map((lane) => {
    const refs = checkpoint.evidenceRefs.filter((ref) => lane.kinds.includes(ref.kind))
    let outcome = null
    for (const ref of refs) {
      const latest = evidenceOutcome(journeyOutcomes, ref)
      if (latest && (outcome === null || severity(latest.outcome) > severity(outcome))) {
        outcome = latest.outcome
      }
    }
    const state =
      refs.length === 0
        ? "absent"
        : outcome !== null
          ? "ran"
          : refs.every((ref) => ref.relation === "unmapped")
            ? "gap"
            : "pending"
    const tone = state === "ran" ? toneOf("outcome", outcome) : state === "gap" ? "warn" : "neutral"
    return { ...lane, refs, outcome, state, tone }
  })
}

/** A checkpoint's status from its lanes: the worst lane that ran, else why nothing did. */
export function checkpointStatus(lanes) {
  const ran = lanes.filter((lane) => lane.state === "ran")
  if (ran.length > 0) {
    return statusOf(statusFromSeverity(Math.max(...ran.map((lane) => severity(lane.outcome)))))
  }
  const hasGap = lanes.some((lane) => lane.state === "gap")
  const hasPending = lanes.some((lane) => lane.state === "pending")
  return statusOf(hasPending ? "pending" : hasGap ? "gap" : "none")
}

/** Every mapped target of a journey on each lane, with its latest outcome (or `null`). */
export function laneTargets(journey, journeyOutcomes) {
  const targetsOf = {
    storybook: journey.storybookTargets,
    e2e: journey.playwrightTargets,
    jest: journey.jestTargets,
  }
  return LANES.map((lane) => ({
    ...lane,
    targets: targetsOf[lane.key].map((target) => ({
      id: target.id,
      outcome: journeyOutcomes?.get(evidenceKey(lane.source, target.id))?.outcome ?? null,
    })),
  }))
}

/** How a journey's checkpoint references split across direct, related and unmapped evidence. */
export function evidenceCoverage(journey) {
  const counts = { direct: 0, related: 0, unmapped: 0, total: 0 }
  for (const checkpoint of journey.checkpoints) {
    for (const ref of checkpoint.evidenceRefs) {
      counts[ref.relation] += 1
      counts.total += 1
    }
  }
  return counts
}

/** When the newest evidence behind a journey's status was recorded, or `null`. */
export function lastRunAt(index, journeyOutcomes) {
  let newest = null
  for (const entry of journeyOutcomes?.values() ?? []) {
    if (newest === null || entry.rank < newest) newest = entry.rank
  }
  return newest === null ? null : (index.executions[newest]?.createdAt ?? null)
}

/** Everything a journey can be found by: names, targets, stories and checkpoints. */
function searchText(journey) {
  return [
    journey.id,
    journey.title,
    journey.summary,
    ...journey.playwrightTargets.flatMap((t) => [t.id, t.title]),
    ...journey.storybookTargets.flatMap((t) => [t.id, t.storyId, t.title]),
    ...journey.jestTargets.flatMap((t) => [t.id, t.file]),
    ...journey.checkpoints.map((c) => c.title),
  ]
    .join("\n")
    .toLowerCase()
}

/** Journeys that pass the search, surface and status filters, in catalog order. */
export function filterJourneys(
  journeys,
  outcomes,
  { query = "", surface = "all", status = "all" }
) {
  const needle = query.trim().toLowerCase()
  return journeys.filter(
    (journey) =>
      (surface === "all" || journey.environment.surface === surface) &&
      (status === "all" || journeyStatus(outcomes.get(journey.id)).key === status) &&
      (!needle || searchText(journey).includes(needle))
  )
}

/** Journey counts per status filter key. */
export function statusCounts(journeys, outcomes) {
  const counts = Object.fromEntries(STATUS_FILTERS.map(({ key }) => [key, 0]))
  for (const journey of journeys) {
    counts.all += 1
    counts[journeyStatus(outcomes.get(journey.id)).key] += 1
  }
  return counts
}

/** The id `delta` steps from `currentId` in `ids`, clamped; from outside the list, the first or last. */
export function adjacentId(ids, currentId, delta) {
  if (ids.length === 0) return null
  const at = ids.indexOf(currentId)
  if (at === -1) return delta > 0 ? ids[0] : ids[ids.length - 1]
  return ids[Math.min(ids.length - 1, Math.max(0, at + delta))]
}

/**
 * The execution that explains the journey's status: the one holding its worst
 * latest outcome, else the newest execution.
 */
export function defaultExecutionKey(index, journeyOutcomes) {
  return worstOf(journeyOutcomes)?.executionKey ?? index.executions[0]?.executionKey ?? ""
}

export function executionLabel(execution) {
  const origin = execution.prNumber ? `PR #${execution.prNumber}` : execution.origin
  return `${origin}, ${execution.conclusion}, ${formatTimestamp(execution.createdAt)}`
}

/** Executions grouped by source, keeping the newest-first order inside each group. */
export function groupExecutionsBySource(executions) {
  const groups = new Map()
  for (const execution of executions) {
    const list = groups.get(execution.source) ?? []
    list.push(execution)
    groups.set(execution.source, list)
  }
  return groups
}

const CHANGES = {
  "new-failure": { tone: "err", label: "New failure" },
  "still-failing": { tone: "err", label: "Still failing" },
  "became-flaky": { tone: "warn", label: "Became flaky" },
  fixed: { tone: "ok", label: "Fixed" },
  "newly-run": { tone: "info", label: "Newly run" },
  "not-run": { tone: "neutral", label: "No longer run" },
  unchanged: { tone: "neutral", label: "Unchanged" },
}
const CHANGE_ORDER = Object.keys(CHANGES)

function classifyChange(before, after) {
  const ranBefore = before?.selectionStatus === "ran"
  const ranAfter = after?.selectionStatus === "ran"
  if (!ranAfter) return ranBefore ? "not-run" : "unchanged"
  if (isFailing(after.outcome))
    return ranBefore && isFailing(before.outcome) ? "still-failing" : "new-failure"
  if (!ranBefore) return "newly-run"
  if (isFailing(before.outcome)) return "fixed"
  if (after.outcome === "flaky" && before.outcome !== "flaky") return "became-flaky"
  return "unchanged"
}

/**
 * Per-target changes between two executions of one journey, most important
 * first. `before` is the older of the two.
 */
export function compareCases(beforeCases, afterCases) {
  const before = new Map(beforeCases.map((c) => [caseKey(c), c]))
  const after = new Map(afterCases.map((c) => [caseKey(c), c]))
  const rows = [...new Set([...after.keys(), ...before.keys()])].map((key) => {
    const change = classifyChange(before.get(key), after.get(key))
    const sample = after.get(key) ?? before.get(key)
    return {
      key,
      targetId: sample.targetId,
      project: sample.project,
      before: before.get(key)?.outcome ?? null,
      after: after.get(key)?.outcome ?? null,
      change,
      ...CHANGES[change],
    }
  })
  rows.sort((a, b) => CHANGE_ORDER.indexOf(a.change) - CHANGE_ORDER.indexOf(b.change))
  const summary = Object.fromEntries(CHANGE_ORDER.map((change) => [change, 0]))
  for (const row of rows) summary[row.change] += 1
  return { rows, summary }
}

/** Steps that failed, with the parents that lead to them. */
export function failedStepsOnly(steps) {
  const kept = []
  for (const step of steps) {
    const children = failedStepsOnly(step.steps ?? [])
    if (step.error || children.length > 0) kept.push({ ...step, steps: children })
  }
  return kept
}

export function countSteps(steps) {
  return steps.reduce((sum, step) => sum + 1 + countSteps(step.steps ?? []), 0)
}

/** What changed between two loads of the index. */
export function indexChanges(previous, next) {
  const before = new Set(previous.executions.map((e) => e.executionKey))
  const after = new Set(next.executions.map((e) => e.executionKey))
  return {
    added: [...after].filter((key) => !before.has(key)).length,
    removed: [...before].filter((key) => !after.has(key)).length,
  }
}

export function formatDuration(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return "—"
  if (value < 1000) return `${Math.round(value)} ms`
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`
  const totalSeconds = Math.round(value / 1000)
  return `${Math.floor(totalSeconds / 60)}m ${String(totalSeconds % 60).padStart(2, "0")}s`
}

/** `2026-12-05 04:00 UTC`; deterministic across viewers' time zones. */
export function formatTimestamp(iso) {
  if (!iso) return "—"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`
}

/** `just now`, `12 min ago`, `5 h ago`, `3 d ago`; older or future times fall back to the date. */
export function relativeTime(iso, now = Date.now()) {
  const time = new Date(iso ?? "").getTime()
  if (Number.isNaN(time)) return "—"
  const minutes = Math.floor((now - time) / 60_000)
  if (minutes < 0 || minutes >= 14 * 24 * 60) return formatTimestamp(iso).slice(0, 10)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`
  return `${Math.floor(minutes / (24 * 60))} d ago`
}

/** A step's share of its attempt's duration, as a percentage for a waterfall bar (never below 1). */
export function durationShare(stepMs, totalMs) {
  const total = Number(totalMs)
  const step = Number(stepMs)
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(step) || step <= 0) return 1
  return Math.min(100, Math.max(1, Math.round((step / total) * 1000) / 10))
}

export function shortSha(sha) {
  return sha ? String(sha).slice(0, 12) : ""
}

export function attemptsDuration(caseResult) {
  return (caseResult.attempts ?? []).reduce((sum, a) => sum + Number(a.durationMs ?? 0), 0)
}

/** Local ways to run one mapped Playwright target. */
export const RUN_MODES = [
  { key: "run", label: "Headless", command: (id) => `pnpm playground run ${id}` },
  {
    key: "static",
    label: "Fresh static build",
    command: (id) => `pnpm playground run ${id} --static`,
  },
  { key: "debug", label: "Playwright UI", command: (id) => `pnpm playground debug ${id}` },
]

export function runCommand(modeKey, targetId) {
  return (RUN_MODES.find((m) => m.key === modeKey) ?? RUN_MODES[0]).command(targetId)
}

/** Whether `pnpm playground trace` has something to open: a cached or downloadable artifact. */
export function canOpenInViewer(attempt) {
  return (attempt.artifacts ?? []).some(
    (a) => a.availability === "cached-local" || a.availability === "downloadable"
  )
}

export function traceCommand(executionKey, caseResult, retryIndex) {
  const project = caseResult.project ? ` --project ${caseResult.project}` : ""
  return `pnpm playground trace ${executionKey} ${caseResult.targetId} --retry ${retryIndex}${project}`
}

/** Bar geometry for a run-history sparkline: height ∝ duration, colour = outcome. */
export function sparkGeometry(points, { height = 32, barWidth = 8, gap = 4, minHeight = 4 } = {}) {
  const longest = Math.max(1, ...points.map((p) => Number(p.durationMs) || 0))
  const bars = points.map((point, i) => {
    const barHeight = Math.max(
      minHeight,
      Math.round(((Number(point.durationMs) || 0) / longest) * height)
    )
    const where = [point.prNumber ? `PR #${point.prNumber}` : "", shortSha(point.testedSha)]
      .filter(Boolean)
      .join(", ")
    return {
      x: i * (barWidth + gap),
      y: height - barHeight,
      width: barWidth,
      height: barHeight,
      tone: toneOf("outcome", point.outcome),
      label: `${where ? `${where}: ` : ""}${point.outcome}, ${formatDuration(point.durationMs)}`,
    }
  })
  return { bars, width: Math.max(barWidth, bars.length * (barWidth + gap) - gap), height }
}
