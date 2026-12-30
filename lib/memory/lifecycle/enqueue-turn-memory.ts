/**
 * Queue what a finished turn leaves to be learned.
 *
 * Runs on every host and for every engine: it reads the conversation, the
 * settings and each learner's position from Dexie, so no caller has to know
 * what a turn looked like. Nothing is learned here. `processMemoryJob` does
 * that, from the same position, whenever the job comes due.
 */

import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import { getSettings } from "@/lib/db/settings"
import { getSession } from "@/lib/db/sessions"
import { resolveCharacterById } from "@/lib/db/characters"
import { listRecentMessages } from "@/lib/db/messages"
import { getDb } from "@/lib/db/schema"
import {
  enqueueLearningJob,
  listLearningProgress,
  moveLearningProgress,
  readLearningTail,
  startLearningProgress,
  type LearningKind,
  type LearningProgressRow,
} from "@/lib/db/learning-progress"
import { appendMemoryAuditEvent, type MemoryJobDraft } from "@/lib/db/memory-governance"
import { resolveMemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import { readProjectMemoryPolicy, resolveAgentMemoryPolicy } from "@/lib/memory/agent-policy"
import {
  auditMemoryScopeRefusal,
  resolveMemoryWriteTarget,
} from "@/lib/memory/scope/resolve-write-target"
import { resolveMemoryAgentNamespace } from "@/lib/memory/twin-namespace"
import {
  enqueueDailyClaimRevalidation,
  enqueueDailyLifecycleSweep,
  enqueueDailyVectorReconcile,
} from "@/lib/memory/lifecycle/enqueue-reconcile"
import {
  firstUnread,
  learningTranscript,
  positionBefore,
  type LearningTranscriptMessage,
} from "@/lib/memory/lifecycle/learning-window"

/** How long a conversation has to stay quiet before it is read as a whole. */
export const LEARNING_QUIET_MS = 10 * 60_000

/** One question and one answer hold nothing yet that is worth an episode. */
const MIN_REPLIES_FOR_EPISODES = 2

export interface EnqueueTurnMemoryInput {
  sessionId: string
  /** How the turn ended. One that did not complete is learned from once the conversation is quiet. */
  outcome?: "completed" | "failed" | "cancelled"
  endedAt?: number
  /** Settings the caller already has. Omitted, they are read from Dexie. */
  settings?: AppSettings
  /** False when the conversation has a memory switch of its own, as rooms do, and it is off. */
  learn?: boolean
}

export type EnqueueTurnMemoryResult =
  | { enqueued: true; jobIds: string[] }
  | {
      enqueued: false
      reason:
        | "settings_unavailable"
        | "disabled"
        | "session_missing"
        | "inbound"
        | "learn_denied"
        | "scope_denied"
        | "nothing_new"
    }

/** What was said while learning was off is not learned once it is on again. */
async function passOver(sessionId: string, rows: readonly LearningProgressRow[]): Promise<void> {
  if (rows.length === 0) return
  const [last] = learningTranscript(await listRecentMessages(sessionId, 1))
  if (!last) return
  for (const row of rows) await moveLearningProgress(sessionId, row.kind, last)
}

export async function enqueueTurnMemory(
  input: EnqueueTurnMemoryInput
): Promise<EnqueueTurnMemoryResult> {
  const { sessionId } = input
  const settings = input.settings ?? (await getSettings().catch(() => undefined))
  if (!settings) return { enqueued: false, reason: "settings_unavailable" }
  const session = await getSession(sessionId)
  if (!session) return { enqueued: false, reason: "session_missing" }
  // A connector conversation is other people's words.
  const { sessionProvenance } = await import("@/lib/memory/write/run-memory-extraction")
  const provenance = sessionProvenance(session)
  if (provenance === "inbound") return { enqueued: false, reason: "inbound" }

  const progress = await listLearningProgress(sessionId)
  const rows = Object.values(progress)
  const config = resolveMemoryConfig(settings.memory)
  if (!config.enabled || config.temporary) {
    await passOver(sessionId, rows)
    return { enqueued: false, reason: "disabled" }
  }
  // The upkeep of stored memory only uses the turn as its clock. Whether this
  // conversation may be learned from makes no difference to it.
  if (config.compactColdEpisodic || config.dedupColdClusters) await enqueueDailyLifecycleSweep()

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
  // Whether a stretch quotes outside material is judged when it is read.
  const policy = resolveAgentMemoryPolicy({
    config,
    session,
    agentPolicy: character?.memoryPolicy,
    projectPolicy: readProjectMemoryPolicy(project),
  })
  const allowed = policy.canAutoLearn && input.learn !== false
  await appendMemoryAuditEvent({
    action: allowed ? "learn-allowed" : "learn-denied",
    sessionId,
    reason: policy.canAutoLearn && !allowed ? "disabled_for_chat" : policy.learnReason,
  }).catch(() => undefined)
  if (!allowed) {
    await passOver(sessionId, rows)
    return { enqueued: false, reason: "learn_denied" }
  }

  const agentId = resolveMemoryAgentNamespace({
    twinId: character?.twinId,
    characterId: session.characterId,
  })
  const target = await resolveMemoryWriteTarget({
    configured: config.scopeDefault,
    policy,
    session,
    agentId,
  })
  if (!target.ok) {
    await auditMemoryScopeRefusal({ sessionId, attempted: target.attempted, surface: "turn" })
    await passOver(sessionId, rows)
    return { enqueued: false, reason: "scope_denied" }
  }

  await enqueueDailyVectorReconcile()
  if (config.mineProjectContext) await enqueueDailyClaimRevalidation()

  const minesProject = Boolean(
    config.mineProjectContext && session.projectId && policy.writableScopes.includes("workspace")
  )
  if (!minesProject && progress.project) await passOver(sessionId, [progress.project])

  const oldest = rows.sort((left, right) => left.lastMessageAt - right.lastMessageAt)[0]
  const transcript = learningTranscript(await readLearningTail(sessionId, oldest))
  const start = transcript[firstUnread(transcript, undefined)]
  if (!start) return { enqueued: false, reason: "nothing_new" }

  // A learner new to this conversation starts with the turn that just ended.
  // Reading what came before it is the history backfill's to offer.
  const kinds: LearningKind[] = ["facts", "episodes", ...(minesProject ? ["project" as const] : [])]
  const newcomers = kinds.filter((kind) => !progress[kind])
  for (const kind of newcomers) {
    await startLearningProgress(sessionId, kind, positionBefore(transcript, start))
  }
  const positions = newcomers.length > 0 ? await listLearningProgress(sessionId) : progress

  const endedAt = input.endedAt ?? Date.now()
  const quietAt = endedAt + LEARNING_QUIET_MS
  const settledAt = (input.outcome ?? "completed") === "completed" ? endedAt : quietAt
  const jobIds: string[] = []
  const personal = {
    sessionId,
    projectId: session.projectId,
    characterId: session.characterId,
    agentId: target.scope === "agent" ? agentId : undefined,
    scope: target.scope,
    provenance,
    evidenceIds: [],
  }

  const factsUnread = unreadStretch(transcript, positions.facts, session)
  if (factsUnread) {
    const job = await enqueueLearningJob(
      learningDraft("turn-extraction", personal, factsUnread),
      settledAt
    )
    jobIds.push(job.id)
  }

  const episodesUnread = unreadStretch(transcript, positions.episodes, session)
  const replies = transcript.filter((message) => message.role === "assistant").length
  if (episodesUnread && replies >= MIN_REPLIES_FOR_EPISODES) {
    const job = await enqueueLearningJob(
      learningDraft("session-distill", personal, episodesUnread),
      quietAt
    )
    jobIds.push(job.id)
  }

  if (minesProject) {
    const { enqueueConversationMining } = await import("@/lib/memory/write/project-mining-enqueue")
    const jobs = await enqueueConversationMining({
      sessionId,
      projectId: session.projectId!,
      characterId: session.characterId,
      transcript,
      transcriptRevision: session.transcriptRevision,
      position: positions.project,
      provenance,
      filledAt: settledAt,
      quietAt,
    })
    jobIds.push(...jobs.map((job) => job.id))
  }

  return jobIds.length > 0 ? { enqueued: true, jobIds } : { enqueued: false, reason: "nothing_new" }
}

type LearningCheckpoint = NonNullable<MemoryJobDraft["checkpoint"]>

/**
 * The messages after a position, when a person wrote any of them: an
 * automation's prompt and the reply to it say nothing about anyone.
 */
function unreadStretch(
  transcript: readonly LearningTranscriptMessage[],
  position: LearningProgressRow | undefined,
  session: Pick<ChatSession, "transcriptRevision">
): LearningCheckpoint | undefined {
  const unread = transcript.slice(firstUnread(transcript, position))
  if (!unread.some((message) => message.byPerson && message.text.trim())) return undefined
  return {
    transcriptRevision: session.transcriptRevision ?? 0,
    firstMessageId: unread[0]!.id,
    lastMessageId: unread.at(-1)!.id,
    messageCount: unread.length,
  }
}

function learningDraft(
  kind: "turn-extraction" | "session-distill",
  owner: Omit<MemoryJobDraft, "dedupeKey" | "kind" | "checkpoint"> & { sessionId: string },
  checkpoint: LearningCheckpoint
): MemoryJobDraft & { sessionId: string } {
  const { firstMessageId, lastMessageId, messageCount } = checkpoint
  return {
    ...owner,
    kind,
    checkpoint,
    dedupeKey: `${kind}:${owner.sessionId}:${firstMessageId}:${lastMessageId}:${messageCount}`,
  }
}
