/**
 * Which transcript windows earn a `project-mining` job, and how they are queued.
 *
 * WHY WINDOWS AND NOT TURNS. Enqueuing one job per turn would roughly double the
 * memory job volume of every project conversation, against a drain budget of 20
 * jobs per 30s tick. Windows are ~12 messages wide, so a live session produces a
 * job roughly every ten turns instead of every turn.
 *
 * WHY THE LAST WINDOW WAITS. It keeps growing while the conversation goes on.
 * Its job is queued for when the conversation has been quiet for a while, and
 * each turn moves the end of that one job instead of adding another.
 *
 * A live conversation is cut from the project learner's position, a backfill
 * from the start of the transcript. Window identity is message-id based, so
 * queuing a finished window again reuses its row.
 */

import {
  buildProjectMiningWindows,
  DEFAULT_WINDOW_OVERLAP,
  type ProjectMiningWindow,
  type ProjectWindowMessage,
  assessProjectSalience,
} from "@cognia/memory/write"
import { enqueueMemoryJob, type MemoryPersistenceScope } from "@/lib/db/memory-governance"
import {
  enqueueLearningJob,
  moveLearningProgress,
  type LearningPosition,
} from "@/lib/db/learning-progress"
import { firstUnread, type LearningTranscriptMessage } from "@/lib/memory/lifecycle/learning-window"
import { projectMiningMessageText } from "@/lib/memory/write/project-transcript-text"
import type { MemoryProvenance, MemoryScope } from "@cognia/plugin-contract/types/memory/memory"
import type { MemoryJob, MemoryJobCheckpoint } from "@cognia/memory/types"

/**
 * The messages that say anything, with the text the miner reads: tool output
 * included. Cutting windows on the shorter search projection would let one
 * budgeted at ~6000 tokens arrive at the model several times that size.
 */
export function minableMessages<T extends ProjectWindowMessage>(transcript: readonly T[]): T[] {
  return transcript
    .map((message) =>
      message.parts ? { ...message, text: projectMiningMessageText(message.parts) } : message
    )
    .filter((message) => message.text.trim())
}

/**
 * Windows worth a model call, in transcript order.
 *
 * Salience is applied HERE rather than inside the job so a window that will
 * never produce anything never becomes a queue row at all — the queue is the
 * scarce resource, not the salience check.
 */
export function selectProjectMiningWindows(
  transcript: readonly ProjectWindowMessage[]
): ProjectMiningWindow[] {
  return buildProjectMiningWindows(minableMessages(transcript)).filter(
    (window) => assessProjectSalience({ messages: window.messages }).salient
  )
}

/** The checkpoint that pins a mining job to its window. */
export function projectMiningCheckpoint(
  window: ProjectMiningWindow,
  transcriptRevision: number | undefined
): MemoryJobCheckpoint {
  return {
    transcriptRevision: transcriptRevision ?? 0,
    firstMessageId: window.firstMessageId,
    lastMessageId: window.lastMessageId,
    messageCount: window.messages.length,
  }
}

/**
 * Dedupe key for one window.
 *
 * Ends in `:<count>` so a row that lost its `checkpoint` still resolves in
 * `resolveJobTranscriptWindow`.
 *
 * `runId` is reserved for history backfill, which stamps its own prefix so a
 * cancelled run can withdraw its still-queued jobs with one prefix scan of the
 * existing `dedupeKey` index.
 */
export function projectMiningDedupeKey(params: {
  sessionId: string
  window: ProjectMiningWindow
  runId?: string
}): string {
  const scope = params.runId ? `project-mining:${params.runId}` : "project-mining"
  return `${scope}:${params.sessionId}:${params.window.firstMessageId}:${params.window.lastMessageId}:${params.window.messages.length}`
}

export interface EnqueueProjectMiningJobsParams {
  sessionId: string
  projectId: string
  transcript: readonly ProjectWindowMessage[]
  transcriptRevision?: number
  scope: MemoryScope
  characterId?: string
  agentId?: string
  provenance: MemoryProvenance
  /** Set by history backfill so its jobs can be withdrawn as a group. */
  runId?: string
  /** Optional transaction scope when enqueuing inside a multi-table guard. */
  persistenceScope?: MemoryPersistenceScope
}

/**
 * Queue a mining job for every salient window. Returns the queued (or reused)
 * rows.
 *
 * Every window is tried, and then the first failure is thrown: the caller has
 * to know that part of the conversation is not queued, or it records the whole
 * of it as handled. Queuing again reuses the rows that did get in.
 */
export async function enqueueProjectMiningJobs(
  params: EnqueueProjectMiningJobsParams
): Promise<MemoryJob[]> {
  if (!params.projectId || !params.sessionId) return []
  const windows = selectProjectMiningWindows(params.transcript)
  if (windows.length === 0) return []

  const queued: MemoryJob[] = []
  const failures: unknown[] = []
  for (const window of windows) {
    try {
      const job = await enqueueMemoryJob(
        {
          dedupeKey: projectMiningDedupeKey({
            sessionId: params.sessionId,
            window,
            runId: params.runId,
          }),
          kind: "project-mining",
          ...(params.runId ? { runId: params.runId } : {}),
          checkpoint: projectMiningCheckpoint(window, params.transcriptRevision),
          sessionId: params.sessionId,
          projectId: params.projectId,
          characterId: params.characterId,
          agentId: params.scope === "agent" ? params.agentId : undefined,
          scope: params.scope,
          provenance: params.provenance,
          // Mining evidence is per-CLAIM and cannot exist yet — the rows are
          // written by the worker once consolidation has produced memory ids.
          evidenceIds: [],
        },
        {
          reuseCompleted: true,
          ...(params.persistenceScope ? { scope: params.persistenceScope } : {}),
        }
      )
      queued.push(job)
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw failures[0]
  return queued
}

export interface EnqueueConversationMiningParams {
  sessionId: string
  projectId: string
  characterId?: string
  /** The end of the conversation, reaching back a little before `position`. */
  transcript: readonly LearningTranscriptMessage[]
  transcriptRevision?: number
  position: LearningPosition | undefined
  provenance: MemoryProvenance
  /** When a window that is full may run. */
  filledAt: number
  /** When the last one, still growing, may run. */
  quietAt: number
}

/**
 * The windows after `unread`, each starting a little before what it adds. The
 * first repeats less when it would otherwise be full before the first unread
 * message.
 */
function unreadWindows(
  messages: readonly LearningTranscriptMessage[],
  unread: number
): ProjectMiningWindow[] {
  const next = messages[unread]
  if (!next) return []
  for (let repeated = Math.min(DEFAULT_WINDOW_OVERLAP, unread); repeated > 0; repeated -= 1) {
    const windows = buildProjectMiningWindows(messages.slice(unread - repeated))
    if (windows[0]?.messages.some((message) => message.id === next.id)) return windows
  }
  return buildProjectMiningWindows(messages.slice(unread))
}

/**
 * Queue a live conversation's windows from the project learner's position, and
 * move that position past the ones that need no job: full of small talk, or
 * mined while an earlier one was still failing.
 */
export async function enqueueConversationMining(
  params: EnqueueConversationMiningParams
): Promise<MemoryJob[]> {
  const messages = minableMessages(params.transcript)
  const windows = unreadWindows(messages, firstUnread(messages, params.position))
  const jobs: MemoryJob[] = []
  let handled: string | undefined
  let contiguous = true
  for (const [index, window] of windows.entries()) {
    const filled = index < windows.length - 1
    if (!assessProjectSalience({ messages: window.messages }).salient) {
      if (filled && contiguous) handled = window.lastMessageId
      continue
    }
    const job = await enqueueLearningJob(
      {
        dedupeKey: projectMiningDedupeKey({ sessionId: params.sessionId, window }),
        kind: "project-mining",
        checkpoint: projectMiningCheckpoint(window, params.transcriptRevision),
        sessionId: params.sessionId,
        projectId: params.projectId,
        characterId: params.characterId,
        scope: "workspace",
        provenance: params.provenance,
        evidenceIds: [],
      },
      filled ? params.filledAt : params.quietAt
    )
    if (job.status === "succeeded" || job.status === "no_output") {
      if (contiguous) handled = window.lastMessageId
    } else {
      contiguous = false
      jobs.push(job)
    }
  }
  const last = messages.find((message) => message.id === handled)
  if (last) await moveLearningProgress(params.sessionId, "project", last)
  return jobs
}
