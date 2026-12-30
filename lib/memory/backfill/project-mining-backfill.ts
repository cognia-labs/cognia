/**
 * Explicit history backfill for project-context mining.
 *
 * Live mining only sees conversations that happen after it was switched on. A
 * workspace with a year of history behind it therefore starts empty, which is
 * exactly the case the feature exists for. This walks that history.
 *
 * ## What this module is, and is not
 *
 * It is a cursor and a throttle. `enqueueProjectMiningJobs` queues the same
 * windows under the same job kind as a live conversation, so a backfilled claim
 * has identical provenance, identical PII gating, and identical consolidation
 * to one mined live. There is no second miner here and there must never be one.
 *
 * ## Newest first
 *
 * Same reasoning as `backfillChatSearchTextStep`: recent project state is the
 * state most likely to still be true, and a user who started a sweep sees value
 * after the first batch rather than after the last.
 *
 * ## The watermark advances at ENQUEUE, not at completion
 *
 * The plan called for advancing once a batch reached a terminal state. Enqueue
 * turned out to be the correct point and the safer one: a queued
 * `project-mining` row is durable, so a quit between enqueue and mining loses
 * nothing, while a cursor that waits for completion has to remember which
 * sessions were in flight and would re-enqueue them after a crash. Waiting for
 * the previous batch to drain is kept, but purely as a throttle so a sweep
 * cannot flood a queue that drains twenty jobs per tick.
 *
 * ## A session that cannot be read is kept, not skipped
 *
 * The cursor passes it so the rest of the history is not held up, and its id
 * stays on the run. Once the walk is over the run retries those alone, and a
 * run that still cannot read them ends as failed, naming them unfinished. A
 * resume then picks up those sessions and nothing that already succeeded.
 */

import { PROJECT_MINING_RUN_LEASE_TTL_MS, estimateProjectMiningRun } from "@cognia/memory/lifecycle"
import type { ProjectMiningRun, ProjectMiningRunOutcomes } from "@cognia/memory/types"
import type { ChatSession } from "@cognia/agent-config-types"

/** Sessions handed to the miner per step. */
export const BACKFILL_SESSION_BATCH = 5

/**
 * Queue depth above which a step declines to enqueue more.
 *
 * The memory worker drains twenty jobs per thirty-second tick. Letting a sweep
 * run ahead of that would bury a live turn's own extraction behind a thousand
 * historical windows, which is the one thing a background sweep must not do.
 */
export const BACKFILL_PENDING_JOB_CEILING = 40

/** Passes over the unreadable sessions, none of them recovering any, before the run fails. */
export const BACKFILL_UNFINISHED_ATTEMPTS = 3

export type ProjectMiningStepOutcome =
  /** The run is not claimable right now (another window owns it, or it ended). */
  | { kind: "idle" }
  /** The previous batch is still draining. Nothing was enqueued. */
  | { kind: "throttled"; pending: number }
  /** Every historical session was scanned; waiting for queued mining jobs to finish. */
  | { kind: "draining"; pending: number }
  | { kind: "advanced"; sessionsScanned: number; jobsEnqueued: number }
  /** Nothing left to read, and every mining job ended without a permanent failure. */
  | { kind: "finished"; outcomes: ProjectMiningRunOutcomes }
  /** Nothing left to try, with jobs that failed for good or sessions that stayed unreadable. */
  | { kind: "failed"; failed: number; unfinished: number }

type BackfillTranscript = Array<{ id: string; role: string; text: string; parts?: unknown }>

export interface ProjectMiningBackfillDeps {
  /** One page of sessions, newest first, strictly older than the cursor. */
  pageSessions: (input: {
    projectId: string
    beforeCreatedAt?: number
    beforeSessionId?: string
    limit: number
  }) => Promise<ChatSession[]>
  /** The unfinished sessions again. One that is gone, or moved away, is left out. */
  loadSessions: (projectId: string, sessionIds: string[]) => Promise<ChatSession[]>
  /** Null when learning is not allowed for this conversation. */
  loadTranscript: (session: ChatSession) => Promise<BackfillTranscript | null>
  enqueueForSession: (input: {
    session: ChatSession
    runId: string
    transcript: BackfillTranscript
  }) => Promise<number>
  /** Non-terminal `project-mining` rows still attributable to this run. */
  countPendingJobs: (runId: string) => Promise<number>
  /** How the run's settled `project-mining` rows ended. */
  summarizeJobs: (runId: string) => Promise<ProjectMiningRunOutcomes>
  claimRun: (runId: string, workerId: string) => Promise<ProjectMiningRun | undefined>
  advanceRun: (
    runId: string,
    step: {
      cursorCreatedAt?: number
      cursorSessionId?: string
      sessionsScanned: number
      jobsEnqueued: number
      sessionsExcluded?: number
      unfinishedSessionIds?: string[]
      unfinishedAttempts?: number
    }
  ) => Promise<ProjectMiningRun | undefined>
  finishRun: (runId: string, outcomes: ProjectMiningRunOutcomes) => Promise<unknown>
  failRun: (
    runId: string,
    errorCode: string,
    outcomes: ProjectMiningRunOutcomes
  ) => Promise<unknown>
  workerId: string
}

interface SessionBatchResult {
  scanned: number
  excluded: number
  jobsEnqueued: number
  unreadable: string[]
}

async function mineSessions(
  sessions: readonly ChatSession[],
  runId: string,
  deps: ProjectMiningBackfillDeps
): Promise<SessionBatchResult> {
  const result: SessionBatchResult = { scanned: 0, excluded: 0, jobsEnqueued: 0, unreadable: [] }
  for (const session of sessions) {
    try {
      const transcript = await deps.loadTranscript(session)
      if (transcript === null) result.excluded += 1
      else if (transcript.length > 0) {
        result.jobsEnqueued += await deps.enqueueForSession({ session, runId, transcript })
      }
      result.scanned += 1
    } catch {
      result.unreadable.push(session.id)
    }
  }
  return result
}

/**
 * One step of a running backfill.
 *
 * Never throws: a step that dies would strand the lease until it expired, and
 * the user would see a run that says "running" and makes no progress.
 */
export async function stepProjectMiningBackfill(
  runId: string,
  deps: ProjectMiningBackfillDeps
): Promise<ProjectMiningStepOutcome> {
  try {
    return await stepClaimedRun(runId, deps)
  } catch {
    return { kind: "idle" }
  }
}

async function stepClaimedRun(
  runId: string,
  deps: ProjectMiningBackfillDeps
): Promise<ProjectMiningStepOutcome> {
  const run = await deps.claimRun(runId, deps.workerId)
  if (!run) return { kind: "idle" }

  const pending = await deps.countPendingJobs(runId)
  if (pending >= BACKFILL_PENDING_JOB_CEILING) return { kind: "throttled", pending }

  const unfinished = run.unfinishedSessionIds ?? []
  const page = await deps.pageSessions({
    projectId: run.projectId,
    beforeCreatedAt: run.cursorCreatedAt,
    beforeSessionId: run.cursorSessionId,
    limit: BACKFILL_SESSION_BATCH,
  })
  if (page.length > 0) {
    const mined = await mineSessions(page, runId, deps)
    const last = page[page.length - 1]
    await deps.advanceRun(runId, {
      cursorCreatedAt: last.createdAt,
      cursorSessionId: last.id,
      sessionsScanned: mined.scanned,
      jobsEnqueued: mined.jobsEnqueued,
      ...(mined.excluded > 0 ? { sessionsExcluded: mined.excluded } : {}),
      ...(mined.unreadable.length > 0
        ? { unfinishedSessionIds: [...unfinished, ...mined.unreadable] }
        : {}),
    })
    return {
      kind: "advanced",
      sessionsScanned: mined.scanned,
      jobsEnqueued: mined.jobsEnqueued,
    }
  }

  const attempts = run.unfinishedAttempts ?? 0
  if (unfinished.length > 0 && attempts < BACKFILL_UNFINISHED_ATTEMPTS) {
    const batch = unfinished.slice(0, BACKFILL_SESSION_BATCH)
    const mined = await mineSessions(await deps.loadSessions(run.projectId, batch), runId, deps)
    await deps.advanceRun(runId, {
      sessionsScanned: batch.length - mined.unreadable.length,
      jobsEnqueued: mined.jobsEnqueued,
      ...(mined.excluded > 0 ? { sessionsExcluded: mined.excluded } : {}),
      // Behind the rest, so one that never reads cannot hold up the others.
      unfinishedSessionIds: [...unfinished.slice(batch.length), ...mined.unreadable],
      unfinishedAttempts: mined.unreadable.length === batch.length ? attempts + 1 : 0,
    })
    return {
      kind: "advanced",
      sessionsScanned: batch.length - mined.unreadable.length,
      jobsEnqueued: mined.jobsEnqueued,
    }
  }

  if (pending > 0) {
    await deps.advanceRun(runId, { sessionsScanned: 0, jobsEnqueued: 0 })
    return { kind: "draining", pending }
  }

  const outcomes = await deps.summarizeJobs(runId)
  if (outcomes.failed > 0 || unfinished.length > 0) {
    await deps.failRun(
      runId,
      unfinished.length > 0 ? "sessions_unreadable" : "mining_jobs_failed",
      outcomes
    )
    return { kind: "failed", failed: outcomes.failed, unfinished: unfinished.length }
  }
  await deps.finishRun(runId, outcomes)
  return { kind: "finished", outcomes }
}

export interface ProjectMiningCountDeps {
  countSessions: (projectId: string) => Promise<{ total: number; learnable: number }>
  /** Messages in the conversations learning is allowed for. */
  countLearnableMessages: (projectId: string) => Promise<number>
}

/**
 * What a sweep of this workspace would cost, from index walks only.
 *
 * Counts, never bodies. Reading `parts` to measure the work is the read the
 * estimate exists to let the user decide about, and a 500-row page of whole
 * messages is a page of tool outputs and media reference sets.
 *
 * The result is honest in both directions and the dialog should say so:
 * salience rejects some windows before they ever reach a model, while a
 * conversation full of long tool output will exceed the per-message average.
 */
export async function estimateProjectMiningBackfill(
  projectId: string,
  deps: ProjectMiningCountDeps
) {
  const [sessions, messages] = await Promise.all([
    deps.countSessions(projectId),
    deps.countLearnableMessages(projectId),
  ])
  return estimateProjectMiningRun({
    sessions: sessions.total,
    learnableSessions: sessions.learnable,
    messages,
  })
}

export { PROJECT_MINING_RUN_LEASE_TTL_MS }
