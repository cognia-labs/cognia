/**
 * Mining one window of a conversation for facts about its project.
 *
 * The window was cut when the job was queued. A live conversation's is read
 * from the project learner's position on, and moves that position once what it
 * taught is stored; a history backfill's stands on its own.
 */

import type { UIMessage } from "ai"
import { hasUntrustedMemoryContext } from "@cognia/memory"
import type { MemoryEvidence, MemoryJob } from "@cognia/memory/types"
import {
  classifySensitiveMemoryTopic,
  consolidationAuditAction,
  consolidationCorroboratedId,
  consolidationOpMemoryId,
  DEFAULT_WINDOW_OVERLAP,
  detectMemoryExternalContext,
  parseAttachmentEvidenceSourceId,
  type ConsolidationOp,
  type MemoryConsolidationNamespace,
} from "@cognia/memory/write"
import {
  getLearningProgress,
  moveLearningProgress,
  type LearningPosition,
} from "@/lib/db/learning-progress"
import { updateMemory } from "@/lib/db/memories"
import {
  addMemoryWitnesses,
  appendMemoryAuditEvent,
  MemoryJobWriteError,
  withMemoryJobWrite,
  type MemoryJobWriteGuardOptions,
} from "@/lib/db/memory-governance"
import { listMessages } from "@/lib/db/messages"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"
import { withConsolidationTarget } from "@/lib/memory/write/guarded-consolidation-write"
import { minableMessages } from "@/lib/memory/write/project-mining-enqueue"
import { projectMiningMessageText } from "@/lib/memory/write/project-transcript-text"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import {
  isFinalUnreadableReply,
  MemoryJobProcessingError,
  MemoryJobTerminalError,
} from "./job-errors"
import {
  hashLearningSource,
  learningWriteGuard,
  loadLearningContext,
  mayLearn,
} from "./job-learning-context"
import type { MemoryJobProcessOutcome } from "./job-worker"
import { firstUnread, type LearningMessage } from "./learning-window"
import { resolveJobTranscriptWindow } from "./transcript-window"

/**
 * Compose the job's own result code with the transcript-window outcome, so a
 * recovered job that ran against a session whose revision had already advanced
 * is distinguishable in the console from one that replayed a pristine window.
 * `resultCode` is a free-form diagnostic string (`SAFE_IDENTIFIER` in the backup
 * sanitizer permits `:`), so the composed form round-trips through export.
 */
function withWindowOutcome(base: string, windowResultCode: string | undefined): string {
  return windowResultCode ? `${base}:${windowResultCode}` : base
}

interface ClaimOutcomeInput {
  job: MemoryJob
  operation: ConsolidationOp
  contaminationState: "clean" | "external-context"
  allowSensitiveTopics?: boolean
  transcriptRevision?: number
  roleByMessageId: ReadonlyMap<string, string>
  excerpts: ReadonlyMap<string, string> | undefined
  toolExcerpts?: ReadonlyMap<string, string>
}

const isAttachmentDerived = (operation: ConsolidationOp) =>
  claimOf(operation)?.evidence?.some((reference) => reference.kind === "file")

function claimOf(operation: ConsolidationOp) {
  return "candidate" in operation ? operation.candidate?.projectClaim : undefined
}

/** One piece of evidence per citation of the claim, each naming the message it is in. */
function claimWitnesses(input: ClaimOutcomeInput) {
  return (claimOf(input.operation)?.evidence ?? []).flatMap((reference) => {
    // `code-location` is checkable in principle but not on every shell, so it
    // is recorded with strategy `none` and contributes no support. See ADR
    // deviation #4 in the plan: making it real needs a batched native stat.
    const attachment =
      reference.kind === "file" ? parseAttachmentEvidenceSourceId(reference.sourceId) : undefined
    if (reference.kind === "file" && !attachment) return []
    const messageId =
      attachment?.messageId ??
      (reference.kind === "code-location"
        ? undefined
        : reference.kind === "message"
          ? reference.sourceId
          : reference.sourceId.slice(0, reference.sourceId.lastIndexOf(":")))
    const toolExcerpt =
      reference.kind === "tool-result" ? input.toolExcerpts?.get(reference.sourceId) : undefined
    const excerpt =
      toolExcerpt ??
      (attachment
        ? input.excerpts?.get(reference.sourceId)
        : messageId
          ? input.excerpts?.get(messageId)
          : undefined)
    return [
      {
        kind: reference.kind,
        sourceId: reference.sourceId,
        sessionId: input.job.sessionId,
        messageId,
        sourceRole: attachment
          ? undefined
          : normalizeSourceRole(messageId ? input.roleByMessageId.get(messageId) : undefined),
        excerptHash: excerpt !== undefined ? hashContent(excerpt) : undefined,
        contaminationState: attachment ? ("external-context" as const) : input.contaminationState,
        reviewed: false,
        sourceRevision: input.transcriptRevision,
        validationStrategy:
          reference.kind === "file"
            ? ("attachment-content-hash" as const)
            : reference.kind === "message"
              ? ("message-presence" as const)
              : reference.kind === "tool-result"
                ? toolExcerpt !== undefined
                  ? ("tool-output-hash" as const)
                  : ("tool-result-hash" as const)
                : ("none" as const),
      },
    ]
  })
}

/**
 * Persist the governance trail for one mined claim: the row patch, one evidence
 * row per citation, and the audit event. A claim that restates one already
 * remembered only adds its evidence: a second source for it, not an edit.
 *
 * Evidence rows are written HERE and not by the consolidator because a claim's
 * evidence can only be attached once `persist` has produced a memory id. The
 * `messageId` on each row is what lets deletion of a source message find and
 * revoke the claims that depended on it.
 */
async function recordProjectClaimOutcome(input: ClaimOutcomeInput): Promise<void> {
  const { job, operation } = input
  const confirmedId = consolidationCorroboratedId(operation)
  if (confirmedId) {
    await addMemoryWitnesses(confirmedId, claimWitnesses(input))
    return
  }
  const memoryId = consolidationOpMemoryId(operation)
  const auditAction = consolidationAuditAction(operation)
  if (!memoryId || !auditAction) return

  const candidateText =
    operation.op === "ADD" || operation.op === "CONFLICT" || operation.op === "QUARANTINE"
      ? (operation.memory.text ?? operation.candidate?.text ?? "")
      : operation.op === "UPDATE"
        ? (operation.candidate?.text ?? "")
        : ""
  const topic = classifySensitiveMemoryTopic(candidateText)
  const quarantineSensitive = topic.sensitive && !input.allowSensitiveTopics
  const attachmentDerived = isAttachmentDerived(operation)
  await updateMemory(memoryId, {
    evidenceState: "supported",
    reviewStatus: operation.op === "CONFLICT" ? "conflict" : "unreviewed",
    contaminationState: attachmentDerived ? "external-context" : input.contaminationState,
    sensitivity: topic.sensitive ? "sensitive" : "normal",
    ...(attachmentDerived || quarantineSensitive ? { trustState: "quarantined" as const } : {}),
  })
  await addMemoryWitnesses(memoryId, claimWitnesses(input))
  await appendMemoryAuditEvent({
    action: auditAction,
    memoryId,
    sessionId: job.sessionId,
    reason: "project_mining",
  })
}

function normalizeSourceRole(role: string | undefined): MemoryEvidence["sourceRole"] {
  return role === "user" || role === "assistant" || role === "system" || role === "tool"
    ? role
    : undefined
}

/**
 * The backfill run that queued this window, or null for a live-mined one.
 *
 * `project-mining:<runId>:<sessionId>:<first>:<last>:<count>` for a run, and
 * `project-mining:<sessionId>:<first>:<last>:<count>` otherwise. The two are
 * told apart by field count, not by pattern-matching the id, so a session id
 * that happens to look like a run id cannot be misread.
 */
export function projectMiningRunIdOf(
  dedupeKey: string | undefined,
  runId?: string,
  sessionId?: string
): string | null {
  if (runId) return runId
  if (!dedupeKey || !dedupeKey.startsWith("project-mining:")) return null
  if (sessionId) {
    // Live-mined key: `project-mining:<sessionId>:<first>:<last>:<count>`
    if (dedupeKey.startsWith(`project-mining:${sessionId}:`)) return null
    // Legacy backfill key: `project-mining:<runId>:<sessionId>:<first>:<last>:<count>`
    const marker = `:${sessionId}:`
    const rest = dedupeKey.slice("project-mining:".length)
    const idx = rest.indexOf(marker)
    if (idx > 0) return rest.slice(0, idx)
  }
  // Message ids such as `session-peer:<id>` contain a colon; collapse that
  // known prefix before counting the 6-field backfill key format.
  const normalized = dedupeKey.replaceAll(":session-peer:", ":session-peer_")
  const parts = normalized.split(":")
  if (parts[0] !== "project-mining") return null
  return parts.length === 6 ? parts[1]! : null
}

/** The memory an operation changed or, for a restated claim, confirmed. */
const recordedIdOf = (operation: ConsolidationOp) =>
  consolidationCorroboratedId(operation) ??
  (consolidationAuditAction(operation) ? consolidationOpMemoryId(operation) : undefined)

interface MiningMessage extends LearningMessage {
  text: string
}

interface MiningWindow {
  messages: MiningMessage[]
  resultCode?: string
  /** Every message before this window has been handled, so the position may move over it. */
  followsPosition: (position: LearningPosition | undefined) => boolean
}

/**
 * The job's window as it reads now. A live conversation's is cut down to what
 * the learner has not read, with the same small repeat in front as any window.
 */
function resolveMiningWindow(
  job: MemoryJob,
  stored: readonly UIMessage[],
  transcriptRevision: number | undefined,
  position: LearningPosition | undefined
): MiningWindow {
  const transcript: MiningMessage[] = stored.map((message) => ({
    id: message.id,
    role: message.role,
    createdAt: messageCreatedAt(message),
    parts: message.parts,
    // Tool output included: a project's verified outcomes and gotchas live in
    // what Read/Bash/Grep returned, not in the assistant's summary of it.
    text: projectMiningMessageText(message.parts),
  }))
  // Windows are counted in messages that say something. One without text, an
  // image say, still belongs to the window it falls in and may taint it.
  const minable = minableMessages(transcript)
  const window = resolveJobTranscriptWindow(job, minable, transcriptRevision)
  if (!window.ok) {
    // Terminal codes mean the window can never resolve again (its messages were
    // deleted, or the slice no longer describes the conversation it was mined
    // from). Burning the retry budget on those is pure waste.
    throw window.terminal
      ? new MemoryJobTerminalError(window.code)
      : new MemoryJobProcessingError(window.code)
  }
  const unread = position ? firstUnread(window.transcript, position) : 0
  const kept = window.transcript.slice(Math.max(0, unread - DEFAULT_WINDOW_OVERLAP))
  const at = (message: MiningMessage) => transcript.findIndex(({ id }) => id === message.id)
  const start = minable.findIndex(({ id }) => id === window.transcript[0]!.id)
  return {
    messages:
      unread >= window.transcript.length
        ? []
        : transcript.slice(at(kept[0]!), at(kept.at(-1)!) + 1),
    resultCode: window.resultCode,
    followsPosition: (current) => current !== undefined && firstUnread(minable, current) >= start,
  }
}

/**
 * The stored timestamp `rowToUIMessage` stashes in metadata. It feeds a claim's
 * `observedAt`, whose purpose is to keep "when the evidence happened" separate
 * from "when we learned it", so the clock never stands in for it.
 */
function messageCreatedAt(message: UIMessage): number {
  return Number((message.metadata as { createdAt?: number } | undefined)?.createdAt ?? 0)
}

export async function processProjectMining(job: MemoryJob): Promise<MemoryJobProcessOutcome> {
  const context = await loadLearningContext(job)
  const { session, config } = context
  const projectId = job.projectId ?? session.projectId
  // A claim with no workspace has nowhere to be recalled from; retrying cannot
  // produce one, so this is terminal rather than a burned retry budget.
  if (!projectId) throw new MemoryJobTerminalError("project_missing")
  const runId = projectMiningRunIdOf(job.dedupeKey, job.runId, job.sessionId)

  const [{ getDb }, { allRootPaths }] = await Promise.all([
    import("@/lib/db/schema"),
    import("@/lib/workspace/roots"),
  ])
  const db = getDb()
  if (runId && db.projectMiningRuns) {
    const run = await db.projectMiningRuns.get(runId).catch(() => undefined)
    if (run?.status === "paused") {
      throw new MemoryJobWriteError("run_paused")
    }
    if (run && run.status !== "running" && run.status !== "queued") {
      throw new MemoryJobTerminalError("job_claim_lost")
    }
  }
  // Roots feed path normalization. A workspace row that has gone missing is not
  // fatal — mining proceeds with no roots, which only means in-root absolute
  // paths are not rewritten and the identifying-path gate refuses the window.
  const project = await db.projects.get(projectId).catch(() => undefined)

  // A backfill and a window a person asked for again are read as they were cut.
  const isLive = !runId && !job.retryOfJobId
  const stored = await listMessages(session.id)
  const window = resolveMiningWindow(
    job,
    stored,
    session.transcriptRevision,
    isLive ? await getLearningProgress(session.id, "project") : undefined
  )
  if (window.messages.length === 0) {
    return { status: "no_output", resultCode: "already_processed" }
  }
  // The job has no personal reader, so messages marked for one stay out.
  const windowIds = new Set(window.messages.map((message) => message.id))
  const windowMessages = stored.filter((message) => windowIds.has(message.id))
  const history = await preparePersonalHistory(undefined, windowMessages, { session })
  const withheld = new Set(history.withheldMessageIds)
  const messages = window.messages.filter((message) => !withheld.has(message.id))
  const roleByMessageId = new Map(messages.map((message) => [message.id, message.role]))
  const sourceIds = messages.map((message) => message.id)
  const writeGuard: MemoryJobWriteGuardOptions = {
    ...learningWriteGuard(
      job,
      session,
      new Map(windowMessages.map((message) => [message.id, hashLearningSource(message)]))
    ),
    projectId,
    runId,
  }
  /** Ends the job's reading, in a transaction that proves it still owns the window. */
  const finishReading = () =>
    withMemoryJobWrite(
      job,
      [],
      async () => {
        if (runId) return
        const position = await getLearningProgress(session.id, "project")
        if (!window.followsPosition(position)) return
        await moveLearningProgress(session.id, "project", window.messages.at(-1)!)
      },
      writeGuard
    )

  const externalContext = detectMemoryExternalContext(messages)
  const policy = context.policyFor(externalContext)
  if (!mayLearn(job, policy)) {
    await appendMemoryAuditEvent({
      action: "learn-denied",
      sessionId: session.id,
      reason: policy.learnReason,
      metadata: { externalContextCount: externalContext.length },
    })
    await finishReading()
    return { status: "skipped", resultCode: "external_context" }
  }
  const contaminationState = hasUntrustedMemoryContext(externalContext)
    ? "external-context"
    : "clean"
  const recordedMemoryIds = new Set<string>()

  const { buildProjectMiningDeps, runProjectMining } =
    await import("@/lib/memory/write/run-project-mining")
  const deps = await buildProjectMiningDeps(
    {
      session,
      appSettings: context.settings,
      withCanonicalWrite: (write) => withMemoryJobWrite(job, sourceIds, write, writeGuard),
      recordCanonicalOperation: async (operation, excerptCtx) => {
        const id = recordedIdOf(operation)
        if (!id) return
        await recordProjectClaimOutcome({
          job,
          operation,
          contaminationState,
          allowSensitiveTopics: config.allowSensitiveTopics,
          transcriptRevision: session.transcriptRevision,
          roleByMessageId,
          excerpts: excerptCtx.excerpts,
          toolExcerpts: excerptCtx.toolExcerpts,
        })
        recordedMemoryIds.add(id)
      },
    },
    config
  )
  if (!deps) throw new MemoryJobProcessingError("dependencies_unavailable")

  const groupNamespaces = new Map<ConsolidationOp, MemoryConsolidationNamespace>()
  const result = await runProjectMining(
    {
      messages,
      projectId,
      workspaceRoots: project ? allRootPaths(project) : [],
      projectHint: project?.name,
      // Claims describe the workspace, so they live at the workspace scope even
      // when the job itself was queued under a narrower one.
      scope: "workspace",
      characterId: job.characterId,
      agentId: job.agentId,
      provenance: job.provenance,
      source: { sessionId: job.sessionId },
      transcriptRevision: session.transcriptRevision,
      config,
    },
    {
      ...deps,
      consolidate: async (input) => {
        // Capture each group's target before consolidation. UPDATE and a
        // confirmation have no row snapshot, and the job alone cannot recover
        // the branch/path narrowing.
        const expected: MemoryConsolidationNamespace = {
          scope: input.scope,
          projectId: input.projectId,
          characterId: input.scope === "character" ? input.characterId : undefined,
          agentId: input.scope === "agent" ? input.agentId : undefined,
          branch: input.branch,
          pathPattern: input.pathPattern,
        }
        const consolidated = await deps.consolidate(input)
        for (const operation of consolidated.applied) {
          if (operation.op === "UPDATE" || operation.op === "NOOP") {
            groupNamespaces.set(operation, expected)
          }
        }
        return consolidated
      },
    }
  ).catch(async (error: unknown) => {
    if (isFinalUnreadableReply(job, error)) await finishReading()
    throw error
  })

  for (const operation of result.applied) {
    const memoryId = recordedIdOf(operation)
    // A confirmation may name a memory this same window wrote.
    if (!memoryId || (operation.op !== "NOOP" && recordedMemoryIds.has(memoryId))) continue
    await withMemoryJobWrite(
      job,
      sourceIds,
      async () => {
        // Creation ops carry the row as written; the others use their group's
        // captured namespace. Never infer the expected namespace from a fresh
        // read, which would authorize a row that moved after consolidation.
        const expected =
          operation.op === "UPDATE" || operation.op === "NOOP"
            ? groupNamespaces.get(operation)
            : "memory" in operation
              ? operation.memory
              : undefined
        if (!expected) throw new MemoryJobProcessingError("project_mining_namespace_unavailable")
        const target = await withConsolidationTarget(memoryId, { expected }, "update", () =>
          recordProjectClaimOutcome({
            job,
            operation,
            contaminationState,
            allowSensitiveTopics: config.allowSensitiveTopics,
            transcriptRevision: session.transcriptRevision,
            roleByMessageId,
            excerpts: result.redactedExcerpts,
            toolExcerpts: result.redactedToolExcerpts,
          })
        )
        if (!target.ok && operation.op !== "NOOP") {
          await appendMemoryAuditEvent({
            action: "conflict",
            memoryId,
            sessionId: job.sessionId,
            reason: target.reason,
          })
        }
      },
      writeGuard
    )
  }

  await finishReading()

  if (runId) {
    const netCreated = result.applied.filter(
      (operation) =>
        operation.op === "ADD" || operation.op === "CONFLICT" || operation.op === "QUARANTINE"
    ).length
    if (netCreated > 0) {
      const { recordProjectMiningRunClaims } = await import("@/lib/db/project-mining-runs")
      await recordProjectMiningRunClaims(runId, netCreated).catch(() => undefined)
    }
  }

  const partialAttachments =
    result.attachmentCoverage &&
    result.attachmentCoverage.mined < result.attachmentCoverage.available
  if (result.attachmentCoverage) {
    await appendMemoryAuditEvent({
      action: "learn-allowed",
      sessionId: job.sessionId,
      reason: partialAttachments ? "attachment_mining_partial" : "attachment_mining_completed",
      metadata: {
        attachmentChunksAvailable: result.attachmentCoverage.available,
        attachmentChunksMined: result.attachmentCoverage.mined,
      },
    })
  }
  if (result.applied.some((operation) => operation.op !== "NOOP")) {
    return {
      status: "succeeded",
      resultCode: withWindowOutcome(
        partialAttachments ? "claims_applied_attachment_partial" : "claims_applied",
        window.resultCode
      ),
    }
  }
  if (result.applied.some((operation) => consolidationCorroboratedId(operation))) {
    return {
      status: "succeeded",
      resultCode: withWindowOutcome("claims_confirmed", window.resultCode),
    }
  }
  return {
    status: "no_output",
    resultCode: withWindowOutcome(
      partialAttachments ? "attachment_mining_partial" : (result.skipReason ?? "nothing_durable"),
      window.resultCode
    ),
  }
}
