/**
 * CRUD layer for the `outboundQueue` Dexie table (schema v18, extended at v41).
 *
 * Outbound delivery jobs are processed FIFO per conversation lane.
 * The runner uses `pickNextDue` to claim the oldest pending row whose
 * `nextAttemptAt <= now`, then transitions it through the lifecycle:
 * pending → sending → sent | failed | deadlettered.
 *
 * Provenance: every enqueue MUST declare a `source` (added at v41) so the
 * inbox UI can render the right badge and the audit log can drill down on
 * origin. Rows persisted before v41 backfill to `"ai-run"` via the v41
 * upgrade hook — but new rows MUST declare explicitly; the type system
 * enforces this so a workflow-pushed message never silently looks like an
 * ai-run reply.
 */

import { trackInboxEvent } from "@/lib/telemetry/inbox-events"
import Dexie, { type Collection, type Table } from "dexie"
import type { StoredMessage } from "@cognia/agent-config-types"
import type {
  ConnectorDraftRow,
  OutboundJobRow,
  OutboundJobSource,
  OutboundJobStatus,
  OutboundJobWorkflowSource,
} from "./connector-types"
import type {
  OutboundJobAuthorization,
  OutboundJobAuthorizationProvenance,
} from "@cognia/plugin-contract/lib/db/connector-types"
import {
  recordActionReviewReceiptInsideTransaction,
  recordActionReviewReceiptGovernance,
  type ActionReviewReceiptRow,
} from "./action-review-receipts"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import type { ConnectorDeliveryStatus } from "@cognia/plugin-contract/types/connectors/event"
import { recordInbound } from "./inbound-ledger"
import {
  DraftApprovalConflictError,
  DraftExpiredError,
  DraftNotFoundError,
  isDraftExpired,
} from "./connector-drafts"
import { markResponded } from "./conversation-overrides"
import { captureDatabaseScope, getDb } from "./schema"
import {
  amendDelivery,
  recordQueuedNotification,
  type ScheduledDeliveryAttempt,
  queuedJobIds,
  settledDelivery,
} from "./scheduled-delivery"
import { recordTombstones } from "./tombstones"
import { append as appendConnectorAudit } from "./connector-audit"
import { resolveScopeProjectId } from "./project-scope"
import { publishSyncInvalidate } from "@/lib/sync/host-invalidate"
import {
  jobExecutionTables,
  reopenJobExecutionInsideTransaction,
  settleJobExecutionInsideTransaction,
} from "./execution-runs"
import {
  consumePersonalDisclosureForEnqueue,
  hasPersonalDisclosureCapability,
} from "@/lib/execution/personal-disclosure"

/**
 * Companion fan-out (ADR-0131 inbox relay). Every status write below stamps
 * the indexed `updatedAt` (v173 — the companion sync cursor for this table)
 * and asks paired thin clients to re-pull the `outboundQueue` status
 * projection. Coalesced (150 ms per table) and best-effort inside
 * `publishSyncInvalidate`; a no-op off the connector host.
 */
function invalidate(conversationKey?: string): void {
  publishSyncInvalidate("outboundQueue", conversationKey)
}

/**
 * Rows mirrored from a paired host (`syncedFromHost: true`) are status
 * projections, never work for THIS runner. Applied to every due-queue and
 * stale-claim reader so a thin client's local runner (which exists on the
 * desktop-as-thin-client) can never dispatch the host's job a second time.
 */
function isLocallyDispatchable(row: OutboundJobRow): boolean {
  return row.syncedFromHost !== true
}

/**
 * How many messages one connection may have waiting (`pending` / `failed` /
 * `sending`) before it takes no more. A message is refused before it is
 * accepted, never dropped afterwards, and a jammed connection fills only its
 * own queue: the others keep sending. Sent and dead-lettered rows are history,
 * bounded by {@link sweepTerminalOutboundRows}, and rows mirrored from a
 * paired Host are that Host's.
 */
export const OUTBOUND_QUEUE_SOFT_CAP = 5000
let outboundQueueSoftCap = OUTBOUND_QUEUE_SOFT_CAP

/** Test-only threshold override so boundary tests do not need 5000 IDB rows. */
export function __setOutboundQueueSoftCapForTesting(softCap: number): () => void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("__setOutboundQueueSoftCapForTesting() is only available when NODE_ENV=test")
  }
  if (!Number.isSafeInteger(softCap) || softCap < 1) {
    throw new Error("Outbound queue test soft cap must be a positive safe integer")
  }

  const previous = outboundQueueSoftCap
  outboundQueueSoftCap = softCap
  let active = true
  return () => {
    if (!active) return
    active = false
    outboundQueueSoftCap = previous
  }
}

/** A connection has too many messages waiting to take another one. */
export class OutboundQueueFullError extends Error {
  readonly code = "queue_full"
  constructor(readonly adapterId: string) {
    super(`Connection ${adapterId} has ${outboundQueueSoftCap} messages waiting and takes no more`)
    this.name = "OutboundQueueFullError"
  }
}

/** The messages `adapterId` has waiting here. */
async function countWaiting(db: ReturnType<typeof getDb>, adapterId: string): Promise<number> {
  // One per read: a collection over several keys counts right only once.
  const waiting = () =>
    db.outboundQueue.where("[adapterId+status]").anyOf([
      [adapterId, "pending"],
      [adapterId, "failed"],
      [adapterId, "sending"],
    ])
  // The index answers without a row; mirrored rows are told apart only near the cap.
  const all = await waiting().count()
  return all < outboundQueueSoftCap ? all : waiting().filter(isLocallyDispatchable).count()
}

/**
 * How long a settled row stays, counted from when it settled: nothing else
 * prunes them (a 5-minute presence card alone writes ~288 a day), and a message
 * that waited long before it ended keeps its evidence as long as any other.
 */
export const OUTBOUND_TERMINAL_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

/** Max terminal rows deleted per sweep run — keeps one tick's IDB work bounded. */
export const OUTBOUND_RETENTION_SWEEP_BATCH = 1000

/**
 * Grace period before a `sending` row is considered a stale claim from an
 * interrupted runner (crash / reload between `markSending` and
 * `markSent`/`markFailed`). Must comfortably exceed the slowest legitimate
 * adapter send (large file uploads run tens of seconds).
 */
export const STALE_SENDING_GRACE_MS = 5 * 60_000

/** Maximum rows returned by one due-queue read. */
export const OUTBOUND_DUE_BATCH_SIZE = 128

function newId(): string {
  return "oqj_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

// ── Enqueue wake signal ────────────────────────────────────────────────────
//
// The outbound runner used to busy-poll `pickNextDue` every 200ms. It now
// sleeps until either the next retry deadline or a fresh enqueue. This bus is
// the "fresh enqueue" wake: `enqueueOutbound` fires it from the single
// chokepoint that every enqueue path (ai-run, manual, workflow, draft) flows
// through, so the runner wakes for all of them without each call-site knowing
// about the runner. Built on `EventTarget` exactly like
// `lib/connectors/credentials-events.ts` — works in the browser shell and the
// Tauri webview alike, and keeps the connector→db dependency direction intact
// (the runner imports this; this module imports nothing from lib/connectors).

const OUTBOUND_ENQUEUED_EVENT = "connectors:outbound:enqueued"
const OUTBOUND_CARD_SETTLEMENT_EVENT = "connectors:outbound:card-settlement"
const outboundBus: EventTarget = new EventTarget()

/**
 * Subscribe to "an outbound job was enqueued" notifications. Returns an
 * unsubscribe function. The handler receives no payload — it's a pure wake
 * signal; the runner re-queries the table to decide what to do.
 */
export function subscribeOutboundEnqueued(handler: () => void): () => void {
  const listener = () => {
    try {
      handler()
    } catch (err) {
      console.error(
        "[outbound-jobs] enqueue subscriber threw:",
        err instanceof Error ? err.message : String(err)
      )
    }
  }
  outboundBus.addEventListener(OUTBOUND_ENQUEUED_EVENT, listener)
  return () => outboundBus.removeEventListener(OUTBOUND_ENQUEUED_EVENT, listener)
}

function emitOutboundEnqueued(): void {
  outboundBus.dispatchEvent(new Event(OUTBOUND_ENQUEUED_EVENT))
}

/**
 * Subscribe to "a card job with deferred closed-card settlement landed on sent"
 * notifications (used for async provider delivery receipts, W03). Keeps the
 * connector → db import direction intact.
 */
export function subscribePendingCardSettlement(handler: (jobId: string) => void): () => void {
  const listener = (event: Event) => {
    const jobId = (event as CustomEvent<{ jobId?: string }>).detail?.jobId
    if (!jobId) return
    try {
      handler(jobId)
    } catch (err) {
      console.error(
        "[outbound-jobs] card-settlement subscriber threw:",
        err instanceof Error ? err.message : String(err)
      )
    }
  }
  outboundBus.addEventListener(OUTBOUND_CARD_SETTLEMENT_EVENT, listener)
  return () => outboundBus.removeEventListener(OUTBOUND_CARD_SETTLEMENT_EVENT, listener)
}

function emitPendingCardSettlement(jobId: string): void {
  outboundBus.dispatchEvent(new CustomEvent(OUTBOUND_CARD_SETTLEMENT_EVENT, { detail: { jobId } }))
}

/** Wake the outbound runner after transaction-bound notification job commits. */
export function notifyOutboundEnqueued(): void {
  emitOutboundEnqueued()
}

/**
 * Deferred closed-card edit attached to an in-flight approval / ask_user card
 * job when the decision settles before the platform returns `platformMessageId`
 * (W03). Stored as a non-indexed host-only property on `outboundQueue` rows.
 */
export interface PendingCardSettlement {
  surfaceId: string
  state: string
  segments: import("@cognia/plugin-contract/types/connectors/segment").MessageSegment[]
  idempotencyKey: string
  personalContext: import("@/lib/execution/personal-sink").PersonalSinkContext
  conversationKey: string
}

type OutboundJobCardExtras = {
  expiresAt?: number
  pendingCardSettlement?: PendingCardSettlement
}

export function readOutboundJobCardLifecycle(
  row: OutboundJobRow | undefined
): OutboundJobCardExtras {
  if (!row) return {}
  const ext = row as OutboundJobRow & OutboundJobCardExtras
  return {
    ...(typeof ext.expiresAt === "number" && Number.isFinite(ext.expiresAt)
      ? { expiresAt: ext.expiresAt }
      : {}),
    ...(ext.pendingCardSettlement ? { pendingCardSettlement: ext.pendingCardSettlement } : {}),
  }
}

export interface EnqueueInput {
  personalSourceContext?: OutboundJobRow["personalSourceContext"]
  personalNarrowing?: OutboundJobRow["personalNarrowing"]
  /** Host-only fixed notice for a personal delivery narrowed to a private audience. */
  personalDeliveryNotice?: OutboundJobRow["personalDeliveryNotice"]
  adapterId: string
  conversationKey: string
  request: OutboundRequest
  /** Override nextAttemptAt — defaults to now (immediate). */
  nextAttemptAt?: number
  /**
   * Optional wall-clock expiry deadline (W03). After this timestamp the runner
   * drops the unsent job instead of delivering stale interactive buttons.
   */
  expiresAt?: number
  /**
   * Provenance of this enqueue. Required at schema v41+. The four legal
   * values correspond to the four paths that can produce an outbound:
   * the connector ai-loop reply (`"ai-run"`), the inbox manual composer
   * (`"manual"`), a Visual Workflow `action.connector.send` node
   * (`"workflow"`, in which case `sourceWorkflow` MUST also be set), or a
   * draft approval (`"draft-approved"`).
   */
  source: OutboundJobSource
  /**
   * Workflow back-reference. Required when `source === "workflow"`,
   * ignored otherwise.
   */
  sourceWorkflow?: OutboundJobWorkflowSource
  /** Manual transcript committed atomically with this delivery job. */
  localMessage?: StoredMessage
  /**
   * What authorized the delivery (ADR-0239). Set by the delivery gateway
   * after it plans the delivery; persisted verbatim.
   */
  authorizedBy?: OutboundJobAuthorization
  authorizationProvenance?: OutboundJobAuthorizationProvenance
  /** See {@link OutboundJobRow.proactivePushKey}. */
  proactivePushKey?: OutboundJobRow["proactivePushKey"]
  /** See {@link OutboundJobRow.finishesPreview}. */
  finishesPreview?: OutboundJobRow["finishesPreview"]
  /** See {@link OutboundJobRow.aiReply}. */
  aiReply?: OutboundJobRow["aiReply"]
  /** Written atomically with the job; receipt failure aborts the enqueue. */
  receipt?: ActionReviewReceiptRow
}

/** A competing worker already moved the claim or consumed the card intent. */
export class OutboundSourceChangedError extends Error {}

/** Host-only options outside the serializable delivery request. */
export interface OutboundEnqueueOptions {
  schedulerDelivery?: ScheduledDeliveryAttempt
  reroute?: {
    oldJobId: string
    claimedAt: number
    mechanism: "failover" | "balanced"
    message: string
  }
  /** Only an actual reply settles the original inbound occurrence, on delivery. */
  slaReply?: OutboundJobRow["slaReply"]
  cardSettlement?: { jobId: string; idempotencyKey: string }
  /** Host-only in-memory capability; serialized or plugin-supplied objects grant nothing. */
  personalDisclosureContext?: import("@/lib/execution/personal-sink").PersonalSinkContext
  signal?: AbortSignal
  executionContext?: import("@/lib/execution/acting-authority").JobExecutionContext
  /**
   * Atomic draft-approval guard: include `connectorDrafts` in the
   * enqueue transaction, verify the draft is still `pending` and un-expired,
   * and transition it to `approved` (`approvedJobId`) in the SAME IndexedDB
   * transaction as `outboundQueue.bulkAdd` so no runner can ever claim a job
   * whose draft was concurrently rejected or expired.
   */
  draftApproval?: {
    draftId: string
  }
}

export async function enqueueOutbound(
  input: EnqueueInput,
  options?: OutboundEnqueueOptions
): Promise<OutboundJobRow> {
  return (await enqueueOutboundMany([input], options))[0]
}

/**
 * Persist a fan-out in one transaction and emit one wake. Sequence allocation
 * is conversation-local and transactional, so rows created in the same
 * millisecond still have a deterministic FIFO order.
 */
export async function enqueueOutboundMany(
  inputs: readonly EnqueueInput[],
  options: OutboundEnqueueOptions & { now?: number } = {}
): Promise<OutboundJobRow[]> {
  options.signal?.throwIfAborted()
  if (inputs.length === 0) return []
  // AI/workflow callers may inherit a Dexie zone whose transaction completed
  // while awaiting model or plugin work. Keep every scope read and the write
  // transaction outside that stale ambient zone or the send can be lost with
  // TransactionInactiveError.
  return Dexie.ignoreTransaction(async () => {
    const [{ startJobExecutionRun, preloadJobExecutionRunModules }] = await Promise.all([
      import("@/lib/execution/acting-authority"),
      import("./execution-runs"),
      import("@/lib/execution/run-authority"),
      import("@/lib/execution/personal-egress"),
      import("@/lib/execution/personal-sink"),
    ])
    await preloadJobExecutionRunModules?.()
    const db = getDb()
    const conversationKeys = Array.from(new Set(inputs.map((input) => input.conversationKey)))
    const overrides = await db.conversationOverrides
      .where("conversationKey")
      .anyOf(conversationKeys)
      .toArray()
    const projectByConversation = new Map(
      overrides.map((override) => [override.conversationKey, override.projectId])
    )
    const fallbackProjectId = await resolveScopeProjectId()
    options.signal?.throwIfAborted()

    const tables: Table[] = [db.outboundQueue]
    if (options.reroute) tables.push(db.notificationDeliveryIntents)
    if (options.draftApproval) tables.push(db.connectorDrafts)
    if (
      options.personalDisclosureContext &&
      hasPersonalDisclosureCapability(options.personalDisclosureContext)
    )
      tables.push(db.actionReviewReceipts, db.messages, db.sessions, db.adapterInstances)
    if (inputs.some((input) => input.localMessage)) tables.push(db.messages)
    if (inputs.some((input) => input.receipt)) tables.push(db.actionReviewReceipts)
    const attempt = options.schedulerDelivery
    if (attempt) {
      if (inputs.length !== 1)
        throw new OutboundSourceChangedError("A scheduled notice belongs to one delivery")
      tables.push(db.scheduledTasks, db.scheduledTaskRuns)
    }
    // Bind before the queue row becomes visible to any runner or wake.
    tables.push(db.executionRuns, db.executionRunEvents, db.notificationProjectionWork)
    let abortTransaction: (() => void) | undefined
    type EnqueueTxOutcome =
      | { kind: "queued"; rows: OutboundJobRow[]; draftConversationKey?: string }
      | { kind: "draft_missing" }
      | { kind: "draft_expired"; conversationKey: string }
      | { kind: "draft_conflict"; draft: ConnectorDraftRow }
    // One native async scope lets Dexie track the authority admission's awaits;
    // nested async callbacks in a promise chain can outlive the queue transaction.
    const outcome = await db
      .transaction("rw", tables, async (): Promise<EnqueueTxOutcome> => {
        const transaction = Dexie.currentTransaction!
        abortTransaction = () => transaction.abort()
        options.signal?.addEventListener("abort", abortTransaction, { once: true })
        options.signal?.throwIfAborted()
        // Read the clock at commit, not before the scope reads above: a
        // draft whose TTL elapses while they await must not be approved.
        const now = options.now ?? Date.now()
        let draftConversationKey: string | undefined
        if (options.draftApproval) {
          const draft = await db.connectorDrafts.get(options.draftApproval.draftId)
          if (!draft) return { kind: "draft_missing" }
          if (draft.status !== "pending") {
            return { kind: "draft_conflict", draft }
          }
          if (isDraftExpired(draft, now)) {
            await db.connectorDrafts.update(draft.id, { status: "expired", updatedAt: now })
            return { kind: "draft_expired", conversationKey: draft.conversationKey }
          }
          draftConversationKey = draft.conversationKey
        }
        const newestRows = await Dexie.Promise.all(
          conversationKeys.map((conversationKey) =>
            db.outboundQueue
              .where("[conversationKey+orderSeq]")
              .between([conversationKey, -Infinity], [conversationKey, Infinity])
              .last()
          )
        )
        // A reroute hands an accepted message to a sibling: it adds none.
        if (!options.reroute) {
          for (const adapterId of new Set(inputs.map((input) => input.adapterId))) {
            const added = inputs.filter((input) => input.adapterId === adapterId).length
            if ((await countWaiting(db, adapterId)) + added > outboundQueueSoftCap)
              throw new OutboundQueueFullError(adapterId)
          }
        }
        options.signal?.throwIfAborted()
        const nextSequence = new Map(
          conversationKeys.map((conversationKey, index) => [
            conversationKey,
            newestRows[index]?.orderSeq ?? 0,
          ])
        )
        const created = inputs.map((input, index) => {
          const slaReply = index === inputs.length - 1 ? options.slaReply : undefined
          const orderSeq = (nextSequence.get(input.conversationKey) ?? 0) + 1
          nextSequence.set(input.conversationKey, orderSeq)
          return {
            id: newId(),
            adapterId: input.adapterId,
            projectId: projectByConversation.get(input.conversationKey) ?? fallbackProjectId,
            conversationKey: input.conversationKey,
            request: input.request,
            status: "pending" as const,
            attempts: 0,
            createdAt: now,
            updatedAt: now,
            orderSeq,
            nextAttemptAt: input.nextAttemptAt ?? now,
            idempotencyKey: input.request.metadata.idempotencyKey,
            source: input.source,
            ...(slaReply ? { slaReply } : {}),
            ...(attempt && { schedulerDelivery: attempt.owner }),
            ...(input.personalSourceContext
              ? { personalSourceContext: structuredClone(input.personalSourceContext) }
              : {}),
            ...(input.personalNarrowing
              ? { personalNarrowing: structuredClone(input.personalNarrowing) }
              : {}),
            ...(input.personalDeliveryNotice
              ? { personalDeliveryNotice: structuredClone(input.personalDeliveryNotice) }
              : {}),
            ...(input.source === "workflow" && input.sourceWorkflow
              ? { sourceWorkflow: input.sourceWorkflow }
              : {}),
            ...(input.authorizedBy ? { authorizedBy: input.authorizedBy } : {}),
            ...(input.authorizationProvenance
              ? { authorizationProvenance: input.authorizationProvenance }
              : {}),
            ...(input.proactivePushKey ? { proactivePushKey: input.proactivePushKey } : {}),
            ...(input.finishesPreview ? { finishesPreview: true as const } : {}),
            ...(input.aiReply ? { aiReply: { ...input.aiReply } } : {}),
            ...(typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt)
              ? { expiresAt: input.expiresAt }
              : {}),
          } satisfies OutboundJobRow & OutboundJobCardExtras
        })
        await db.outboundQueue.bulkAdd(created)
        if (attempt && !(await recordQueuedNotification(db, attempt, created[0].id)))
          throw new OutboundSourceChangedError("Scheduled execution changed before enqueue")
        if (options.draftApproval && created[0]) {
          await db.connectorDrafts.update(options.draftApproval.draftId, {
            status: "approved",
            approvedJobId: created[0].id,
            updatedAt: now,
          })
        }
        options.signal?.throwIfAborted()
        const messages = inputs.flatMap((input, index) =>
          input.localMessage
            ? [
                {
                  ...input.localMessage,
                  metadata: {
                    ...input.localMessage.metadata,
                    outboundJobId: created[index].id,
                    personalMarkVersion: 1,
                  },
                },
              ]
            : []
        )
        if (messages.length) await db.messages.bulkPut(messages)
        // The whole batch commits together, so no receipt of it may be
        // trimmed by a later one's write.
        const batchReceipts = new Set(inputs.flatMap((input) => input.receipt?.id ?? []))
        for (const input of inputs) {
          if (input.receipt)
            await recordActionReviewReceiptInsideTransaction(
              db,
              input.receipt,
              undefined,
              batchReceipts
            )
        }
        for (const row of created) {
          await startJobExecutionRun(`outbound:${row.id}`, options.executionContext, {
            delivery: true,
          })
        }
        await consumePersonalDisclosureForEnqueue(db, options.personalDisclosureContext, created)
        // Commit after the new execution inherits its live parent.
        if (options.reroute) await transferReroute(db, options.reroute, created[0], now)
        if (options.cardSettlement) {
          const { jobId, idempotencyKey } = options.cardSettlement
          const queue = db.outboundQueue as Table<OutboundJobRow & OutboundJobCardExtras, string>
          const row = await queue.get(jobId)
          if (row?.pendingCardSettlement?.idempotencyKey !== idempotencyKey)
            throw new OutboundSourceChangedError("Card settlement already consumed")
          await queue.update(jobId, { pendingCardSettlement: undefined, updatedAt: now })
        }
        return { kind: "queued", rows: created, draftConversationKey }
      })
      .catch(async (error) => {
        // An abort during IndexedDB request construction may surface as
        // InvalidStateError; preserve the host-owned cancellation reason.
        options.signal?.throwIfAborted()
        if (error instanceof OutboundQueueFullError)
          await auditQueueFull(
            inputs.find((input) => input.adapterId === error.adapterId)!,
            error
          )
        throw error
      })
      .finally(() => {
        if (abortTransaction) options.signal?.removeEventListener("abort", abortTransaction)
      })

    if (outcome.kind === "draft_missing") {
      throw new DraftNotFoundError(options.draftApproval!.draftId)
    }
    if (outcome.kind === "draft_expired") {
      publishSyncInvalidate("connectorDrafts", outcome.conversationKey)
      throw new DraftExpiredError(options.draftApproval!.draftId)
    }
    if (outcome.kind === "draft_conflict") {
      throw new DraftApprovalConflictError(
        outcome.draft.id,
        outcome.draft.status,
        outcome.draft.approvedJobId
      )
    }
    const { rows } = outcome
    if (outcome.draftConversationKey) {
      publishSyncInvalidate("connectorDrafts", outcome.draftConversationKey)
    }
    for (const input of inputs) {
      if (input.receipt) await recordActionReviewReceiptGovernance(input.receipt)
    }
    emitOutboundEnqueued()
    for (const conversationKey of conversationKeys) invalidate(conversationKey)
    return rows
  })
}

/**
 * Whether a caller may still decide about `row`: while it waits, or, with
 * `claimedAt`, while the claim the caller took at that time is still the one
 * that holds it. A runner that lost its claim must not touch the next one.
 */
export function heldBy(row: OutboundJobRow | undefined, claimedAt?: number): row is OutboundJobRow {
  if (!row || row.pendingReceipt || !isLocallyDispatchable(row)) return false
  return claimedAt === undefined
    ? row.status === "pending" || row.status === "failed"
    : row.status === "sending" && row.claimedAt === claimedAt
}

/** Persist a runner's fresh authorization and its receipt before claiming work. */
export async function updateOutboundAuthorization(
  jobId: string,
  authorizationProvenance: OutboundJobAuthorizationProvenance,
  authorizedBy: OutboundJobAuthorization | undefined,
  receipt?: ActionReviewReceiptRow,
  options: { claimedAt?: number } = {}
): Promise<boolean> {
  const db = getDb()
  const tables: Table[] = [db.outboundQueue]
  if (receipt) tables.push(db.actionReviewReceipts)
  const updated = await db.transaction("rw", tables, async () => {
    const row = await db.outboundQueue.get(jobId)
    if (!heldBy(row, options.claimedAt)) return false
    await db.outboundQueue.update(jobId, {
      authorizationProvenance,
      authorizedBy,
      updatedAt: Date.now(),
    })
    if (receipt) await recordActionReviewReceiptInsideTransaction(db, receipt)
    return true
  })
  if (updated) {
    if (receipt) await recordActionReviewReceiptGovernance(receipt)
    invalidate()
  }
  return updated
}

/**
 * Hold a job its authorization no longer allows: dead-letter it and, when it
 * waits for a person, write its draft, in one transaction and only while the row
 * is still waiting (or, with `claimedAt`, still this runner's claim). Two
 * runners that re-planned the same job leave one draft (the second finds the
 * row already held, and returns false so it records no second receipt), and a
 * crash cannot keep the draft without the hold or the reverse.
 */
export async function holdOutboundForAuthorization(
  jobId: string,
  hold: { errorCode: string; message: string; draft?: ConnectorDraftRow; claimedAt?: number }
): Promise<boolean> {
  const db = getDb()
  const tables: Table[] = [db.outboundQueue, ...jobExecutionTables(db)]
  if (hold.draft) tables.push(db.connectorDrafts)
  const held = await db.transaction("rw", tables, async () => {
    const row = await db.outboundQueue.get(jobId)
    if (!heldBy(row, hold.claimedAt)) return false
    if (hold.draft) await db.connectorDrafts.add(hold.draft)
    await db.outboundQueue.update(jobId, {
      status: "deadlettered",
      lastErrorCode: hold.errorCode,
      lastError: hold.message,
      updatedAt: Date.now(),
    })
    await settleOutboundJobExecution(db, jobId)
    return true
  })
  if (held) {
    invalidate()
    if (hold.draft) publishSyncInvalidate("connectorDrafts", hold.draft.conversationKey)
  }
  return held
}

/** A terminal result is eligible for retention cleanup until an operator retries it. */
export function isOutboundTerminal(
  status: OutboundJobRow["status"],
  pendingReceipt?: OutboundJobRow["pendingReceipt"]
): boolean {
  if (status === "delivery_unknown" && pendingReceipt && pendingReceipt.resolvedAt === undefined)
    return false
  return status === "sent" || status === "deadlettered" || status === "delivery_unknown"
}

function outboundExecutionOutcome(row: OutboundJobRow | undefined) {
  if (!row) return "cancelled"
  if (!isOutboundTerminal(row.status, row.pendingReceipt)) return
  return row.status === "sent" ? "completed" : "failed"
}

async function settleOutboundJobExecution(db: ReturnType<typeof getDb>, jobId: string) {
  const status = outboundExecutionOutcome(await db.outboundQueue.get(jobId))
  if (status) await settleJobExecutionInsideTransaction(db, `outbound:${jobId}`, status)
}

/** The job an execution belongs to, whichever of its attempts it is. */
function jobIdOfExecution(runId: string): string {
  return runId.slice("execution:job:outbound:".length).replace(/:attempt:\d+$/, "")
}

/** Startup repair for executions left behind by older writers or interrupted upgrades. */
export async function reconcileOutboundJobExecutions(): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [db.outboundQueue, ...jobExecutionTables(db)], async () => {
    const runs = await db.executionRuns
      .where("kind")
      .equals("job")
      .filter(
        (run) =>
          run.id.startsWith("execution:job:outbound:") &&
          !["completed", "failed", "cancelled"].includes(run.status)
      )
      .toArray()
    for (const run of runs) await settleOutboundJobExecution(db, jobIdOfExecution(run.id))
  })
}

/** The latest job queued under an idempotency key. */
export async function latestJobByIdempotencyKey(
  idempotencyKey: string
): Promise<OutboundJobRow | undefined> {
  const jobs = await getDb().outboundQueue.where("idempotencyKey").equals(idempotencyKey).toArray()
  return jobs
    .sort((a, b) => a.createdAt - b.createdAt || (a.orderSeq ?? 0) - (b.orderSeq ?? 0))
    .at(-1)
}

/**
 * Max reroute hops `waitForOutboundTerminal` will follow before giving up and
 * returning the last row as-is. The runner's single-hop reroute guard already
 * bounds real chains to depth 1; this is a defensive loop cap.
 */
const MAX_REROUTE_HOPS = 3

/**
 * Resolve with the job row once it reaches a terminal state (`sent` /
 * `deadlettered`), or with the LATEST snapshot when `timeoutMs` elapses
 * first — callers distinguish "still retrying" from "failed terminally" by
 * inspecting `status`. Resolves `undefined` when the job id is unknown or the
 * job is deleted while it is waited for.
 *
 * **Reroute-aware:** when a terminal row is `deadlettered` with a
 * `reroutedToJobId` (the runner moved the delivery to a sibling bot via
 * failover / load-balance), this FOLLOWS the pointer and waits on the sibling
 * with the remaining timeout — so a caller awaiting the original job learns
 * the delivery's TRUE outcome (the sibling's `sent` + real `platformMessageId`)
 * instead of misreading the reroute as a failure.
 *
 * Event-driven via Dexie `liveQuery` (no polling). Shared by the plugin
 * delivery-feedback API (`ctx.connectors.waitForDelivery`) and the
 * `action.connector.send` workflow node's `waitForDelivery` param.
 */
export async function waitForOutboundTerminal(
  jobId: string,
  timeoutMs: number
): Promise<OutboundJobRow | undefined> {
  const deadline = Date.now() + timeoutMs
  let currentId = jobId
  for (let hop = 0; hop <= MAX_REROUTE_HOPS; hop++) {
    const remaining = Math.max(0, deadline - Date.now())
    const row = await waitForTerminalRaw(currentId, remaining)
    if (!row) return undefined
    if (
      row.status === "deadlettered" &&
      row.reroutedToJobId &&
      row.reroutedToJobId !== currentId &&
      hop < MAX_REROUTE_HOPS
    ) {
      currentId = row.reroutedToJobId
      continue
    }
    return row
  }
  return getDb().outboundQueue.get(currentId)
}

/**
 * Single-job terminal wait (no reroute following). The public
 * {@link waitForOutboundTerminal} wraps this to walk reroute chains.
 */
async function waitForTerminalRaw(
  jobId: string,
  timeoutMs: number
): Promise<OutboundJobRow | undefined> {
  const initial = await getDb().outboundQueue.get(jobId)
  if (!initial) return undefined
  if (isOutboundTerminal(initial.status, initial.pendingReceipt)) return initial
  return new Promise<OutboundJobRow | undefined>((resolve) => {
    let latest = initial
    // `Dexie.liveQuery`, not a named `liveQuery` import. Dexie's CJS build (what
    // Jest resolves) defines `liveQuery` as a NON-ENUMERABLE property of
    // `module.exports` and sets no `__esModule` marker. A named import on its
    // own is fine — SWC reads it straight off the `require()` result. The trap
    // is that importing the `Dexie` default (or a namespace) ANYWHERE in the
    // module switches the whole import to `_interop_require_wildcard`, which
    // copies enumerable keys only, so the named `liveQuery` binding silently
    // becomes `undefined`. That is exactly how this file broke: it read
    // `import Dexie, { liveQuery, type Table } from "dexie"`. The static is the
    // same function (`Dexie.liveQuery === liveQuery` under real ESM) and is
    // correct through either path.
    const subscription = Dexie.liveQuery(() => getDb().outboundQueue.get(jobId)).subscribe({
      next: (row) => {
        // Deleted while waited for: what a caller asking now would hear.
        if (!row || isOutboundTerminal(row.status, row.pendingReceipt)) {
          cleanup()
          resolve(row)
          return
        }
        latest = row
      },
      error: () => {
        cleanup()
        resolve(latest)
      },
    })
    const timer = setTimeout(() => {
      cleanup()
      resolve(latest)
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      try {
        subscription.unsubscribe()
      } catch {
        // best-effort
      }
    }
  })
}

/** Best effort: the caller already learns of the refusal from the error. */
async function auditQueueFull(input: EnqueueInput, error: OutboundQueueFullError): Promise<void> {
  await appendConnectorAudit({
    adapterId: input.adapterId,
    kind: "outbound.queue_capped",
    at: Date.now(),
    conversationKey: input.conversationKey,
    idempotencyKey: input.request.metadata.idempotencyKey,
    message: error.message,
    fields: { source: input.source },
  }).catch(() => undefined)
}

/**
 * Delete rows that settled longer ago than the retention window, up to
 * `batchLimit` per call. Runs from the connector runtime's daily housekeeping
 * schedule; nothing else prunes them. `updatedAt` is when a settled row
 * settled. What still waits for a person's decision stays: a message its
 * connection did not send, and one nobody knows arrived.
 */
export async function sweepTerminalOutboundRows(opts?: {
  now?: number
  retentionMs?: number
  batchLimit?: number
}): Promise<number> {
  const now = opts?.now ?? Date.now()
  const retentionMs = opts?.retentionMs ?? OUTBOUND_TERMINAL_RETENTION_MS
  const batchLimit = opts?.batchLimit ?? OUTBOUND_RETENTION_SWEEP_BATCH
  const expired = getDb()
    .outboundQueue.where("updatedAt")
    .below(now - retentionMs)
    .filter(
      (row) =>
        (row.status === "sent" || row.status === "deadlettered") &&
        row.lastErrorCode !== CONNECTION_OFF_ERROR
    )
    .limit(batchLimit)
  return deleteOutboundJobs(expired, { now })
}

export function outboundDeletionTables(db: ReturnType<typeof getDb>, local = true) {
  return [
    db.outboundQueue,
    db.syncTombstones,
    ...jobExecutionTables(db),
    ...(local ? [db.scheduledTasks, db.scheduledTaskRuns] : []),
  ]
}

async function archiveScheduledDeliveries(
  db: ReturnType<typeof getDb>,
  jobs: readonly (OutboundJobRow | undefined)[],
  removed: ReadonlySet<string>
) {
  const owners = new Map<string, NonNullable<OutboundJobRow["schedulerDelivery"]>>()
  for (const job of jobs) {
    if (job?.schedulerDelivery) owners.set(job.schedulerDelivery.executionId, job.schedulerDelivery)
  }
  for (const owner of owners.values()) {
    await amendDelivery(db, owner, async ({ readDelivery }) => {
      const delivery = readDelivery()
      if (!delivery) return null
      const queued = queuedJobIds(delivery)
      if (!queued.length) return null
      return {
        delivery: settledDelivery(delivery, await readOutboundDeliveryJobs(queued, db), removed),
      }
    })
  }
}

/**
 * Delete jobs and settle their executions atomically, including bulk cleanup.
 * A collection is resolved inside the transaction so adapter/workspace clears
 * cannot remove rows that were never settled. Mirror-only cleanup suppresses
 * tombstones; the journal owner check preserves mirrored Host executions.
 */
export async function deleteOutboundJobs(
  jobs: readonly string[] | Collection<OutboundJobRow, string>,
  options: { tombstones?: boolean; now?: number } = {}
): Promise<number> {
  const scope = captureDatabaseScope()
  const db = getDb()
  const local = options.tombstones !== false
  return db.transaction("rw", outboundDeletionTables(db, local), async () => {
    let ids: string[]
    let rows: (OutboundJobRow | undefined)[]
    if ("toArray" in jobs) {
      const selected = await jobs.toArray()
      ids = selected.map((row) => row.id)
      rows = selected
    } else {
      ids = [...jobs]
      rows = await db.outboundQueue.bulkGet(ids)
    }
    if (!ids.length) return 0
    scope.assertActive()
    if (local) {
      await archiveScheduledDeliveries(db, rows, new Set(ids))
      await recordTombstones("outboundQueue", ids, options.now, undefined, db)
    }
    for (const [index, id] of ids.entries()) {
      await settleJobExecutionInsideTransaction(
        db,
        `outbound:${id}`,
        outboundExecutionOutcome(rows[index]) ?? "cancelled"
      )
    }
    await db.outboundQueue.bulkDelete(ids)
    scope.assertActive()
    return ids.length
  })
}

/** Operator cancellation or plugin veto uses the same settlement as bulk cleanup. */
export async function deleteOutboundJob(id: string): Promise<void> {
  await deleteOutboundJobs([id])
}

/**
 * Flip `sending` rows whose claim is older than `graceMs` back to `failed`
 * (retryable now). A row can only be stuck in `sending` when a runner died
 * between `markSending` and `markSent`/`markFailed` — `listDueNow` scans
 * only `pending`/`failed`, so without this recovery such rows are lost
 * forever. Called by the outbound runner on every drain pass (cheap indexed
 * `status` query; usually empty).
 *
 * The age signal is the `claimedAt` stamp written by {@link markSending}.
 * Rows inside the grace window (a legitimately in-flight send) are left
 * untouched, and so are the ones `defer` names: a connection still coming up
 * cannot yet say whether its platform would accept the message twice. Returns
 * the recovered rows so the caller can audit each one.
 */
export async function recoverStaleSendingJobs(
  now: number,
  graceMs: number = STALE_SENDING_GRACE_MS,
  options?: {
    canRetry?: (row: OutboundJobRow) => boolean
    defer?: (row: OutboundJobRow) => boolean
  }
): Promise<OutboundJobRow[]> {
  const canRetry = options?.canRetry ?? (() => true)
  const db = getDb()
  const cutoff = now - graceMs
  const sending = (
    await db.outboundQueue
      .where("[status+claimedAt]")
      .between(["sending", -Infinity], ["sending", cutoff], true, true)
      .limit(OUTBOUND_DUE_BATCH_SIZE)
      .toArray()
  ).filter((row) => isLocallyDispatchable(row) && !options?.defer?.(row))
  const recovered: OutboundJobRow[] = []
  for (const row of sending) {
    // Transactional re-check: the in-flight send may have settled or been
    // re-claimed since the scan. Classify retryability inside the same
    // transaction so non-idempotent rows transition directly to
    // `delivery_unknown` without exposing an intermediate retryable `failed` state.
    const nextRow = await db.transaction(
      "rw",
      [db.outboundQueue, ...jobExecutionTables(db)],
      async () => {
        const fresh = await db.outboundQueue.get(row.id)
        if (
          !fresh ||
          fresh.status !== "sending" ||
          fresh.pendingReceipt ||
          fresh.claimedAt !== row.claimedAt ||
          fresh.attempts !== row.attempts
        ) {
          return undefined
        }
        if (!canRetry(fresh)) {
          const message =
            "The runner stopped while delivery was in flight; reconcile before retrying"
          await db.outboundQueue.update(row.id, {
            status: "delivery_unknown",
            lastErrorCode: "stale_sending_delivery_unknown",
            lastError: message,
            updatedAt: now,
          })
          await settleOutboundJobExecution(db, row.id)
          return {
            ...fresh,
            status: "delivery_unknown" as const,
            lastErrorCode: "stale_sending_delivery_unknown",
            lastError: message,
            updatedAt: now,
          }
        }
        const recovery = {
          status: "failed" as const,
          lastErrorCode: "stale_sending_recovered",
          lastError: "Recovered from a stale sending claim (runner interrupted mid-send)",
          nextAttemptAt: now,
          updatedAt: now,
          unconfirmedSince: fresh.unconfirmedSince ?? fresh.claimedAt,
        }
        await db.outboundQueue.update(row.id, recovery)
        return { ...fresh, ...recovery }
      }
    )
    if (nextRow) {
      invalidate(row.conversationKey)
      recovered.push(nextRow)
    }
  }
  return recovered
}

/**
 * Persistent analog of the runner's in-memory idempotency LRU: find a row
 * that already DELIVERED this idempotency key (status `sent`). A rebooted runner's empty LRU consults this before
 * re-sending a retry row so a delivered-but-differently-tracked payload is
 * not duplicated. Uses the indexed `idempotencyKey` column.
 */
export async function findDeliveredByIdempotencyKey(
  conversationKey: string,
  idempotencyKey: string,
  excludeJobId?: string
): Promise<OutboundJobRow | undefined> {
  const rows = await getDb().outboundQueue.where("idempotencyKey").equals(idempotencyKey).toArray()
  // The same key in another conversation is another message.
  return rows.find(
    (r) => r.id !== excludeJobId && r.conversationKey === conversationKey && r.status === "sent"
  )
}

/**
 * A key somebody chose themselves, as one message of one conversation. A
 * platform compares keys across a whole bot, so the same choice made for two
 * conversations must reach it as two keys.
 */
export function chosenIdempotencyKey(key: string, conversationKey: string): string {
  return `${key}@${conversationKey}`
}

/** Whether this Host still has `row` to deliver: a mirrored row is its own Host's work. */
export function isActiveOutboundRow(row: OutboundJobRow): boolean {
  return isLocallyDispatchable(row) && !isOutboundTerminal(row.status, row.pendingReceipt)
}

/** The statuses {@link isActiveOutboundRow} accepts; an unknown delivery only until its receipt settles. */
const LANE_STATUSES = ["pending", "failed", "sending", "delivery_unknown"] as const

/** The first active row of a lane between two positions, both excluded. Sent rows are never read. */
async function firstActiveOutboundRow(
  conversationKey: string,
  after: number,
  before: number
): Promise<OutboundJobRow | undefined> {
  const heads = await Promise.all(
    LANE_STATUSES.map((status) =>
      getDb()
        .outboundQueue.where("[conversationKey+status+orderSeq]")
        .between([conversationKey, status, after], [conversationKey, status, before], false, false)
        .filter(isActiveOutboundRow)
        .first()
    )
  )
  return heads.reduce(
    (first, row) => (row && (!first || row.orderSeq! < first.orderSeq!) ? row : first),
    undefined
  )
}

/**
 * Return the oldest OLDER non-terminal sibling in the same conversation
 * lane, or undefined when none exists. The runner consults this before
 * delivering a due job so per-conversation FIFO holds ACROSS drain passes, not
 * just within one: a deferred older retry must resolve (deliver or
 * dead-letter) before a newer sibling may go out. A row without an `orderSeq`
 * is in no lane.
 */
export async function findOlderActiveOutboundSibling(
  job: Pick<OutboundJobRow, "conversationKey" | "orderSeq">
): Promise<OutboundJobRow | undefined> {
  if (job.orderSeq === undefined) return undefined
  return firstActiveOutboundRow(job.conversationKey, -Infinity, job.orderSeq)
}

/** Return the next active FIFO sibling after a terminal conversation head. */
export async function findNextActiveOutboundSibling(
  job: Pick<OutboundJobRow, "conversationKey" | "orderSeq">
): Promise<OutboundJobRow | undefined> {
  if (job.orderSeq === undefined) return undefined
  return firstActiveOutboundRow(job.conversationKey, job.orderSeq, Infinity)
}

/**
 * AI replies whose turn has not come: deferred themselves, or behind a message
 * that is. The ones that are due go through the runner anyway.
 */
export async function listWaitingAiReplies(now: number): Promise<OutboundJobRow[]> {
  const { outboundQueue } = getDb()
  const deferred = await outboundQueue
    .where("[status+nextAttemptAt]")
    .between(["pending", now], ["pending", Infinity], false, true)
    .or("[status+nextAttemptAt]")
    .between(["failed", now], ["failed", Infinity], false, true)
    .filter(isLocallyDispatchable)
    .toArray()
  const from = new Map<string, number>()
  for (const { conversationKey, orderSeq = 0 } of deferred)
    from.set(conversationKey, Math.min(orderSeq, from.get(conversationKey) ?? Infinity))
  const waiting = await Promise.all(
    Array.from(from, ([conversationKey, orderSeq]) =>
      outboundQueue
        .where("[conversationKey+orderSeq]")
        .between([conversationKey, orderSeq], [conversationKey, Infinity], true, true)
        .filter(
          (row) =>
            row.aiReply !== undefined &&
            isLocallyDispatchable(row) &&
            (row.status === "pending" || row.status === "failed")
        )
        .toArray()
    )
  )
  return waiting.flat()
}

/**
 * Return the oldest actionable row with `nextAttemptAt <= now`, or undefined
 * if nothing is due. Picks both "pending" (first attempt) and "failed"
 * (scheduled retry) rows. Does not mutate the row — caller must call
 * `markSending`.
 *
 * Uses the `[status+nextAttemptAt]` compound index (v51): two bounded range
 * scans (`pending` + `failed`, each `nextAttemptAt <= now`) instead of a
 * full-table `.filter()`. In steady state most rows are `sent`/`deadlettered`
 * and never enter either range, so the query cost tracks the number of *due*
 * jobs, not the table size.
 */
export async function pickNextDue(now: number = Date.now()): Promise<OutboundJobRow | undefined> {
  return (await listDueNow({ now, limit: 2 }))[0]
}

/**
 * All actionable rows (`pending` or `failed`, `nextAttemptAt <= now`) ordered
 * oldest-first by `createdAt`. The event-driven runner drains this batch into
 * per-conversation lanes in one pass per wake, instead of re-querying for one
 * job per poll tick. Same `[status+nextAttemptAt]` index as `pickNextDue`.
 */
export async function listDueNow(
  options: {
    now?: number
    limit?: number
  } = {}
): Promise<OutboundJobRow[]> {
  const now = options.now ?? Date.now()
  const limit = Math.max(
    1,
    Math.min(options.limit ?? OUTBOUND_DUE_BATCH_SIZE, OUTBOUND_DUE_BATCH_SIZE)
  )
  const pendingLimit = Math.ceil(limit / 2)
  const failedLimit = Math.floor(limit / 2)
  const db = getDb()
  const [pendingHead, failedHead] = await Promise.all([
    db.outboundQueue
      .where("[status+nextAttemptAt]")
      .between(["pending", -Infinity], ["pending", now], true, true)
      .filter(isLocallyDispatchable)
      .limit(pendingLimit)
      .toArray(),
    failedLimit === 0
      ? Promise.resolve([] as OutboundJobRow[])
      : db.outboundQueue
          .where("[status+nextAttemptAt]")
          .between(["failed", -Infinity], ["failed", now], true, true)
          .filter(isLocallyDispatchable)
          .limit(failedLimit)
          .toArray(),
  ])
  const pending = [...pendingHead]
  const failed = [...failedHead]
  const remaining = limit - pending.length - failed.length
  if (remaining > 0 && pending.length === pendingLimit) {
    pending.push(
      ...(await db.outboundQueue
        .where("[status+nextAttemptAt]")
        .between(["pending", -Infinity], ["pending", now], true, true)
        .filter(isLocallyDispatchable)
        .offset(pending.length)
        .limit(remaining)
        .toArray())
    )
  } else if (remaining > 0 && failed.length === failedLimit) {
    failed.push(
      ...(await db.outboundQueue
        .where("[status+nextAttemptAt]")
        .between(["failed", -Infinity], ["failed", now], true, true)
        .filter(isLocallyDispatchable)
        .offset(failed.length)
        .limit(remaining)
        .toArray())
    )
  }
  return [...pending, ...failed]
    .sort(
      (a, b) =>
        a.nextAttemptAt - b.nextAttemptAt ||
        a.createdAt - b.createdAt ||
        (a.orderSeq ?? 0) - (b.orderSeq ?? 0) ||
        a.id.localeCompare(b.id)
    )
    .slice(0, limit)
}

/**
 * Resolve up to `limit` distinct, currently-dispatchable conversation heads
 * across `pending` and `failed` rows due at or before `now` (L09).
 *
 * Unlike `listDueNow` — which truncates the raw `[status+nextAttemptAt]` scan
 * to 128 rows before deduplicating by conversation, allowing one blocked
 * conversation with >=128 due rows to starve every other bot — this pages past
 * already-seen, active-lane, or head-blocked conversations without spending a
 * batch slot on them.
 */
export async function listDueConversationHeads(
  options: {
    now?: number
    limit?: number
    deferAdapter?: (adapterId: string) => boolean
    excludeConversationKeys?: ReadonlySet<string>
    cursor?: { pending: number; failed: number }
  } = {}
): Promise<{
  heads: OutboundJobRow[]
  hasMore: boolean
  cursor?: { pending: number; failed: number }
}> {
  const now = options.now ?? Date.now()
  const limit = Math.max(
    1,
    Math.min(options.limit ?? OUTBOUND_DUE_BATCH_SIZE, OUTBOUND_DUE_BATCH_SIZE)
  )
  const exclude = options.excludeConversationKeys
  const db = getDb()
  const pageSize = Math.max(64, limit)
  const maxScanned = outboundQueueSoftCap + 1024

  let pendingOffset = options.cursor?.pending ?? 0
  let failedOffset = options.cursor?.failed ?? 0
  let pendingExhausted = false
  let failedExhausted = false
  let scanned = 0
  let hasMore = false

  const seenConversations = new Set<string>()
  const heads: OutboundJobRow[] = []

  const processPage = async (page: OutboundJobRow[]): Promise<void> => {
    for (const candidate of page) {
      if (!isLocallyDispatchable(candidate) || options.deferAdapter?.(candidate.adapterId)) continue
      const key = candidate.conversationKey
      if (exclude?.has(key) || seenConversations.has(key)) continue
      seenConversations.add(key)

      const older = await findOlderActiveOutboundSibling(candidate)
      const head = older ?? candidate
      if (
        !isLocallyDispatchable(head) ||
        (head.status !== "pending" && head.status !== "failed") ||
        head.nextAttemptAt > now
      ) {
        continue
      }
      if (heads.length < limit) {
        heads.push(head)
      } else {
        hasMore = true
        return
      }
    }
  }

  while ((!pendingExhausted || !failedExhausted) && scanned < maxScanned) {
    const [pendingPage, failedPage] = await Promise.all([
      pendingExhausted
        ? Promise.resolve([] as OutboundJobRow[])
        : db.outboundQueue
            .where("[status+nextAttemptAt]")
            .between(["pending", -Infinity], ["pending", now], true, true)
            .offset(pendingOffset)
            .limit(pageSize)
            .toArray(),
      failedExhausted
        ? Promise.resolve([] as OutboundJobRow[])
        : db.outboundQueue
            .where("[status+nextAttemptAt]")
            .between(["failed", -Infinity], ["failed", now], true, true)
            .offset(failedOffset)
            .limit(pageSize)
            .toArray(),
    ])
    pendingOffset += pendingPage.length
    failedOffset += failedPage.length
    if (pendingPage.length < pageSize) pendingExhausted = true
    if (failedPage.length < pageSize) failedExhausted = true
    scanned += pendingPage.length + failedPage.length

    const merged = [...pendingPage, ...failedPage].sort(
      (a, b) =>
        a.nextAttemptAt - b.nextAttemptAt ||
        a.createdAt - b.createdAt ||
        (a.orderSeq ?? 0) - (b.orderSeq ?? 0) ||
        a.id.localeCompare(b.id)
    )
    await processPage(merged)
    if (heads.length >= limit) {
      if (!pendingExhausted || !failedExhausted) hasMore = true
      break
    }
  }

  heads.sort(
    (a, b) =>
      a.nextAttemptAt - b.nextAttemptAt ||
      a.createdAt - b.createdAt ||
      (a.orderSeq ?? 0) - (b.orderSeq ?? 0) ||
      a.id.localeCompare(b.id)
  )
  // Only advance over fully inspected pages. Reset after the tail to pick up
  // new arrivals or rows shifted by concurrent claims.
  if (scanned >= maxScanned && heads.length < limit && (!pendingExhausted || !failedExhausted))
    return { heads, hasMore: true, cursor: { pending: pendingOffset, failed: failedOffset } }
  return { heads, hasMore }
}

/**
 * Follow a reroute chain (`reroutedToJobId`) up to {@link MAX_REROUTE_HOPS}
 * hops to return the job that actually owns delivery (L11 / W03).
 */
export async function resolveOutboundJobFollowingReroutes(
  jobId: string,
  db = getDb()
): Promise<OutboundJobRow | undefined> {
  return (await readOutboundDeliveryJobs([jobId], db)).get(jobId)
}

export async function readOutboundDeliveryJobs(ids: readonly string[], db = getDb()) {
  const pending = new Map(ids.map((id) => [id, id]))
  const result = new Map<string, OutboundJobRow | undefined>()
  for (let hop = 0; pending.size; hop++) {
    const keys = [...new Set(pending.values())]
    const rows = await db.outboundQueue.bulkGet(keys)
    const byId = new Map(keys.map((id, index) => [id, rows[index]]))
    for (const [original, id] of pending) {
      const row = byId.get(id)
      if (
        row?.status === "deadlettered" &&
        row.reroutedToJobId &&
        row.reroutedToJobId !== id &&
        hop < MAX_REROUTE_HOPS
      ) {
        pending.set(original, row.reroutedToJobId)
      } else {
        result.set(original, row)
        pending.delete(original)
      }
    }
  }
  return result
}

/**
 * Atomically settle or cancel a queued approval / ask_user card job (W03):
 *   - `pending`/`failed`: dead-letter immediately so stale buttons never hit the wire.
 *   - `sent` with `platformMessageId`: return `{ action: "edit", job }` so caller edits now.
 *   - `sending` or `delivery_unknown` (unresolved receipt): persist `pendingCardSettlement`
 *     so the runner / receipt settler enqueues the closed edit once delivery lands.
 */
export async function settleOrCancelOutboundCardJob(
  jobId: string,
  settlement?: PendingCardSettlement,
  now: number = Date.now()
): Promise<
  | { action: "cancelled"; job: OutboundJobRow }
  | { action: "edit"; job: OutboundJobRow }
  | { action: "deferred"; job: OutboundJobRow }
  | { action: "none" }
> {
  const db = getDb()
  const outcome = await db.transaction(
    "rw",
    [db.outboundQueue, ...jobExecutionTables(db)],
    async () => {
      let currentId = jobId
      let row: OutboundJobRow | undefined
      for (let hop = 0; hop <= MAX_REROUTE_HOPS; hop++) {
        row = await db.outboundQueue.get(currentId)
        if (!row) return { action: "none" as const }
        if (
          row.status === "deadlettered" &&
          row.reroutedToJobId &&
          row.reroutedToJobId !== currentId &&
          hop < MAX_REROUTE_HOPS
        ) {
          currentId = row.reroutedToJobId
          continue
        }
        break
      }
      if (!row) return { action: "none" as const }
      if (row.status === "sent" && row.platformMessageId) {
        return { action: "edit" as const, job: row }
      }
      if (row.status === "pending" || row.status === "failed") {
        const message = settlement
          ? `Card settled (${settlement.state}) before delivery`
          : "Card settled before delivery"
        await db.outboundQueue.update(row.id, {
          status: "deadlettered",
          lastErrorCode: "card_settled_before_send",
          lastError: message,
          updatedAt: now,
        })
        await settleOutboundJobExecution(db, row.id)
        return {
          action: "cancelled" as const,
          job: {
            ...row,
            status: "deadlettered" as const,
            lastErrorCode: "card_settled_before_send",
            lastError: message,
            updatedAt: now,
          },
        }
      }
      if (
        settlement &&
        (row.status === "sending" ||
          (row.status === "delivery_unknown" &&
            row.pendingReceipt &&
            row.pendingReceipt.resolvedAt === undefined))
      ) {
        await (db.outboundQueue as Table<OutboundJobRow & OutboundJobCardExtras, string>).update(
          row.id,
          {
            pendingCardSettlement: structuredClone(settlement),
            updatedAt: now,
          }
        )
        return { action: "deferred" as const, job: row }
      }
      return { action: "none" as const }
    }
  )
  if (outcome.action === "cancelled" || outcome.action === "deferred") {
    invalidate(outcome.job.conversationKey)
  }
  return outcome
}

/** Retry edits left behind by shutdown or failed gateway admission. */
export async function listUnsettledCardIds(): Promise<string[]> {
  return getDb()
    .outboundQueue.where("status")
    .equals("sent")
    .filter(
      (row) =>
        isLocallyDispatchable(row) &&
        !!row.platformMessageId &&
        !!readOutboundJobCardLifecycle(row).pendingCardSettlement
    )
    .primaryKeys()
}

/**
 * The earliest future `nextAttemptAt` across all `pending`/`failed` rows
 * (strictly after `now`), or undefined when nothing is scheduled. The
 * event-driven runner sleeps until exactly this instant so a deferred retry
 * (rate-limit / quiet-hours / backoff) fires on time without polling.
 *
 * Rows due at-or-before `now` are intentionally excluded — those are handled
 * by `pickNextDue`; this answers only "when is the next *future* wake?".
 */
export async function peekNextWakeAt(now: number = Date.now()): Promise<number | undefined> {
  const db = getDb()
  const [pending, failed] = await Promise.all([
    db.outboundQueue
      .where("[status+nextAttemptAt]")
      .between(["pending", now], ["pending", Infinity], false, true)
      .filter(isLocallyDispatchable)
      .first(),
    db.outboundQueue
      .where("[status+nextAttemptAt]")
      .between(["failed", now], ["failed", Infinity], false, true)
      .filter(isLocallyDispatchable)
      .first(),
  ])
  const times = [pending?.nextAttemptAt, failed?.nextAttemptAt].filter(
    (t): t is number => typeof t === "number"
  )
  return times.length === 0 ? undefined : Math.min(...times)
}

/**
 * Return all pending rows for a conversation, ordered by stable orderSeq FIFO.
 */
export async function listPendingForConversation(
  conversationKey: string
): Promise<OutboundJobRow[]> {
  return getDb()
    .outboundQueue.where("[conversationKey+status+orderSeq]")
    .between([conversationKey, "pending", -Infinity], [conversationKey, "pending", Infinity])
    .toArray()
}

/**
 * Ids of the jobs in scope, newest first, leaving out the ones another bot took
 * over. Keys only: a row holds a whole message, and the sent history is long.
 */
export async function listOutboundJobIds({
  adapterId,
  status,
}: { adapterId?: string; status?: OutboundJobStatus } = {}): Promise<string[]> {
  const { outboundQueue } = getDb()
  const scope =
    adapterId && status
      ? outboundQueue.where("[adapterId+status]").equals([adapterId, status])
      : adapterId
        ? outboundQueue
            .where("[adapterId+status]")
            .between([adapterId, Dexie.minKey], [adapterId, Dexie.maxKey])
        : status && outboundQueue.where("status").equals(status)
  const [byAge, rerouted, scoped] = await Promise.all([
    outboundQueue.orderBy("createdAt").primaryKeys(),
    outboundQueue.where("reroutedToJobId").above("").primaryKeys(),
    scope ? scope.primaryKeys() : undefined,
  ])
  const hidden = new Set(rerouted)
  const wanted = scoped && new Set(scoped)
  return byAge.filter((id) => !hidden.has(id) && (!wanted || wanted.has(id))).reverse()
}

/** How many messages each connection has yet to hand over, counted in the index. */
export async function countUnsentOutboundJobs(
  adapterIds: readonly string[]
): Promise<Map<string, number>> {
  const { outboundQueue } = getDb()
  const unsent = (adapterId: string, status: OutboundJobStatus) =>
    outboundQueue.where("[adapterId+status]").equals([adapterId, status]).count()
  return new Map(
    await Promise.all(
      adapterIds.map(async (id) => {
        const [pending, sending] = await Promise.all([unsent(id, "pending"), unsent(id, "sending")])
        return [id, pending + sending] as const
      })
    )
  )
}

/**
 * Atomically claim a job for sending: transition `pending`/`failed` → `sending`
 * and increment attempts, inside a single Dexie transaction. Returns `true` if
 * THIS caller won the claim, `false` if the row was already claimed by another
 * runner (or moved to a terminal status) — the Dexie analog of a `SELECT … FOR
 * UPDATE` claim. Without the transaction two runners (e.g. a second `main`
 * webview) could both read `pending` and both send the same message.
 */
export async function markSending(jobId: string, now: number = Date.now()): Promise<boolean> {
  const db = getDb()
  const queue = db.outboundQueue as Table<OutboundJobRow, string>
  return db
    .transaction("rw", db.outboundQueue, async () => {
      const row = await queue.get(jobId)
      if (!row || (row.status !== "pending" && row.status !== "failed")) {
        return false
      }
      // A host-mirrored projection is never claimable by this runner.
      if (!isLocallyDispatchable(row)) return false
      await queue.update(jobId, {
        status: "sending",
        attempts: (row.attempts ?? 0) + 1,
        // Claim stamp — lets `recoverStaleSendingJobs` distinguish a
        // legitimately in-flight send from a claim orphaned by a crash.
        claimedAt: now,
        updatedAt: now,
      })
      return true
    })
    .then((claimed) => {
      if (claimed) invalidate()
      return claimed
    })
}

/**
 * Undo a `markSending` claim WITHOUT consuming an attempt: transition the
 * row back to `failed` (retryable at `nextAttemptAt`) and decrement the
 * attempt counter that `markSending` incremented. Used by the runner when a
 * post-claim gate (the token bucket) defers the job — a rate-limit deferral
 * is not a delivery attempt and must not eat into the max-attempts budget.
 * Only acts while the claim taken at `claimedAt` still holds the row.
 */
export async function unclaimSending(
  jobId: string,
  claimedAt: number,
  errorCode: string,
  message: string,
  nextAttemptAt: number
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.outboundQueue, async () => {
    const row = await db.outboundQueue.get(jobId)
    if (!heldBy(row, claimedAt)) return
    await db.outboundQueue.update(jobId, {
      status: "failed",
      attempts: Math.max(0, (row.attempts ?? 1) - 1),
      lastErrorCode: errorCode,
      lastError: message,
      nextAttemptAt,
      updatedAt: Date.now(),
    })
    invalidate(row.conversationKey)
  })
}

/**
 * Transition a job to "sent" and persist the platform-side message id so
 * downstream consumers (the run-presentation runner's in-place edit, future
 * reaction routing) can recover the handle from the row without a second
 * adapter round-trip. No claim is asked for: that the platform took the message
 * is true whoever holds the row by now, and the error of an earlier attempt no
 * longer describes it.
 */
export async function markSent(jobId: string, platformMessageId?: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [db.outboundQueue, db.conversationOverrides, ...jobExecutionTables(db)],
    async () => {
      const row = await db.outboundQueue.get(jobId)
      if (row?.slaReply)
        await markResponded(row.slaReply.conversationKey, Date.now(), row.slaReply.messageId)
      await db.outboundQueue.update(jobId, {
        status: "sent",
        platformMessageId,
        lastError: undefined,
        lastErrorCode: undefined,
        updatedAt: Date.now(),
      })
      await settleOutboundJobExecution(db, jobId)
    }
  )
  invalidate()
}

/**
 * Put a job off until `nextAttemptAt`. Without `claimedAt` only while it still
 * waits, with it only while that claim still holds the row: rewriting another
 * runner's `sending` row would let a third pass send it again. Leaves
 * `attempts` untouched. False when the row was somebody else's by then.
 */
export async function markFailed(
  jobId: string,
  errorCode: string,
  message: string,
  nextAttemptAt: number,
  claimedAt?: number,
  /** The claim went out and got no answer; see {@link OutboundJobRow.unconfirmedSince}. */
  unconfirmed = false
): Promise<boolean> {
  const db = getDb()
  const deferred = await db.transaction("rw", db.outboundQueue, async () => {
    const row = await db.outboundQueue.get(jobId)
    if (!heldBy(row, claimedAt)) return false
    await db.outboundQueue.update(jobId, {
      status: "failed",
      lastErrorCode: errorCode,
      lastError: message,
      nextAttemptAt,
      ...(unconfirmed ? { unconfirmedSince: row.unconfirmedSince ?? claimedAt } : {}),
      updatedAt: Date.now(),
    })
    return true
  })
  if (deferred) invalidate()
  return deferred
}

/**
 * Plugins had their say on a waiting job: `request` is what they made of it, or
 * undefined when they left it as it was. False when another runner holds the
 * job by now, whose word this no longer is.
 */
export async function recordOutboundHookRan(
  jobId: string,
  request?: OutboundRequest
): Promise<boolean> {
  const { outboundQueue } = getDb()
  return getDb().transaction("rw", outboundQueue, async () => {
    if (!heldBy(await outboundQueue.get(jobId))) return false
    await outboundQueue.update(jobId, { outboundHookRan: true, ...(request ? { request } : {}) })
    return true
  })
}

/** The jobs a sibling bot still carries for another chat; see `reroutedFrom`. */
export async function listActiveReroutes(): Promise<OutboundJobRow[]> {
  return getDb()
    .outboundQueue.where("status")
    .anyOf([...LANE_STATUSES])
    .filter((row) => row.reroutedFrom !== undefined && isActiveOutboundRow(row))
    .toArray()
}

/** Ambiguous remote outcome: never retry without operator reconciliation. */
export async function markDeliveryUnknown(
  jobId: string,
  claimedAt: number,
  errorCode: string,
  message: string
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [db.outboundQueue, ...jobExecutionTables(db)], async () => {
    if (!heldBy(await db.outboundQueue.get(jobId), claimedAt)) return
    await db.outboundQueue.update(jobId, {
      status: "delivery_unknown",
      lastErrorCode: errorCode,
      lastError: message,
      updatedAt: Date.now(),
    })
    await settleOutboundJobExecution(db, jobId)
  })
  invalidate()
}

/** Error code of a message a person gave up on without knowing whether it arrived. */
export const DELIVERY_ABANDONED_ERROR = "delivery_abandoned"

/**
 * Whether `row` waits for somebody to say if it arrived. Not while a provider
 * still owes its own answer (`pendingReceipt`).
 */
export function awaitsDeliveryVerdict(row: OutboundJobRow): boolean {
  return row.status === "delivery_unknown" && isOutboundTerminal(row.status, row.pendingReceipt)
}

/** Every message nobody knows the fate of, oldest first: this device's own, or a paired Host's. */
export async function listAwaitingDeliveryVerdict(
  options: { ofPairedHost?: boolean } = {}
): Promise<OutboundJobRow[]> {
  const rows = await getDb()
    .outboundQueue.where("status")
    .equals("delivery_unknown")
    .filter(
      (row) =>
        awaitsDeliveryVerdict(row) && isLocallyDispatchable(row) !== (options.ofPairedHost === true)
    )
    .toArray()
  return rows.sort((a, b) => a.createdAt - b.createdAt)
}

/** The platform's history was read and does not show the message. */
export async function recordNotFoundOnPlatform(jobId: string, at: number): Promise<void> {
  const { outboundQueue } = getDb()
  await getDb().transaction("rw", outboundQueue, async () => {
    const row = await outboundQueue.get(jobId)
    if (row && awaitsDeliveryVerdict(row) && isLocallyDispatchable(row))
      await outboundQueue.update(jobId, { platformCheckedAt: at, updatedAt: at })
  })
}

/**
 * Close a message nobody knew the fate of. `delivered`: it counts as sent from
 * when it went out, so the customer has their answer and the run that wrote it
 * succeeded. `abandoned`: it stays unsent for good, under a code of its own so
 * no bulk retry picks it up. `platformMessageId` is the copy the platform showed;
 * without one a person said so. False when somebody else decided first.
 */
export async function resolveUnknownDelivery(
  jobId: string,
  verdict: "delivered" | "abandoned",
  platformMessageId?: string
): Promise<boolean> {
  const db = getDb()
  const resolved = await db.transaction(
    "rw",
    [db.outboundQueue, db.conversationOverrides, ...jobExecutionTables(db)],
    async () => {
      const row = await db.outboundQueue.get(jobId)
      if (!row || !awaitsDeliveryVerdict(row) || !isLocallyDispatchable(row)) return
      if (verdict === "delivered" && row.slaReply)
        await markResponded(
          row.slaReply.conversationKey,
          Date.now(),
          row.slaReply.messageId,
          row.claimedAt ?? row.createdAt
        )
      await db.outboundQueue.update(jobId, {
        updatedAt: Date.now(),
        ...(verdict === "delivered"
          ? {
              status: "sent",
              lastError: undefined,
              lastErrorCode: undefined,
              ...(platformMessageId ? { platformMessageId } : {}),
            }
          : {
              status: "deadlettered",
              lastErrorCode: DELIVERY_ABANDONED_ERROR,
              lastError: "Given up without knowing whether it arrived",
            }),
      })
      await settleOutboundJobExecution(db, jobId)
      return row
    }
  )
  if (!resolved) return false
  invalidate(resolved.conversationKey)
  if (verdict === "delivered") emitPendingCardSettlement(jobId)
  await appendConnectorAudit({
    adapterId: resolved.adapterId,
    kind: "outbound.delivery_resolved",
    at: Date.now(),
    conversationKey: resolved.conversationKey,
    idempotencyKey: resolved.idempotencyKey,
    fields: { jobId, verdict, by: platformMessageId ? "platform" : "person" },
  }).catch(() => undefined)
  return true
}

const RECEIPT_CAPACITY = 10_000
type DeliveryStatusInput = {
  adapterId: string
  conversationKey: string
  timestamp: number
  update: ConnectorDeliveryStatus
}
function statusReceiptKey(adapterId: string, conversationKey: string, receiptId: string) {
  return `connector-status:${JSON.stringify([adapterId, conversationKey, receiptId])}`
}
function validReceiptId(value: unknown, max = 512): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\u0000-\u0020\u007f-\u009f]/.test(value)
  )
}

/** Caller holds queue/ledger/audit/SLA tables in one transaction. Never creates a send. */
async function settleStatusReceipt(
  adapterId: string,
  conversationKey: string,
  receiptId: string
): Promise<OutboundJobRow | undefined> {
  const db = getDb()
  const evidence = (
    await db.inboundLedger.get(statusReceiptKey(adapterId, conversationKey, receiptId))
  )?.deliveryStatus
  if (!evidence) return undefined
  const matches = await db.outboundQueue
    .where("conversationKey")
    .equals(conversationKey)
    .filter(
      (row) =>
        row.adapterId === adapterId &&
        row.syncedFromHost !== true &&
        row.pendingReceipt?.id === receiptId
    )
    .toArray()
  if (matches.length !== 1 || evidence.conflict) {
    for (const row of matches) {
      if (row.status === "delivery_unknown") {
        await db.outboundQueue.update(row.id, {
          lastErrorCode: "receipt_conflict",
          lastError: "Conflicting provider receipt; operator reconciliation required",
          pendingReceipt: { ...row.pendingReceipt!, resolvedAt: Date.now() },
          updatedAt: Date.now(),
        })
        await settleOutboundJobExecution(db, row.id)
      }
    }
    return undefined
  }
  const row = matches[0]
  if (
    row.pendingReceipt?.resolvedAt !== undefined &&
    (row.status === "sent" || row.status === "deadlettered")
  ) {
    const canonical = {
      receiptId,
      status: row.status === "sent" ? ("delivered" as const) : ("rejected" as const),
      ...(row.status === "sent" && row.platformMessageId
        ? { platformMessageId: row.platformMessageId }
        : {}),
    }
    const conflict =
      evidence.conflict ||
      canonical.status !== evidence.update.status ||
      canonical.platformMessageId !== evidence.update.platformMessageId
    await db.inboundLedger.update(statusReceiptKey(adapterId, conversationKey, receiptId), {
      deliveryStatus: {
        ...evidence,
        update: canonical,
        resolvedAt: row.pendingReceipt.resolvedAt,
        ...(conflict ? { conflict: true } : {}),
      },
    })
    return undefined
  }
  if (
    row.status !== "delivery_unknown" ||
    !row.pendingReceipt ||
    (row.pendingReceipt.resolvedAt !== undefined && row.lastErrorCode !== "receipt_timeout") ||
    evidence.timestamp < row.pendingReceipt.acceptedAt - 60000
  )
    return undefined
  const delivered = evidence.update.status === "delivered",
    messageId = evidence.update.platformMessageId
  if (delivered && !messageId) return row
  const now = Date.now()
  await db.outboundQueue.update(row.id, {
    status: delivered ? "sent" : "deadlettered",
    ...(delivered
      ? { platformMessageId: messageId, lastError: undefined, lastErrorCode: undefined }
      : {
          lastError: "Provider rejected the accepted message",
          lastErrorCode: "provider_rejected",
        }),
    pendingReceipt: { ...row.pendingReceipt, resolvedAt: now },
    updatedAt: now,
  })
  if (row.lastErrorCode === "receipt_timeout" && row.notificationOperationKey) {
    const intent = await db.notificationDeliveryIntents
      .where("operationKey")
      .equals(row.notificationOperationKey)
      .first()
    // Return timed-out notifications to the receipt projector. The queue row
    // already has a definitive result and is never re-enqueued.
    if (intent?.status === "delivery-unknown" && intent.outboundJobId === row.id)
      await db.notificationDeliveryIntents.update(intent.id, { status: "sending", updatedAt: now })
  }
  await settleOutboundJobExecution(db, row.id)
  await db.inboundLedger.update(statusReceiptKey(adapterId, conversationKey, receiptId), {
    deliveryStatus: { ...evidence, resolvedAt: now },
  })
  // Reuse the same durable delivery ledger and SLA projection as ordinary sends.
  if (delivered) {
    const receiptMs = now - row.pendingReceipt.acceptedAt
    Dexie.currentTransaction!.on("complete", () => {
      void trackInboxEvent("outbound.sent", {
        adapterId,
        conversationKey,
        occurrence: row.slaReply,
        at: now,
        fields: { jobId: row.id, platform: row.request.conversationRef.platform, receiptMs },
      })
    })
    await recordInbound(adapterId, messageId!, "outbound", conversationKey)
    if (row.slaReply) await markResponded(row.slaReply.conversationKey, now, row.slaReply.messageId)
  }
  const quotaKey = `${adapterId}:connector-delivery:${row.idempotencyKey}`
  const quota = await db.inboundLedger.get(quotaKey)
  if (quota?.deliveryReceipt)
    await db.inboundLedger.put({
      ...quota,
      deliveryReceipt: {
        ...quota.deliveryReceipt,
        phase: delivered ? "sent" : "rejected",
        reconciled: true,
        ...(delivered ? { platformMessageId: messageId } : {}),
      },
    })
  await appendConnectorAudit({
    adapterId,
    projectId: row.projectId,
    conversationKey,
    idempotencyKey: row.idempotencyKey,
    at: now,
    kind: delivered ? "delivery.success" : "delivery.deadlettered",
    reason: delivered ? "provider_receipt" : "provider_rejected",
    fields: { jobId: row.id, receiptId },
  })
  return db.outboundQueue.get(row.id)
}

/** Release FIFO after 15 minutes without resending. A definitive receipt may still arrive. */
export async function expirePendingReceipts(now: number): Promise<void> {
  const db = getDb()
  const cutoff = now - 15 * 60_000
  await db.transaction("rw", [db.outboundQueue, ...jobExecutionTables(db)], async () => {
    const pending = await db.outboundQueue
      .where("[status+claimedAt]")
      .between(["delivery_unknown", -Infinity], ["delivery_unknown", cutoff], true, true)
      .filter(
        (row) =>
          isLocallyDispatchable(row) &&
          !!row.pendingReceipt &&
          row.pendingReceipt.resolvedAt === undefined
      )
      .toArray()
    for (const row of pending) {
      await db.outboundQueue.update(row.id, {
        pendingReceipt: { ...row.pendingReceipt!, resolvedAt: now },
        lastErrorCode: "receipt_timeout",
        lastError: "No definitive receipt within 15 minutes",
        updatedAt: now,
      })
      await settleOutboundJobExecution(db, row.id)
    }
    if (pending.length) invalidate()
  })
}

/** Hold an accepted queue job. An early callback is reconciled in this same transaction. */
export async function markAwaitingDeliveryReceipt(
  jobId: string,
  receipt: { id: string }
): Promise<OutboundJobRow | undefined> {
  if (!validReceiptId(receipt?.id)) throw new TypeError("Invalid provider receipt identifier")
  const db = getDb()
  const result = await db.transaction(
    "rw",
    [
      db.outboundQueue,
      db.inboundLedger,
      db.connectorAudit,
      db.notificationDeliveryIntents,
      db.conversationOverrides,
      ...jobExecutionTables(db),
    ],
    async () => {
      const row = await db.outboundQueue.get(jobId)
      if (!row || row.syncedFromHost)
        throw new Error("Provider receipt requires a locally sending job")
      if (row.pendingReceipt && row.pendingReceipt.id !== receipt.id)
        throw new Error("Provider receipt changed after acceptance")
      if (!row.pendingReceipt) {
        if (row.status !== "sending") throw new Error("Provider receipt requires a sending job")
        await db.outboundQueue.update(row.id, {
          status: "delivery_unknown",
          pendingReceipt: { id: receipt.id, acceptedAt: row.claimedAt ?? Date.now() },
          lastErrorCode: "delivery_pending",
          lastError: "Provider accepted the message; awaiting a definitive receipt",
          updatedAt: Date.now(),
        })
      }
      await settleStatusReceipt(row.adapterId, row.conversationKey, receipt.id)
      await settleOutboundJobExecution(db, jobId)
      return db.outboundQueue.get(jobId)
    }
  )
  invalidate(result?.conversationKey)
  return result
}

/** Persist unmatched evidence too, so callback-before-HTTP and restart cannot lose it. */
export async function recordOutboundDeliveryStatus(
  input: DeliveryStatusInput
): Promise<OutboundJobRow | undefined> {
  const { adapterId, conversationKey, timestamp, update } = input
  if (
    !validReceiptId(adapterId) ||
    !validReceiptId(conversationKey, 2048) ||
    !validReceiptId(update?.receiptId) ||
    !["delivered", "rejected"].includes(update.status) ||
    !Number.isFinite(timestamp) ||
    timestamp > Date.now() + 60000 ||
    (update.platformMessageId !== undefined && !validReceiptId(update.platformMessageId, 2048)) ||
    (update.status === "delivered" && !update.platformMessageId)
  )
    throw new TypeError("Invalid provider delivery receipt")
  const db = getDb(),
    key = statusReceiptKey(adapterId, conversationKey, update.receiptId)
  const result = await db.transaction(
    "rw",
    [
      db.outboundQueue,
      db.inboundLedger,
      db.connectorAudit,
      db.notificationDeliveryIntents,
      db.conversationOverrides,
      ...jobExecutionTables(db),
    ],
    async () => {
      const prior = await db.inboundLedger.get(key)
      if (
        !prior &&
        (await db.inboundLedger.where("namespace").equals("connector-status").count()) >=
          RECEIPT_CAPACITY
      ) {
        const terminal = await db.inboundLedger
          .where("namespace")
          .equals("connector-status")
          .filter((row) => row.deliveryStatus?.resolvedAt !== undefined)
          .limit(500)
          .toArray()
        if (!terminal.length)
          throw new Error(
            "Provider receipt capacity reached; unresolved reconciliation evidence retained"
          )
        await db.inboundLedger.bulkDelete(terminal.map((row) => row.id))
      }
      const old = prior?.deliveryStatus
      const conflict =
        old?.conflict ||
        (old &&
          (old.update.status !== update.status ||
            old.update.platformMessageId !== update.platformMessageId))
      await db.inboundLedger.put({
        id: key,
        adapterId,
        namespace: "connector-status",
        platformMessageId: update.receiptId,
        receivedAt: prior?.receivedAt ?? Date.now(),
        deliveryStatus: {
          conversationKey,
          update: old?.update ?? {
            receiptId: update.receiptId,
            status: update.status,
            ...(update.platformMessageId ? { platformMessageId: update.platformMessageId } : {}),
          },
          timestamp: old?.timestamp ?? timestamp,
          ...(old?.resolvedAt !== undefined ? { resolvedAt: old.resolvedAt } : {}),
          ...(conflict ? { conflict: true } : {}),
        },
      })
      return settleStatusReceipt(adapterId, conversationKey, update.receiptId)
    }
  )
  invalidate(conversationKey)
  if (result) {
    emitOutboundEnqueued()
    if (result.status === "sent" && readOutboundJobCardLifecycle(result).pendingCardSettlement) {
      emitPendingCardSettlement(result.id)
    }
  }
  return result
}

/**
 * Permanently stop ordinary retries, under the same rule about the row's holder
 * as {@link markFailed}. Only transferReroute can change delivery ownership.
 */
export async function markDeadlettered(
  jobId: string,
  errorCode: string,
  message: string,
  claimedAt?: number
): Promise<boolean> {
  const db = getDb()
  const settled = await db.transaction(
    "rw",
    [db.outboundQueue, ...jobExecutionTables(db)],
    async () => {
      if (!heldBy(await db.outboundQueue.get(jobId), claimedAt)) return false
      await db.outboundQueue.update(jobId, {
        status: "deadlettered",
        lastErrorCode: errorCode,
        lastError: message,
        updatedAt: Date.now(),
      })
      await settleOutboundJobExecution(db, jobId)
      return true
    }
  )
  if (settled) invalidate()
  return settled
}

async function transferReroute(
  db: ReturnType<typeof getDb>,
  input: NonNullable<OutboundEnqueueOptions["reroute"]>,
  replacement: OutboundJobRow,
  now: number
) {
  const queue = db.outboundQueue as Table<OutboundJobRow & OutboundJobCardExtras, string>
  const original = await queue.get(input.oldJobId)
  if (
    original?.status !== "sending" ||
    original.claimedAt !== input.claimedAt ||
    original.pendingReceipt ||
    original.deliveredParts?.length
  )
    throw new OutboundSourceChangedError("Original delivery claim changed")
  const { notificationOperationKey, pendingCardSettlement, expiresAt } = original
  await queue.update(original.id, {
    status: "deadlettered",
    lastErrorCode: input.mechanism,
    lastError: input.message,
    updatedAt: now,
    reroutedToJobId: replacement.id,
    reroutedMechanism: input.mechanism,
    notificationOperationKey: undefined,
    pendingCardSettlement: undefined,
  })
  Object.assign(replacement, {
    notificationOperationKey,
    pendingCardSettlement,
    expiresAt,
    slaReply: original.slaReply,
    schedulerDelivery: original.schedulerDelivery,
    // The original's place in its own chat, held until this one has settled.
    reroutedFrom: { conversationKey: original.conversationKey, orderSeq: original.orderSeq },
    ...(original.outboundHookRan ? { outboundHookRan: true as const } : {}),
  })
  await queue.put(replacement)
  if (notificationOperationKey) {
    const intent = await db.notificationDeliveryIntents
      .where("operationKey")
      .equals(notificationOperationKey)
      .first()
    if (intent && ["prepared", "queued", "sending"].includes(intent.status))
      await db.notificationDeliveryIntents.update(intent.id, {
        outboundJobId: replacement.id,
        updatedAt: now,
      })
  }
  await settleOutboundJobExecution(db, original.id)
}

/** The states a message can be sent again from. */
export type RetryableOutboundStatus = "deadlettered" | "failed" | "delivery_unknown"

/** A person has a message sent again. Compare and reset in a single transaction. */
export async function retryOutboundJob(
  jobId: string,
  expected: RetryableOutboundStatus,
  txDb?: ReturnType<typeof getDb>
): Promise<OutboundJobRow | undefined> {
  return requeueOutboundJob(jobId, expected, { resentAt: Date.now() }, txDb)
}

async function requeueOutboundJob(
  jobId: string,
  expected: RetryableOutboundStatus,
  patch: Pick<OutboundJobRow, "resentAt">,
  txDb?: ReturnType<typeof getDb>
): Promise<OutboundJobRow | undefined> {
  const db = txDb ?? getDb()
  const reset = async () => {
    const row = await db.outboundQueue.get(jobId)
    if (!row || row.status !== expected || row.reroutedToJobId || !isLocallyDispatchable(row))
      return
    if (row.pendingReceipt)
      throw new Error(
        "A provider-reviewed send cannot be replayed; create and authorize a new message"
      )
    const now = Date.now()
    const updated: Partial<OutboundJobRow> = {
      status: "pending",
      attempts: 0,
      lastError: undefined,
      lastErrorCode: undefined,
      unconfirmedSince: undefined,
      platformCheckedAt: undefined,
      nextAttemptAt: now,
      updatedAt: now,
      ...patch,
    }
    await db.outboundQueue.update(jobId, updated)
    await reopenJobExecutionInsideTransaction(db, `outbound:${jobId}`, now)
    return { ...row, ...updated }
  }
  if (txDb) return reset()
  const updatedRow = await db.transaction(
    "rw",
    [db.outboundQueue, ...jobExecutionTables(db)],
    reset
  )
  if (updatedRow) {
    emitOutboundEnqueued()
    invalidate(updatedRow.conversationKey)
  }
  return updatedRow
}

/** Error code of a message that was not sent because its connection was off. */
export const CONNECTION_OFF_ERROR = "connection_off"
/** The same message once a person chose to leave the time off as a record. */
export const KEPT_AS_RECORD_ERROR = "connection_off_kept_as_record"

/** Whether a person already chose not to send `row`: no bulk retry undoes that. */
export function isLeftUnsentOnPurpose(row: OutboundJobRow): boolean {
  return (
    row.status === "deadlettered" &&
    (row.lastErrorCode === KEPT_AS_RECORD_ERROR || row.lastErrorCode === DELIVERY_ABANDONED_ERROR)
  )
}

/** The messages a connection did not send because it was off, oldest first. */
export async function listUnsentWhileOff(adapterId: string): Promise<OutboundJobRow[]> {
  const rows = await getDb()
    .outboundQueue.where("[adapterId+status]")
    .equals([adapterId, "deadlettered"])
    .filter((row) => row.lastErrorCode === CONNECTION_OFF_ERROR)
    .toArray()
  return rows.sort((a, b) => a.createdAt - b.createdAt || (a.orderSeq ?? 0) - (b.orderSeq ?? 0))
}

/** Queue again what a connection did not send while it was off, but not what stays a record. */
export async function sendUnsentWhileOff(adapterId: string, recordUntil = 0): Promise<void> {
  for (const row of await listUnsentWhileOff(adapterId))
    if (row.createdAt >= recordUntil) await requeueOutboundJob(row.id, "deadlettered", {})
}

/**
 * Leave unsent whatever a connection had queued before `recordUntil`. Those
 * messages keep a code of their own, so a later time off does not find them again.
 */
export async function keepUnsentAsRecord(adapterId: string, recordUntil: number): Promise<void> {
  const unsent = (await listUnsentWhileOff(adapterId)).filter((row) => row.createdAt < recordUntil)
  const { outboundQueue } = getDb()
  const queued = await outboundQueue
    .where("[adapterId+status]")
    .anyOf([
      [adapterId, "pending"],
      [adapterId, "failed"],
    ])
    .filter((row) => (row.resentAt ?? row.createdAt) < recordUntil)
    .toArray()
  for (const { id } of queued)
    await markDeadlettered(id, KEPT_AS_RECORD_ERROR, "The connection was off")
  for (const { id } of unsent)
    await outboundQueue.update(id, { lastErrorCode: KEPT_AS_RECORD_ERROR, updatedAt: Date.now() })
  if (unsent.length > 0) invalidate()
}
