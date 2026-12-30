/**
 * Learning from a conversation: facts about the person after each turn, and
 * episodes once it has gone quiet.
 *
 * Both read what follows their saved position. The position moves in the
 * transaction that stores what a stretch taught, so a failed attempt starts
 * again where it failed, and nothing is read twice.
 */

import type { MemoryJob } from "@cognia/memory/types"
import { hasUntrustedMemoryContext } from "@cognia/memory"
import {
  consolidationOpMemoryId,
  detectMemoryExternalContext,
  type ConsolidationOp,
  type MemoryExtractionError,
} from "@cognia/memory/write"
import { moveLearningProgress } from "@/lib/db/learning-progress"
import { appendMemoryAuditEvent, withMemoryJobWrite } from "@/lib/db/memory-governance"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"
import { memoryNamespaceFor } from "@/lib/memory/scope/resolve-write-target"
import type { DistillMessage } from "@/lib/memory/write/run-episodic-distill"
import { isFinalUnreadableReply, MemoryJobProcessingError } from "./job-errors"
import {
  learningWriteGuard,
  loadLearningContext,
  mayLearn,
  readUnread,
  type JobLearningContext,
} from "./job-learning-context"
import type { MemoryJobProcessOutcome } from "./job-worker"
import type { LearningExchange, LearningTranscriptMessage } from "./learning-window"
import { messageWitnesses, recordMemoryJobOutcome } from "./record-memory-outcome"

type Contamination = "clean" | "external-context"

interface ReadableExchange {
  context: LearningTranscriptMessage[]
  messages: LearningTranscriptMessage[]
  contamination: Contamination
  /** The message this exchange ends at, whether or not it may be read. */
  last: LearningTranscriptMessage
}

interface ReadableConversation {
  exchanges: ReadableExchange[]
  /** Exchanges left out because they draw on outside material. */
  excluded: number
}

/**
 * What of the unread stretch this job may use. Messages marked for one person
 * are withheld, and an exchange is judged by exactly the messages the model
 * would see with it: an attachment further back does not count against it.
 */
async function readableExchanges(
  job: MemoryJob,
  context: JobLearningContext,
  unread: readonly LearningExchange<LearningTranscriptMessage>[]
): Promise<ReadableConversation> {
  const all = [...new Set(unread.flatMap(({ context, messages }) => [...context, ...messages]))]
  const history = await preparePersonalHistory(undefined, all, { session: context.session })
  const withheld = new Set(history.withheldMessageIds)
  const readable = (messages: readonly LearningTranscriptMessage[]) =>
    // An automation's prompt has the user's role and nobody's words.
    messages.filter(
      (message) => !withheld.has(message.id) && (message.role !== "user" || message.byPerson)
    )

  const exchanges: ReadableExchange[] = []
  let excluded = 0
  for (const exchange of unread) {
    const before = readable(exchange.context)
    const messages = readable(exchange.messages)
    const sources = detectMemoryExternalContext([...before, ...messages])
    const policy = context.policyFor(sources)
    if (!mayLearn(job, policy)) {
      excluded += 1
      await appendMemoryAuditEvent({
        action: "learn-denied",
        sessionId: context.session.id,
        reason: policy.learnReason,
        metadata: { externalContextCount: sources.length },
      })
      continue
    }
    const contamination = hasUntrustedMemoryContext(sources) ? "external-context" : "clean"
    // Where outside material may be learned from at all, only what the person
    // said about it is.
    const own = (list: LearningTranscriptMessage[]) =>
      contamination === "clean" ? list : list.filter((message) => message.role === "user")
    exchanges.push({
      context: own(before),
      messages: own(messages),
      contamination,
      last: exchange.messages.at(-1)!,
    })
  }
  return { exchanges, excluded }
}

const changedMemories = (operations: readonly ConsolidationOp[]) =>
  operations.some((operation) => operation.op !== "NOOP")

function outcomeOf(
  operations: readonly ConsolidationOp[],
  read: { exchanges: number; excluded: number },
  applied: string
): MemoryJobProcessOutcome {
  if (changedMemories(operations)) return { status: "succeeded", resultCode: applied }
  if (read.exchanges > 0) return { status: "no_output", resultCode: "nothing_durable" }
  return read.excluded > 0
    ? { status: "skipped", resultCode: "external_context" }
    : { status: "no_output", resultCode: "already_processed" }
}

export async function processTurnExtraction(job: MemoryJob): Promise<MemoryJobProcessOutcome> {
  const context = await loadLearningContext(job)
  const { session, config } = context
  const unread = await readUnread(job, session, { whenQuiet: false })
  const guard = learningWriteGuard(job, session, unread.sourceHashes)
  const moveTo = (message: LearningTranscriptMessage) =>
    moveLearningProgress(session.id, "facts", message)

  const { exchanges, excluded } = await readableExchanges(job, context, unread.exchanges)
  const { buildAutoExtractionDeps, runMemoryExtraction } =
    await import("@/lib/memory/write/run-memory-extraction")

  const applied: ConsolidationOp[] = []
  let unreadable: MemoryExtractionError | undefined
  for (const { context: before, messages, contamination, last } of exchanges) {
    const said = messages.filter((message) => message.role === "user" && message.text.trim())
    if (said.length === 0) continue
    const reply = messages.findLast(
      (message) => message.role === "assistant" && message.text.trim()
    )
    const sourceIds = [...before, ...messages].map((message) => message.id)
    const write = <T>(operation: () => Promise<T>) =>
      withMemoryJobWrite(job, sourceIds, operation, guard)
    const recordedMemoryIds = new Set<string>()
    const record = (operations: readonly ConsolidationOp[]) =>
      recordMemoryJobOutcome({
        job,
        operations,
        contaminationState: contamination,
        allowSensitiveTopics: config.allowSensitiveTopics,
        // What the person said is the evidence; the reply is only its setting.
        evidence: messageWitnesses(said),
        auditReason: "automatic_learning",
        propagateErrors: true,
      })
    const deps = await buildAutoExtractionDeps(
      {
        session,
        appSettings: context.settings,
        withCanonicalWrite: write,
        recordCanonicalOperation: async (operation) => {
          await record([operation])
          const id = consolidationOpMemoryId(operation)
          if (id) recordedMemoryIds.add(id)
        },
      },
      config
    )
    if (!deps) throw new MemoryJobProcessingError("dependencies_unavailable")
    let operations: ConsolidationOp[] = []
    try {
      const result = await runMemoryExtraction(
        {
          newPair: {
            userText: said.map((message) => message.text).join("\n\n"),
            assistantText: reply?.text ?? "",
          },
          recentMessages: before.map(({ role, text }) => ({ role, text })),
          ...memoryNamespaceFor(job.scope, job),
          provenance: job.provenance,
          source: { sessionId: session.id, messageId: reply?.id ?? last.id },
          config,
        },
        deps
      )
      operations = result.applied
    } catch (error) {
      if (!isFinalUnreadableReply(job, error)) throw error
      unreadable = error
    }
    // Mutations bound their evidence in the transaction that made them. What is
    // left is a fact already remembered: a second witness for it, not an edit.
    await write(async () => {
      await record(
        operations.filter(
          (operation) => !recordedMemoryIds.has(consolidationOpMemoryId(operation) ?? "")
        )
      )
      await moveTo(last)
    })
    applied.push(...operations)
  }

  // Exchanges with nothing to read are done with too, at either end.
  const last = unread.exchanges.at(-1)?.messages.at(-1)
  if (last) await withMemoryJobWrite(job, [], () => moveTo(last), guard)
  if (unreadable) throw unreadable
  return outcomeOf(applied, { exchanges: exchanges.length, excluded }, "memories_applied")
}

export async function processSessionDistill(job: MemoryJob): Promise<MemoryJobProcessOutcome> {
  const context = await loadLearningContext(job)
  const { session, config } = context
  const unread = await readUnread(job, session, { whenQuiet: true })
  const guard = learningWriteGuard(job, session, unread.sourceHashes)

  const { exchanges, excluded } = await readableExchanges(job, context, unread.exchanges)
  const earlier = exchanges[0]?.context ?? []
  const messages = exchanges.flatMap((exchange) => exchange.messages)
  const transcript: DistillMessage[] = [
    ...earlier.map(({ id, role, text }) => ({ id, role, text, earlier: true })),
    ...messages.map(({ id, role, text }) => ({ id, role, text })),
  ].filter((message) => message.text.trim())
  const sourceIds = transcript.map((message) => message.id)
  const last = unread.exchanges.at(-1)?.messages.at(-1)
  const finishReading = () =>
    withMemoryJobWrite(
      job,
      [],
      async () => {
        if (last) await moveLearningProgress(session.id, "episodes", last)
      },
      guard
    )

  if (messages.length === 0) {
    await finishReading()
    return outcomeOf([], { exchanges: 0, excluded }, "episodes_applied")
  }

  const { buildEpisodicMaintenanceDeps } =
    await import("@/lib/memory/lifecycle/build-maintenance-deps")
  const { runMemoryMaintenance } = await import("@/lib/memory/lifecycle/maintenance")
  const deps = await buildEpisodicMaintenanceDeps(
    {
      job,
      session,
      appSettings: context.settings,
      withCanonicalWrite: (write) => withMemoryJobWrite(job, sourceIds, write, guard),
      contaminationState: exchanges.some(({ contamination }) => contamination !== "clean")
        ? "external-context"
        : "clean",
      roleByMessageId: new Map(messages.map((message) => [message.id, message.role])),
    },
    config
  )
  if (!deps) throw new MemoryJobProcessingError("dependencies_unavailable")
  try {
    const operations = await runMemoryMaintenance(
      {
        transcript,
        ...memoryNamespaceFor(job.scope, job),
        provenance: job.provenance,
        source: { sessionId: session.id },
        config,
      },
      { ...deps, markDistilled: finishReading }
    )
    return outcomeOf(operations, { exchanges: exchanges.length, excluded }, "episodes_applied")
  } catch (error) {
    if (isFinalUnreadableReply(job, error)) await finishReading()
    throw error
  }
}
