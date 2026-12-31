/** Radar-specific decision lifecycle; execution stays in the existing scheduler. */
import { readOpenObligation } from "@/lib/db/obligations"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { DEFAULT_EXECUTION_CONFIG, type ScheduledTask } from "@/types/scheduler"
import type { RadarReport, RadarSuggestion } from "@cognia/plugin-contract/types/radar/index"
import { readSuggestionGrounds, type RadarSourceRef, type SuggestionGrounds } from "./live-sources"
import { sourceRefKey } from "./news"

export type { RadarSourceRef, SuggestionGrounds }
export { readSuggestionGrounds }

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

type Actions = Pick<RadarReport, "actions" | "actionEvidence" | "actionIntents" | "sources">

/** What an action rests on, as it stood, and what it asks for. */
function groundsAndIntent(report: Actions, actionIndex: number): string | null {
  const keys = suggestionSources(report, actionIndex).map(sourceRefKey)
  if (keys.length === 0) return null
  const intent = report.actionIntents?.[actionIndex]
  return [...[...new Set(keys)].sort(), ...(intent ? [`intent|${intent}`] : [])].join("\n")
}

/**
 * What tells that two reports suggest the same thing: what it rests on, as that
 * stood, and what it asks for. A model words it anew each time, so the text
 * counts only where one report has two suggestions that are otherwise alike.
 * `null` for one without a source, which is like no other.
 */
export function suggestionKey(report: Actions, actionIndex: number): string | null {
  const key = groundsAndIntent(report, actionIndex)
  if (key === null) return null
  const alike = report.actions.filter((_, index) => groundsAndIntent(report, index) === key)
  if (alike.length < 2) return key
  const text = report.actions[actionIndex].toLowerCase().replace(/\s+/g, " ").trim()
  return `${key}\ntext|${text}`
}

/** What became of a suggestion in the reports before: `told` waits, and the person knows of it. */
export type AskedState = "decided" | "told" | "untold"

/** What was suggested before, by {@link suggestionKey}, as the newest report that did so left it. */
export async function askedBefore(at: number): Promise<ReadonlyMap<string, AskedState>> {
  const reports = await getDb().radarReports.where("generatedAt").below(at).sortBy("generatedAt")
  const asked = new Map<string, AskedState>()
  for (const report of reports.reverse()) {
    for (const { actionIndex, status } of radarSuggestions(report)) {
      const key = suggestionKey(report, actionIndex)
      if (key === null) continue
      const known = asked.get(key)
      const here =
        status !== "pending" ? "decided" : report.toldAt === undefined ? "untold" : "told"
      if (known === undefined || (known === "untold" && here === "told")) asked.set(key, here)
    }
    for (const { key } of report.dismissals ?? []) if (!asked.has(key)) asked.set(key, "decided")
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
  /** The task an accepted one runs as. */
  taskId?: string
  /**
   * `pending` waits for a decision. `dispatch-failed` was accepted, but its
   * task could not be started: accepting it again retries that same task.
   */
  state: "pending" | "dispatch-failed"
}

/**
 * Every suggestion that still wants something of the person, newest report
 * first. One a newer report made again is listed there. A task that could not
 * be started stays until it is dealt with, whatever was suggested since.
 */
export async function listOpenRadarSuggestions(): Promise<OpenRadarSuggestion[]> {
  const reports = await getDb().radarReports.orderBy("generatedAt").toArray()
  const seen = new Set<string>()
  const first = (key: string) => !seen.has(key) && Boolean(seen.add(key))
  return reports.reverse().flatMap((report) =>
    radarSuggestions(report).flatMap((suggestion): OpenRadarSuggestion[] => {
      const { actionIndex, status, taskId } = suggestion
      const key = suggestionKey(report, actionIndex)
      const isLatest = key === null || first(`suggestion:${key}`)
      const failed = status === "accepted" && Boolean(suggestion.dispatchError)
      const text = report.actions[actionIndex]?.trim()
      if (!text || !(failed ? first(`task:${taskId}`) : status === "pending" && isLatest)) {
        return []
      }
      return [
        {
          reportId: report.id,
          generatedAt: report.generatedAt,
          suggestionId: suggestion.id,
          text,
          sources: suggestionSources(report, actionIndex),
          ...(taskId ? { taskId } : {}),
          state: failed ? "dispatch-failed" : "pending",
        },
      ]
    })
  )
}

/** Leaves out what was settled since the report, and what a restart started after all. */
export async function dropSettledSuggestions(
  suggestions: readonly OpenRadarSuggestion[]
): Promise<OpenRadarSuggestion[]> {
  const done = await Promise.all(
    suggestions.map(async (row) =>
      row.state === "pending"
        ? isSuggestionSettled(row.sources)
        : ((await getDb().scheduledTasks.get(row.taskId ?? radarTaskId(row.suggestionId)))
            ?.runCount ?? 0) > 0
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

/** What the action rests on is not there to back it any more, so the person has to say what to do. */
export class RadarSuggestionNeedsReviewError extends Error {
  constructor(readonly grounds: SuggestionGrounds) {
    super(
      `What this suggestion rests on is not verified (${grounds}). Review its instruction before running it`
    )
    this.name = "RadarSuggestionNeedsReviewError"
  }
}

export interface DecideRadarSuggestionOptions {
  /**
   * What to run, as the person reviewed it. Required unless everything the
   * suggestion rests on is as the report found it.
   */
  instruction?: string
}

interface StoredSuggestion {
  report: RadarReport
  suggestions: RadarSuggestion[]
  suggestion: RadarSuggestion
}

/** The same suggestion in every other report. Runs in the caller's transaction. */
async function sameSuggestions(own: RadarSuggestion, key: string): Promise<StoredSuggestion[]> {
  const reports = await getDb().radarReports.toArray()
  return reports.flatMap((report) => {
    const suggestions = radarSuggestions(report)
    const suggestion = suggestions.find(
      (row) => row.id !== own.id && suggestionKey(report, row.actionIndex) === key
    )
    return suggestion ? [{ report, suggestions, suggestion }] : []
  })
}

/**
 * Decide on a suggestion, for every report that makes it. One that is accepted
 * runs once: accepting it again, here or in another report, leads to that task.
 */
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
      const grounds = await readSuggestionGrounds(
        suggestionSources(report!, suggestion.actionIndex)
      )
      if (grounds === "settled") throw new RadarSuggestionSettledError()
      if (grounds !== "open" && !options.instruction?.trim()) {
        throw new RadarSuggestionNeedsReviewError(grounds)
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
    const key = suggestionKey(report, suggestion.actionIndex)
    const others = key === null ? [] : await sameSuggestions(suggestion, key)
    const running = (
      await Promise.all(
        others.map(async ({ suggestion: { status, taskId, dispatchError } }) =>
          status === "accepted" && taskId && (await db.scheduledTasks.get(taskId))
            ? { taskId, dispatchError }
            : undefined
        )
      )
    ).find(Boolean)
    if (decision === "accepted" && running) {
      Object.assign(suggestion, running)
    } else if (decision === "accepted") {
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
    if (key !== null) suggestion.key = key
    await db.radarReports.update(reportId, { suggestions })
    const { status, decidedAt, taskId, dispatchError } = suggestion
    for (const other of others) {
      if (other.suggestion.status !== "pending") continue
      Object.assign(other.suggestion, { status, decidedAt, key, taskId, dispatchError })
      await db.radarReports.update(other.report.id, { suggestions: other.suggestions })
    }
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
        await setDispatchError(result.taskId, undefined, scope)
      }
    } catch (error) {
      if (scope.isActive()) {
        await setDispatchError(result.taskId, String(error), scope)
      }
      throw error
    }
  }
  return result
}

/**
 * Take back that a suggestion was dismissed, for every report that makes it. It
 * waits for a decision again, and later reports may make it again.
 */
export async function reopenRadarSuggestion(reportId: string, suggestionId: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.radarReports, async () => {
    const report = await db.radarReports.get(reportId)
    const actionIndex = report?.suggestions?.find((row) => row.id === suggestionId)?.actionIndex
    if (!report || actionIndex === undefined) return
    const key = suggestionKey(report, actionIndex)
    for (const row of await db.radarReports.toArray()) {
      const suggestions = row.suggestions?.map((suggestion) => {
        const same =
          suggestion.id === suggestionId ||
          (key !== null && suggestionKey(row, suggestion.actionIndex) === key)
        return same && suggestion.status === "dismissed"
          ? { id: suggestion.id, actionIndex: suggestion.actionIndex, status: "pending" as const }
          : suggestion
      })
      await db.radarReports.update(row.id, {
        suggestions,
        dismissals: row.dismissals?.filter((dismissal) => dismissal.key !== key),
      })
    }
  })
}

/** Note on every suggestion the task was accepted for whether it could be started. */
async function setDispatchError(
  taskId: string,
  error: string | undefined,
  scope: DatabaseScopeSnapshot
): Promise<void> {
  if (!scope.isActive()) return
  const db = getDb()
  if (!scope.isActive()) return
  await db.transaction("rw", db.radarReports, async () => {
    scope.assertActive()
    for (const report of await db.radarReports.toArray()) {
      if (!report.suggestions?.some((row) => row.taskId === taskId)) continue
      const suggestions = report.suggestions.map((row) =>
        row.taskId === taskId ? { ...row, dispatchError: error } : row
      )
      await db.radarReports.update(report.id, { suggestions })
    }
  })
}
