/** Radar-specific decision lifecycle; execution stays in the existing scheduler. */
import { readOpenObligation } from "@/lib/db/obligations"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { DEFAULT_EXECUTION_CONFIG, type ScheduledTask } from "@/types/scheduler"
import type { RadarReport, RadarSuggestion } from "@cognia/plugin-contract/types/radar/index"
import { sourceRefKey } from "./news"

export function radarSuggestions(report: RadarReport): RadarSuggestion[] {
  return (
    report.suggestions ??
    report.actions.map((_, actionIndex) => ({
      id: `${report.id}:action:${actionIndex}`,
      actionIndex,
      status: "pending",
    }))
  )
}

export type RadarSourceRef = NonNullable<RadarReport["sources"]>[number]

/**
 * What tells two reports' suggestions about the same thing: what they rest on,
 * as it stood. `null` for one without a source, which is like no other.
 */
export function suggestionKey(
  report: Pick<RadarReport, "actionEvidence" | "sources">,
  actionIndex: number
): string | null {
  const keys = suggestionSources(report, actionIndex).map(sourceRefKey)
  return keys.length > 0 ? [...new Set(keys)].sort().join("\n") : null
}

/**
 * What the person was already asked, by {@link suggestionKey}, as the newest
 * report that asked left it: `open` while one of its suggestions waits.
 */
export async function askedBefore(at: number): Promise<ReadonlyMap<string, "open" | "decided">> {
  const reports = await getDb().radarReports.where("generatedAt").below(at).sortBy("generatedAt")
  const asked = new Map<string, "open" | "decided">()
  for (const report of reports.reverse()) {
    const here = new Map<string, "open" | "decided">()
    for (const { actionIndex, status } of radarSuggestions(report)) {
      const key = suggestionKey(report, actionIndex)
      if (key === null) continue
      here.set(key, status === "pending" || here.get(key) === "open" ? "open" : "decided")
    }
    for (const [key, state] of here) if (!asked.has(key)) asked.set(key, state)
  }
  return asked
}

/** What a suggestion rests on, as references into the report's own sources. */
export function suggestionSources(
  report: Pick<RadarReport, "actionEvidence" | "sources">,
  actionIndex: number
): RadarSourceRef[] {
  return (report.actionEvidence?.[actionIndex] ?? []).flatMap((index) =>
    report.sources?.[index] ? [report.sources[index]] : []
  )
}

/**
 * Whether everything a suggestion was made for has been dealt with since: it
 * rests on obligations alone, and none of them is open. One that cannot be read
 * counts as open.
 */
export async function isSuggestionSettled(
  sources: readonly RadarSourceRef[],
  now = Date.now()
): Promise<boolean> {
  if (sources.length === 0 || sources.some((row) => row.source !== "obligation")) return false
  const open = await Promise.all(
    sources.map((row) => readOpenObligation(row.id, now).catch(() => "unknown" as const))
  )
  return open.every((row) => row === null)
}

export interface OpenRadarSuggestion {
  reportId: string
  generatedAt: number
  suggestionId: string
  text: string
  sources: RadarSourceRef[]
  /**
   * `pending` waits for a decision. `dispatch-failed` was accepted, but its
   * task could not be started: accepting it again retries that same task.
   */
  state: "pending" | "dispatch-failed"
}

/**
 * Every suggestion that still wants something of the person, newest report
 * first. One a newer report made again, on the same grounds, is listed there.
 */
export async function listOpenRadarSuggestions(): Promise<OpenRadarSuggestion[]> {
  const reports = await getDb().radarReports.orderBy("generatedAt").toArray()
  const newer = new Set<string>()
  return reports.reverse().flatMap((report) => {
    const keys = radarSuggestions(report).map((row) => suggestionKey(report, row.actionIndex))
    const open = radarSuggestions(report).flatMap((suggestion, index): OpenRadarSuggestion[] => {
      const key = keys[index]
      if (key !== null && newer.has(key)) return []
      const state =
        suggestion.status === "pending"
          ? "pending"
          : suggestion.status === "accepted" && suggestion.dispatchError
            ? "dispatch-failed"
            : null
      const text = report.actions[suggestion.actionIndex]?.trim()
      if (!state || !text) return []
      return [
        {
          reportId: report.id,
          generatedAt: report.generatedAt,
          suggestionId: suggestion.id,
          text,
          sources: suggestionSources(report, suggestion.actionIndex),
          state,
        },
      ]
    })
    for (const key of keys) if (key !== null) newer.add(key)
    return open
  })
}

/** Leaves out what was settled since the report, and what a restart started after all. */
export async function dropSettledSuggestions(
  suggestions: readonly OpenRadarSuggestion[]
): Promise<OpenRadarSuggestion[]> {
  const done = await Promise.all(
    suggestions.map(async (row) =>
      row.state === "pending"
        ? isSuggestionSettled(row.sources)
        : ((await getDb().scheduledTasks.get(radarTaskId(row.suggestionId)))?.runCount ?? 0) > 0
    )
  )
  return suggestions.filter((_, index) => !done[index])
}

function radarTaskId(suggestionId: string): string {
  return `radar-action:${suggestionId}`
}

/** What the suggestion was made for has been dealt with; there is nothing to run. */
export class RadarSuggestionSettledError extends Error {
  constructor() {
    super("What this suggestion was made for has already been dealt with")
    this.name = "RadarSuggestionSettledError"
  }
}

/** The report names no source for the action, so the person has to say what to do. */
export class RadarSuggestionNeedsReviewError extends Error {
  constructor() {
    super("This suggestion has no verified source. Review its instruction before running it")
    this.name = "RadarSuggestionNeedsReviewError"
  }
}

export interface DecideRadarSuggestionOptions {
  /**
   * What to run, as the person reviewed it. Required for a suggestion without a
   * source, whose text is the model's guess.
   */
  instruction?: string
}

export async function decideRadarSuggestion(
  reportId: string,
  suggestionId: string,
  decision: "accepted" | "dismissed",
  options: DecideRadarSuggestionOptions = {}
): Promise<RadarSuggestion> {
  const scope = captureDatabaseScope()
  const pinnedSchedulerDb =
    typeof schedulerDb.pinned === "function" ? schedulerDb.pinned(scope.databaseName) : schedulerDb

  if (decision === "accepted") {
    const { assertTaskTypeSupportedOnHost } = await import("@/lib/scheduler/host-support")
    scope.assertActive()
    const unsupported = assertTaskTypeSupportedOnHost("goal")
    if (unsupported) throw new Error(unsupported.error)
    const report = await getDb().radarReports.get(reportId)
    const suggestion = report && radarSuggestions(report).find((row) => row.id === suggestionId)
    if (suggestion?.status === "pending") {
      const sources = suggestionSources(report!, suggestion.actionIndex)
      if (await isSuggestionSettled(sources)) throw new RadarSuggestionSettledError()
      if (sources.length === 0 && !options.instruction?.trim()) {
        throw new RadarSuggestionNeedsReviewError()
      }
    }
  }
  scope.assertActive()
  const db = getDb()
  scope.assertActive()
  const result = await db.transaction("rw", db.radarReports, db.scheduledTasks, async () => {
    scope.assertActive()
    const report = await db.radarReports.get(reportId)
    if (!report) throw new Error("Radar report no longer exists")
    const suggestions = radarSuggestions(report)
    const suggestion = suggestions.find((row) => row.id === suggestionId)
    if (!suggestion) throw new Error("Radar suggestion no longer exists")
    if (suggestion.status !== "pending") {
      if (suggestion.status !== decision) throw new Error("Radar suggestion already decided")
      return suggestion
    }
    const now = new Date()
    if (decision === "accepted") {
      const text = options.instruction?.trim() || report.actions[suggestion.actionIndex]?.trim()
      if (!text) throw new Error("Radar suggestion has no instruction")
      const taskId = radarTaskId(suggestion.id)
      const sources = suggestionSources(report, suggestion.actionIndex).map(
        ({ id, source, at }) => ({ id, source, at })
      )
      const task: ScheduledTask = {
        id: taskId,
        name: text.slice(0, 120),
        description: `Radar ${reportId}`,
        type: "goal",
        status: "active",
        trigger: { type: "once", runAt: now },
        payload: {
          objective: `${text}\n\nAccepted Radar suggestion: ${suggestion.id}\nSource references (verify current content before relying on it): ${JSON.stringify(sources)}\nReport the final result, evidence, and any remaining blockers.`,
          sessionTitle: text.slice(0, 120),
          config: { requireAcceptance: true },
        },
        config: {
          ...DEFAULT_EXECUTION_CONFIG,
          allowConcurrent: false,
          runMissedOnStartup: true,
          maxMissedRuns: 1,
          maxRuns: 1,
          maxRetries: 0,
        },
        notification: { onStart: false, onComplete: true, onError: true },
        createdBy: { kind: "user" },
        tags: ["radar", reportId],
        runCount: 0,
        successCount: 0,
        failureCount: 0,
        createdAt: now,
        updatedAt: now,
        nextRunAt: now,
      }
      await pinnedSchedulerDb.createTask(task)
      suggestion.taskId = taskId
    }
    suggestion.status = decision
    suggestion.decidedAt = now.getTime()
    await db.radarReports.update(reportId, { suggestions })
    return suggestion
  })
  if (result.taskId && scope.isActive()) {
    try {
      const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      if (!scope.isActive()) return result
      // Arming is after commit; startup also discovers the persisted one-shot.
      // Replays never reset runCount or create another execution slot.
      const task = await getTaskScheduler().updateTask(result.taskId, {})
      if (!task) throw new Error("Radar task no longer exists")
      if (scope.isActive()) {
        await setDispatchError(reportId, suggestionId, undefined, scope)
      }
    } catch (error) {
      if (scope.isActive()) {
        await setDispatchError(reportId, suggestionId, String(error), scope)
      }
      throw error
    }
  }
  return result
}

async function setDispatchError(
  reportId: string,
  suggestionId: string,
  error: string | undefined,
  scope: DatabaseScopeSnapshot
): Promise<void> {
  if (!scope.isActive()) return
  const db = getDb()
  if (!scope.isActive()) return
  await db.transaction("rw", db.radarReports, async () => {
    scope.assertActive()
    const report = await db.radarReports.get(reportId)
    if (!report?.suggestions) return
    const suggestions = report.suggestions.map((row) =>
      row.id === suggestionId ? { ...row, dispatchError: error } : row
    )
    await db.radarReports.update(reportId, { suggestions })
  })
}
