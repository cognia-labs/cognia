/**
 * CRUD layer for the `connectorDrafts` Dexie table (schema v18).
 *
 * Outbound message drafts awaiting human approval (manual connector mode).
 * Drafts start as "pending", and are transitioned to "approved", "rejected",
 * or "expired" (via a sweep of past-`expiresAt` rows).
 */

import type { ConnectorDraftRow } from "./connector-types"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import { getDb } from "./schema"
import { resolveSessionProjectId } from "./project-scope"
import { publishSyncInvalidate } from "@/lib/sync/host-invalidate"

export class DraftNotFoundError extends Error {
  readonly code = "draft_not_found"
  readonly retryable = false
  constructor(readonly draftId: string) {
    super(`connector draft not found: ${draftId}`)
    this.name = "DraftNotFoundError"
  }
}

export class DraftExpiredError extends Error {
  readonly code = "draft_expired"
  readonly retryable = false
  constructor(readonly draftId: string) {
    super(`connector draft has expired: ${draftId}`)
    this.name = "DraftExpiredError"
  }
}

export class DraftApprovalConflictError extends Error {
  readonly code = "draft_not_pending"
  readonly retryable = false
  constructor(
    readonly draftId: string,
    readonly currentStatus: ConnectorDraftRow["status"],
    readonly approvedJobId?: string
  ) {
    super(`connector draft ${draftId} is already ${currentStatus}`)
    this.name = "DraftApprovalConflictError"
  }
}

export class DraftDeliveryTargetMissingError extends Error {
  readonly code = "draft_delivery_target_missing"
  readonly retryable = false
  constructor(readonly draftId: string) {
    super(`connector draft ${draftId} has no resolvable delivery target`)
    this.name = "DraftDeliveryTargetMissingError"
  }
}

/** Whether a draft's TTL has elapsed at `now`. */
export function isDraftExpired(
  draft: Pick<ConnectorDraftRow, "expiresAt">,
  now: number = Date.now()
): boolean {
  return draft.expiresAt !== undefined && draft.expiresAt <= now
}

/**
 * Companion fan-out (ADR-0131): drafts are mirrored in full to thin clients,
 * so every status write here bumps the indexed `updatedAt` (v173 sync
 * cursor) and asks paired clients to re-pull. Coalesced + best-effort.
 */
function invalidate(conversationKey?: string): void {
  publishSyncInvalidate("connectorDrafts", conversationKey)
}

function newId(): string {
  return "cdr_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

export interface CreateDraftInput {
  /** Host execution that produced this content; approval never declassifies it. */
  personalExecutionRunId?: string
  conversationKey: string
  sessionId: string
  segments: MessageSegment[]
  sourceMessageId?: string
  expiresAt?: number
  outboundPreview?: OutboundRequest
  /** Non-indexed deferred post-approval action executed when a human approves the draft. */
  postApprovalAction?: ConnectorDraftRow["postApprovalAction"]
}

/**
 * Build the row {@link createDraft} would write, without writing it. For a
 * caller that adds the draft inside its own transaction (the outbound runner
 * holds a job and writes its draft atomically); the project lookup reads the
 * session table, so it runs here, before that transaction.
 */
export async function prepareDraftRow(input: CreateDraftInput): Promise<ConnectorDraftRow> {
  return {
    id: newId(),
    conversationKey: input.conversationKey,
    sessionId: input.sessionId,
    // Workspace isolation (Dexie v86): a draft inherits its session's workspace.
    projectId: await resolveSessionProjectId(input.sessionId),
    segments: input.segments,
    status: "pending",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    expiresAt: input.expiresAt,
    sourceMessageId: input.sourceMessageId,
    outboundPreview: input.outboundPreview,
    personalExecutionRunId: input.personalExecutionRunId,
    ...(input.postApprovalAction ? { postApprovalAction: input.postApprovalAction } : {}),
  }
}

export async function createDraft(input: CreateDraftInput): Promise<ConnectorDraftRow> {
  const row = await prepareDraftRow(input)
  const db = getDb()
  const idempotencyKey = input.outboundPreview?.metadata?.idempotencyKey?.trim()
  const { persisted, created } = await db.transaction("rw", db.connectorDrafts, async () => {
    if (idempotencyKey) {
      // Deduplicate retries carrying the same stable outbound preview
      // idempotency key so retrying a drafted dispatch never mints duplicate drafts.
      const now = Date.now()
      const existing = await db.connectorDrafts
        .filter(
          (candidate) =>
            candidate.outboundPreview?.metadata?.idempotencyKey === idempotencyKey &&
            (candidate.status === "approved" ||
              (candidate.status === "pending" && !isDraftExpired(candidate, now)))
        )
        .first()
      if (existing) {
        return { persisted: existing, created: false }
      }
    }
    await db.connectorDrafts.add(row)
    return { persisted: row, created: true }
  })
  if (created) invalidate(persisted.conversationKey)
  return persisted
}

/** Update a draft's post-approval execution state/metadata without changing approval status. */
export async function updateDraftPostApprovalState(
  id: string,
  updater: (current: ConnectorDraftRow) => Partial<ConnectorDraftRow> | undefined
): Promise<ConnectorDraftRow | undefined> {
  const db = getDb()
  let conversationKey: string | undefined
  const updated = await db.transaction("rw", db.connectorDrafts, async () => {
    const current = await db.connectorDrafts.get(id)
    if (!current) return undefined
    const patch = updater(current)
    if (!patch) return current
    const next: ConnectorDraftRow = { ...current, ...patch, updatedAt: Date.now() }
    await db.connectorDrafts.put(next)
    conversationKey = next.conversationKey
    return next
  })
  if (conversationKey) invalidate(conversationKey)
  return updated
}

/**
 * Approved drafts whose approval set off more than their message, touched since
 * `since`, newest first.
 */
export async function listApprovedWithFollowUp(since: number): Promise<ConnectorDraftRow[]> {
  const rows = await getDb()
    .connectorDrafts.where("updatedAt")
    .above(since)
    .filter((row) => row.status === "approved" && row.postApprovalAction !== undefined)
    .toArray()
  return rows.sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * End what a removed connection can no longer send: its open drafts expire, and
 * the steps its approvals left undone are dropped. The rows stay as the record.
 * `conversationKeyPrefix` is what every chat of the connection starts with.
 */
export async function closeDraftsOfConnection(conversationKeyPrefix: string): Promise<number> {
  const db = getDb()
  const now = Date.now()
  const closed = await db.connectorDrafts
    .where("conversationKey")
    .startsWith(conversationKeyPrefix)
    .filter(
      ({ status, postApprovalAction: action }) =>
        status === "pending" ||
        (status === "approved" && action !== undefined && action.dismissedAt === undefined)
    )
    .modify((row) => {
      if (row.status === "pending") row.status = "expired"
      else if (row.postApprovalAction)
        row.postApprovalAction = { ...row.postApprovalAction, dismissedAt: now }
      row.updatedAt = now
    })
  if (closed > 0) invalidate()
  return closed
}

/**
 * List pending drafts for a conversation, ordered by createdAt ascending (FIFO).
 */
export async function listPendingForConversation(
  conversationKey: string
): Promise<ConnectorDraftRow[]> {
  return getDb()
    .connectorDrafts.where("[conversationKey+createdAt]")
    .between([conversationKey, -Infinity], [conversationKey, Infinity])
    .filter((r) => r.status === "pending")
    .toArray()
}

/**
 * List every pending draft across all conversations, newest-first. Used by
 * the mobile draft-approval panel so the user sees one global queue.
 */
export async function listAllPendingDrafts(): Promise<ConnectorDraftRow[]> {
  const rows = await getDb().connectorDrafts.where("status").equals("pending").toArray()
  rows.sort((a, b) => b.createdAt - a.createdAt)
  return rows
}

/** Read one draft by id (undefined when absent). */
export async function getDraft(id: string): Promise<ConnectorDraftRow | undefined> {
  return getDb().connectorDrafts.get(id)
}

async function transition(
  id: string,
  status: Exclude<ConnectorDraftRow["status"], "pending">,
  patch?: Pick<ConnectorDraftRow, "approvedJobId">
): Promise<boolean> {
  const db = getDb()
  let conversationKey: string | undefined
  let expiredInstead = false
  const transitioned = await db.transaction("rw", db.connectorDrafts, async () => {
    const row = await db.connectorDrafts.get(id)
    if (!row || row.status !== "pending") return false
    conversationKey = row.conversationKey
    // The decision's clock is read here, inside the transaction: a draft
    // whose TTL elapsed after the caller's own checks is expired, not approved.
    const now = Date.now()
    if (status === "approved" && isDraftExpired(row, now)) {
      await db.connectorDrafts.update(id, { status: "expired", updatedAt: now })
      expiredInstead = true
      return false
    }
    await db.connectorDrafts.update(id, {
      status,
      ...(patch?.approvedJobId ? { approvedJobId: patch.approvedJobId } : {}),
      updatedAt: now,
    })
    return true
  })
  if (transitioned || expiredInstead) invalidate(conversationKey)
  return transitioned
}

/**
 * Approve a pending draft — transitions status to "approved" iff still pending
 * and unexpired. An expired one is moved to "expired" instead and `false` is
 * returned; the caller reads the row back to tell the two apart.
 */
export async function approveDraft(
  id: string,
  patch?: { approvedJobId?: string }
): Promise<boolean> {
  return transition(id, "approved", patch)
}

/** Reject a pending draft — transitions status to "rejected" iff still pending. */
export async function rejectDraft(id: string): Promise<boolean> {
  return transition(id, "rejected")
}

/**
 * Atomically transition one pending draft to "expired" if its TTL has elapsed.
 * No-op when the row is absent, already non-pending, or not yet expired.
 */
export async function expireDraftIfDue(id: string, now: number = Date.now()): Promise<boolean> {
  const db = getDb()
  let conversationKey: string | undefined
  const expired = await db.transaction("rw", db.connectorDrafts, async () => {
    const row = await db.connectorDrafts.get(id)
    if (!row || row.status !== "pending" || !isDraftExpired(row, now)) return false
    conversationKey = row.conversationKey
    await db.connectorDrafts.update(id, { status: "expired", updatedAt: now })
    return true
  })
  if (expired) invalidate(conversationKey)
  return expired
}

/**
 * Sweep pending drafts whose `expiresAt <= now`, set their status to "expired".
 * Runs inside one transaction and re-verifies each row is still `pending` so a
 * concurrent approval or rejection is never overwritten by a stale snapshot.
 */
export async function sweepExpired(now = Date.now()): Promise<number> {
  const db = getDb()
  const swept = await db.transaction("rw", db.connectorDrafts, async () => {
    const expired = await db.connectorDrafts
      .where("status")
      .equals("pending")
      .filter((r) => isDraftExpired(r, now))
      .toArray()
    let count = 0
    for (const row of expired) {
      const fresh = await db.connectorDrafts.get(row.id)
      if (!fresh || fresh.status !== "pending") continue
      if (!isDraftExpired(fresh, now)) continue
      await db.connectorDrafts.update(row.id, { status: "expired", updatedAt: now })
      count += 1
    }
    return count
  })
  if (swept > 0) invalidate()
  return swept
}
