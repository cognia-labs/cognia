/**
 * CRUD layer for the `conversationOverrides` Dexie table (schema v18).
 *
 * Per-conversation settings that override adapter-level defaults.
 * Keyed by `conversationKey` (unique constraint `&conversationKey`).
 */

import type {
  ConversationOverrideRow,
  UnansweredMessage,
  GroupAutoSpeakPolicy,
} from "./connector-types"
import type { AssignmentEventKind } from "./crm-types"
import type { EscalationActionResult } from "@cognia/plugin-contract/types/connectors/escalation"
import type { ConnectorMode } from "@cognia/plugin-contract/types/connectors/policy"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import { getDb } from "./schema"
import { recordTombstones } from "./tombstones"
import { appendAssignmentEvent } from "./conversation-assignment-events"
import { resolveSessionProjectId } from "./project-scope"
import { publishSyncInvalidate } from "@/lib/sync/host-invalidate"

/**
 * Companion fan-out (ADR-0131): every write primitive below tells paired thin
 * clients to re-pull this table. Coalesced + best-effort inside
 * `publishSyncInvalidate`; a no-op off the connector host.
 */
function invalidate(conversationKey: string): void {
  publishSyncInvalidate("conversationOverrides", conversationKey)
}

function newId(): string {
  return "cov_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

export type ConversationStatus = NonNullable<ConversationOverrideRow["status"]>
export type ConversationAssignee = NonNullable<ConversationOverrideRow["assignee"]>

/** The effective lifecycle status for a (possibly absent) override row. */
export function effectiveStatus(row: ConversationOverrideRow | undefined): ConversationStatus {
  return row?.status ?? "open"
}

/**
 * Whether the conversation has breached its next-response SLA: a due time set,
 * in the past, and the conversation is not already resolved.
 */
export function isOverdue(
  row: Pick<ConversationOverrideRow, "nextResponseDueAt" | "status"> | undefined,
  now: number = Date.now()
): boolean {
  if (!row?.nextResponseDueAt) return false
  if (row.status === "resolved") return false
  return row.nextResponseDueAt < now
}

/**
 * One overdue wait as its row stores it. A reply ends it or passes it on to
 * the next unanswered message, and resolving restarts the chain
 * (`escalatedStep`) under the same deadline, so all three have to match for the
 * wait to be the same. Another message from the customer leaves it as it is.
 */
export type SlaWait = Pick<
  ConversationOverrideRow,
  "nextResponseDueAt" | "slaInboundMessageId" | "escalatedStep"
>

export function slaWaitOf(row: SlaWait): SlaWait {
  const { nextResponseDueAt, slaInboundMessageId, escalatedStep } = row
  return { nextResponseDueAt, slaInboundMessageId, escalatedStep }
}

/** Every message of the conversation still waiting for an answer, oldest first. */
export function unansweredMessages(row: ConversationOverrideRow | undefined): UnansweredMessage[] {
  if (row?.nextResponseDueAt === undefined) return []
  return [
    { messageId: row.slaInboundMessageId, dueAt: row.nextResponseDueAt },
    ...(row.slaFollowUps ?? []),
  ]
}

/** How the row stores {@link unansweredMessages}: the earliest one sets the deadline. */
function waitFields(messages: UnansweredMessage[]): Partial<ConversationOverrideRow> {
  const [first, ...later] = messages
  return {
    nextResponseDueAt: first?.dueAt,
    slaInboundMessageId: first?.messageId,
    slaFollowUps: later.length > 0 ? later : undefined,
  }
}

/** An escalation chain that has yet to fire its first step. */
const NOT_ESCALATED = {
  escalatedStep: undefined,
  escalatedAt: undefined,
  escalationActions: undefined,
} satisfies Partial<ConversationOverrideRow>

/** Whether `row` still waits for the reply `wait` was read from, and may be escalated for it. */
export function isSlaWaitOpen(
  row: ConversationOverrideRow | undefined,
  wait: SlaWait
): row is ConversationOverrideRow {
  return (
    row?.nextResponseDueAt !== undefined &&
    row.status !== "resolved" &&
    row.status !== "snoozed" &&
    row.nextResponseDueAt === wait.nextResponseDueAt &&
    row.slaInboundMessageId === wait.slaInboundMessageId &&
    row.escalatedStep === wait.escalatedStep
  )
}

/**
 * A write that sets `status` without naming the operation behind it ends the
 * previous triage operation's claim on the row: an Undo fenced on that
 * operation must then conflict instead of reverting the newer status.
 */
function statusOwnershipOf(
  patch: object
): Partial<Pick<ConversationOverrideRow, "statusOperationId">> {
  return "status" in patch && !("statusOperationId" in patch)
    ? { statusOperationId: undefined }
    : {}
}

/**
 * Get the override row for a conversation, creating it when missing. A new row
 * needs the `sessionId` link (the schema requires it); callers that only have
 * the conversationKey must pass `sessionId` so a first-customization can
 * persist. Throws if the row is absent and no `sessionId` is supplied.
 */
async function ensureRow(
  conversationKey: string,
  sessionId?: string
): Promise<ConversationOverrideRow> {
  const existing = await readForResolution(conversationKey)
  if (existing) return existing
  if (!sessionId) {
    throw new Error(
      `conversationOverrides: no row for ${conversationKey} and no sessionId to create one`
    )
  }
  return upsertByConversationKey({ conversationKey, sessionId })
}

export type ConversationOverrideInput = Omit<
  ConversationOverrideRow,
  "id" | "createdAt" | "updatedAt"
>

/**
 * Set the named fields on a conversation's row, or make the row with them.
 *
 * The row is read again inside the transaction that writes it: two changes to
 * different fields at once both stay, and neither puts back what the other
 * replaced.
 */
async function mergeOverrideFields(
  conversationKey: string,
  fields: Partial<ConversationOverrideInput>,
  sessionId: string
): Promise<ConversationOverrideRow> {
  const db = getDb()
  const known = await readForResolution(conversationKey)
  // Workspace isolation (Dexie v86): per-conversation routing belongs to the
  // session's workspace. Connector CONFIG (adapter instances/credentials)
  // stays profile-shared — only this routing row is per-project. Read here
  // because the transaction below does not hold the `sessions` table.
  const projectId = known
    ? known.projectId
    : (fields.projectId ?? (await resolveSessionProjectId(sessionId)))
  const row = await db.transaction("rw", db.conversationOverrides, async () => {
    const now = Date.now()
    const current = await readForResolution(conversationKey)
    const next: ConversationOverrideRow = current
      ? {
          ...current,
          ...fields,
          ...statusOwnershipOf(fields),
          id: current.id,
          conversationKey,
          createdAt: current.createdAt,
          updatedAt: now,
        }
      : {
          sessionId,
          ...fields,
          id: newId(),
          conversationKey,
          projectId: fields.projectId ?? projectId,
          createdAt: now,
          updatedAt: now,
        }
    await db.conversationOverrides.put(next)
    return next
  })
  invalidate(conversationKey)
  return row
}

/**
 * Create or update the override row for a conversation key. Bumps `updatedAt`.
 */
export async function upsertByConversationKey(
  input: ConversationOverrideInput
): Promise<ConversationOverrideRow> {
  return mergeOverrideFields(input.conversationKey, input, input.sessionId)
}

/**
 * Delete the override row for a conversation key (no-op when absent). The
 * single primitive behind the settings "delete override" actions and the
 * `delete` inbox-write mutation (ADR-0131) so a thin client and the host
 * remove the row through the same path.
 */
export async function deleteByConversationKey(conversationKey: string): Promise<boolean> {
  const row = await readForResolution(conversationKey)
  if (!row) return false
  const db = getDb()
  await db.transaction("rw", db.conversationOverrides, db.syncTombstones, async () => {
    // Paired clients mirror `conversationOverrides` (pinned, archived, unread
    // buckets) and hear about a delete only through this tombstone. The key goes
    // with the id: a client whose first change made its own row has never seen
    // this id (see `deleteMirroredConversationOverrides`).
    await recordTombstones("conversationOverrides", [row.id, conversationKey])
    await db.conversationOverrides.delete(row.id)
  })
  invalidate(conversationKey)
  return true
}

/**
 * Write rows a paired Host sent into this client's mirror.
 *
 * A first change makes a row on both sides, each with its own random id, while
 * `conversationKey` is unique. The Host's row is the conversation's row, so a
 * local one under another id makes way in the same transaction.
 */
export async function putMirroredConversationOverrides(
  rows: readonly ConversationOverrideRow[]
): Promise<void> {
  if (rows.length === 0) return
  const db = getDb()
  const idByKey = new Map(rows.map((row) => [row.conversationKey, row.id]))
  await db.transaction("rw", db.conversationOverrides, async () => {
    const local = await db.conversationOverrides
      .where("conversationKey")
      .anyOf([...idByKey.keys()])
      .toArray()
    await db.conversationOverrides.bulkDelete(
      local.filter((row) => row.id !== idByKey.get(row.conversationKey)).map((row) => row.id)
    )
    await db.conversationOverrides.bulkPut([...rows])
  })
}

/**
 * Remove what a paired Host tombstoned: row ids, and the conversation keys that
 * travel with them ({@link deleteByConversationKey}). An id settles the row the
 * Host sent. A key settles only a row this client made and the Host never
 * replaced. `keep` names the conversations whose own write is still on its way:
 * neither settles those.
 */
export async function deleteMirroredConversationOverrides(
  tombstones: readonly string[],
  keep: ReadonlySet<string>
): Promise<void> {
  if (tombstones.length === 0) return
  const db = getDb()
  await db.transaction("rw", db.conversationOverrides, async () => {
    await db.conversationOverrides
      .where("id")
      .anyOf([...tombstones])
      .filter((row) => !keep.has(row.conversationKey))
      .delete()
    await db.conversationOverrides
      .where("conversationKey")
      .anyOf([...tombstones])
      .filter((row) => !keep.has(row.conversationKey) && !("syncedFromHostAt" in row))
      .delete()
  })
}

/** Return the override row for a conversation key, or undefined. */
export async function readForResolution(
  conversationKey: string
): Promise<ConversationOverrideRow | undefined> {
  return getDb().conversationOverrides.where("conversationKey").equals(conversationKey).first()
}

/**
 * Apply a partial patch to a conversation's override row, creating the row
 * first when it doesn't exist yet (requires `sessionId` in that case). Bumps
 * `updatedAt`. Returns the resulting row.
 *
 * The control-plane in-chat commands (`/model`, `/mode`, `/reasoning`,
 * `/character`, `/team`, `/mode yolo|prompt`) and the proactive-push opt-in
 * all funnel through here so a single primitive owns the "ensure + merge +
 * touch" semantics. Unlike `upsertByConversationKey` (which requires the full
 * non-derived row shape), this accepts any subset of mutable fields.
 */
export async function patchConversationOverride(
  conversationKey: string,
  patch: Partial<Omit<ConversationOverrideRow, "id" | "conversationKey" | "createdAt">>,
  sessionId?: string
): Promise<ConversationOverrideRow> {
  const row = await ensureRow(conversationKey, sessionId)
  return mergeOverrideFields(conversationKey, patch, row.sessionId)
}

/**
 * Store the platform's member list for a conversation (ADR-0177).
 * Writes only the two roster fields, by key, so a roster read finishing late
 * can never put back an older copy of anything an operator changed meanwhile.
 * Observed state, not configuration: no config audit.
 */
export async function writeRoomRosterFields(
  conversationKey: string,
  sessionId: string,
  fields: Pick<ConversationOverrideRow, "roomRoster" | "roomRosterAttemptAt">
): Promise<void> {
  const row = await ensureRow(conversationKey, sessionId)
  await getDb().conversationOverrides.update(row.id, { ...fields, updatedAt: Date.now() })
  invalidate(conversationKey)
}

export type ConversationConfigSection = "behavior" | "responder" | "permissions" | "delivery"

export type ConversationConfigSource =
  | "inbox"
  | "inbox.override.editor"
  | "mobile"
  | "command"
  /** In-chat control command (`/mode`, `/character`, `/team`, …) — `command.<name>`. */
  | `command.${string}`
  /** `setAssignee` synced routing / mode from an assignment (slice 1A). */
  | "assignment"
  /** The SLA escalation sweep applied a `switchMode` step (slice 1B). */
  | "sla-escalation"
  /** An IM room's settings section wrote its reply mode (ADR-0177). */
  | "room.settings"
  /** Its archived workspace was removed, which kept it from replying until then. */
  | "workspace.removal"

/**
 * Persist one conversation configuration section and its audit entry in the
 * same transaction. Operational fields (pin/archive/assignment/read state)
 * intentionally continue through their dedicated CRUD paths.
 */
export async function updateConversationConfigSection(input: {
  adapterId: string
  conversationKey: string
  sessionId?: string
  section: ConversationConfigSection
  patch: Partial<Omit<ConversationOverrideRow, "id" | "conversationKey" | "createdAt">>
  source?: ConversationConfigSource
  /** The paired device it was changed on; absent for this desktop. */
  deviceId?: string
  /** Reject with {@link ConversationStateConflictError} unless this wait is still open. */
  expectedSlaWait?: SlaWait
}): Promise<ConversationOverrideRow> {
  const db = getDb()
  const existing = await readForResolution(input.conversationKey)
  if (!existing && !input.sessionId) {
    throw new Error(
      `conversationOverrides: no row for ${input.conversationKey} and no sessionId to create one`
    )
  }
  // An existing row already knows its session, so a caller editing one does not
  // have to re-supply it. Without this fallback a row created before the
  // workspace column (no `projectId`) reached `resolveSessionProjectId(undefined)`
  // and threw `Invalid argument to Table.get()` — a crash the caller could only
  // avoid by passing a field it had no reason to have.
  const sessionId = input.sessionId ?? existing?.sessionId
  const projectId =
    existing?.projectId ?? (sessionId ? await resolveSessionProjectId(sessionId) : undefined)
  const now = Date.now()
  const changedKeys = Object.keys(input.patch).sort()
  if (changedKeys.length === 0 && existing) return existing

  const result = await db.transaction(
    "rw",
    db.conversationOverrides,
    db.connectorAudit,
    async () => {
      const current = await readForResolution(input.conversationKey)
      if (input.expectedSlaWait) {
        assertSlaWaitOpen(input.conversationKey, current, input.expectedSlaWait)
      }
      const row: ConversationOverrideRow = current
        ? { ...current, ...input.patch, updatedAt: now }
        : {
            id: newId(),
            conversationKey: input.conversationKey,
            sessionId: sessionId as string,
            projectId,
            ...input.patch,
            createdAt: now,
            updatedAt: now,
          }
      await db.conversationOverrides.put(row)
      await db.connectorAudit.add({
        id: crypto.randomUUID(),
        adapterId: input.adapterId,
        projectId: row.projectId,
        conversationKey: input.conversationKey,
        kind: "override.config_changed",
        at: now,
        fields: {
          scope: "conversation",
          section: input.section,
          changedKeys,
          source: input.source ?? "inbox",
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        },
      })
      return row
    }
  )
  invalidate(input.conversationKey)
  return result
}

/** Set or clear the `pinned` flag. */
export async function setPinned(id: string, pinned: boolean): Promise<void> {
  const db = getDb()
  await db.conversationOverrides.update(id, { pinned, updatedAt: Date.now() })
  const row = await db.conversationOverrides.get(id)
  if (row) invalidate(row.conversationKey)
}

/** Set or clear the `archived` flag. */
export async function setArchived(id: string, archived: boolean): Promise<void> {
  const db = getDb()
  await db.conversationOverrides.update(id, { archived, updatedAt: Date.now() })
  const row = await db.conversationOverrides.get(id)
  if (row) invalidate(row.conversationKey)
}

/**
 * Mark or clear the explicit operator opt-in indicating the bot's developer is
 * owner or admin of a QQ Official group, raising its local passive reply cap
 * from 5 to 50 within the 60-minute group reply window (QQ-02).
 */
export async function setQQDeveloperAdminGroup(
  conversationKey: string,
  enabled: boolean,
  sessionId?: string
): Promise<ConversationOverrideRow> {
  return patchConversationOverride(conversationKey, { qqDeveloperAdminGroup: enabled }, sessionId)
}

/**
 * Set or clear the platform-neutral per-group fine-grained auto-speak policy
 * (filters, cooldown, rate limit, and optional selective abstention — QQ-08).
 */
export async function setGroupAutoSpeakPolicy(
  conversationKey: string,
  policy: GroupAutoSpeakPolicy | undefined,
  sessionId?: string
): Promise<ConversationOverrideRow> {
  return patchConversationOverride(conversationKey, { groupAutoSpeak: policy }, sessionId)
}

// ---------------------------------------------------------------------------
// CRM maturation (schema v83) — lifecycle status, assignment, labels, SLA.
// All keyed by conversationKey (auto-create the row); status / assignee / label
// transitions append to the conversationAssignmentEvents trail.
// ---------------------------------------------------------------------------

export class ConversationStateConflictError extends Error {
  readonly code = "conversation_state_conflict"
  readonly retryable = false
  constructor(
    readonly conversationKey: string,
    readonly expected: string,
    readonly actual: string
  ) {
    super(`conversation ${conversationKey} changed (expected ${expected}, found ${actual})`)
    this.name = "ConversationStateConflictError"
  }
}

function assertSlaWaitOpen(
  conversationKey: string,
  row: ConversationOverrideRow | undefined,
  wait: SlaWait
): void {
  if (isSlaWaitOpen(row, wait)) return
  const describe = (state: SlaWait | undefined) =>
    `sla-wait@${state?.nextResponseDueAt ?? "none"}#${state?.escalatedStep ?? "none"}`
  throw new ConversationStateConflictError(
    conversationKey,
    describe(wait),
    `${effectiveStatus(row)} ${describe(row)}`
  )
}

export interface SetStatusOptions {
  /** Needed only when the override row doesn't exist yet. */
  sessionId?: string
  /** For status === "snoozed": epoch ms to auto-wake. */
  snoozeUntil?: number
  /** Precondition fence (F10 Undo): reject if current effective status differs. */
  expectedStatus?: ConversationStatus
  /**
   * The triage operation this write is. Stored as the row's
   * `statusOperationId`; omitted, the row's previous operation id is cleared.
   */
  operationId?: string
  /** A message from the platform reopens the conversation, not a person. */
  newMessage?: true
  /**
   * Operation fence (F10 Undo): reject unless the row's latest status change
   * is still this operation. Catches a newer change back to the same status
   * (Resolve → reopen → Resolve), which `expectedStatus` alone cannot see.
   */
  expectedOperationId?: string
  /**
   * The unanswered message the person was shown. Reject when it was answered
   * since: what waits now, if anything, is another one they have not seen.
   */
  expectedWait?: ShownWait
}

/** The wait for an answer that a list showed. Being escalated does not make it another one. */
export type ShownWait = Pick<SlaWait, "nextResponseDueAt" | "slaInboundMessageId">

export function assertShownWait(
  conversationKey: string,
  row: ConversationOverrideRow | undefined,
  { nextResponseDueAt, slaInboundMessageId }: ShownWait
): void {
  if (
    row?.nextResponseDueAt === nextResponseDueAt &&
    row?.slaInboundMessageId === slaInboundMessageId
  ) {
    return
  }
  throw new ConversationStateConflictError(
    conversationKey,
    `sla-wait@${nextResponseDueAt ?? "none"}`,
    `sla-wait@${row?.nextResponseDueAt ?? "none"}`
  )
}

/** Set the lifecycle status; emits a `status.*` trail entry on an actual change. */
export async function setStatus(
  conversationKey: string,
  status: ConversationStatus,
  opts: SetStatusOptions = {}
): Promise<void> {
  const db = getDb()
  const preExisting = await readForResolution(conversationKey)
  if (!preExisting && !opts.sessionId && opts.expectedStatus === undefined) {
    throw new Error(
      `conversationOverrides: no row for ${conversationKey} and no sessionId to create one`
    )
  }
  const fallbackProjectId =
    !preExisting && opts.sessionId ? await resolveSessionProjectId(opts.sessionId) : undefined
  let mutated = false
  await db.transaction(
    "rw",
    [db.conversationOverrides, db.conversationAssignmentEvents],
    async () => {
      const existing = await db.conversationOverrides
        .where("conversationKey")
        .equals(conversationKey)
        .first()
      const fromStatus = effectiveStatus(existing)
      if (opts.expectedStatus !== undefined && fromStatus !== opts.expectedStatus) {
        throw new ConversationStateConflictError(conversationKey, opts.expectedStatus, fromStatus)
      }
      if (
        opts.expectedOperationId !== undefined &&
        existing?.statusOperationId !== opts.expectedOperationId
      ) {
        throw new ConversationStateConflictError(
          conversationKey,
          `${opts.expectedStatus ?? fromStatus}@${opts.expectedOperationId}`,
          `${fromStatus}@${existing?.statusOperationId ?? "none"}`
        )
      }
      if (opts.expectedWait) assertShownWait(conversationKey, existing, opts.expectedWait)
      if (!existing) {
        if (!opts.sessionId) {
          throw new Error(
            `conversationOverrides: no row for ${conversationKey} and no sessionId to create one`
          )
        }
        const now = Date.now()
        await db.conversationOverrides.add({
          id: newId(),
          conversationKey,
          sessionId: opts.sessionId,
          projectId: fallbackProjectId,
          status,
          snoozeUntil: status === "snoozed" ? opts.snoozeUntil : undefined,
          statusOperationId: opts.operationId,
          createdAt: now,
          updatedAt: now,
        })
      } else {
        await db.conversationOverrides.update(existing.id, {
          status,
          snoozeUntil: status === "snoozed" ? opts.snoozeUntil : undefined,
          statusOperationId: opts.operationId,
          // Resolving closes the SLA breach window: the escalation chain restarts
          // from step 0 if the conversation later reopens and goes overdue again.
          ...(status === "resolved" ? NOT_ESCALATED : {}),
          // Whoever resolved it left nothing to answer. The message that
          // reopens it starts its own wait; reopening by hand resumes the old one.
          ...(opts.newMessage && fromStatus === "resolved"
            ? { ...waitFields([]), ...NOT_ESCALATED }
            : {}),
          updatedAt: Date.now(),
        })
      }
      mutated = true
      if (fromStatus !== status) {
        await appendAssignmentEvent({
          conversationKey,
          kind: `status.${status}` as AssignmentEventKind,
          fields: { fromStatus, toStatus: status },
        })
      }
    }
  )
  if (mutated) invalidate(conversationKey)
}

/**
 * Flip every "snoozed" conversation whose `snoozeUntil` has elapsed back to
 * "open" (emitting a trail entry). Returns the count woken. Called by the
 * outbound-runner tick so it works headless.
 *
 * Uses a transaction + cursor-level compare-and-swap so a concurrent
 * Resolve or extended snooze between scan and update is never overwritten.
 */
export async function wakeSnoozedConversations(now: number = Date.now()): Promise<number> {
  const db = getDb()
  const wokenKeys: string[] = []
  await db.transaction(
    "rw",
    [db.conversationOverrides, db.conversationAssignmentEvents],
    async () => {
      const snoozed = await db.conversationOverrides.where("status").equals("snoozed").toArray()
      for (const row of snoozed) {
        if (row.snoozeUntil === undefined || row.snoozeUntil > now) continue
        const modified = await db.conversationOverrides
          .where("id")
          .equals(row.id)
          .and(
            (fresh) =>
              fresh.status === "snoozed" &&
              fresh.snoozeUntil !== undefined &&
              fresh.snoozeUntil <= now
          )
          .modify({
            status: "open",
            snoozeUntil: undefined,
            statusOperationId: undefined,
            updatedAt: now,
          })
        if (modified > 0) {
          wokenKeys.push(row.conversationKey)
          await appendAssignmentEvent({
            conversationKey: row.conversationKey,
            kind: "status.open",
            at: now,
            fields: { reason: "snooze-elapsed" },
          })
        }
      }
    }
  )
  for (const key of wokenKeys) invalidate(key)
  return wokenKeys.length
}

export interface SetAssigneeOptions {
  sessionId?: string
  /** How it was assigned (e.g. "manual", "auto-route", "sla-escalation"), recorded on the trail. */
  via?: string
  /** The paired device it was done on; absent for this desktop. Recorded next to `via`. */
  deviceId?: string
  /**
   * Bus-level adapter id for the `override.config_changed` audit row. Falls
   * back to `parseConversationKey(conversationKey).adapterId`; when neither
   * resolves the routing sync still happens but no audit row is written.
   */
  adapterId?: string
  /** Reject with {@link ConversationStateConflictError} unless this wait is still open. */
  expectedSlaWait?: SlaWait
}

/**
 * How `setAssignee` synced routing for one assignment transition — recorded
 * on the assignment-trail event as `fields.routing` (slice 1A) so the inbox
 * activity log can say "routing synced" next to Assigned / Unassigned.
 */
export interface AssignmentRoutingSync {
  kind: "character" | "team" | "manual-mode" | "restored"
  characterId?: string
  /** The Squad. Trail events are stored history, so this keeps its old name. */
  teamId?: string
  mode?: ConnectorMode | null
}

type AssignmentRoutingSnapshot = NonNullable<ConversationOverrideRow["assignmentPreviousRouting"]>

const ROUTING_SNAPSHOT_KEYS = [
  "characterId",
  "characterDisabled",
  "squadId",
  "squadDisabled",
  "workflowDisabled",
] as const satisfies readonly (keyof AssignmentRoutingSnapshot)[]

/**
 * Patch fragment that drops the assignment ↔ routing marker (slice 1A).
 * Spread into an explicit routing edit (`/character`, `/team`, `/mode`, the
 * override form) so a later unassign no longer restores the pre-assignment
 * routing the operator has since overridden by hand.
 *
 * `modeForcedBy` joins it for the same reason: an explicit edit is precisely
 * the event that makes "an SLA step chose this" stop being true, and leaving
 * the label behind would attribute the operator's own choice to the ladder.
 */
export const ASSIGNMENT_ROUTING_MARKER_CLEAR: Pick<
  ConversationOverrideRow,
  | "routingSource"
  | "assignmentPreviousMode"
  | "assignmentPreviousAutonomy"
  | "assignmentPreviousEngagement"
  | "assignmentPreviousRouting"
  | "modeForcedBy"
> = {
  routingSource: undefined,
  assignmentPreviousMode: undefined,
  assignmentPreviousAutonomy: undefined,
  assignmentPreviousEngagement: undefined,
  assignmentPreviousRouting: undefined,
  modeForcedBy: undefined,
}

/**
 * Clear the assignment ↔ routing marker on a conversation (no-op without a
 * row). The assignee itself is untouched — the operator keeps the assignment
 * but has taken over routing explicitly, so unassign will only clear the
 * assignee from now on.
 */
export async function clearAssignmentRoutingMarker(conversationKey: string): Promise<void> {
  const row = await readForResolution(conversationKey)
  if (!row) return
  if (
    row.routingSource === undefined &&
    row.assignmentPreviousMode === undefined &&
    row.assignmentPreviousRouting === undefined
  ) {
    return
  }
  await getDb().conversationOverrides.update(row.id, {
    ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
    updatedAt: Date.now(),
  })
  invalidate(conversationKey)
}

function snapshotRouting(row: ConversationOverrideRow): AssignmentRoutingSnapshot {
  const snap: AssignmentRoutingSnapshot = {}
  for (const key of ROUTING_SNAPSHOT_KEYS) {
    if (row[key] !== undefined) (snap as Record<string, unknown>)[key] = row[key]
  }
  return snap
}

function resolveAuditAdapterId(conversationKey: string, explicit?: string): string | undefined {
  if (explicit) return explicit
  try {
    return parseConversationKey(conversationKey).adapterId
  } catch {
    return undefined
  }
}

/**
 * Set or clear the assignee; emits assigned / reassigned / unassigned.
 *
 * Assignment ↔ routing sync (slice 1A) — inside ONE transaction over
 * `conversationOverrides` + `connectorAudit` + `conversationAssignmentEvents`:
 *   - character → `characterId` written, `characterDisabled` sentinel cleared,
 *     `routingSource = "assignment"`; the previous routing fields are
 *     snapshotted ONCE (`assignmentPreviousRouting`) the first time an
 *     assignment writes routing. A later character ⇄ team reassignment
 *     re-applies the snapshot before writing the new target so a stale
 *     `squadId` cannot keep winning over the newly assigned character.
 *   - team → same with `squadId` / `squadDisabled`.
 *   - human → `assignmentPreviousMode = row.mode ?? null`, `mode = "manual"`
 *     (the AI stops auto-replying; routing fields are left alone).
 *   - null (unassign) → while `routingSource === "assignment"` the snapshot is
 *     restored and the marker dropped; while `assignmentPreviousMode` is set
 *     the mode is restored. After `clearAssignmentRoutingMarker` (explicit
 *     routing edit) unassign only clears the assignee.
 * Every routing/mode write is audited as `override.config_changed` with
 * `fields.source = "assignment"` + `changedKeys`; the trail event carries
 * `fields.routing` describing the sync.
 */
export async function setAssignee(
  conversationKey: string,
  assignee: ConversationAssignee | null,
  opts: SetAssigneeOptions = {}
): Promise<void> {
  const db = getDb()
  // A wait belongs to a stored row, so a fenced assignment never creates one.
  if (!opts.expectedSlaWait) await ensureRow(conversationKey, opts.sessionId)
  const adapterId = resolveAuditAdapterId(conversationKey, opts.adapterId)
  const now = Date.now()

  await db.transaction(
    "rw",
    [db.conversationOverrides, db.connectorAudit, db.conversationAssignmentEvents],
    async () => {
      const row = await readForResolution(conversationKey)
      if (opts.expectedSlaWait) assertSlaWaitOpen(conversationKey, row, opts.expectedSlaWait)
      if (!row) throw new Error(`conversationOverrides: no row for ${conversationKey}`)
      const had = row.assignee
      const patch: Partial<ConversationOverrideRow> = {
        assignee: assignee ?? undefined,
        assigneeKind: assignee?.kind,
        updatedAt: now,
      }
      const routingPatch: Partial<ConversationOverrideRow> = {}
      let routing: AssignmentRoutingSync | undefined

      const restoreMode = (): void => {
        if (row.assignmentPreviousMode === undefined) return
        routingPatch.mode = row.assignmentPreviousMode ?? undefined
        routingPatch.assignmentPreviousMode = undefined
        // The axis fields are restored alongside their legacy mirror, and only
        // when they were snapshotted — an operator may have set `autonomy`
        // without ever touching `mode`, and unassign has to give back exactly
        // what it took rather than deriving a value nobody stored.
        if (row.assignmentPreviousAutonomy !== undefined) {
          routingPatch.autonomy = row.assignmentPreviousAutonomy ?? undefined
          routingPatch.assignmentPreviousAutonomy = undefined
        }
        if (row.assignmentPreviousEngagement !== undefined) {
          routingPatch.engagement = row.assignmentPreviousEngagement ?? undefined
          routingPatch.assignmentPreviousEngagement = undefined
        }
      }
      const restoreRouting = (): void => {
        if (row.routingSource !== "assignment") return
        const snap = row.assignmentPreviousRouting ?? {}
        for (const key of ROUTING_SNAPSHOT_KEYS) {
          ;(routingPatch as Record<string, unknown>)[key] = snap[key]
        }
        routingPatch.routingSource = undefined
        routingPatch.assignmentPreviousRouting = undefined
      }
      const applyTargetRouting = (): void => {
        // Re-apply the snapshot first so a character ⇄ team reassignment
        // starts from the pre-assignment routing, and snapshot ONCE.
        if (row.routingSource === "assignment") {
          const snap = row.assignmentPreviousRouting ?? {}
          for (const key of ROUTING_SNAPSHOT_KEYS) {
            ;(routingPatch as Record<string, unknown>)[key] = snap[key]
          }
          routingPatch.assignmentPreviousRouting = row.assignmentPreviousRouting ?? {}
        } else {
          routingPatch.assignmentPreviousRouting = snapshotRouting(row)
        }
        routingPatch.routingSource = "assignment"
        // A human assignment forced manual mode; handing the conversation to
        // an AI target hands the mode back too.
        restoreMode()
      }

      if (assignee?.kind === "character" && assignee.id) {
        applyTargetRouting()
        routingPatch.characterId = assignee.id
        routingPatch.characterDisabled = undefined
        routing = { kind: "character", characterId: assignee.id }
        if (routingPatch.mode !== undefined || row.assignmentPreviousMode !== undefined) {
          routing.mode = routingPatch.mode ?? null
        }
      } else if (assignee?.kind === "team" && assignee.id) {
        applyTargetRouting()
        routingPatch.squadId = assignee.id
        routingPatch.squadDisabled = undefined
        routing = { kind: "team", teamId: assignee.id }
        if (routingPatch.mode !== undefined || row.assignmentPreviousMode !== undefined) {
          routing.mode = routingPatch.mode ?? null
        }
      } else if (assignee?.kind === "human") {
        // Snapshot ONCE, all three together: a reassignment must not overwrite
        // the pre-assignment values with the ones the previous assignment set.
        if (row.assignmentPreviousMode === undefined) {
          routingPatch.assignmentPreviousMode = row.mode ?? null
          routingPatch.assignmentPreviousAutonomy = row.autonomy ?? null
          routingPatch.assignmentPreviousEngagement = row.engagement ?? null
        }
        routingPatch.mode = "manual"
        // The axis-native statement of the same fact. `human` is what makes
        // the coupling visible: the chip can say "assignment", where before
        // the conversation just silently showed Manual with no explanation.
        routingPatch.engagement = "human"
        routingPatch.autonomy = "observe"
        routing = { kind: "manual-mode", mode: "manual" }
      } else if (!assignee) {
        restoreRouting()
        restoreMode()
        if (Object.keys(routingPatch).length > 0) {
          routing = {
            kind: "restored",
            characterId: routingPatch.characterId,
            teamId: routingPatch.squadId,
            ...(row.assignmentPreviousMode !== undefined
              ? { mode: row.assignmentPreviousMode }
              : {}),
          }
        }
      }

      const changedKeys = Object.keys(routingPatch)
        .filter((key) => {
          const before = (row as unknown as Record<string, unknown>)[key]
          const after = (routingPatch as Record<string, unknown>)[key]
          return before !== after
        })
        .sort()

      await db.conversationOverrides.update(row.id, { ...patch, ...routingPatch })

      if (changedKeys.length > 0 && adapterId) {
        await db.connectorAudit.add({
          id: crypto.randomUUID(),
          adapterId,
          projectId: row.projectId,
          conversationKey,
          kind: "override.config_changed",
          at: now,
          fields: {
            scope: "conversation",
            section: "responder",
            changedKeys,
            source: "assignment",
            via: opts.via,
            ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
            assigneeKind: assignee?.kind ?? null,
          },
        })
      }

      const kind: AssignmentEventKind = !assignee ? "unassigned" : had ? "reassigned" : "assigned"
      await appendAssignmentEvent({
        conversationKey,
        kind,
        fields: {
          from: had ?? null,
          to: assignee ?? null,
          via: opts.via,
          ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
          ...(routing ? { routing } : {}),
        },
      })
    }
  )
  invalidate(conversationKey)
}

/** Add a label to a conversation (idempotent); emits `label.added`. */
export async function addLabel(
  conversationKey: string,
  labelId: string,
  sessionId?: string
): Promise<void> {
  const db = getDb()
  const preExisting = await readForResolution(conversationKey)
  if (!preExisting && !sessionId) {
    throw new Error(
      `conversationOverrides: no row for ${conversationKey} and no sessionId to create one`
    )
  }
  const fallbackProjectId =
    !preExisting && sessionId ? await resolveSessionProjectId(sessionId) : undefined
  const added = await db.transaction(
    "rw",
    [db.conversationOverrides, db.conversationAssignmentEvents],
    async () => {
      const existing = await db.conversationOverrides
        .where("conversationKey")
        .equals(conversationKey)
        .first()
      const current = existing?.labelIds ?? []
      if (current.includes(labelId)) return false
      const now = Date.now()
      if (!existing) {
        await db.conversationOverrides.add({
          id: newId(),
          conversationKey,
          sessionId: sessionId as string,
          projectId: fallbackProjectId,
          labelIds: [labelId],
          createdAt: now,
          updatedAt: now,
        })
      } else {
        await db.conversationOverrides.update(existing.id, {
          labelIds: [...current, labelId],
          updatedAt: now,
        })
      }
      await appendAssignmentEvent({ conversationKey, kind: "label.added", fields: { labelId } })
      return true
    }
  )
  if (added) invalidate(conversationKey)
}

/** Remove a label from a conversation (idempotent); emits `label.removed`. */
export async function removeLabel(
  conversationKey: string,
  labelId: string,
  sessionId?: string
): Promise<void> {
  const db = getDb()
  const preExisting = await readForResolution(conversationKey)
  if (!preExisting && !sessionId) {
    throw new Error(
      `conversationOverrides: no row for ${conversationKey} and no sessionId to create one`
    )
  }
  const fallbackProjectId =
    !preExisting && sessionId ? await resolveSessionProjectId(sessionId) : undefined
  const removed = await db.transaction(
    "rw",
    [db.conversationOverrides, db.conversationAssignmentEvents],
    async () => {
      const existing = await db.conversationOverrides
        .where("conversationKey")
        .equals(conversationKey)
        .first()
      const current = existing?.labelIds ?? []
      if (!current.includes(labelId)) {
        if (!existing && sessionId) {
          const now = Date.now()
          await db.conversationOverrides.add({
            id: newId(),
            conversationKey,
            sessionId,
            projectId: fallbackProjectId,
            createdAt: now,
            updatedAt: now,
          })
        }
        return false
      }
      await db.conversationOverrides.update(existing!.id, {
        labelIds: current.filter((l) => l !== labelId),
        updatedAt: Date.now(),
      })
      await appendAssignmentEvent({ conversationKey, kind: "label.removed", fields: { labelId } })
      return true
    }
  )
  if (removed) invalidate(conversationKey)
}

/** Beyond this the ones in between are dropped; the first and the latest decide everything. */
const MAX_SLA_FOLLOW_UPS = 100

/**
 * Time a message that needs an answer (no trail entry — SLA is derived, not an
 * action). The deadline is that of the earliest unanswered message: while one
 * waits, a further message joins it and neither moves the deadline nor restarts
 * its escalation.
 */
export async function setSlaDue(
  conversationKey: string,
  due: { firstResponseDueAt?: number; nextResponseDueAt?: number; slaInboundMessageId?: string },
  sessionId?: string
): Promise<void> {
  const db = getDb()
  await ensureRow(conversationKey, sessionId)
  await db.transaction("rw", db.conversationOverrides, async () => {
    const row = await readForResolution(conversationKey)
    if (!row) return
    const patch: Partial<ConversationOverrideRow> = { updatedAt: Date.now() }
    if (due.firstResponseDueAt !== undefined) patch.firstResponseDueAt = due.firstResponseDueAt
    if (due.nextResponseDueAt !== undefined) {
      const next = { messageId: due.slaInboundMessageId, dueAt: due.nextResponseDueAt }
      const waiting = unansweredMessages(row)
      if (waiting.length === 0) Object.assign(patch, waitFields([next]), NOT_ESCALATED)
      else if (!waiting.some((message) => message.messageId === next.messageId)) {
        if (waiting.length > MAX_SLA_FOLLOW_UPS) waiting.pop()
        Object.assign(patch, waitFields([...waiting, next]))
      }
    }
    await db.conversationOverrides.update(row.id, patch)
  })
  invalidate(conversationKey)
}

/**
 * Record what the escalation sweep did for `wait`: a step it fired, or another
 * try of actions that had failed. Writes nothing and returns false when the
 * wait is no longer the open one, so a chain overtaken by a reply cannot use up
 * a step of the next breach.
 */
export async function recordEscalation(
  conversationKey: string,
  wait: SlaWait,
  outcome: { step?: number; actions: EscalationActionResult[] },
  now: number = Date.now()
): Promise<boolean> {
  const db = getDb()
  const recorded = await db.transaction("rw", db.conversationOverrides, async () => {
    const row = await readForResolution(conversationKey)
    if (!isSlaWaitOpen(row, wait)) return false
    const isSame = (a: EscalationActionResult, b: EscalationActionResult) =>
      a.step === b.step && a.index === b.index
    await db.conversationOverrides.update(row.id, {
      ...(outcome.step !== undefined ? { escalatedStep: outcome.step, escalatedAt: now } : {}),
      escalationActions: [
        ...(row.escalationActions ?? []).filter(
          (earlier) => !outcome.actions.some((action) => isSame(action, earlier))
        ),
        ...outcome.actions,
      ].sort((a, b) => a.step - b.step || a.index - b.index),
      updatedAt: now,
    })
    return true
  })
  if (recorded) invalidate(conversationKey)
  return recorded
}

/**
 * Settle the message an outbound reply answers, and the ones before it, stamping
 * `firstRespondedAt` once. A later message keeps waiting, on its own deadline
 * and with its own escalation. No-op when that message is not waiting.
 */
export async function markResponded(
  conversationKey: string,
  now: number = Date.now(),
  inboundMessageId?: string,
  /** When the answer went out, for one only known about later. */
  respondedAt: number = now
): Promise<void> {
  const db = getDb()
  const cleared = await db.transaction("rw", db.conversationOverrides, async () => {
    const row = await readForResolution(conversationKey)
    const waiting = unansweredMessages(row)
    const answered = waiting.findIndex((message) => message.messageId === inboundMessageId)
    if (!row || answered < 0) return false
    const patch: Partial<ConversationOverrideRow> = {
      ...waitFields(waiting.slice(answered + 1)),
      ...NOT_ESCALATED,
      updatedAt: now,
    }
    if (row.firstRespondedAt === undefined) patch.firstRespondedAt = respondedAt
    await db.conversationOverrides.update(row.id, patch)
    return true
  })
  if (cleared) invalidate(conversationKey)
}
