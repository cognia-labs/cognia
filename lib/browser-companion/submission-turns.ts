/**
 * The run a browser submission started, and only that one.
 *
 * A submission enqueues one message, HostState gives that message a run whose
 * id is derived from the enqueue action, and every reader here goes through
 * that id. Reading "the conversation's latest run" instead made two
 * submissions to one conversation share a status, an answer and a Stop: asking
 * about the first answered with the second, and stopping the first stopped the
 * second.
 */
import { getDb } from "@/lib/db/schema"
import type { BrowserSubmissionRow } from "@/lib/db/browser-submissions-types"
import { hostStateRunId } from "@/lib/work-submission/host-adapter"
import { isTerminalBrowserSubmissionStatus } from "@cognia/companion-client"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import { browserStatusForAgentTask, browserStatusForRun } from "./run-status"
import type { BrowserSubmissionTurn } from "./service"

/** The message a submission puts in its conversation; the same one on a retry. */
export function browserMessageId(submissionId: string): string {
  return `browser-${submissionId}`
}

/** The HostState action that enqueues that message; the same one on a retry. */
export function browserEnqueueActionId(messageId: string): string {
  return `browser:${messageId}`
}

export function submissionActionId(submissionId: string): string {
  return browserEnqueueActionId(browserMessageId(submissionId))
}

/** Replacement runs followed for one submission before giving up on the chain. */
const MAX_RETRY_CHAIN = 20

/**
 * Each submission's run, by submission id. A run somebody retried in Cognia is
 * followed to its replacement: that is the attempt still answering the
 * submission. Submissions with no run are absent.
 *
 * Primary-key reads only, so an observer of this is woken by these runs and
 * not by every run of a busy conversation.
 */
export async function readSubmissionRuns(
  submissionIds: readonly string[]
): Promise<Map<string, ExecutionRun>> {
  const found = new Map<string, ExecutionRun>()
  let wanted = new Map(
    [...new Set(submissionIds)].map((id) => [id, hostStateRunId(submissionActionId(id))])
  )
  for (let step = 0; step < MAX_RETRY_CHAIN && wanted.size > 0; step++) {
    const entries = [...wanted]
    const rows = await getDb().executionRuns.bulkGet(entries.map(([, runId]) => runId))
    const next = new Map<string, string>()
    rows.forEach((run, index) => {
      if (!run) return
      const submissionId = entries[index]![0]
      found.set(submissionId, run)
      if (run.retry && run.retry.runId !== run.id) next.set(submissionId, run.retry.runId)
    })
    wanted = next
  }
  return found
}

/** Whether a run can still do something, in the panel's terms. */
export function isLiveSubmissionRun(run: ExecutionRun): boolean {
  return !isTerminalBrowserSubmissionStatus(browserStatusForRun(run.status))
}

export function submissionTurnOf(run: ExecutionRun): BrowserSubmissionTurn {
  return {
    status: browserStatusForRun(run.status),
    ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
  }
}

/**
 * The part of a conversation written while a submission's run was the one
 * running: after the runs accepted before it had ended, up to its own end.
 *
 * A conversation runs one turn at a time, so the window holds this run's reply
 * and nobody else's. `null` when the submission has no run, or has not been
 * reached yet, and therefore cannot have answered.
 */
export async function submissionReplyWindow(
  submissionId: string,
  sessionId: string
): Promise<{ after: number; until: number } | null> {
  const run = (await readSubmissionRuns([submissionId])).get(submissionId)
  if (!run || run.status === "queued") return null
  const until = run.endedAt ?? Number.MAX_SAFE_INTEGER
  let after = run.startedAt
  await getDb()
    .executionRuns.where("[sessionId+updatedAt]")
    .between([sessionId, run.startedAt], [sessionId, Number.MAX_SAFE_INTEGER], true, true)
    .each((other) => {
      if (other.id === run.id || other.kind !== "agent-turn" || other.parentRunId === run.id) return
      if (other.startedAt > run.startedAt || isLiveSubmissionRun(other)) return
      const endedAt = other.endedAt ?? other.updatedAt
      if (endedAt <= until) after = Math.max(after, endedAt)
    })
  return { after, until }
}

/**
 * The submissions among `rows` whose work is still going, so retention never
 * drops the only record a browser can follow or stop that work by. An issue is
 * never one: nothing runs it, and a board keeps its own cards.
 */
export async function liveSubmissionIds(
  rows: readonly BrowserSubmissionRow[]
): Promise<Set<string>> {
  const live = new Set<string>()
  const runs = await readSubmissionRuns(
    rows.flatMap((row) => (row.sessionId ? [row.submissionId] : []))
  )
  for (const [submissionId, run] of runs) {
    if (isLiveSubmissionRun(run)) live.add(submissionId)
  }
  const tasks = rows.filter((row) => row.workKind === "agent-task" && row.workId)
  if (tasks.length > 0) {
    const found = await getDb().agentTasks.bulkGet(tasks.map((row) => row.workId!))
    found.forEach((task, index) => {
      if (!task) return
      const status = browserStatusForAgentTask(task.status)
      // `queued` is a task on a board, which may sit there for months.
      if (status === "running" || status === "needs_input") live.add(tasks[index]!.submissionId)
    })
  }
  return live
}
