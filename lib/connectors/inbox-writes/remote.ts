/**
 * Remote (thin-client) inbox writes — ADR-0131 cross-shell inbox relay.
 *
 * A phone, a web companion, or a desktop driving a remote host does not run
 * connector adapters; every write is shipped to the paired host through the
 * durable `mobileOutboundQueue` (`lib/db/mobile-outbound-queue.ts`) and
 * dispatched by `lib/queue/outbound-queue.ts` as an RPC with the row's
 * idempotency key as the `Idempotency-Key` header. Each write ALSO lands an
 * optimistic local mirror so the UI reflects it immediately; the host's
 * authoritative row replaces the mirror through companion sync.
 *
 * Idempotency contract (all three writes): the queue row's `idempotencyKey`
 * is minted once by the caller and reused on every retry, so the host arm can
 * dedupe (`outboundQueue.where("idempotencyKey")`, draft status) and the
 * Rust ledger can replay a cached response.
 */

import { stableJson } from "@/lib/utils/stable-json"
import {
  captureOutboundQueueScope,
  enqueue,
  enqueueInScope,
  type OutboundQueueScope,
} from "@/lib/db/mobile-outbound-queue"
import type { MobileOutboundJobRow } from "@/lib/db/mobile-outbound-types"
import { DraftExpiredError, isDraftExpired } from "@/lib/db/connector-drafts"
import { getDb } from "@/lib/db/schema"
import { sha256Uuid } from "@/lib/share/hash"
import type { StoredMessage } from "@cognia/agent-config-types"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import { draftApprovalIdempotencyKey, segmentsToMessageParts, type ManualReplyInput } from "./local"
import {
  applyOptimisticOverrideMutation,
  conversationKeyOfMutation,
  encodeOverrideMutationClears,
  hasOverridePrecondition,
  type ConversationOverrideMutation,
} from "./override-mutation"
import { markPendingOverrideMutation } from "./pending-overrides"
import { INBOX_WRITE_COMMANDS } from "./route"
import { markSessionDirty } from "@/lib/chat/search/indexer"
import { invalidatePersistSnapshot, stampSessionLastMessage } from "@/lib/db/messages"

export interface RemoteWriteOptions {
  /** Human label rendered in the offline-queue UI. */
  label?: string
}

/**
 * Fixes the Host a reply or a decision is meant for. Capture it when the person
 * acts, before anything is awaited: what they wrote or decided about one Host's
 * conversation is refused, not handed to whichever Host is selected by then.
 */
export { captureOutboundQueueScope as captureRelayScope }
export type RelayScope = OutboundQueueScope

export interface RemoteManualReplyResult {
  /** The durable queue row carrying the RPC. */
  queueRow: MobileOutboundJobRow
  /** The optimistic local message id (== `clientMessageId`). */
  messageId: string
}

/**
 * Relay a manual reply: enqueue `connector_enqueue_outbound`, then write the
 * optimistic `user` message under the client-minted id the host will reuse.
 */
export async function sendManualReplyRemotely(
  input: ManualReplyInput & { clientMessageId: string },
  options: RemoteWriteOptions & { scope?: RelayScope } = {}
): Promise<RemoteManualReplyResult> {
  const scope = options.scope ?? captureOutboundQueueScope()
  const { db } = scope
  const queueRow = await db.transaction(
    "rw",
    [db.mobileOutboundQueue, db.messages, db.sessions],
    async () => {
      const queued = await enqueueInScope(scope, {
        command: INBOX_WRITE_COMMANDS.send,
        idempotencyKey: input.idempotencyKey,
        label: options.label,
        payload: {
          adapterId: input.adapterId,
          conversationKey: input.conversationKey,
          sessionId: input.sessionId,
          clientMessageId: input.clientMessageId,
          ...(input.messageMetadata ? { messageMetadata: input.messageMetadata } : {}),
          request: {
            conversationRef: input.conversationRef,
            segments: input.segments,
            metadata: { idempotencyKey: input.idempotencyKey },
            ...(input.replyTo ? { replyTo: input.replyTo } : {}),
            ...(input.threadId ? { threadId: input.threadId } : {}),
          },
        },
      })
      const parts = segmentsToMessageParts(input.segments)
      const row: StoredMessage = {
        id: input.clientMessageId,
        sessionId: input.sessionId,
        role: "user",
        parts: parts.length > 0 ? parts : [{ type: "text", text: "" }],
        // The host stamps `outboundJobId` on its authoritative copy; until that
        // syncs down, track the relay independently of platform delivery.
        metadata: {
          ...input.messageMetadata,
          relayIdempotencyKey: input.idempotencyKey,
          relayState: "pending",
          personalMarkVersion: 1,
        },
        createdAt: Date.now(),
      }
      await db.messages.put(row)
      await stampSessionLastMessage(input.sessionId, row)
      return queued
    }
  )
  markSessionDirty(input.sessionId)
  invalidatePersistSnapshot(input.sessionId)
  return { queueRow, messageId: input.clientMessageId }
}

/**
 * Deterministic UUID wire key for a relayed draft approval. Host RPC
 * admission requires UUID `Idempotency-Key` headers; deriving from the draft
 * identity (and edited segments when supplied) keeps retries and restarts
 * idempotent while avoiding request-hash collisions if an unsent approval is
 * withdrawn and re-submitted with different text.
 */
export function draftApprovalRelayIdempotencyKey(
  draftId: string,
  segments?: readonly MessageSegment[]
): Promise<string> {
  const base = draftApprovalIdempotencyKey({ id: draftId })
  const seed = segments
    ? `cognia:inbox-relay:${base}:${stableJson(segments)}`
    : `cognia:inbox-relay:${base}`
  return sha256Uuid(seed)
}

/** Deterministic UUID wire key for a relayed draft rejection. */
export function draftRejectionRelayIdempotencyKey(draftId: string): Promise<string> {
  return sha256Uuid(`cognia:inbox-relay:cdr-reject:${draftId}`)
}

/**
 * Relay a draft approval (with optional edited segments), then flip the
 * local mirror to `approved` with `relayDecision` tracking so a terminal
 * refusal or confirmed unsent withdrawal restores pending work.
 */
export async function approveDraftRemotely(
  draftId: string,
  segments: MessageSegment[] | undefined,
  options: RemoteWriteOptions = {}
): Promise<MobileOutboundJobRow> {
  const scope = captureOutboundQueueScope()
  const { db } = scope
  const idempotencyKey = await draftApprovalRelayIdempotencyKey(draftId, segments)
  const outcome = await db.transaction(
    "rw",
    db.mobileOutboundQueue,
    db.connectorDrafts,
    async (): Promise<{ expired: true } | { expired: false; queueRow: MobileOutboundJobRow }> => {
      // The expiry decision reads the clock inside the transaction.
      const now = Date.now()
      const draft = await db.connectorDrafts.get(draftId)
      if (
        draft?.status === "expired" ||
        (draft?.status === "pending" && isDraftExpired(draft, now))
      ) {
        if (draft.status === "pending") {
          await db.connectorDrafts.update(draftId, { status: "expired", updatedAt: now })
        }
        return { expired: true }
      }
      const queued = await enqueueInScope(scope, {
        command: INBOX_WRITE_COMMANDS.approve,
        idempotencyKey,
        label: options.label,
        payload: { draftId, ...(segments ? { segments } : {}) },
      })
      if (draft?.status === "pending") {
        await db.connectorDrafts.update(draftId, {
          status: "approved",
          updatedAt: now,
          relayDecision: {
            queueId: queued.id,
            action: "approve",
            state: "awaiting_host",
            previousUpdatedAt: draft.updatedAt ?? draft.createdAt,
          },
        })
      }
      return { expired: false, queueRow: queued }
    }
  )
  if (outcome.expired) throw new DraftExpiredError(draftId)
  return outcome.queueRow
}

/** Relay a draft rejection, then flip the local mirror to `rejected`. */
export async function rejectDraftRemotely(
  draftId: string,
  options: RemoteWriteOptions = {}
): Promise<MobileOutboundJobRow> {
  const scope = captureOutboundQueueScope()
  const { db } = scope
  const idempotencyKey = await draftRejectionRelayIdempotencyKey(draftId)
  return db.transaction("rw", db.mobileOutboundQueue, db.connectorDrafts, async () => {
    const now = Date.now()
    const draft = await db.connectorDrafts.get(draftId)
    const queued = await enqueueInScope(scope, {
      command: INBOX_WRITE_COMMANDS.reject,
      idempotencyKey,
      label: options.label,
      payload: { draftId },
    })
    if (draft?.status === "pending") {
      await db.connectorDrafts.update(draftId, {
        status: "rejected",
        updatedAt: now,
        relayDecision: {
          queueId: queued.id,
          action: "reject",
          state: "awaiting_host",
          previousUpdatedAt: draft.updatedAt ?? draft.createdAt,
        },
      })
    }
    return queued
  })
}

/**
 * Relay an override mutation: mark the conversation key pending (so a
 * concurrent sync pull cannot clobber the optimistic write), enqueue
 * `conversation_overrides_update { mutation }`, apply the optimistic mirror,
 * release the memory marker (the queue row keeps the key pending until the
 * host has applied it — see `pending-overrides.ts`).
 */
export async function mutateOverrideRemotely(
  mutation: ConversationOverrideMutation,
  options: RemoteWriteOptions = {}
): Promise<MobileOutboundJobRow> {
  const key = conversationKeyOfMutation(mutation)
  const release = key ? markPendingOverrideMutation(key) : () => undefined
  try {
    const queueInput = {
      command: INBOX_WRITE_COMMANDS.override,
      idempotencyKey: crypto.randomUUID(),
      label: options.label,
      payload: { mutation: encodeOverrideMutationClears(mutation) },
    }
    if (hasOverridePrecondition(mutation)) {
      // A fenced write (Undo) checks the mirror, writes it and persists
      // the relay row in ONE transaction. A stale Undo conflicts before
      // anything is queued, and a relay that cannot be queued (no active
      // runtime target) rolls the optimistic write back with it.
      const db = getDb()
      return await db.transaction(
        "rw",
        db.mobileOutboundQueue,
        db.conversationOverrides,
        async () => {
          await applyOptimisticOverrideMutation(mutation)
          return enqueue(queueInput)
        }
      )
    }
    // Unfenced writes queue first, so no optimistic mirror exists without the
    // durable relay that backs it; the Host's row replaces the mirror.
    const queueRow = await enqueue(queueInput)
    await applyOptimisticOverrideMutation(mutation)
    return queueRow
  } finally {
    release()
  }
}
