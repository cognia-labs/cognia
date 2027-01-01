/**
 * The Host's copy of a turn that a paired page runs on one of its external
 * agents (ADR-0090).
 *
 * The page keeps drawing the turn from its own database. This writes the same
 * turn into the Host's: the messages the Host lacks before the agent starts,
 * and the reply when it ends, whether or not the page is still there. Other
 * devices read the conversation from the Host, so they see it too.
 */
import type { UIMessage } from "ai"
import type { StoredMessage } from "@cognia/agent-config-types"
import type { DiagnosticCode } from "@cognia/diagnostics"
import type {
  ExternalAgentCogniaModelBinding,
  ExternalAgentEvent,
  ExternalAgentTokenUsage,
} from "@cognia/plugin-contract/types/agent/external-agent"
import { z } from "zod"

import { visibleThread } from "@/lib/chat/branch-visibility"
import {
  attachRunMetadataToLastAssistant,
  attachUsageToLastAssistant,
  buildCompletedRunMetadata,
  type MessageRunMetadata,
} from "@/lib/chat/message-run-metadata"
import { closeOpenToolParts } from "@/lib/chat/phantom-run"
import { markTurnAdmission } from "@/lib/chat/turn-admission"
import {
  externalAgentHandoffText,
  externalLaneMemory,
  unseenForeignTurns,
  withForeignTurnsContext,
} from "@/lib/chat/turn-route/history"
import {
  commitMessageDelta,
  listMessages,
  stampSessionLastMessage,
  type MessageDelta,
} from "@/lib/db/messages"
import { getDb } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { toDiagnostic } from "@/lib/diagnostics/to-diagnostic"
import { bindPersonalMessageRun } from "@/lib/execution/personal-marks"
import {
  hostStateBranchReplyArm,
  planEditBranch,
  planRegenerateBranch,
} from "@/lib/sync/host-state-branch"
import { externalTokenUsageToUsageInfo } from "@/lib/usage/usage-info"

import { agentTurnId, isAgentTurnInput, withAgentTurnInput } from "../../session/agent-turn"
import {
  applyExternalAgentEventToParts,
  hasVisibleReply,
  withFinalAnswer,
} from "../../session/event-to-parts"
import { externalAgentRouteKey } from "../../session/session-models"
import type { RunRecord, RunRecordMessage } from "./run-record"

const metadataSchema = z.record(z.string(), z.unknown())

const messageSchema = z
  .object({
    id: z.string().min(1),
    role: z.enum(["user", "assistant", "system"]),
    parts: z.array(z.record(z.string(), z.unknown())),
    metadata: metadataSchema.optional(),
  })
  .strict()

const recordSchema = z
  .object({
    messages: z.array(messageSchema),
    questionId: z.string().min(1),
    branch: z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("regenerate") }).strict(),
        z.object({ kind: z.literal("edit"), editsMessageId: z.string().min(1) }).strict(),
      ])
      .optional(),
    activeBranches: z.record(z.string(), z.string()).optional(),
    reply: z.object({ messageId: z.string().min(1), metadata: metadataSchema }).strict(),
  })
  .strict()

export function parseRunRecord(value: unknown): RunRecord | undefined {
  return value === undefined ? undefined : (recordSchema.parse(value) as unknown as RunRecord)
}

export const runRecordMessageSchema = messageSchema.transform(
  (message) => message as unknown as RunRecordMessage
)

export interface RunTranscriptInput {
  runId: string
  chatSessionId: string
  agentId: string
  cogniaModel?: ExternalAgentCogniaModelBinding | null
  record: RunRecord
  now: () => number
  /** The question a page asks through the run's own decision channel. */
  decisionId: (requestId: string) => string
}

export interface RunTranscriptFailure {
  /** The code the question is marked with, for the reader's own language. */
  code: DiagnosticCode
  /** The agent's or this Host's words. */
  detail: string
}

export interface RunTranscriptEnd {
  outcome: "completed" | "cancelled" | RunTranscriptFailure
  finalResponse?: string
  tokenUsage?: ExternalAgentTokenUsage
  externalSessionId?: string
  /** The Host run the reply belongs to, which carries its personal sources. */
  executionRunId?: string
}

export interface RunTranscript {
  observe(event: ExternalAgentEvent): void
  /** Keep a message the person sent into the running turn. */
  follow(message: RunRecordMessage): Promise<void>
  settle(end: RunTranscriptEnd): Promise<void>
}

type Rows = readonly UIMessage[]

/** The branch rules read ids, roles and metadata, which both message shapes have. */
function asStored(rows: Rows): StoredMessage[] {
  return rows as unknown as StoredMessage[]
}

function timeOf(message: { metadata?: unknown }): number | undefined {
  const at = (message.metadata as { createdAt?: unknown } | undefined)?.createdAt
  return typeof at === "number" ? at : undefined
}

/** A time for a row that comes after `rows`, `wanted` where the order allows it. */
function timeAfter(rows: Rows, wanted: number): number {
  return Math.max((timeOf(rows.at(-1) ?? {}) ?? 0) + 1, wanted)
}

/**
 * `messages` as new rows after `rows`. Their own times come from another
 * device's clock, so they only order them: none lands before a message the
 * conversation already holds, or in this Host's future.
 */
function appended(rows: Rows, messages: readonly RunRecordMessage[], now: number): UIMessage[] {
  const all = [...rows]
  for (const message of messages) {
    const createdAt = timeAfter(all, Math.min(timeOf(message) ?? now, now))
    // The page that sent it ran the workflows it starts.
    all.push({
      ...message,
      metadata: { ...(message.metadata as object), createdAt, triggerWorkflows: false },
    })
  }
  return all.slice(rows.length)
}

/** What the Host writes before the agent starts. */
function openingDelta(
  rows: Rows,
  picks: Record<string, string>,
  record: RunRecord,
  now: number
): MessageDelta {
  const { branch, questionId } = record
  const edit =
    branch?.kind === "edit" ? planEditBranch(asStored(rows), picks, branch.editsMessageId) : null
  const plan =
    branch?.kind === "regenerate" ? planRegenerateBranch(asStored(rows), picks, questionId) : edit
  const known = new Set(rows.map((row) => row.id))
  const added = appended(
    rows,
    record.messages.filter((message) => !known.has(message.id)),
    now
  ).map((message) =>
    edit && message.id === questionId
      ? {
          ...message,
          metadata: {
            ...(message.metadata as Record<string, unknown>),
            branchGroupId: edit.groupId,
            branchIndex: edit.index,
            ...(edit.ownerId !== undefined ? { branchOwnerId: edit.ownerId } : {}),
          },
        }
      : message
  )
  const planned = (plan?.upserts ?? []) as unknown as UIMessage[]
  return {
    // It runs now, whatever an earlier attempt recorded on it.
    upserts: markTurnAdmission([...planned, ...added], questionId, null),
  }
}

/** The branch the reply belongs to, as `stampBranchReply` stamps one that streams. */
function replyBranch(rows: Rows, record: RunRecord): Record<string, unknown> {
  const { tag, owner } = hostStateBranchReplyArm(asStored(rows), {
    messageId: record.questionId,
    branch: record.branch,
  })
  return {
    ...(tag ? { branchGroupId: tag.groupId, branchIndex: tag.index } : {}),
    ...(owner ? { branchOwnerId: owner } : {}),
  }
}

/** Close the cards that asked through this run: nothing waits for their answer now. */
function withClosedQuestions(parts: UIMessage["parts"]): UIMessage["parts"] {
  return parts.map((part) => {
    if (part.type !== "data-async-questions") return part
    const data = part.data as { responseRequestId?: string }
    return data.responseRequestId ? { ...part, data: { ...data, closed: true } } : part
  })
}

/** The variants to show: this turn's group shows its newest, as after `message.enqueue.branch`. */
function picksAfter(
  picks: Record<string, string>,
  record: RunRecord,
  question: UIMessage
): Record<string, string> | undefined {
  const next = { ...picks, ...record.activeBranches }
  if (record.branch) {
    const { branchGroupId } = (question.metadata ?? {}) as { branchGroupId?: string }
    delete next[record.branch.kind === "regenerate" ? question.id : (branchGroupId ?? "")]
  }
  return Object.keys(next).length > 0 ? next : undefined
}

interface ReplyDraftInput {
  chatSessionId: string
  agentId: string
  cogniaModel?: ExternalAgentCogniaModelBinding | null
  messageId: string
  metadata: Record<string, unknown>
  /** The question a page asks through the run's own decision channel. */
  decisionId: (requestId: string) => string
  now: () => number
}

/** The reply as the agent's events build it, up to the row its end leaves. */
async function draftReply(input: ReplyDraftInput) {
  const openedAt = input.now()
  const inlineQuestions = (await getSettings()).inlineQuestions?.enabled === true
  let parts: UIMessage["parts"] = []
  /** What the agent said went wrong; it may still answer after it. */
  let reported: string | undefined

  return {
    started: () => parts.length > 0,
    reported: () => reported,

    observe(event: ExternalAgentEvent) {
      if (event.type === "error") reported = event.error ?? reported
      parts = applyExternalAgentEventToParts(parts, event, {
        inlineQuestions,
        sessionId: input.chatSessionId,
        ...(event.type === "async_questions" && event.requestId && inlineQuestions
          ? { questionRequestId: input.decisionId(event.requestId) }
          : {}),
      })
    },

    /** No `reply` where the turn has nothing to show for it. */
    finish(
      end: RunTranscriptEnd,
      createdAt: number
    ): { reply?: UIMessage; failure?: RunTranscriptFailure } {
      const refused =
        end.outcome === "completed" && reported !== undefined && !hasVisibleReply(parts)
          ? agentFailure(reported)
          : undefined
      const outcome = refused ?? end.outcome
      const failure = typeof outcome === "object" ? outcome : undefined
      const said =
        outcome === "completed" || (end.finalResponse && !refused)
          ? withFinalAnswer(parts, end.finalResponse ?? "")
          : parts
      if (said.length === 0) return { ...(failure ? { failure } : {}) }
      const before = (input.metadata.run ?? {}) as MessageRunMetadata
      const [answered] = attachRunMetadataToLastAssistant(
        [
          {
            id: input.messageId,
            role: "assistant",
            parts: withClosedQuestions(said),
            metadata: { ...input.metadata, createdAt },
          },
        ],
        buildCompletedRunMetadata({
          // A page knows no start for a reply it asks for again.
          startedAt: openedAt,
          ...before,
          completedAt: input.now(),
          ...(failure ? { finishReason: "error_incomplete_stream" } : {}),
          externalAgent: {
            agentId: input.agentId,
            route: externalAgentRouteKey({
              sessionId: end.externalSessionId,
              cogniaModel: input.cogniaModel,
            }),
          },
        })
      )
      const [counted] = end.tokenUsage
        ? attachUsageToLastAssistant([answered], {
            ...externalTokenUsageToUsageInfo(end.tokenUsage),
          })
        : [answered]
      const [reply] =
        outcome === "completed"
          ? [counted]
          : closeOpenToolParts([counted], failure?.detail).messages
      bindPersonalMessageRun(reply.id, end.executionRunId)
      return { reply, ...(failure ? { failure } : {}) }
    },
  }
}

/** Writes to the Host's copy of one conversation. */
function conversationWriter(chatSessionId: string, now: () => number) {
  return {
    write: (delta: MessageDelta) =>
      commitMessageDelta(chatSessionId, { ...delta, requireSession: true }),
    /** What the conversation list shows of it. */
    async present(message: UIMessage) {
      await stampSessionLastMessage(chatSessionId, {
        parts: message.parts as StoredMessage["parts"],
        createdAt: timeOf(message) ?? now(),
      })
      await getDb().sessions.update(chatSessionId, { updatedAt: now() })
    },
  }
}

/**
 * Open the Host's copy of a turn and store what comes before the reply.
 * `null` when the Host does not hold the conversation.
 */
export async function openRunTranscript(input: RunTranscriptInput): Promise<RunTranscript | null> {
  const { chatSessionId, record, now } = input
  const db = getDb()
  const session = await db.sessions.get(chatSessionId)
  if (!session) return null
  const { write, present } = conversationWriter(chatSessionId, now)

  const picks = { ...session.activeBranchByGroup, ...record.activeBranches }
  await write(openingDelta(await listMessages(chatSessionId), picks, record, now()))
  const rows = await listMessages(chatSessionId)
  const question = rows.find((row) => row.id === record.questionId)
  if (!question) return null
  const draft = await draftReply({
    ...input,
    messageId: record.reply.messageId,
    metadata: { ...record.reply.metadata, ...replyBranch(rows, record) },
  })
  await db.sessions.update(chatSessionId, {
    activeBranchByGroup: picksAfter(session.activeBranchByGroup ?? {}, record, question),
  })
  await present(question)

  return {
    observe: draft.observe,

    async follow(message) {
      const metadata = message.metadata as { steer?: Record<string, unknown> } | undefined
      // The agent has it, which the page learns only after this Host does.
      const taken = metadata?.steer
        ? { ...message, metadata: { ...metadata, steer: { ...metadata.steer, state: "applied" } } }
        : message
      await write({ upserts: appended(await listMessages(chatSessionId), [taken], now()) })
    },

    async settle(end) {
      const at = timeAfter(await listMessages(chatSessionId), now())
      const { reply, failure } = draft.finish(end, at)
      if (reply) {
        await write({ upserts: [reply] })
        await present(reply)
      } else if (failure) {
        // A failure stays on the question, as the page marks it. A stopped
        // turn leaves the question as it is.
        await write({
          upserts: markTurnAdmission([question], question.id, { state: "failed", ...failure, at }),
          updateOnlyIds: [question.id],
        })
      }
    },
  }
}

/**
 * The prompt behind what the agent has not seen of the conversation: the turns
 * other agents answered since its last one, or everything when its session is
 * new. The page cannot decide it. A session it names may not have survived a
 * restart of this Host, which shows only when the turn runs.
 */
export async function promptWithHistory(
  prompt: string,
  input: {
    chatSessionId: string
    agentId: string
    cogniaModel?: ExternalAgentCogniaModelBinding | null
    externalSessionId?: string
    record: RunRecord
    /** The agent's session holds what it has seen of the conversation. */
    continued: boolean
    executionRunId: string
    signal?: AbortSignal
  }
): Promise<string> {
  const { chatSessionId, record, continued } = input
  const session = await getDb().sessions.get(chatSessionId)
  const stored = await listMessages(chatSessionId)
  // A Host that does not hold the conversation got all of it with the turn.
  const kept = stored.some((row) => row.id === record.questionId)
  const shown = visibleThread(
    kept ? stored : (record.messages as UIMessage[]),
    (kept ? session?.activeBranchByGroup : record.activeBranches) ?? {}
  )
  const before = shown.slice(
    0,
    shown.findIndex((row) => row.id === record.questionId)
  )
  const history = await externalAgentHandoffText(
    continued
      ? unseenForeignTurns(
          before,
          externalLaneMemory(
            input.agentId,
            externalAgentRouteKey({
              sessionId: input.externalSessionId,
              cogniaModel: input.cogniaModel,
            })
          )
        )
      : before,
    {
      session,
      appSettings: await getSettings(),
      sessionId: chatSessionId,
      executionRunId: input.executionRunId,
      whole: !continued,
      ...(input.signal ? { signal: input.signal } : {}),
    }
  )
  return withForeignTurnsContext(history, prompt)
}

/**
 * Keeps the turns the agent starts by itself in a conversation this Host holds
 * (`agent-turn.ts`). Give it every event of the agent session, in order.
 */
export function openAgentTurnKeeper(input: {
  chatSessionId: string
  agentId: string
  now: () => number
}): (event: ExternalAgentEvent) => Promise<void> {
  const { chatSessionId, agentId, now } = input
  const { write, present } = conversationWriter(chatSessionId, now)
  let turn:
    | {
        id: string
        asked?: UIMessage
        tokenUsage?: ExternalAgentTokenUsage
        draft: Awaited<ReturnType<typeof draftReply>>
      }
    | undefined

  return async (event) => {
    if (event.type === "session_start" && !turn) {
      const id = agentTurnId(event)
      turn = {
        id,
        draft: await draftReply({
          chatSessionId,
          agentId,
          messageId: id,
          metadata: { run: { providerId: "external" } },
          decisionId: (requestId) => requestId,
          now,
        }),
      }
    }
    if (!turn) return
    if (isAgentTurnInput(event)) {
      turn.asked = withAgentTurnInput(turn.asked, turn.id, event) ?? turn.asked
      return
    }
    turn.draft.observe(event)
    if (event.type === "usage_update" || event.type === "done")
      turn.tokenUsage = event.tokenUsage ?? turn.tokenUsage
    const succeeded =
      event.type === "done"
        ? event.success
        : event.type === "session_end"
          ? event.reason === "completed"
          : undefined
    if (succeeded === undefined) return
    const ended = turn
    turn = undefined
    const rows = await listMessages(chatSessionId)
    const at = timeAfter(rows, now())
    const { reply } = ended.draft.started()
      ? ended.draft.finish(
          {
            outcome: succeeded
              ? "completed"
              : event.type === "done" && event.stopReason === "cancelled"
                ? "cancelled"
                : agentFailure(ended.draft.reported() ?? "The agent stopped before it finished."),
            ...(ended.tokenUsage ? { tokenUsage: ended.tokenUsage } : {}),
            externalSessionId: event.sessionId,
          },
          at + 1
        )
      : {}
    const asked = ended.asked && {
      ...ended.asked,
      metadata: { ...(ended.asked.metadata as object), createdAt: at, triggerWorkflows: false },
    }
    const last = reply ?? asked
    if (!last) return
    await write({ upserts: [asked, reply].filter((row) => row !== undefined) })
    await present(last)
  }
}

/** A failure told in the agent's words alone, classified as the page classifies it. */
export function agentFailure(detail: string): RunTranscriptFailure {
  return { code: toDiagnostic(detail, { source: "external-agent" }).code, detail }
}
