/**
 * Local (connector-host) inbox writes — ADR-0131 cross-shell inbox relay.
 *
 * The three write primitives every Inbox reply surface needs, executed
 * against THIS process's Dexie + delivery gateway. Shared verbatim by:
 *
 *  - the `"local"` route of `lib/connectors/inbox-writes/index.ts` (desktop
 *    / headless Node backend UI acting on its own connector runtime), and
 *  - the host-side RPC arms in `lib/companion/desktop-write-source.ts`
 *    (`connector_enqueue_outbound`, `connector_approve_draft`,
 *    `connector_reject_draft`) that a phone / browser / remote-driving
 *    desktop reaches through the durable `mobileOutboundQueue`.
 *
 * `sendManualReplyLocally` is the composer's historical manual-mode path
 * (`components/chat/composer.tsx` — `enqueueGoverned(source: "manual")` +
 * `messages.add`) lifted out so it can be replayed idempotently: an RPC
 * retry that re-runs the arm with the same `idempotencyKey` finds the
 * existing `outboundQueue` row and returns it instead of sending twice.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type { LocalPersonRun } from "@/lib/execution/acting-authority"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import type { StoredMessage, MessageReplyTo } from "@cognia/agent-config-types"
import { enqueueGoverned } from "@/lib/connectors/delivery-gateway"
import { findSessionByConversationKey } from "@/lib/connectors/session-bindings"
import {
  DraftApprovalConflictError,
  DraftDeliveryTargetMissingError,
  DraftExpiredError,
  DraftNotFoundError,
  approveDraft,
  expireDraftIfDue,
  getDraft,
  isDraftExpired,
  rejectDraft,
  updateDraftPostApprovalState,
} from "@/lib/db/connector-drafts"
import type { ConnectorDraftRow, OutboundJobRow } from "@/lib/db/connector-types"
import { readForResolution, unansweredMessages } from "@/lib/db/conversation-overrides"
import { getDb } from "@/lib/db/schema"
import { publishSyncInvalidate } from "@/lib/sync/host-invalidate"
import type { ConversationReference } from "@cognia/plugin-contract/types/connectors/event"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import { markSessionDirty } from "@/lib/chat/search/indexer"
import { invalidatePersistSnapshot, stampSessionLastMessage } from "@/lib/db/messages"
import { readChatTemplateRun, type ChatTemplateRun } from "@/lib/chat/template/run"
import { parseReplyToPayload } from "@/lib/chat/reply-to"
import { enforceTwinDisclosureFromProvenance } from "@/lib/twin/outbound-disclosure"
import { briefGoalOf, uninvitedMembers } from "../draft-follow-up"

/** Internal transcript provenance; never forwarded to platform adapters. */
export interface ManualReplyMessageMetadata {
  replyTo?: MessageReplyTo
  templateRun?: ChatTemplateRun
}

export function parseManualReplyMessageMetadata(
  value: unknown
): ManualReplyMessageMetadata | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid messageMetadata")
  const raw = value as Record<string, unknown>
  if (Object.keys(raw).some((key) => key !== "replyTo" && key !== "templateRun"))
    throw new Error("invalid messageMetadata field")
  const replyTo = raw.replyTo === undefined ? undefined : parseReplyToPayload(raw.replyTo)
  const templateRun = raw.templateRun === undefined ? undefined : readChatTemplateRun(raw)
  if (replyTo === null || templateRun === null) throw new Error("invalid messageMetadata value")
  return { ...(replyTo ? { replyTo } : {}), ...(templateRun ? { templateRun } : {}) }
}

export interface ManualReplyInput {
  adapterId: string
  conversationKey: string
  /** The platform-bound chat session the user replied from. */
  sessionId: string
  conversationRef: ConversationReference
  segments: MessageSegment[]
  /**
   * Client-minted ONCE (`crypto.randomUUID()`) and stable across every retry
   * — the same value is the `mobileOutboundQueue` row's idempotency key, the
   * `Idempotency-Key` header the Rust ledger dedupes on, AND
   * `OutboundRequest.metadata.idempotencyKey` the outbound runner dedupes on.
   */
  idempotencyKey: string
  /**
   * Client-minted id for the local `messages` row. Stable so a thin client's
   * optimistic message and the host's authoritative message share one id and
   * companion sync converges instead of duplicating.
   */
  clientMessageId?: string
  replyTo?: OutboundRequest["replyTo"]
  threadId?: string
  messageMetadata?: ManualReplyMessageMetadata
}

export interface ManualReplyResult {
  jobId: string
  messageId: string
  /** `true` when the idempotency key matched an existing job (retry replay). */
  reused: boolean
}

/** Render outbound segments as the text parts of the local user message. */
export function segmentsToMessageParts(
  segments: readonly MessageSegment[]
): StoredMessage["parts"] {
  const parts: StoredMessage["parts"] = []
  for (const segment of segments) {
    switch (segment.type) {
      case "text":
        if (segment.text) parts.push({ type: "text", text: segment.text })
        break
      case "markdown":
        if (segment.md) parts.push({ type: "text", text: segment.md })
        break
      case "image":
        parts.push({
          type: "file",
          url: segment.url,
          mediaType: segment.mimeType ?? "image/png",
          filename: segment.alt,
        })
        break
      case "file":
        parts.push({
          type: "file",
          url: segment.url,
          mediaType: segment.mimeType,
          filename: segment.name,
        })
        break
      default:
        break
    }
  }
  return parts
}

async function findJobByIdempotencyKey(
  idempotencyKey: string
): Promise<OutboundJobRow | undefined> {
  return getDb().outboundQueue.where("idempotencyKey").equals(idempotencyKey).first()
}

async function findMessageForJob(
  sessionId: string,
  jobId: string
): Promise<StoredMessage | undefined> {
  const rows = await getDb().messages.where("sessionId").equals(sessionId).toArray()
  return rows.find((row) => row.metadata?.outboundJobId === jobId)
}

/**
 * Enqueue a manual reply (governed, PII fail-closed) and append the matching
 * local `user` message carrying `metadata.outboundJobId`. Idempotent on
 * `idempotencyKey`.
 */
// Host RPC replays may overlap before the first durable write completes.
const manualReplyWrites = new Map<string, Promise<ManualReplyResult>>()

export async function sendManualReplyLocally(
  input: ManualReplyInput,
  localAuthorization?: LocalPersonRun
): Promise<ManualReplyResult> {
  const previous = manualReplyWrites.get(input.idempotencyKey)
  const write = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => persistManualReplyLocally(input, localAuthorization))
  manualReplyWrites.set(input.idempotencyKey, write)
  try {
    return await write
  } finally {
    if (manualReplyWrites.get(input.idempotencyKey) === write)
      manualReplyWrites.delete(input.idempotencyKey)
  }
}

async function persistManualReplyLocally(
  input: ManualReplyInput,
  localAuthorization?: LocalPersonRun
): Promise<ManualReplyResult> {
  const existingJob = await findJobByIdempotencyKey(input.idempotencyKey)
  if (existingJob) {
    const existingMessage = await findMessageForJob(input.sessionId, existingJob.id)
    if (existingMessage) {
      return { jobId: existingJob.id, messageId: existingMessage.id, reused: true }
    }
    // The job landed but the message write was interrupted — finish it.
    const messageId = await appendReplyMessage(input, existingJob.id)
    return { jobId: existingJob.id, messageId, reused: true }
  }

  const message = buildReplyMessage(input)
  const messageId =
    input.replyTo?.messageId ??
    input.messageMetadata?.replyTo?.platformMessageId ??
    // Whoever writes back has read everything that waits.
    unansweredMessages(await readForResolution(input.conversationKey)).at(-1)?.messageId
  try {
    const job = await enqueueGoverned(
      {
        localMessage: message,
        adapterId: input.adapterId,
        conversationKey: input.conversationKey,
        request: {
          conversationRef: input.conversationRef,
          segments: input.segments,
          metadata: { idempotencyKey: input.idempotencyKey },
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
          ...(input.threadId ? { threadId: input.threadId } : {}),
        },
        source: "manual",
        personalContext: explicitHostPersonalSinkContext("typed-send"),
      },
      {
        executionContext: { sessionId: input.sessionId, localAuthorization },
        ...(messageId ? { slaReply: { conversationKey: input.conversationKey, messageId } } : {}),
      }
    )
    // The gateway writes the transcript row inside its job transaction, not
    // through `persistMessages`, so the Inbox preview has to be stamped here
    // or the list keeps showing the message before this reply.
    await stampSessionLastMessage(input.sessionId, message)
    notifyReplyMessage(input)
    return { jobId: job.id, messageId: message.id, reused: false }
  } catch (error) {
    // Housekeeping can fail after the atomic commit. Report acceptance only
    // when BOTH durable rows exist; a failed transcript write rolls back the job.
    const acceptedJob = await findJobByIdempotencyKey(input.idempotencyKey)
    const acceptedMessage =
      acceptedJob && (await findMessageForJob(input.sessionId, acceptedJob.id))
    if (!acceptedJob || !acceptedMessage) throw error
    await stampSessionLastMessage(input.sessionId, acceptedMessage)
    notifyReplyMessage(input)
    return { jobId: acceptedJob.id, messageId: acceptedMessage.id, reused: true }
  }
}

function buildReplyMessage(input: ManualReplyInput, jobId?: string): StoredMessage {
  const now = Date.now()
  const id = input.clientMessageId ?? crypto.randomUUID()
  const parts = segmentsToMessageParts(input.segments)
  const row: StoredMessage = {
    id,
    sessionId: input.sessionId,
    role: "user",
    parts: parts.length > 0 ? parts : [{ type: "text", text: "" }],
    metadata: {
      ...input.messageMetadata,
      ...(jobId ? { outboundJobId: jobId } : {}),
      personalMarkVersion: 1,
    },
    createdAt: now,
  }
  return row
}

async function appendReplyMessage(input: ManualReplyInput, jobId: string): Promise<string> {
  const row = buildReplyMessage(input, jobId)
  // `put`, not `add`: a thin client may already hold the optimistic row under
  // the same client-minted id (host and client converge on one row).
  await getDb().messages.put(row)
  await stampSessionLastMessage(input.sessionId, row)
  notifyReplyMessage(input)
  return row.id
}

function notifyReplyMessage(input: ManualReplyInput): void {
  markSessionDirty(input.sessionId)
  invalidatePersistSnapshot(input.sessionId)
  try {
    publishSyncInvalidate("messages", input.conversationKey)
  } catch {
    // The transcript and job already committed. Periodic companion sync can
    // recover a missed wake; a notification failure must not invite a resend.
  }
}

export interface ApproveDraftLocallyOptions {
  /** Edited segments; defaults to the draft's own. */
  segments?: MessageSegment[]
  /**
   * Fallback delivery binding for drafts without an `outboundPreview`.
   * Resolved from the draft's session when omitted.
   */
  binding?: {
    adapterId: string
    conversationKey: string
    conversationRef: ConversationReference
  }
}

export interface ApproveDraftResult {
  draftId: string
  /** The outbound job that carries the delivery. */
  jobId: string
  /** Current status of the outbound job (`pending` on fresh enqueue; may be `sent` on replay). */
  deliveryStatus?: OutboundJobRow["status"]
  /** `true` when the draft was already approved (idempotent replay). */
  alreadyApproved: boolean
  /** Post-approval dispatch status when the draft carried a deferred `dispatch_task` action (O2). */
  postApprovalStatus?: "completed" | "failed"
  postApprovalReason?: string
  postApprovalError?: string
  teamRunId?: string
  blockers?: import("@/lib/squads/squad-readiness").SquadReadinessBlocker[]
  createdConversationKey?: string
}

export {
  DraftApprovalConflictError,
  DraftDeliveryTargetMissingError,
  DraftExpiredError,
  DraftNotFoundError,
}

/** Stable idempotency key for the outbound job an approval produces. */
export function draftApprovalIdempotencyKey(draft: Pick<ConnectorDraftRow, "id">): string {
  return `cdr-approve:${draft.id}`
}

async function resolveApprovalRequest(
  draft: ConnectorDraftRow,
  options: ApproveDraftLocallyOptions
): Promise<{ adapterId: string; request: OutboundRequest } | undefined> {
  const segments = options.segments ?? draft.segments
  if (draft.outboundPreview) {
    const adapterId = draft.outboundPreview.conversationRef?.adapterId
    if (!adapterId) return undefined
    const request = { ...draft.outboundPreview, segments }
    request.segments = enforceTwinDisclosureFromProvenance(
      request.segments,
      request.metadata.provenance
    )
    return {
      adapterId,
      request,
    }
  }
  const sessionBinding = await getDb()
    .sessions.get(draft.sessionId)
    .then((session) =>
      session?.platformBinding &&
      (!draft.conversationKey || session.platformBinding.conversationKey === draft.conversationKey)
        ? session.platformBinding
        : undefined
    )
  const binding =
    options.binding ??
    sessionBinding ??
    (draft.conversationKey
      ? await findSessionByConversationKey(draft.conversationKey).then(
          (session) => session?.platformBinding
        )
      : undefined)
  if (!binding || !binding.adapterId) return undefined
  return {
    adapterId: binding.adapterId,
    request: {
      conversationRef: binding.conversationRef,
      segments,
      metadata: { idempotencyKey: draftApprovalIdempotencyKey(draft) },
    },
  }
}

async function findApprovedDraftJob(
  draft: ConnectorDraftRow,
  previewKey?: string
): Promise<OutboundJobRow | undefined> {
  const db = getDb()
  if (draft.approvedJobId) {
    const byId = await db.outboundQueue.get(draft.approvedJobId)
    if (byId) return byId
  }
  const candidateKeys = Array.from(
    new Set([draftApprovalIdempotencyKey(draft), ...(previewKey ? [previewKey] : [])])
  )
  for (const key of candidateKeys) {
    const rows = await db.outboundQueue.where("idempotencyKey").equals(key).toArray()
    const match = rows.find(
      (row) => row.source === "draft-approved" && row.status !== "deadlettered"
    )
    if (match) return match
  }
  return undefined
}

async function hasOccupyingOutboundRow(idempotencyKey: string): Promise<boolean> {
  return (await getDb().outboundQueue.where("idempotencyKey").equals(idempotencyKey).count()) > 0
}

const draftApprovalWrites = new Map<string, Promise<ApproveDraftResult>>()

/**
 * Approve a pending draft: enqueue the governed outbound job FIRST (a failed
 * enqueue leaves the draft pending), then atomically transition the draft from
 * `pending` to `approved`. If a concurrent rejection or expiry settled the
 * draft while the enqueue was in flight, the newly created outbound job is
 * rolled back so the operator's rejection/expiry wins cleanly.
 */
export async function approveDraftLocally(
  draftId: string,
  options: ApproveDraftLocallyOptions = {},
  localAuthorization?: LocalPersonRun
): Promise<ApproveDraftResult> {
  const previous = draftApprovalWrites.get(draftId)
  const write = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => persistDraftApprovalLocally(draftId, options, localAuthorization))
  draftApprovalWrites.set(draftId, write)
  try {
    return await write
  } finally {
    if (draftApprovalWrites.get(draftId) === write) {
      draftApprovalWrites.delete(draftId)
    }
  }
}

interface PostApprovalExecutionOutcome {
  postApprovalStatus: "completed" | "failed"
  postApprovalReason?: string
  postApprovalError?: string
  teamRunId?: string
  blockers?: import("@/lib/squads/squad-readiness").SquadReadinessBlocker[]
  createdConversationKey?: string
}

/**
 * Materialize a deferred `pendingChat` right before enqueuing an approved
 * `im.dispatch_task` draft so group creation and member invites never happen
 * before human approval (ADV08). Persists the created chat onto the draft row
 * immediately so retries reuse the same chat idempotently.
 */
async function materializePendingDispatchChat(
  draft: ConnectorDraftRow
): Promise<ConnectorDraftRow> {
  const action = draft.postApprovalAction
  if (action?.kind !== "dispatch_task" || !action.pendingChat || action.createdChat) {
    return draft
  }
  const pending = action.pendingChat
  const { getBus } = await import("@/lib/connectors/bus")
  const adapter = getBus().getAdapter(pending.adapterId)
  if (!adapter?.createChat) {
    throw new Error(`Adapter ${pending.adapterId} does not support chat creation`)
  }
  const result = await adapter.createChat({
    name: pending.title,
    memberIds: pending.memberIds,
    idempotencyKey: pending.chatIdempotencyKey,
  })
  const { bootstrapConversation } = await import("@/lib/connectors/conversation-bootstrap")
  const bootstrap = await bootstrapConversation({
    platform: pending.platform,
    adapterId: pending.adapterId,
    remoteChatId: result.chatId,
    name: pending.title,
    source: "im.dispatch_task",
  })
  const conversationRef: ConversationReference = {
    platform: pending.platform,
    adapterId: pending.adapterId,
    channelId: result.chatId,
  }
  const updated = await updateDraftPostApprovalState(draft.id, (current) => {
    const currentAction = current.postApprovalAction
    if (currentAction?.kind !== "dispatch_task") return undefined
    return {
      conversationKey: bootstrap.conversationKey,
      sessionId: bootstrap.sessionId,
      ...(current.outboundPreview
        ? {
            outboundPreview: {
              ...current.outboundPreview,
              conversationRef,
            },
          }
        : {}),
      postApprovalAction: {
        ...currentAction,
        conversationKey: bootstrap.conversationKey,
        sessionId: bootstrap.sessionId,
        createdChat: {
          conversationKey: bootstrap.conversationKey,
          sessionId: bootstrap.sessionId,
          chatId: result.chatId,
          conversationRef,
          ...(result.invalidMemberIds?.length ? { invalidMemberIds: result.invalidMemberIds } : {}),
        },
      },
    }
  })
  return updated ?? draft
}

/**
 * Ask again for the people the platform did not let into the group an approval
 * created. The group itself is never created twice.
 */
async function inviteRemainingMembers(draft: ConnectorDraftRow): Promise<ConnectorDraftRow> {
  const action = draft.postApprovalAction
  const remaining = action ? uninvitedMembers(action) : []
  if (!action?.createdChat || remaining.length === 0) return draft
  const { getBus } = await import("@/lib/connectors/bus")
  const adapter = getBus().getAdapter(action.adapterId)
  if (!adapter?.addChatMembers)
    throw new Error(`Adapter ${action.adapterId} does not support inviting members`)
  const { failed } = await adapter.addChatMembers({
    chatId: action.createdChat.chatId,
    memberIds: [...remaining],
  })
  const invalidMemberIds = failed.map(({ id }) => id)
  const updated = await updateDraftPostApprovalState(draft.id, (current) => {
    const latest = current.postApprovalAction
    if (!latest?.createdChat) return undefined
    return {
      postApprovalAction: { ...latest, createdChat: { ...latest.createdChat, invalidMemberIds } },
    }
  })
  return updated ?? draft
}

/**
 * Carry on with what an approved draft left undone: invite who is still missing
 * and start the Squad, without a second group or a second brief. Returns the
 * draft as it stands afterwards.
 */
export async function retryDraftFollowUpLocally(draftId: string): Promise<ConnectorDraftRow> {
  const draft = await getDraft(draftId)
  if (!draft) throw new DraftNotFoundError(draftId)
  if (draft.status !== "approved") throw new DraftApprovalConflictError(draftId, draft.status)
  const invited = await inviteRemainingMembers(draft).catch(async (error: unknown) => {
    await executeDispatchPostApprovalAction(draft)
    throw error
  })
  await executeDispatchPostApprovalAction(invited)
  return (await getDraft(draftId)) ?? invited
}

/** A person decided that what an approval left undone need not be done. */
export async function dismissDraftFollowUpLocally(draftId: string): Promise<void> {
  await updateDraftPostApprovalState(draftId, ({ status, postApprovalAction }) =>
    status === "approved" && postApprovalAction
      ? { postApprovalAction: { ...postApprovalAction, dismissedAt: Date.now() } }
      : undefined
  )
}

/**
 * Execute (or idempotently replay) the deferred responder override + Squad
 * admission attached to an approved `im.dispatch_task` draft (O2, ADV08).
 */
async function executeDispatchPostApprovalAction(
  draft: ConnectorDraftRow,
  editedSegments?: readonly MessageSegment[]
): Promise<PostApprovalExecutionOutcome | undefined> {
  const action = draft.postApprovalAction
  if (action?.kind !== "dispatch_task") return undefined
  if (action.status === "completed") {
    return {
      postApprovalStatus: "completed",
      ...(action.launchedRunId ? { teamRunId: action.launchedRunId } : {}),
      ...(action.createdChat?.conversationKey
        ? { createdConversationKey: action.createdChat.conversationKey }
        : {}),
    }
  }

  const effectiveGoal = briefGoalOf(action, editedSegments)
  const stableRunId = action.teamRun?.runId?.trim() || `dispatch-draft:${draft.id}`

  // Persist edited goal + stable runId before launching so a retry after crash
  // or transient failure launches with the exact edited brief and idempotency key.
  if (
    action.teamRun &&
    (effectiveGoal !== action.teamRun.goal || stableRunId !== action.teamRun.runId)
  ) {
    await updateDraftPostApprovalState(draft.id, (current) => {
      if (
        current.postApprovalAction?.kind !== "dispatch_task" ||
        !current.postApprovalAction.teamRun
      ) {
        return undefined
      }
      return {
        postApprovalAction: {
          ...current.postApprovalAction,
          teamRun: {
            ...current.postApprovalAction.teamRun,
            ...(effectiveGoal ? { goal: effectiveGoal } : {}),
            runId: stableRunId,
          },
        },
      }
    }).catch(() => undefined)
  }

  try {
    if (action.responderBoundAt === undefined) {
      const { ASSIGNMENT_ROUTING_MARKER_CLEAR, upsertByConversationKey } =
        await import("@/lib/db/conversation-overrides")
      await upsertByConversationKey({
        conversationKey: action.conversationKey,
        sessionId: action.sessionId,
        ...action.overridePatch,
        ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
      })
      await updateDraftPostApprovalState(draft.id, (current) =>
        current.postApprovalAction
          ? {
              postApprovalAction: { ...current.postApprovalAction, responderBoundAt: Date.now() },
            }
          : undefined
      ).catch(() => undefined)
    }

    let launchedRunId: string | undefined
    if (action.teamRun) {
      const [{ startTeamRunFromIM }, { getDb }] = await Promise.all([
        import("@/lib/connectors/team-dispatch"),
        import("@/lib/db/schema"),
      ])
      const session = await getDb()
        .sessions.get(action.sessionId)
        .catch(() => undefined)
      const res = await startTeamRunFromIM({
        teamId: action.teamRun.teamId,
        goal: effectiveGoal ?? action.teamRun.goal,
        runId: stableRunId,
        adapterId: action.adapterId,
        conversationKey: action.conversationKey,
        sessionId: action.sessionId,
        ...(session ? { session } : {}),
        ...(action.teamRun.initiatorUserId
          ? { initiatorUserId: action.teamRun.initiatorUserId }
          : {}),
      })
      const sameRunAlreadyOpen = res.reason === "already_running" && res.runId === stableRunId
      if (!res.started && !sameRunAlreadyOpen) {
        const reason = res.reason ?? "dispatch_error"
        await updateDraftPostApprovalState(draft.id, (current) => {
          if (current.postApprovalAction?.kind !== "dispatch_task") return undefined
          return {
            postApprovalAction: {
              ...current.postApprovalAction,
              status: "failed",
              lastReason: reason,
              lastError: undefined,
            },
          }
        }).catch(() => undefined)
        const { appendAudit } = await import("@/lib/connectors/audit")
        await appendAudit({
          adapterId: action.adapterId,
          kind: "adapter.error",
          at: Date.now(),
          conversationKey: action.conversationKey,
          reason: "draft_post_approval_action_failed",
          message: `Squad launch refused: ${reason}`,
          fields: { draftId: draft.id, actionKind: action.kind, launchReason: reason },
        }).catch(() => undefined)
        return {
          postApprovalStatus: "failed",
          postApprovalReason: reason,
          ...(res.blockers?.length ? { blockers: res.blockers } : {}),
          ...(action.createdChat?.conversationKey
            ? { createdConversationKey: action.createdChat.conversationKey }
            : {}),
        }
      }
      launchedRunId = res.runId ?? stableRunId
    }

    const completedAt = Date.now()
    await updateDraftPostApprovalState(draft.id, (current) => {
      if (current.postApprovalAction?.kind !== "dispatch_task") return undefined
      return {
        postApprovalAction: {
          ...current.postApprovalAction,
          status: "completed",
          ...(launchedRunId ? { launchedRunId } : {}),
          lastReason: undefined,
          lastError: undefined,
          completedAt,
        },
      }
    }).catch(() => undefined)

    return {
      postApprovalStatus: "completed",
      ...(launchedRunId ? { teamRunId: launchedRunId } : {}),
      ...(action.createdChat?.conversationKey
        ? { createdConversationKey: action.createdChat.conversationKey }
        : {}),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await updateDraftPostApprovalState(draft.id, (current) => {
      if (current.postApprovalAction?.kind !== "dispatch_task") return undefined
      return {
        postApprovalAction: {
          ...current.postApprovalAction,
          status: "failed",
          lastReason: "dispatch_error",
          lastError: message,
        },
      }
    }).catch(() => undefined)
    const { appendAudit } = await import("@/lib/connectors/audit")
    await appendAudit({
      adapterId: action.adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey: action.conversationKey,
      reason: "draft_post_approval_action_failed",
      message,
      fields: { draftId: draft.id, actionKind: action.kind },
    }).catch(() => undefined)
    return {
      postApprovalStatus: "failed",
      postApprovalReason: "dispatch_error",
      postApprovalError: message,
      ...(action.createdChat?.conversationKey
        ? { createdConversationKey: action.createdChat.conversationKey }
        : {}),
    }
  }
}

async function persistDraftApprovalLocally(
  draftId: string,
  options: ApproveDraftLocallyOptions,
  localAuthorization?: LocalPersonRun
): Promise<ApproveDraftResult> {
  const now = Date.now()
  let draft = await getDraft(draftId)
  if (!draft) throw new DraftNotFoundError(draftId)

  if (draft.status === "approved") {
    const resolvedApproved = await resolveApprovalRequest(draft, options)
    const previewKey = resolvedApproved?.request.metadata.idempotencyKey
    const existingApprovedJob = await findApprovedDraftJob(draft, previewKey)
    if (!existingApprovedJob) throw new DraftDeliveryTargetMissingError(draftId)
    // O2 & ADV08: If the brief was already approved & enqueued, but the
    // deferred `dispatch_task` Squad launch failed, refused, or was
    // interrupted by a crash before completing, replay ONLY the missing
    // post-approval admission idempotently using the goal persisted at initial
    // approval (never overwriting with new segments after brief was sent).
    const postApproval =
      draft.postApprovalAction?.kind === "dispatch_task"
        ? await executeDispatchPostApprovalAction(draft, undefined)
        : undefined
    return {
      draftId,
      jobId: existingApprovedJob.id,
      deliveryStatus: existingApprovedJob.status,
      alreadyApproved: true,
      ...(postApproval ?? {}),
    }
  }

  if (draft.status === "expired" || isDraftExpired(draft, now)) {
    if (draft.status === "pending") await expireDraftIfDue(draftId, now)
    throw new DraftExpiredError(draftId)
  }

  if (draft.status !== "pending") {
    throw new DraftApprovalConflictError(draftId, draft.status)
  }

  // Materialize deferred group chat creation ONLY after the draft is
  // verified pending & unexpired and a human explicitly clicked Approve.
  draft = await materializePendingDispatchChat(draft)
  const resolved = await resolveApprovalRequest(draft, options)
  const previewKey = resolved?.request.metadata.idempotencyKey
  const existingApprovedJob = await findApprovedDraftJob(draft, previewKey)

  if (existingApprovedJob) {
    const transitioned = await approveDraft(draftId, { approvedJobId: existingApprovedJob.id })
    if (!transitioned) {
      const latest = await getDraft(draftId)
      if (latest?.status === "approved") {
        const winnerJob = (await findApprovedDraftJob(latest, previewKey)) ?? existingApprovedJob
        const postApproval = await executeDispatchPostApprovalAction(latest, options.segments)
        return {
          draftId,
          jobId: winnerJob.id,
          deliveryStatus: winnerJob.status,
          alreadyApproved: true,
          ...(postApproval ?? {}),
        }
      }
      if (latest?.status === "expired") throw new DraftExpiredError(draftId)
      throw new DraftApprovalConflictError(draftId, latest?.status ?? "rejected")
    }
    const latestAfterTransition = (await getDraft(draftId)) ?? draft
    const postApproval = await executeDispatchPostApprovalAction(
      latestAfterTransition,
      options.segments
    )
    return {
      draftId,
      jobId: existingApprovedJob.id,
      deliveryStatus: existingApprovedJob.status,
      alreadyApproved: false,
      ...(postApproval ?? {}),
    }
  }

  // Never transition a draft to `approved` without a resolvable delivery
  // target; keep it `pending` so it stays visible and recoverable.
  if (!resolved) {
    throw new DraftDeliveryTargetMissingError(draftId)
  }

  // Authorization holds (`holdOutboundForAuthorization`, reauth holds) leave a
  // `deadlettered` row occupying the original `outboundPreview` idempotency key.
  // Mint the approval-specific key when the preview key is already occupied so
  // the approved delivery queues a fresh sendable job while unoccupied previews
  // preserve their caller-supplied key.
  const approvalKey = draftApprovalIdempotencyKey(draft)
  const request =
    previewKey && previewKey !== approvalKey && (await hasOccupyingOutboundRow(previewKey))
      ? {
          ...resolved.request,
          metadata: { ...resolved.request.metadata, idempotencyKey: approvalKey },
        }
      : resolved.request

  const sourceId = draft.sourceMessageId ?? request.metadata.sourceMessageId
  const source = sourceId ? await getDb().messages.get(sourceId) : undefined
  const messageId =
    source?.platformConversationKey === draft.conversationKey ? source.platformMessageId : undefined
  let job: OutboundJobRow
  try {
    job = await enqueueGoverned(
      {
        adapterId: resolved.adapterId,
        conversationKey: draft.conversationKey,
        request,
        source: "draft-approved",
        // The persisted Host execution survives edits and operator approval.
        // A legacy draft without this provenance is unverified, never a new
        // typed send and never attributed to an unrelated current turn.
        personalContext: personalSinkHost.personalSinkContextForRun(
          { executionRunId: draft.personalExecutionRunId },
          "legacy draft source unavailable"
        ),
      },
      {
        executionContext: {
          executionRunId: draft.personalExecutionRunId ?? "",
          localAuthorization,
        },
        draftApproval: { draftId },
        ...(messageId ? { slaReply: { conversationKey: draft.conversationKey, messageId } } : {}),
      }
    )
  } catch (error) {
    if (error instanceof DraftApprovalConflictError && error.currentStatus === "approved") {
      const latest = (await getDraft(draftId)) ?? draft
      const winnerJob = await findApprovedDraftJob(latest, previewKey)
      if (!winnerJob) throw new DraftDeliveryTargetMissingError(draftId)
      const postApproval = await executeDispatchPostApprovalAction(latest, undefined)
      return {
        draftId,
        jobId: winnerJob.id,
        deliveryStatus: winnerJob.status,
        alreadyApproved: true,
        ...(postApproval ?? {}),
      }
    }
    throw error
  }

  // D12-03, O2, ADV08: Execute deferred post-approval action (e.g.
  // `im.dispatch_task` responder bind + Squad launch) ONLY once a human
  // approves the draft, using any edited brief text and a stable Squad runId,
  // and persist its status so a failed/refused launch is retryable.
  const latestApprovedDraft = (await getDraft(draftId)) ?? draft
  const postApproval = await executeDispatchPostApprovalAction(
    latestApprovedDraft,
    options.segments
  )

  return {
    draftId,
    jobId: job.id,
    deliveryStatus: job.status,
    alreadyApproved: false,
    ...(postApproval ?? {}),
  }
}

/**
 * Reject a pending draft. Idempotent for a draft that is already rejected.
 *
 * A draft an approval or its TTL settled first is NOT rejected, and saying so
 * would be false: an approved draft's outbound job stays claimable, so
 * the operator must learn the rejection lost. That surfaces as
 * {@link DraftApprovalConflictError} (`draft_not_pending`, carrying the job)
 * or {@link DraftExpiredError}, the same errors a losing approval throws.
 */
export async function rejectDraftLocally(draftId: string): Promise<{ draftId: string }> {
  const draft = await getDraft(draftId)
  if (!draft) throw new DraftNotFoundError(draftId)
  if (draft.status === "pending" && (await rejectDraft(draftId))) return { draftId }
  // Not pending, or another decision committed between the read and the
  // transition: report what actually holds now.
  const settled = draft.status === "pending" ? await getDraft(draftId) : draft
  if (!settled) throw new DraftNotFoundError(draftId)
  if (settled.status === "rejected") return { draftId }
  if (settled.status === "expired") throw new DraftExpiredError(draftId)
  throw new DraftApprovalConflictError(draftId, settled.status, settled.approvedJobId)
}

/** Adapter id for a conversation key, or `undefined` when unparsable. */
export function adapterIdOfConversationKey(conversationKey: string): string | undefined {
  try {
    return parseConversationKey(conversationKey).adapterId
  } catch {
    return undefined
  }
}
