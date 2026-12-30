/**
 * What a learning job has to know before it reads a word: whose conversation
 * it is, what may be learned from it today, and how far this learner has got.
 *
 * Queued work outlives the settings it was queued under, so every one of these
 * is asked again when the job runs.
 */

import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import type { MemoryJob } from "@cognia/memory/types"
import type { MemoryExternalContextSource } from "@cognia/memory"
import { resolveMemoryConfig, type MemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import { getSettings } from "@/lib/db/settings"
import { getSession } from "@/lib/db/sessions"
import { resolveCharacterById } from "@/lib/db/characters"
import { getDb } from "@/lib/db/schema"
import { listRecentMessages } from "@/lib/db/messages"
import { listExecutionRuns } from "@/lib/db/execution-runs"
import {
  getLearningProgress,
  moveLearningProgress,
  readLearningTail,
  type LearningKind,
  type LearningPosition,
} from "@/lib/db/learning-progress"
import { appendMemoryAuditEvent, type MemoryJobWriteGuardOptions } from "@/lib/db/memory-governance"
import {
  readProjectMemoryPolicy,
  resolveAgentMemoryPolicy,
  type ResolvedAgentMemoryPolicy,
} from "@/lib/memory/agent-policy"
import { projectMiningMessageText } from "@/lib/memory/write/project-transcript-text"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import { MemoryJobPostponedError, MemoryJobTerminalError } from "./job-errors"
import {
  learningTranscript,
  learningWindow,
  type LearningExchange,
  type LearningTranscriptMessage,
} from "./learning-window"
import { LEARNING_QUIET_MS } from "./enqueue-turn-memory"

export interface JobLearningContext {
  settings: AppSettings
  session: ChatSession
  config: MemoryConfig
  /** What may be learned from a stretch that draws on `externalContext`. */
  policyFor: (externalContext: readonly MemoryExternalContextSource[]) => ResolvedAgentMemoryPolicy
}

const LEARNER_OF_JOB: Partial<Record<MemoryJob["kind"], LearningKind>> = {
  "turn-extraction": "facts",
  "session-distill": "episodes",
  "project-mining": "project",
}

/** Move the job's learner past a message that is still there. */
async function moveLearnerPast(job: MemoryJob, messageId: string | undefined): Promise<void> {
  const kind = LEARNER_OF_JOB[job.kind]
  if (!kind || !job.sessionId || !messageId || job.runId) return
  const message = await getDb().messages.get(messageId)
  if (message?.sessionId !== job.sessionId) return
  await moveLearningProgress(job.sessionId, kind, message)
}

/**
 * Load the conversation a job learns from, or end the job.
 *
 * Work queued under another workspace, or from before learning was switched
 * off, is passed over as well as refused: the position moves, so the next job
 * does not bring it back.
 */
export async function loadLearningContext(job: MemoryJob): Promise<JobLearningContext> {
  if (!job.sessionId) throw new MemoryJobTerminalError("session_missing")
  const [settings, session] = await Promise.all([getSettings(), getSession(job.sessionId)])
  if (!settings || !session) throw new MemoryJobTerminalError("session_unavailable")
  const moved =
    job.projectId !== undefined && job.projectId !== session.projectId
      ? "project_changed"
      : job.characterId !== undefined && job.characterId !== session.characterId
        ? "character_changed"
        : undefined
  if (moved) {
    await moveLearnerPast(job, job.checkpoint?.lastMessageId)
    throw new MemoryJobTerminalError(moved)
  }

  const config = resolveMemoryConfig(settings.memory)
  const [character, project] = await Promise.all([
    session.characterId
      ? resolveCharacterById(session.characterId).catch(() => undefined)
      : undefined,
    session.projectId
      ? getDb()
          .projects.get(session.projectId)
          .catch(() => undefined)
      : undefined,
  ])
  const policyFor = (externalContext: readonly MemoryExternalContextSource[]) =>
    resolveAgentMemoryPolicy({
      config,
      session,
      agentPolicy: character?.memoryPolicy,
      projectPolicy: readProjectMemoryPolicy(project),
      externalContext,
    })
  const policy = policyFor([])
  if (!mayLearn(job, policy)) {
    const [last] = await listRecentMessages(session.id, 1)
    await moveLearnerPast(job, last?.id)
    await appendMemoryAuditEvent({
      action: "learn-denied",
      sessionId: session.id,
      reason: policy.learnReason,
      metadata: { recoveredJob: true },
    })
    throw new MemoryJobTerminalError("learning_denied")
  }
  return {
    settings,
    session,
    config: { ...config, learnFromChats: policy.canLearnSession },
    policyFor,
  }
}

/** The history backfill and the quiet-time learners do not need the per-turn switch. */
export function mayLearn(
  job: Pick<MemoryJob, "kind" | "scope">,
  policy: ResolvedAgentMemoryPolicy
): boolean {
  const allowed = job.kind === "turn-extraction" ? policy.canAutoLearn : policy.canLearnSession
  return allowed && policy.writableScopes.includes(job.scope)
}

/** When the turn now running in this conversation started, if there is one. */
async function liveTurnStartedAt(sessionId: string): Promise<number | undefined> {
  // The latest one alone: a turn that never ended must not hold up every later one.
  const [run] = await listExecutionRuns({ sessionId, kinds: ["agent-turn"], limit: 1 })
  return run && ["queued", "running", "waiting"].includes(run.status) ? run.startedAt : undefined
}

export interface UnreadConversation {
  exchanges: LearningExchange<LearningTranscriptMessage>[]
  /** Hash of each message as it was read, for the write that depends on it. */
  sourceHashes: ReadonlyMap<string, string>
}

/**
 * What this job's learner has not read yet.
 *
 * `whenQuiet` puts the job off while a turn is running. Otherwise that turn is
 * left for the job its end will queue.
 */
export async function readUnread(
  job: MemoryJob,
  session: ChatSession,
  options: { whenQuiet: boolean }
): Promise<UnreadConversation> {
  const live = await liveTurnStartedAt(session.id)
  if (options.whenQuiet && live !== undefined) {
    throw new MemoryJobPostponedError(Date.now() + LEARNING_QUIET_MS)
  }
  // A person asked for this one again: the same stretch, wherever the learner
  // is by now.
  const retried = job.retryOfJobId ? job.checkpoint : undefined
  const position = retried
    ? await positionOf(session.id, retried.firstMessageId)
    : await getLearningProgress(session.id, LEARNER_OF_JOB[job.kind]!)
  const messages = await readLearningTail(session.id, position)
  const window = learningWindow(
    learningTranscript(messages),
    position,
    retried ? { messageId: retried.lastMessageId } : { before: live }
  )
  if (!window.ok) throw new MemoryJobTerminalError(window.code)
  return {
    exchanges: window.exchanges,
    sourceHashes: new Map(messages.map((message) => [message.id, hashLearningSource(message)])),
  }
}

/** The position just before a message. */
async function positionOf(sessionId: string, messageId: string): Promise<LearningPosition> {
  const message = await getDb().messages.get(messageId)
  if (message?.sessionId !== sessionId) throw new MemoryJobTerminalError("source_missing")
  return { lastMessageId: null, lastMessageAt: message.createdAt - 1 }
}

export function hashLearningSource(message: {
  role: string
  parts?: readonly unknown[]
  metadata?: unknown
}): string {
  const marks = (message.metadata as { personalMarks?: unknown } | undefined)?.personalMarks ?? null
  return hashContent(
    JSON.stringify([message.role, projectMiningMessageText(message.parts ?? []), marks])
  )
}

/** The checks every canonical write of a learning job repeats in its transaction. */
export function learningWriteGuard(
  job: MemoryJob,
  session: ChatSession,
  sourceHashes: ReadonlyMap<string, string>
): MemoryJobWriteGuardOptions {
  return {
    expectedSourceHashes: sourceHashes,
    projectMessage: hashLearningSource,
    projectId: job.projectId ?? session.projectId,
    characterId: job.characterId ?? session.characterId,
  }
}
