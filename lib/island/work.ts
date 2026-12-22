/**
 * Work the island cannot see live (ADR-0273 §8): running and freshly finished
 * workflow runs, scheduled task runs, Squad runs and external agents' turns,
 * read from the tables that keep them across a restart.
 *
 * A finished conversation already has an unread count, so none of these rows is
 * one: a scheduled run whose conversation was read is read, a run a
 * conversation waited for is that conversation's news, and a workflow a
 * scheduled run started is that run's.
 *
 * Each task, workflow and external session gives at most one finished row, its
 * latest. Repeating work would otherwise fill the list with the same news.
 */

import { readRunAcknowledgements, runWorkKey } from "@/lib/db/run-acknowledgements"
import { getDb } from "@/lib/db/schema"
import { isSessionExposed } from "@/lib/chat/session-exposure"
import type { FleetSessionHistoryRow } from "@/lib/db/fleet-sessions"
import { workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import { isOwnedElsewhere } from "@/lib/runtime/item-owner"
import { isMaintenanceTask } from "@/lib/scheduler/maintenance-tasks"
import { runArtifactLinks } from "@/lib/scheduler/run-artifact-link"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"
import type { TaskExecution } from "@cognia/plugin-contract/types/scheduler"
import { unifiedKindForTaskType } from "@/types/scheduler/unified"
import { ISLAND_UNREAD_MAX_AGE_MS, ISLAND_UNREAD_MAX_ROWS, type FleetOwnerRef } from "./types"

export interface IslandWork {
  /** The acknowledgement key (`origin:runId`). */
  key: string
  owner: FleetOwnerRef
  /** Not redacted yet: the projection does that. */
  title: string
  state: "working" | "finished" | "failed"
  startedAt: number
  /** When it finished. Absent while it works. */
  finishedAt?: number
}

/** Newest runs read per scheduled task to find its running and last ended one. */
const RUNS_PER_TASK = 5
/** Finished workflow runs read before keeping the newest of each workflow. */
const MAX_WORKFLOW_RUNS = 100
/** External sessions looked at, newest first. */
const MAX_EXTERNAL_SESSIONS = 100

type Unseen = (key: string, finishedAt: number) => boolean

/** Newest finished entry per group, in the input's order. */
function newestPerGroup<T>(
  rows: readonly T[],
  group: (row: T) => string,
  at: (row: T) => number
): T[] {
  const newest = new Map<string, T>()
  for (const row of rows) {
    const known = newest.get(group(row))
    if (!known || at(row) > at(known)) newest.set(group(row), row)
  }
  return [...newest.values()]
}

/** The conversation a run's result is in, when the person can open it. */
async function runConversation(
  run: TaskExecution
): Promise<{ sessionId: string; readAt: number } | null> {
  const link = runArtifactLinks(run.output).find((candidate) => candidate.kind === "session")
  if (!link) return null
  const db = getDb()
  const [session, pointer] = await Promise.all([
    db.sessions.get(link.id),
    db.sessionState.get(link.id),
  ])
  if (!session || session.archivedAt != null || !isSessionExposed(session, "main-list")) return null
  return { sessionId: session.id, readAt: pointer?.lastReadAt ?? 0 }
}

async function scheduledWork(
  unseen: Unseen
): Promise<{ work: IslandWork[]; startedWorkflowRuns: Set<string> }> {
  const work: IslandWork[] = []
  const startedWorkflowRuns = new Set<string>()
  // The app's own maintenance is not the person's work, and a task a paired
  // host runs is that host's.
  const tasks = (await schedulerDb.getAllTasks()).filter(
    (task) => !isMaintenanceTask(task) && !isOwnedElsewhere(task.owner)
  )
  await Promise.all(
    tasks.map(async (task) => {
      const runs = await schedulerDb.getTaskExecutions(task.id, RUNS_PER_TASK)
      for (const run of runs) {
        const { runId } = (run.output ?? {}) as { runId?: unknown }
        if (task.type === "workflow" && typeof runId === "string") startedWorkflowRuns.add(runId)
      }
      const owner = (run: TaskExecution, sessionId?: string): FleetOwnerRef => ({
        kind: "scheduled",
        item: unifiedKindForTaskType(task.type),
        taskId: task.id,
        runId: run.id,
        ...(sessionId ? { sessionId } : {}),
      })
      const running = runs.find((run) => run.status === "running")
      if (running) {
        work.push({
          key: runWorkKey("scheduled", running.id),
          owner: owner(running),
          title: task.name,
          state: "working",
          startedAt: running.startedAt.getTime(),
        })
      }
      // A cancelled or skipped run has nothing to look at.
      const ended = runs.find(
        (run) => (run.status === "completed" || run.status === "failed") && run.completedAt
      )
      const finishedAt = ended?.completedAt?.getTime()
      if (!ended || finishedAt === undefined) return
      const key = runWorkKey("scheduled", ended.id)
      if (!unseen(key, finishedAt)) return
      const conversation = await runConversation(ended)
      if (conversation && conversation.readAt >= finishedAt) return
      work.push({
        key,
        owner: owner(ended, conversation?.sessionId),
        title: task.name,
        state: ended.status === "failed" ? "failed" : "finished",
        startedAt: ended.startedAt.getTime(),
        finishedAt,
      })
    })
  )
  return { work, startedWorkflowRuns }
}

async function workflowWork(
  since: number,
  unseen: Unseen,
  startedByTasks: ReadonlySet<string>
): Promise<IslandWork[]> {
  const table = getDb().workflowRuns
  const [running, ended] = await Promise.all([
    table.where("status").equals("running").toArray(),
    table.where("completedAt").above(since).reverse().limit(MAX_WORKFLOW_RUNS).toArray(),
  ])
  // A nested run reports to the run or the turn that started it, a draft step
  // run to the editor in front of the person.
  const own = (run: WorkflowRunRow) =>
    !startedByTasks.has(run.id) &&
    !run.draftScope &&
    !run.lineage?.parentRunId &&
    !run.lineage?.authorityParentRunId
  const row = (run: WorkflowRunRow) => ({
    key: runWorkKey("workflow", run.id),
    owner: { kind: "run", runId: workflowExecutionRunId(run.id) } as const,
    title: run.title ?? run.workflowSnapshot.name,
    startedAt: run.startedAt,
  })
  const finished = newestPerGroup(
    ended.filter((run) => own(run) && (run.status === "succeeded" || run.status === "failed")),
    (run) => run.workflowId,
    (run) => run.completedAt ?? 0
  )
  return [
    ...running.filter(own).map((run) => ({ ...row(run), state: "working" as const })),
    ...finished
      .filter(
        (run) =>
          // Dismissed from the failed-runs list: the person has dealt with it.
          run.acknowledgedAt === undefined &&
          unseen(runWorkKey("workflow", run.id), run.completedAt ?? 0)
      )
      .map((run) => ({
        ...row(run),
        state: run.status === "failed" ? ("failed" as const) : ("finished" as const),
        finishedAt: run.completedAt,
      })),
  ]
}

/** Squad runs without a conversation. Running ones are in the Fleet snapshot. */
async function squadWork(unseen: Unseen): Promise<IslandWork[]> {
  const runs: ExecutionRun[] = await getDb()
    .executionRuns.where("[kind+sourceId]")
    .between(["team", ""], ["team", "\uffff"])
    .toArray()
  return runs.flatMap((run) => {
    if (run.sessionId || run.parentRunId || run.endedAt === undefined) return []
    if (run.status !== "completed" && run.status !== "failed") return []
    // A workflow with a Squad trigger is journalled as a team run too.
    if (run.id === workflowExecutionRunId(run.sourceId)) return []
    const key = runWorkKey("squad", run.id)
    if (!unseen(key, run.endedAt)) return []
    return [
      {
        key,
        owner: { kind: "run", runId: run.id },
        title: run.title,
        state: run.status === "failed" ? "failed" : "finished",
        startedAt: run.startedAt,
        finishedAt: run.endedAt,
      },
    ]
  })
}

async function externalWork(unseen: Unseen): Promise<IslandWork[]> {
  const sessions: FleetSessionHistoryRow[] = await getDb()
    .fleetSessions.orderBy("startedAt")
    .reverse()
    .limit(MAX_EXTERNAL_SESSIONS)
    .toArray()
  return sessions.flatMap((session) => {
    const finishedAt = session.turnFinishedAt
    const key = runWorkKey("external", session.id)
    if (typeof finishedAt !== "number" || !unseen(key, finishedAt)) return []
    return [
      {
        key,
        owner: {
          kind: "external",
          agent: session.agent,
          sessionId: session.sessionId,
          ...(session.transcriptPath ? { transcriptPath: session.transcriptPath } : {}),
        },
        title: session.projectName ?? "",
        state: session.lastErrorKind === "turn" ? "failed" : "finished",
        startedAt: session.startedAt,
        finishedAt,
      },
    ]
  })
}

/** Everything running or unread, newest finish first, then the running ones. */
export async function loadIslandWork(now = Date.now()): Promise<IslandWork[]> {
  const seen = await readRunAcknowledgements()
  // Nothing is unread before tracking began.
  const since = Math.max(seen.trackingSince ?? now, now - ISLAND_UNREAD_MAX_AGE_MS)
  const unseen: Unseen = (key, finishedAt) =>
    finishedAt > since && (seen.at.get(key) ?? 0) < finishedAt
  const scheduled = await scheduledWork(unseen)
  const [workflows, squads, external] = await Promise.all([
    workflowWork(since, unseen, scheduled.startedWorkflowRuns),
    squadWork(unseen),
    externalWork(unseen),
  ])
  const all = [...scheduled.work, ...workflows, ...squads, ...external]
  const finished = all
    .filter((work) => work.finishedAt !== undefined)
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    .slice(0, ISLAND_UNREAD_MAX_ROWS)
  const working = all
    .filter((work) => work.finishedAt === undefined)
    .sort((a, b) => b.startedAt - a.startedAt || a.key.localeCompare(b.key))
  return [...finished, ...working]
}
