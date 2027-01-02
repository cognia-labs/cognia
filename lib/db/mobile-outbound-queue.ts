/**
 * CRUD + queue-mechanic helpers for the `mobileOutboundQueue` Dexie table
 * (Wave 2.1, schema v25). Keeps the queue logic out of the runner so tests
 * can exercise individual transitions without spinning up the orchestrator.
 */

import Dexie, { type Transaction } from "dexie"
import { stampSessionLastMessage } from "./messages"
import { nanoid } from "nanoid"
import { getActiveAccountId, subscribeAccountScopeChanged } from "@/lib/accounts/active-account-id"
import {
  HOST_STATE_ENQUEUE_AFTER_TURN_OPERATION,
  HOST_STATE_MESSAGE_BRANCH_OPERATION,
  HOST_STATE_TURN_FENCE_OPERATION,
  hostStateIntentTargetsSessionIndex,
  isHostStateAction,
  sessionIndexChannel,
  sessionStateChannel,
  type AllowedHostStateIntent,
  type HostStateActionOutcome,
  type HostStateAction,
  type HostStateChannelState,
} from "@cognia/agent-config-types/host-state"

import type {
  MobileOutboundCommand,
  MobileOutboundJobRow,
  MobileOutboundStatus,
} from "./mobile-outbound-types"
import { decideNextAttempt } from "@/lib/queue/retry-policy"
import { removeMessageProjections, searchProjectionStores } from "./chat-search-text"
import { getDb, type CogniaDB } from "./schema"
import type { CollabFieldClash } from "@/lib/collab/client"
import { encryptedAccountDatabaseName } from "@/lib/runtime/account-database-name"
import {
  getActiveRuntimeTargetContext,
  getRuntimeTargetScopeKey,
  LOCAL_HOST_TARGET_ID,
  subscribeRuntimeTargetContext,
  UNNAMED_PHONE_TARGET_ID,
  type RuntimeTargetScope,
} from "@/lib/runtime/runtime-target-context"
import {
  encryptedRuntimeTargetDatabaseName,
  LEGACY_MIXED_TARGET_ID,
} from "@/lib/runtime/target-registry"
import type { RuntimeSnapshot } from "@/lib/runtime/operation-availability"
import {
  aiSdkMinimalAvailableIn,
  HostStateActionNotOfferedError,
  hostStateActionOffered,
} from "@/lib/sync/host-state-offered-actions"

export interface EnqueueInput {
  command: MobileOutboundCommand
  payload: Record<string, unknown>
  label?: string
  /** Override the auto-generated id (mainly for tests). */
  id?: string
  /** Override the auto-generated idempotency key (mainly for tests). */
  idempotencyKey?: string
  nowMs?: number
  accountId?: string
  targetId?: string
  protocol?: MobileOutboundJobRow["protocol"]
  channel?: string
  hostGeneration?: number
  clientId?: string
  clientSeq?: number
  actionId?: string
  baseRevision?: number
}

export type CollabOutboundCommand = Extract<MobileOutboundCommand, `collab_${string}`>

export interface EnqueueCollabMutationInput {
  command: CollabOutboundCommand
  orgId: string
  entityType: "issue" | "plan" | "run"
  entityId: string
  payload: Record<string, unknown>
  label?: string
  operationId?: string
  nowMs?: number
  accountId?: string
  targetId?: string
}

export const MAX_PENDING_HOST_STATE_ACTIONS = 1000
export const HOST_STATE_CLIENT_ID_STORAGE_KEY = "cognia-host-state-client-id"

export interface EnqueueHostStateIntentInput {
  /**
   * The conversation the intent names. Required for every session intent and
   * forbidden for the folder intents, which address the session index (see
   * `hostStateIntentTargetsSessionIndex`); a mismatch throws rather than
   * queueing an action the Host would refuse.
   */
  sessionId?: string
  action: AllowedHostStateIntent
  /** Required only for revision-checked intents; defaults to the confirmed channel revision. */
  baseRevision?: number
  nowMs?: number
  actionId?: string
  clientId?: string
}

/**
 * The HostState target an intent is addressed to right now, or null when the
 * active target did not negotiate HostState. Shared by the check and the
 * enqueue below so they can never disagree (ADR-0253 §9).
 */
async function hostStateIntentTarget() {
  const local = getActiveRuntimeTargetContext()
  if (!local) return null
  const key = getRuntimeTargetScopeKey()
  const db = getDb()
  const assertActive = () => {
    if (key !== getRuntimeTargetScopeKey() || db.name !== getDb().name) {
      throw new Error("Host-state database scope changed")
    }
  }
  const negotiated = await hostStateSubmitNegotiated()
  assertActive()
  if (!negotiated) return null
  // Host-state is addressed in the HOST's namespace. `local` is what this
  // client calls the pairing; the Host writes its channels under the scope it
  // declared in the manifest, and refuses a submit under any other target.
  const scope = await negotiatedHostStateScope()
  assertActive()
  if (!scope) return null
  return { local, db, assertActive, scope }
}

/**
 * Whether a session intent for `sessionId` would be queued right now: the
 * active target negotiated HostState and the session's channel has a
 * confirmed Host snapshot. The same checks `enqueueHostStateIntentIfAvailable`
 * makes before it writes, without writing — for a caller that must decide
 * BEFORE building a send whether the send will be handed to the Host (a
 * Router + Fusion seal is never made for a host-state send, ADR-0188). A
 * full outbox still throws at enqueue time; that is an error, not a fallback.
 */
export async function hostStateSessionIntentAvailable(sessionId: string): Promise<boolean> {
  if (!sessionId) return false
  const target = await hostStateIntentTarget()
  if (!target) return false
  const confirmed = await target.db.hostStateChannels.get(
    sessionStateChannel(target.scope.targetId, sessionId)
  )
  target.assertActive()
  return Boolean(confirmed?.hostId) && (confirmed?.hostGeneration ?? 0) >= 1
}

/** The Host's HostState channel did not become ready while the intent waited. */
export class HostStateChannelUnavailableError extends Error {
  readonly code = "host_state_channel_unavailable"
  constructor() {
    super("host_state_channel_unavailable")
    this.name = "HostStateChannelUnavailableError"
  }
}

/** How long a member's send waits for its Host's channel (ADR-0253 §9). */
export const HOST_STATE_CHANNEL_WAIT_MS = 30_000
const HOST_STATE_CHANNEL_POLL_MS = 250

/**
 * {@link enqueueHostStateIntentIfAvailable} for a caller with no other path
 * (a member on a person partition, ADR-0253 §9): while the channel is not
 * negotiated or its snapshot is not confirmed yet, wait for it instead of
 * returning null. Throws {@link HostStateChannelUnavailableError} once the
 * wait ends, so the caller can give the text back; never writes anything
 * before the intent is durable in the outbox.
 */
export async function enqueueHostStateIntentWhenAvailable(
  input: EnqueueHostStateIntentInput,
  options: { timeoutMs?: number; pollMs?: number } = {}
): Promise<MobileOutboundJobRow> {
  const deadline = Date.now() + (options.timeoutMs ?? HOST_STATE_CHANNEL_WAIT_MS)
  const pollMs = options.pollMs ?? HOST_STATE_CHANNEL_POLL_MS
  for (;;) {
    const row = await enqueueHostStateIntentIfAvailable(input)
    if (row) return row
    if (Date.now() >= deadline) throw new HostStateChannelUnavailableError()
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

/**
 * Persist a client intent against the latest confirmed Host snapshot.
 *
 * Returns null when the active target did not negotiate HostState or its
 * snapshot has not arrived yet: a desktop or single-user pairing then keeps
 * its direct path, and a member waits through
 * {@link enqueueHostStateIntentWhenAvailable}. A device-bound approval also uses its original authenticated
 * RPC: a HostState worker has a different caller identity. Once eligible,
 * queue capacity, client sequence allocation and
 * row insertion happen in one transaction so two tabs cannot allocate the
 * same sequence or show optimism before durable storage succeeds.
 *
 * Throws {@link HostStateActionNotOfferedError} for an intent the Host's
 * `supportedActions` leaves out: it would only be refused after the fact, and
 * falling back to the legacy path would do it locally behind the Host's back.
 */
export async function enqueueHostStateIntentIfAvailable(
  input: EnqueueHostStateIntentInput
): Promise<MobileOutboundJobRow | null> {
  const target = await hostStateIntentTarget()
  if (!target) return null
  const { local, db, assertActive, scope } = target
  if (input.action.kind === "approval.respond" && input.sessionId) {
    const { peekRemoteApprovalContext } = await import("@/lib/ai/agent/execution/sidecar-client")
    assertActive()
    // The Host bound this pending ask to its original authenticated caller.
    // Enqueueing it lets Brain's service caller answer with that caller's
    // context, which the Host correctly refuses as a different identity.
    if (peekRemoteApprovalContext(input.sessionId, input.action.requestId)) return null
  }
  if (input.action.kind === "session.runtime" && input.action.engineMode === "minimal") {
    const { getRuntimeSnapshot } = await import("@/lib/runtime/runtime-snapshot-store")
    assertActive()
    if (!aiSdkMinimalAvailableIn(getRuntimeSnapshot())) {
      throw new HostStateActionNotOfferedError(input.action.kind)
    }
  }
  const turnFence = isLiveControlIntent(input.action) && (await hostStateTurnFenceNegotiated())
  assertActive()
  if (!hostStateActionOffered(input.action.kind, scope.targetId)) {
    throw new HostStateActionNotOfferedError(input.action.kind)
  }
  const targetsIndex = hostStateIntentTargetsSessionIndex(input.action.kind)
  if (targetsIndex && input.sessionId !== undefined) {
    throw new Error("host_state_index_intent_names_session")
  }
  if (!targetsIndex && !input.sessionId) throw new Error("host_state_session_id_required")
  const channel = targetsIndex
    ? sessionIndexChannel(scope.targetId)
    : sessionStateChannel(scope.targetId, input.sessionId!)
  const preferredClientId = input.clientId ?? loadOrCreateHostStateClientId()
  const now = input.nowMs ?? Date.now()
  const actionId = input.actionId ?? randomHostStateId()

  // A conversation the Host has never heard of has no confirmed channel to
  // stamp against. Its creation is still addressed to the session's own
  // channel, but stamped from the session index, which names the same Host and
  // generation; every other intent waits for its own channel's snapshot.
  const confirmationChannel =
    input.action.kind === "session.create" ? sessionIndexChannel(scope.targetId) : channel

  return db.transaction("rw", db.hostStateChannels, db.mobileOutboundQueue, async () => {
    assertActive()
    const confirmed = await db.hostStateChannels.get(confirmationChannel)
    assertActive()
    if (!confirmed?.hostId || confirmed.hostGeneration < 1) return null

    const rows = await db.mobileOutboundQueue
      .where("command")
      .equals("host_state_submit")
      .filter(
        (row) =>
          row.protocol === "host-state" &&
          row.accountId === local.accountId &&
          row.targetId === local.targetId
      )
      .toArray()
    assertActive()
    const active = rows.filter((row) => IN_FLIGHT_STATUSES.includes(row.status))
    if (active.length >= MAX_PENDING_HOST_STATE_ACTIONS) {
      throw new Error("host_state_outbox_full")
    }

    const existingClientId = rows.find((row) => row.clientId)?.clientId
    const clientId = existingClientId ?? preferredClientId
    const clientSeq = highestClientSeq(rows.filter((row) => row.clientId === clientId)) + 1
    const action: HostStateAction = {
      channel,
      accountId: scope.accountId,
      runtimeTargetId: scope.targetId,
      hostId: confirmed.hostId,
      hostGeneration: confirmed.hostGeneration,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      clientId,
      clientSeq,
      actionId,
      ...(requiresHostStateBaseRevision(input.action)
        ? { baseRevision: input.baseRevision ?? confirmed.revision }
        : {}),
      createdAt: now,
      action: turnFence ? fenceToActiveTurn(input.action, confirmed.state) : input.action,
    }
    if (!isHostStateAction(action)) throw new Error("host_state_invalid_action")
    const row = hostStateQueueRow(action, {
      accountId: local.accountId,
      targetId: local.targetId,
    })
    assertActive()
    await db.mobileOutboundQueue.add(row)
    assertActive()
    // A new draft makes the drafts still waiting before it moot (see
    // `supersededHostStateDraftIds`), so the queue holds one per conversation
    // instead of one per debounced save while the Host is away.
    const superseded = supersededHostStateDraftIds([...rows, row])
    if (superseded.length > 0) await db.mobileOutboundQueue.bulkDelete(superseded)
    assertActive()
    return row
  })
}

export type HostStateIntentSettlement =
  | { outcome: "applied" }
  | { outcome: "rejected"; code: string }
  /** Still queued or in flight when the wait ended (Host away, slow link). */
  | { outcome: "pending" }

function intentSettlement(row: MobileOutboundJobRow | undefined): HostStateIntentSettlement {
  switch (row?.status) {
    case "sent":
      return { outcome: "applied" }
    case "rejected":
    case "conflicted":
      return { outcome: "rejected", code: row.rejectionCode ?? row.status }
    case "deadlettered":
      return { outcome: "rejected", code: row.rejectionCode ?? "host_state_deadlettered" }
    default:
      return { outcome: "pending" }
  }
}

/** Conversations with an intent of this kind the Host has not answered yet. */
export async function sessionsAwaitingHostIntent(
  kind: HostStateAction["action"]["kind"]
): Promise<ReadonlySet<string>> {
  const rows = await getDb()
    .mobileOutboundQueue.where("status")
    .anyOf(IN_FLIGHT_STATUSES as MobileOutboundStatus[])
    .toArray()
  return new Set(
    rows.flatMap((row) => {
      if (row.protocol !== "host-state") return []
      const [action] = (row.payload as { actions: HostStateAction[] }).actions
      return action.action.kind === kind && action.sessionId ? [action.sessionId] : []
    })
  )
}

/** Follow a slow acknowledgement without polling while the device is offline. */
export function watchHostStateIntentSettlement(
  rowId: string,
  finish: (result: HostStateIntentSettlement) => void
): () => void {
  const db = getDb()
  function stop() {
    subscription.unsubscribe()
    unsubscribeAccount()
  }
  function settle(result: HostStateIntentSettlement) {
    stop()
    finish(result)
  }
  const unsubscribeAccount = subscribeAccountScopeChanged(() => settle({ outcome: "pending" }))
  const subscription = Dexie.liveQuery(() => db.mobileOutboundQueue.get(rowId)).subscribe({
    next(row) {
      const result = intentSettlement(row)
      if (!row || result.outcome !== "pending") settle(result)
    },
    error: () => settle({ outcome: "pending" }),
  })
  return stop
}

const HOST_STATE_SETTLEMENT_POLL_MS = 100

/**
 * Wait for the Host's answer to one queued HostState row.
 *
 * The runner drains on its own (a new row wakes it); this only watches the
 * row's terminal status. `pending` is an honest answer, not a failure: the row
 * stays queued and is delivered in order once the Host is reachable.
 */
export async function awaitHostStateIntentSettlement(
  rowId: string,
  options: { timeoutMs: number; pollMs?: number }
): Promise<HostStateIntentSettlement> {
  const deadline = Date.now() + options.timeoutMs
  const pollMs = options.pollMs ?? HOST_STATE_SETTLEMENT_POLL_MS
  for (;;) {
    const row = await getDb().mobileOutboundQueue.get(rowId)
    const result = intentSettlement(row)
    if (result.outcome !== "pending" || Date.now() >= deadline) return result
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

export async function enqueue(input: EnqueueInput): Promise<MobileOutboundJobRow> {
  const row = buildQueueRow(input)
  await getDb().mobileOutboundQueue.put(row)
  return row
}

/**
 * Enqueue a standalone command that must reach the Host in order with the
 * other commands on its `channel`.
 *
 * Stamped with the next `clientSeq` of the channel's outstanding rows, inside
 * the transaction that inserts it. {@link claimNext} dispatches only a
 * channel's lowest outstanding sequence, so a later command waits behind an
 * earlier one that is backing off instead of overtaking it, and an earlier
 * command retried late can no longer land after, and undo, the later one.
 */
export async function enqueueOnChannel(
  input: EnqueueInput & { channel: string }
): Promise<MobileOutboundJobRow> {
  const db = getDb()
  return db.transaction("rw", db.mobileOutboundQueue, async () => {
    const row = buildQueueRow(input)
    row.clientSeq = await nextClientSeqForChannel(db, row)
    await db.mobileOutboundQueue.put(row)
    return row
  })
}

export interface OutboundQueueScope extends Readonly<RuntimeTargetScope> {
  readonly db: CogniaDB
  assertActive(): void
}

/** The database a route works in. With no Host selected that is the account's own. */
function routeDatabaseName({ accountId, targetId }: RuntimeTargetScope): string {
  return targetId === UNNAMED_PHONE_TARGET_ID || targetId === LOCAL_HOST_TARGET_ID
    ? encryptedAccountDatabaseName(accountId)
    : encryptedRuntimeTargetDatabaseName(accountId, targetId)
}

/** Capture the database and routing lifetime before a caller's first await. */
export function captureOutboundQueueScope(): OutboundQueueScope {
  const db = getDb()
  const scope = getActiveRuntimeTargetContext()
  if (!scope) {
    throw new Error("Outbound queue requires an active account and runtime target.")
  }
  const key = getRuntimeTargetScopeKey()
  const targetDatabase = routeDatabaseName(scope)
  const assertActive = () => {
    if (
      key !== getRuntimeTargetScopeKey() ||
      db !== getDb() ||
      db.name !== targetDatabase ||
      scope.accountId !== getActiveAccountId()
    ) {
      throw new Error("outbound_queue_scope_changed")
    }
  }
  assertActive()
  return { ...scope, db, assertActive }
}

/** Join the caller's transaction, refusing a route change before it can commit. */
export async function enqueueInScope(
  scope: OutboundQueueScope,
  input: Omit<EnqueueInput, "accountId" | "targetId">
): Promise<MobileOutboundJobRow> {
  return writeInScope(scope, input, async (row) => {
    if (row.channel && row.clientSeq === undefined) {
      row.clientSeq = await nextClientSeqForChannel(scope.db, row)
    }
    await scope.db.mobileOutboundQueue.put(row)
    return row
  })
}

/**
 * Enqueue `input` under its caller-chosen `id` unless a row with that id is
 * already queued in this scope, in which case that row is returned untouched.
 *
 * For writes replayed from a durable receipt kept in another store (a restored
 * camera result): the receipt is acknowledged only after this commits, so a
 * process killed in between hands the same receipt over again. Keying the row
 * on the receipt makes that second delivery a no-op instead of a duplicate
 * command with a fresh idempotency key.
 */
export async function enqueueOnceInScope(
  scope: OutboundQueueScope,
  input: Omit<EnqueueInput, "accountId" | "targetId"> & { id: string }
): Promise<EnqueueUnlessQueuedResult> {
  let alreadyQueued = false
  const row = await writeInScope(scope, input, async (candidate) => {
    const existing = await scope.db.mobileOutboundQueue.get(candidate.id)
    if (existing) {
      alreadyQueued = true
      return existing
    }
    await scope.db.mobileOutboundQueue.put(candidate)
    return candidate
  })
  return { row, alreadyQueued }
}

async function writeInScope(
  scope: OutboundQueueScope,
  input: Omit<EnqueueInput, "accountId" | "targetId">,
  write: (row: MobileOutboundJobRow) => Promise<MobileOutboundJobRow>
): Promise<MobileOutboundJobRow> {
  scope.assertActive()
  const row = buildQueueRow(
    { ...input, accountId: scope.accountId, targetId: scope.targetId },
    scope
  )
  try {
    return await scope.db.transaction("rw", scope.db.mobileOutboundQueue, async (transaction) => {
      scope.assertActive()
      // A nested enqueue returns before its parent commits. Fence that entire
      // lifetime, including the gap after the final asynchronous scope check.
      let root: Transaction = transaction
      while (root.parent) root = root.parent
      const unsubscribe = subscribeRuntimeTargetContext(() => {
        try {
          scope.assertActive()
          // A notification that kept this scope is not a route change.
          return
        } catch {
          // Scope changed: abort below.
        }
        try {
          root.abort()
        } catch (error) {
          // IndexedDB may have committed before its completion event arrives.
          if (!(error instanceof Error) || error.name !== "InvalidStateError") throw error
        }
      })
      root.on("complete", unsubscribe)
      root.on("abort", unsubscribe)
      root.on("error", unsubscribe)
      const written = await write(row)
      scope.assertActive()
      return written
    })
  } catch (error) {
    scope.assertActive()
    throw error
  }
}

function buildQueueRow(
  input: EnqueueInput,
  activeScope = getActiveRuntimeTargetContext()
): MobileOutboundJobRow {
  const now = input.nowMs ?? Date.now()
  const localAccountId = input.accountId ?? activeScope?.accountId
  const targetId = input.targetId ?? activeScope?.targetId
  if (!localAccountId || !targetId) {
    throw new Error("Outbound queue requires an active account and runtime target.")
  }
  return {
    id: input.id ?? nanoid(),
    accountId: localAccountId,
    targetId,
    command: input.command,
    payload: input.payload,
    status: "pending",
    attempts: 0,
    createdAt: now,
    nextAttemptAt: now,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
    label: input.label,
    protocol: input.protocol,
    channel: input.channel,
    hostGeneration: input.hostGeneration,
    clientId: input.clientId,
    clientSeq: input.clientSeq,
    actionId: input.actionId,
    baseRevision: input.baseRevision,
  }
}

export interface EnqueueUnlessQueuedResult {
  /** The row now standing for this action: the new one, or the one already waiting. */
  row: MobileOutboundJobRow
  /** True when an identical action was still on its way and nothing was added. */
  alreadyQueued: boolean
}

/**
 * Enqueue a standalone action unless an identical one is already in flight.
 *
 * Prevents duplicate execution for one-shot commands (such as repeatedly
 * tapping a manual workflow run while the Host is offline) by deduplicating
 * instead of creating multiple rows with separate idempotency keys.
 *
 * Two actions match when they share account, runtime target, command, and
 * payload (compared key-order-insensitively), have no conversation channel,
 * and the existing row is still `pending` or `sending`. Once the earlier row
 * completes, is refused, or is abandoned, a new tap queues normally. The
 * lookup and insert share one transaction so rapid taps cannot race.
 */
export async function enqueueUnlessQueued(input: EnqueueInput): Promise<EnqueueUnlessQueuedResult> {
  if (input.channel) {
    throw new Error("enqueueUnlessQueued is for standalone actions, not conversation sends.")
  }
  const candidate = buildQueueRow(input)
  const fingerprint = payloadFingerprint(candidate.payload)
  const db = getDb()
  return db.transaction("rw", db.mobileOutboundQueue, async () => {
    const existing = await db.mobileOutboundQueue
      .where("status")
      .anyOf(IN_FLIGHT_STATUSES as MobileOutboundStatus[])
      .filter(
        (row) =>
          row.accountId === candidate.accountId &&
          row.targetId === candidate.targetId &&
          row.command === candidate.command &&
          !row.channel &&
          payloadFingerprint(row.payload) === fingerprint
      )
      .sortBy("createdAt")
    const waiting = existing[0]
    if (waiting) return { row: waiting, alreadyQueued: true }
    await db.mobileOutboundQueue.put(candidate)
    return { row: candidate, alreadyQueued: false }
  })
}

/** A payload's identity, independent of the order its keys were written in. */
function payloadFingerprint(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])])
    )
  }
  return value
}

/**
 * Enqueue one collaboration mutation with a stable operation id and per-entity FIFO sequence.
 * The operation id is minted exactly once here and copied into the request body and queue
 * idempotency key; retries never regenerate either value.
 */
export async function enqueueCollabMutation(
  input: EnqueueCollabMutationInput
): Promise<MobileOutboundJobRow> {
  const localAccountId = input.accountId ?? getActiveAccountId()
  const targetId = input.targetId ?? "collab-plane"
  if (!localAccountId) {
    throw new Error("Collaboration queue requires an active account.")
  }
  const now = input.nowMs ?? Date.now()
  const operationId = input.operationId ?? randomHostStateId()
  const channel = `collab:${input.orgId}:${input.entityType}:${input.entityId}`
  const db = getDb()
  return db.transaction("rw", db.mobileOutboundQueue, async () => {
    const rows = await db.mobileOutboundQueue
      .where("status")
      .anyOf(IN_FLIGHT_STATUSES as MobileOutboundStatus[])
      .filter(
        (row) =>
          row.protocol === "collab-v1" &&
          row.accountId === localAccountId &&
          row.targetId === targetId &&
          row.channel === channel
      )
      .toArray()
    const clientSeq = highestClientSeq(rows) + 1
    const row: MobileOutboundJobRow = {
      id: operationId,
      accountId: localAccountId,
      targetId,
      command: input.command,
      payload: { ...input.payload, orgId: input.orgId, operationId },
      status: "pending",
      attempts: 0,
      createdAt: now,
      nextAttemptAt: now,
      idempotencyKey: operationId,
      label: input.label,
      protocol: "collab-v1",
      channel,
      clientSeq,
      actionId: operationId,
    }
    await db.mobileOutboundQueue.add(row)
    return row
  })
}

/** Persist a HostState intent before any optimistic UI is rendered. */
export async function enqueueHostStateAction(
  action: HostStateAction
): Promise<MobileOutboundJobRow> {
  if (!isHostStateAction(action)) throw new Error("host_state_invalid_action")
  const queue = getDb().mobileOutboundQueue
  const pending = await queue
    .where("status")
    .anyOf(IN_FLIGHT_STATUSES as MobileOutboundStatus[])
    .filter(
      (row) =>
        row.protocol === "host-state" &&
        row.accountId === action.accountId &&
        row.targetId === action.runtimeTargetId
    )
    .count()
  if (pending >= MAX_PENDING_HOST_STATE_ACTIONS) {
    throw new Error("host_state_outbox_full")
  }
  return enqueue({ ...hostStateQueueInput(action) })
}

function hostStateQueueInput(action: HostStateAction): EnqueueInput {
  return {
    id: action.actionId,
    idempotencyKey: action.actionId,
    accountId: action.accountId,
    targetId: action.runtimeTargetId,
    command: "host_state_submit",
    // The scope the Host revalidates the batch against
    // (`host-state-service.ts:assertRequestScope`), and a required part of the
    // wire body. Sending only `actions` meant every submission from a paired
    // client was refused as a contract violation, which is how a chat turn's
    // user message disappeared with no error: the queue records a delivery
    // failure rather than surfacing one.
    payload: {
      accountId: action.accountId,
      runtimeTargetId: action.runtimeTargetId,
      actions: [action],
    },
    protocol: "host-state",
    channel: action.channel,
    hostGeneration: action.hostGeneration,
    clientId: action.clientId,
    clientSeq: action.clientSeq,
    actionId: action.actionId,
    baseRevision: action.baseRevision,
    nowMs: action.createdAt,
  }
}

/**
 * `delivery` is the LOCAL scope that owns this row — the pair the outbound
 * runner filters on. It is deliberately not `action.accountId` /
 * `action.runtimeTargetId`: those are the Host's namespace for the state being
 * written, and a row filed under them is invisible to the runner that has to
 * send it.
 */
function hostStateQueueRow(
  action: HostStateAction,
  delivery: { accountId: string; targetId: string }
): MobileOutboundJobRow {
  const input = hostStateQueueInput(action)
  return {
    id: action.actionId,
    accountId: delivery.accountId,
    targetId: delivery.targetId,
    command: "host_state_submit",
    payload: input.payload,
    status: "pending",
    attempts: 0,
    createdAt: action.createdAt,
    nextAttemptAt: action.createdAt,
    idempotencyKey: action.actionId,
    protocol: "host-state",
    channel: action.channel,
    hostGeneration: action.hostGeneration,
    clientId: action.clientId,
    clientSeq: action.clientSeq,
    actionId: action.actionId,
    baseRevision: action.baseRevision,
  }
}

/**
 * The host-state scope the active Host declared, or null when it declared
 * none. Read from the runtime snapshot — the same place `hostStateSubmitNegotiated`
 * reads the negotiated operation list, so the two can never disagree about
 * which Host they are describing.
 */
async function negotiatedHostStateScope(): Promise<{
  accountId: string
  targetId: string
} | null> {
  const { getRuntimeSnapshot } = await import("@/lib/runtime/runtime-snapshot-store")
  const declared = getRuntimeSnapshot().host?.hostStateScope
  if (!declared) return null
  return { accountId: declared.accountId, targetId: declared.runtimeTargetId }
}

function hostStateSubmitNegotiatedIn(snapshot: RuntimeSnapshot): boolean {
  if (snapshot.target && snapshot.target.kind !== "companion") return false
  return (
    snapshot.host?.compatible === true && snapshot.host.operations.includes("host_state_submit")
  )
}

async function hostStateSubmitNegotiated(): Promise<boolean> {
  const { getRuntimeSnapshot } = await import("@/lib/runtime/runtime-snapshot-store")
  return hostStateSubmitNegotiatedIn(getRuntimeSnapshot())
}

/**
 * Whether the active Host takes `message.enqueue.branch`: a regenerate or an
 * edit sent as a branch (`HostStateMessageBranch`). An older Host's closed
 * guard refuses the field, so a client offers either only when this holds.
 * Pure over `snapshot`, for a React subscriber to the runtime snapshot.
 */
export function hostStateMessageBranchNegotiatedIn(snapshot: RuntimeSnapshot): boolean {
  return (
    hostStateSubmitNegotiatedIn(snapshot) &&
    snapshot.host?.operations.includes(HOST_STATE_MESSAGE_BRANCH_OPERATION) === true
  )
}

/**
 * Whether the active Host holds a `message.enqueue` sent while a turn runs
 * until that turn ends. An older Host hands it to its runtime at once,
 * which cuts the running turn short, so a client keeps a message queued for
 * the next turn itself until the conversation is idle unless this holds.
 * Pure over `snapshot`, for a React subscriber to the runtime snapshot.
 */
export function hostStateEnqueueAfterTurnNegotiatedIn(snapshot: RuntimeSnapshot): boolean {
  return (
    hostStateSubmitNegotiatedIn(snapshot) &&
    snapshot.host?.operations.includes(HOST_STATE_ENQUEUE_AFTER_TURN_OPERATION) === true
  )
}

async function hostStateTurnFenceNegotiated(): Promise<boolean> {
  const { getRuntimeSnapshot } = await import("@/lib/runtime/runtime-snapshot-store")
  return getRuntimeSnapshot().host?.operations.includes(HOST_STATE_TURN_FENCE_OPERATION) === true
}

function isLiveControlIntent(
  intent: AllowedHostStateIntent
): intent is Extract<
  AllowedHostStateIntent,
  { kind: "turn.steer" | "turn.followup" | "turn.abort" }
> {
  return (
    intent.kind === "turn.steer" || intent.kind === "turn.followup" || intent.kind === "turn.abort"
  )
}

/**
 * Stamp a live control with the turn this client's replica shows running now
 * (see `HostStateTurnFence`). Stamped here, at enqueue — the moment the person
 * pressed it — so an outbox that delivers it later cannot aim it at whatever
 * turn runs then. No running turn on the replica means nothing to aim at, and
 * the control keeps its old session-wide meaning.
 */
function fenceToActiveTurn(
  intent: AllowedHostStateIntent,
  state: HostStateChannelState
): AllowedHostStateIntent {
  if (!isLiveControlIntent(intent) || intent.expectedTurnId !== undefined) return intent
  const turnId = state.kind === "session" ? state.activeTurn?.turnId : undefined
  return turnId ? { ...intent, expectedTurnId: turnId } : intent
}

/**
 * True when this device is a paired client whose Host owns the session rows:
 * there is an active runtime target and the Host negotiated HostState submit.
 * The same two checks {@link enqueueHostStateIntentIfAvailable} makes before
 * it routes a session write, without the per-session snapshot check, for a
 * caller deciding about the device rather than one conversation: a session
 * policy (auto-archive) the Host runs for its own rows, and the setting that
 * drives it. Synchronous and pure over `snapshot`, so a React subscriber to
 * the runtime snapshot and the scheduler get the same answer.
 */
export function hostOwnsSessionState(
  snapshot: RuntimeSnapshot,
  local: RuntimeTargetScope | null = getActiveRuntimeTargetContext()
): boolean {
  return local !== null && hostStateSubmitNegotiatedIn(snapshot)
}

function requiresHostStateBaseRevision(action: AllowedHostStateIntent): boolean {
  return [
    "session.rename",
    "session.archive",
    "draft.replace",
    "transcript.edit",
    "transcript.truncate",
  ].includes(action.kind)
}

function loadOrCreateHostStateClientId(): string {
  const generated = randomHostStateId()
  if (typeof localStorage === "undefined") return generated
  try {
    const existing = localStorage.getItem(HOST_STATE_CLIENT_ID_STORAGE_KEY)
    if (existing) return existing
    localStorage.setItem(HOST_STATE_CLIENT_ID_STORAGE_KEY, generated)
  } catch {
    return generated
  }
  return generated
}

function randomHostStateId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : nanoid()
}

/**
 * Statuses that still owe the Host a dispatch. A row in one of these holds its
 * place in its channel's order; anything else has reached an end the user can
 * see and act on, and must not freeze the session behind it.
 *
 * `"failed"` is deliberately absent even though {@link MobileOutboundStatus}
 * still names it: `recordFailure` is the only writer of a post-dispatch status
 * and it stores `decideNextAttempt`'s verdict, which is `"pending"` (retry
 * scheduled) or `"deadlettered"` (out of retries) and never `"failed"`. Listing
 * it here described a lane the queue does not have.
 */
const IN_FLIGHT_STATUSES: readonly MobileOutboundStatus[] = ["pending", "sending"]

export function pluginToggleChannel(pluginId: string): string {
  return `plugin-enabled:${pluginId}`
}

function toggleChannel(row: MobileOutboundJobRow): string | undefined {
  return row.command === "plugin_set_enabled" && typeof row.payload.id === "string"
    ? pluginToggleChannel(row.payload.id)
    : undefined
}

function needsToggleSequence(row: MobileOutboundJobRow): boolean {
  return row.command === "plugin_set_enabled" && (!row.channel || row.clientSeq === undefined)
}

/** An older app may already have delivered a later switch before this retry. */
async function orderLegacyPluginToggles(
  db: CogniaDB,
  scope: RuntimeTargetScope,
  rows: MobileOutboundJobRow[],
  superseded: Set<string>
): Promise<void> {
  const groups = new Map<string, MobileOutboundJobRow[]>()
  for (const row of rows) {
    if (!needsToggleSequence(row)) continue
    const channel = toggleChannel(row)
    if (channel) groups.set(channel, [])
  }
  if (!groups.size) return

  const delivered = new Map<string, number>()
  await db.mobileOutboundQueue
    .where("command")
    .equals("plugin_set_enabled")
    .each((row) => {
      if (
        row.status !== "sent" ||
        row.accountId !== scope.accountId ||
        row.targetId !== scope.targetId
      )
        return
      const channel = toggleChannel(row)
      if (channel && groups.has(channel)) {
        delivered.set(channel, Math.max(delivered.get(channel) ?? -Infinity, row.createdAt))
      }
    })

  for (const row of rows) {
    const channel = toggleChannel(row)
    if (!channel) continue
    const group = groups.get(channel)
    if (!group) continue
    if (
      row.status === "pending" &&
      needsToggleSequence(row) &&
      row.createdAt < (delivered.get(channel) ?? -Infinity)
    ) {
      superseded.add(row.id)
    } else {
      group.push(row)
    }
  }

  const upgraded: MobileOutboundJobRow[] = []
  for (const [channel, group] of groups) {
    // Old rows predate sequenced writes. Use the queue's time/id order within that prefix.
    group.sort((a, b) => {
      const legacyA = needsToggleSequence(a)
      const legacyB = needsToggleSequence(b)
      if (legacyA !== legacyB) return legacyA ? -1 : 1
      if (!legacyA) return a.clientSeq! - b.clientSeq!
      return a.createdAt - b.createdAt || a.id.localeCompare(b.id)
    })
    const inFlight = group.some((row) => row.status === "sending")
    let seq = 0
    for (const row of group) {
      seq = Math.max(seq + 1, row.clientSeq ?? 0)
      if (row.channel === channel && row.clientSeq === seq) continue
      row.channel = channel
      row.clientSeq = seq
      // A live old runner can still deliver a later row. Wait for its receipt before persisting.
      if (!inFlight) upgraded.push(row)
    }
  }
  if (upgraded.length) await db.mobileOutboundQueue.bulkPut(upgraded)
}

/**
 * Atomic claim — returns the next ready row and flips status to "sending"
 * so concurrent runners don't dispatch the same job twice. Returns null
 * when nothing is ready.
 *
 * **Ordered per channel.** Within one session's channel only the lowest
 * outstanding `clientSeq` is claimable: a row that is backing off, already
 * in flight, or failed keeps its successors waiting. Without that, a message
 * whose first attempt hit a flaky link was overtaken by the follow-up typed
 * after it — the Host applied them in the wrong order while the client's own
 * optimistic projection (which *does* sort by `clientSeq`) showed the right
 * one, so the two silently disagreed until a resync.
 *
 * Channels are independent of each other, so one stalled session never blocks
 * another, and rows with no channel (the legacy RPC jobs) are unordered as
 * they always were.
 *
 * **Stop jumps the line.** A `turn.abort` is claimable ahead of its channel
 * head, and ahead of every other ready row, as long as nothing on its channel
 * is on the wire. Stop names the turn it was pressed against
 * (`expectedTurnId`), so delivering it before the sends queued ahead of it
 * cannot stop one of them instead; holding it behind a stalled send left the
 * turn the user wanted stopped running until the link recovered. The sends it
 * jumped were either returned to the composer by Stop
 * ({@link withdrawUnsentHostStateMessages}) or already offered, and go next.
 */
export async function claimNext(
  nowMs: number = Date.now(),
  scope: RuntimeTargetScope,
  excludedIds: ReadonlySet<string> = new Set()
): Promise<MobileOutboundJobRow | null> {
  const db = getDb()
  return db.transaction("rw", db.mobileOutboundQueue, async () => {
    // Through the `status` index, not a table walk: the channel-head rule only
    // needs the in-flight rows, and a `.filter()` over the whole table
    // deserializes every `sent` row still waiting on the 24h vacuum on every
    // poll of a draining queue.
    const loaded = await db.mobileOutboundQueue
      .where("status")
      .anyOf(IN_FLIGHT_STATUSES as MobileOutboundStatus[])
      .filter((row) => row.accountId === scope.accountId && row.targetId === scope.targetId)
      .toArray()
    // Drafts a later draft of the same conversation made moot never go out.
    // Done here as well as at enqueue so a backlog queued by a build that did
    // not collapse them still drains as one draft per conversation.
    const superseded = new Set(supersededHostStateDraftIds(loaded))
    await orderLegacyPluginToggles(db, scope, loaded, superseded)
    if (superseded.size > 0) await db.mobileOutboundQueue.bulkDelete([...superseded])
    const outstanding = loaded.filter((row) => !superseded.has(row.id))

    // Lowest outstanding sequence per channel — the only row of that channel
    // anyone may dispatch right now.
    const channelHead = new Map<string, number>()
    for (const row of outstanding) {
      if (!row.channel || typeof row.clientSeq !== "number") continue
      const current = channelHead.get(row.channel)
      if (current === undefined || row.clientSeq < current) {
        channelHead.set(row.channel, row.clientSeq)
      }
    }

    const channelsOnTheWire = new Set(
      outstanding.flatMap((row) => (row.status === "sending" && row.channel ? [row.channel] : []))
    )
    const isStop = (row: MobileOutboundJobRow) =>
      queuedHostStateAction(row)?.action.kind === "turn.abort"

    const ready = outstanding
      .filter(
        (row) => row.status === "pending" && row.nextAttemptAt <= nowMs && !excludedIds.has(row.id)
      )
      .filter(
        (row) =>
          !row.channel ||
          typeof row.clientSeq !== "number" ||
          // The head waits for a Stop that jumped it to come back first.
          (!channelsOnTheWire.has(row.channel) &&
            (channelHead.get(row.channel) === row.clientSeq || isStop(row)))
      )
      // Stops first; then oldest first, then by id so two rows created in the
      // same millisecond still claim in a stable order rather than whichever
      // Dexie enumerated.
      .sort(
        (left, right) =>
          Number(isStop(right)) - Number(isStop(left)) ||
          left.createdAt - right.createdAt ||
          left.id.localeCompare(right.id)
      )

    const next = ready[0]
    if (!next) return null
    const claimed: MobileOutboundJobRow = { ...next, status: "sending", claimedAt: nowMs }
    await db.mobileOutboundQueue.put(claimed)
    return claimed
  })
}

/** The single HostState action a queued row carries, or null for any other row. */
function queuedHostStateAction(row: MobileOutboundJobRow): HostStateAction | null {
  if (row.protocol !== "host-state") return null
  const actions = (row.payload as { actions?: unknown }).actions
  const action = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined
  return isHostStateAction(action) ? action : null
}

/**
 * Queued `draft.replace` rows that a later draft of the same conversation, from
 * the same client, has made moot.
 *
 * `draft.replace` carries the whole draft, so of two drafts no Host has seen
 * only the later one says anything. Sending both did harm, not just extra
 * work: every queued draft is stamped with the channel revision confirmed when
 * it was typed, so the Host applied the first, moved the revision, and refused
 * each one after it as a revision conflict. A composer typed into while the
 * queue was stalled came back as one conflict per debounced save, each one a
 * row the user had to clear by hand.
 *
 * Only `pending` rows that were never offered are candidates. A row a Host may
 * already hold (`offeredHostGeneration`) still owes its receipt, and a
 * `sending` row is on the wire.
 */
export function supersededHostStateDraftIds(rows: readonly MobileOutboundJobRow[]): string[] {
  const latest = new Map<string, MobileOutboundJobRow>()
  const candidates: MobileOutboundJobRow[] = []
  for (const row of rows) {
    if (
      row.status !== "pending" ||
      row.offeredHostGeneration !== undefined ||
      !row.channel ||
      typeof row.clientSeq !== "number" ||
      queuedHostStateAction(row)?.action.kind !== "draft.replace"
    ) {
      continue
    }
    candidates.push(row)
    const key = `${row.channel}\u0000${row.clientId ?? ""}`
    const current = latest.get(key)
    if (!current || row.clientSeq > (current.clientSeq as number)) latest.set(key, row)
  }
  const keep = new Set([...latest.values()].map((row) => row.id))
  return candidates.filter((row) => !keep.has(row.id)).map((row) => row.id)
}

/** What {@link offerHostStateRow} handed back for dispatch. */
export interface HostStateOffer {
  /** The row as it must be sent, re-based when that was safe. */
  row: MobileOutboundJobRow
  /**
   * True when no earlier offer of this row is outstanding, so a Host refusing
   * this one as stale proves it was never applied anywhere.
   */
  firstOffer: boolean
}

/**
 * Record that a HostState row is about to be handed to the Host, re-basing it
 * onto the Host's current generation first when that is safe.
 *
 * A Host bumps its generation every time it restarts, and refuses an action
 * stamped with an older one (`stale_host_generation`). A row queued before the
 * restart therefore could never be delivered: it was refused as soon as it was
 * finally sent, and a manual retry re-sent the same stale stamp. The Host's
 * ledger deduplicates per `(hostGeneration, actionId)`, so re-stamping is only
 * safe for a row no Host has been offered yet: that is the row's own
 * `offeredHostGeneration`, written here, in the same transaction, before any
 * byte leaves the device. A row already offered keeps the generation it was
 * offered under, so a Host that did apply it answers `duplicate` instead of
 * applying it again.
 *
 * Re-based only onto the same Host (`hostId`) and only forward, to the
 * generation of this client's confirmed mirror of the row's channel — the
 * stamp the Host itself last published. A different `hostId` is a different
 * Host, and its refusal stands.
 *
 * Returns null when the row is gone (withdrawn, superseded or settled).
 */
export async function offerHostStateRow(id: string): Promise<HostStateOffer | null> {
  const db = getDb()
  return db.transaction("rw", db.mobileOutboundQueue, db.hostStateChannels, async () => {
    const row = await db.mobileOutboundQueue.get(id)
    if (!row) return null
    const action = queuedHostStateAction(row)
    if (!action) return { row, firstOffer: false }
    const firstOffer = row.offeredHostGeneration === undefined
    let offered = action
    if (firstOffer) {
      const confirmed = await db.hostStateChannels.get(action.channel)
      if (
        confirmed &&
        confirmed.hostId === action.hostId &&
        confirmed.hostGeneration > action.hostGeneration
      ) {
        offered = { ...action, hostGeneration: confirmed.hostGeneration }
      }
    }
    const next: MobileOutboundJobRow = {
      ...row,
      payload: offered === action ? row.payload : { ...row.payload, actions: [offered] },
      hostGeneration: offered.hostGeneration,
      offeredHostGeneration: offered.hostGeneration,
    }
    await db.mobileOutboundQueue.put(next)
    return { row: next, firstOffer }
  })
}

function isDraftRelayCommand(command: string): boolean {
  return command === "connector_approve_draft" || command === "connector_reject_draft"
}

export type ManualRelayState = "pending" | "accepted" | "failed" | "discarded" | "uncertain"

/** Reuse the same eligibility rule for rollback and the Inbox's legacy preview read. */
export function latestPreviewMessage(db: CogniaDB, sessionId: string) {
  return db.messages
    .where("[sessionId+createdAt]")
    .between([sessionId, -Infinity], [sessionId, Infinity])
    .reverse()
    .filter(({ metadata }) => {
      if (!metadata?.relayIdempotencyKey) return true
      const state = metadata.relayState
      return state !== "failed" && state !== "discarded" && state !== "uncertain"
    })
    .first()
}

/** Only mutate the optimistic row for this exact send. A Host sync may have already replaced it. */
async function settleManualRelay(
  db: CogniaDB,
  row: MobileOutboundJobRow,
  relayState: ManualRelayState,
  outboundJobId?: string
): Promise<void> {
  if (row.command !== "connector_enqueue_outbound") return
  const { clientMessageId, sessionId } = row.payload
  if (typeof clientMessageId !== "string") return
  const message = await db.messages.get(clientMessageId)
  if (
    !message ||
    message.sessionId !== sessionId ||
    message.metadata?.relayIdempotencyKey !== row.idempotencyKey ||
    message.metadata.outboundJobId
  )
    return
  await db.messages.update(clientMessageId, {
    metadata: { ...message.metadata, relayState, ...(outboundJobId ? { outboundJobId } : {}) },
  })

  if (relayState === "accepted") return
  if (relayState === "pending") {
    await stampSessionLastMessage(message.sessionId, message)
    return
  }
  const session = await db.sessions.get(message.sessionId)
  if (session?.lastMessageAt !== message.createdAt) return
  // Invalidate this stamp before replacing it with an older eligible message.
  await db.sessions.update(message.sessionId, {
    lastMessageAt: undefined,
    lastMessagePreview: undefined,
  })
  const previous = await latestPreviewMessage(db, message.sessionId)
  if (previous) await stampSessionLastMessage(message.sessionId, previous)
}

async function settleDraftRelayDecision(
  db: CogniaDB,
  row: MobileOutboundJobRow,
  outcome: "accepted" | "restore_pending" | "uncertain"
): Promise<void> {
  if (!isDraftRelayCommand(row.command)) return
  const draftId = row.payload.draftId
  if (typeof draftId !== "string" || !draftId) return
  const draft = await db.connectorDrafts.get(draftId)
  if (!draft || draft.relayDecision?.queueId !== row.id) return
  if (outcome === "accepted") {
    await db.connectorDrafts.update(draftId, {
      relayDecision: { ...draft.relayDecision, state: "accepted" },
      updatedAt: Date.now(),
    })
    return
  }
  if (outcome === "uncertain") {
    if (draft.relayDecision.state !== "accepted") {
      await db.connectorDrafts.update(draftId, {
        relayDecision: { ...draft.relayDecision, state: "uncertain" },
      })
    }
    return
  }
  if (draft.relayDecision.state === "accepted") return
  await db.connectorDrafts.update(draftId, {
    status: "pending",
    updatedAt: draft.relayDecision.previousUpdatedAt,
    relayDecision: undefined,
  })
}

export async function markSent(
  id: string,
  delivered: { createdEntityId?: string; outboundJobId?: string } = {}
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.mobileOutboundQueue, db.connectorDrafts, db.messages, async () => {
    const row = await db.mobileOutboundQueue.get(id)
    await db.mobileOutboundQueue.update(id, {
      status: "sent",
      ...(delivered.createdEntityId ? { createdEntityId: delivered.createdEntityId } : {}),
    })
    if (row) {
      await settleDraftRelayDecision(db, row, "accepted")
      await settleManualRelay(db, row, "accepted", delivered.outboundJobId)
    }
  })
}

/** One queued row, for a surface following what it queued. */
export async function getOutboundJob(id: string): Promise<MobileOutboundJobRow | undefined> {
  return getDb().mobileOutboundQueue.get(id)
}

/** Return an undispatched claim to the durable queue without consuming a retry. */
export async function releaseClaim(id: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.mobileOutboundQueue, async () => {
    const row = await db.mobileOutboundQueue.get(id)
    if (row?.status === "sending") {
      await db.mobileOutboundQueue.update(id, { status: "pending", claimedAt: undefined })
    }
  })
}

/**
 * How long a `sending` claim must have gone unrenewed before it is treated as
 * abandoned.
 *
 * A live dispatcher renews its claim every {@link CLAIM_RENEW_INTERVAL_MS} for
 * as long as it holds it (`renewClaim`), however long the command itself is
 * allowed to run, so a claim this stale belongs to a process that died — or to
 * a build that never renewed — and nothing is going to finish it. Four missed
 * renewals, so a slow event loop on a backgrounded phone is not mistaken for a
 * dead one.
 */
export const CLAIM_ABANDONED_AFTER_MS = 2 * 60 * 1000

/** How often a live dispatcher re-stamps `claimedAt` on the row it holds. */
export const CLAIM_RENEW_INTERVAL_MS = 30 * 1000

/**
 * Whether a `sending` row's claim has been abandoned: no stamp at all (claimed
 * by a build that predates it), or not renewed for {@link CLAIM_ABANDONED_AFTER_MS}.
 * Always false for a row that is not `sending`.
 */
export function isAbandonedClaim(
  row: Pick<MobileOutboundJobRow, "status" | "claimedAt">,
  nowMs: number = Date.now(),
  abandonedAfterMs: number = CLAIM_ABANDONED_AFTER_MS
): boolean {
  if (row.status !== "sending") return false
  return row.claimedAt === undefined || nowMs - row.claimedAt >= abandonedAfterMs
}

/**
 * Re-stamp a claim the caller is still working on, so no sweep mistakes it for
 * an abandoned one. A no-op once the row has left `sending` (completed,
 * withdrawn or reclaimed): renewing must never resurrect a claim.
 */
export async function renewClaim(id: string, nowMs: number = Date.now()): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.mobileOutboundQueue, async () => {
    const row = await db.mobileOutboundQueue.get(id)
    if (row?.status === "sending") {
      await db.mobileOutboundQueue.update(id, { claimedAt: nowMs })
    }
  })
}

/**
 * Return abandoned `sending` claims to `pending`. The runner invokes this at
 * the start of every drain (not just startup) because a claim abandoned
 * shortly before a restart may still be younger than the timeout on the first
 * drain, and leaving it in `sending` blocks its channel indefinitely: a
 * `sending` row counts as `IN_FLIGHT`, wins its channel head, and stalls
 * every subsequent message, draft, or abort for that session.
 *
 * Because a second runner for the same scope can exist while another is
 * actively dispatching, `claimedAt` guards against reclaiming live work:
 * claims younger than {@link CLAIM_ABANDONED_AFTER_MS} are left alone, while
 * rows without a `claimedAt` stamp are treated as abandoned.
 *
 * No retry is consumed and the idempotency key is preserved so a dispatch
 * that already reached the Host before termination is deduplicated.
 */
export async function releaseStaleClaims(
  scope: RuntimeTargetScope,
  nowMs: number = Date.now(),
  abandonedAfterMs: number = CLAIM_ABANDONED_AFTER_MS
): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.mobileOutboundQueue, async () => {
    const stale = await db.mobileOutboundQueue
      .where("status")
      .equals("sending")
      .filter(
        (row) =>
          row.accountId === scope.accountId &&
          row.targetId === scope.targetId &&
          isAbandonedClaim(row, nowMs, abandonedAfterMs)
      )
      .toArray()
    for (const row of stale) {
      await db.mobileOutboundQueue.update(row.id, { status: "pending", claimedAt: undefined })
    }
    return stale.length
  })
}

/**
 * The earliest moment something in this scope becomes actionable without any
 * write to announce it, or null when nothing is waiting on the clock.
 *
 * Two things only time can move: a `pending` row backing off until its
 * `nextAttemptAt`, and a `sending` claim that will count as abandoned once it
 * goes unrenewed for {@link CLAIM_ABANDONED_AFTER_MS}. Nothing woke the runner
 * for either — it drained on writes, network changes and runtime snapshots —
 * so a retry scheduled for later, or a claim a killed process left behind,
 * waited for an unrelated event that might never come.
 */
export async function nextQueueWakeAt(
  scope: RuntimeTargetScope,
  nowMs: number = Date.now()
): Promise<number | null> {
  const rows = await getDb()
    .mobileOutboundQueue.where("status")
    .anyOf(IN_FLIGHT_STATUSES as MobileOutboundStatus[])
    .filter((row) => row.accountId === scope.accountId && row.targetId === scope.targetId)
    .toArray()
  let earliest: number | null = null
  for (const row of rows) {
    const at =
      row.status === "pending"
        ? row.nextAttemptAt > nowMs
          ? row.nextAttemptAt
          : null
        : (row.claimedAt ?? nowMs) + CLAIM_ABANDONED_AFTER_MS
    if (at !== null && (earliest === null || at < earliest)) earliest = at
  }
  return earliest
}

export async function markHostStateResult(
  id: string,
  result: {
    outcome: HostStateActionOutcome
    rejection?: { code: string; currentRevision?: number }
  }
): Promise<void> {
  const status: MobileOutboundStatus =
    result.outcome === "conflicted"
      ? "conflicted"
      : result.outcome === "rejected"
        ? "rejected"
        : "sent"
  await getDb().mobileOutboundQueue.update(id, {
    status,
    rejectionCode: result.rejection?.code,
    currentRevision: result.rejection?.currentRevision,
  })
}

export async function markCollabConflict(
  id: string,
  error: string,
  authoritative: unknown,
  fields?: Record<string, CollabFieldClash>
): Promise<void> {
  const currentRevision =
    typeof authoritative === "object" &&
    authoritative !== null &&
    typeof (authoritative as { revision?: unknown }).revision === "number"
      ? (authoritative as { revision: number }).revision
      : undefined
  await getDb().mobileOutboundQueue.update(id, {
    status: "conflicted",
    lastError: error,
    conflictAuthoritative: authoritative,
    conflictFields: fields,
    currentRevision,
    claimedAt: undefined,
  })
}

/** Collaboration writes the server refused as conflicting, waiting for a person's choice. */
export async function listCollabConflicts(): Promise<MobileOutboundJobRow[]> {
  return getDb()
    .mobileOutboundQueue.where("status")
    .equals("conflicted")
    .filter((row) => row.protocol === "collab-v1")
    .toArray()
}

export async function discardCollabConflict(id: string): Promise<void> {
  const row = await getDb().mobileOutboundQueue.get(id)
  if (row?.protocol !== "collab-v1" || row.status !== "conflicted") return
  await getDb().mobileOutboundQueue.delete(id)
}

export async function rebaseCollabConflict(id: string): Promise<MobileOutboundJobRow> {
  const row = await getDb().mobileOutboundQueue.get(id)
  if (row?.protocol !== "collab-v1" || row.status !== "conflicted") {
    throw new Error("Collaboration conflict no longer exists.")
  }
  // A create has no base revision to move forward and carries no entity id, so
  // it can only be discarded or retried as a new create. Say that, rather than
  // falling through to the payload-shape check and calling the row corrupt.
  if (row.command.endsWith("_create")) {
    throw new Error("A create cannot be rebased — discard it, or retry it as a new create.")
  }
  if (!Number.isSafeInteger(row.currentRevision) || (row.currentRevision ?? 0) < 1) {
    throw new Error("Collaboration conflict has no authoritative revision.")
  }
  const payload: Record<string, unknown> = { ...row.payload, baseRevision: row.currentRevision }
  delete payload.operationId
  const entityType = row.command.includes("_issue_")
    ? "issue"
    : row.command.includes("_plan_")
      ? "plan"
      : "run"
  const entityId =
    entityType === "issue"
      ? payload.issueId
      : entityType === "plan"
        ? payload.planId
        : payload.runId
  if (typeof payload.orgId !== "string" || typeof entityId !== "string") {
    throw new Error("Collaboration conflict payload is malformed.")
  }
  const replacement = await enqueueCollabMutation({
    accountId: row.accountId,
    targetId: row.targetId,
    command: row.command as CollabOutboundCommand,
    orgId: payload.orgId,
    entityType,
    entityId,
    payload,
    label: row.label,
  })
  await getDb().mobileOutboundQueue.delete(id)
  return replacement
}

export async function recordFailure(opts: {
  id: string
  error: unknown
  nowMs?: number
  random?: () => number
  /**
   * The Host proved this offer was never applied (it refused it before its
   * ledger), and no earlier offer is outstanding: forget the offer so the next
   * one may be re-based (see `offerHostStateRow`).
   */
  forgetOffer?: boolean
  /** Retry even when the error's own verdict says not to (see `decideNextAttempt`). */
  forceRetryable?: boolean
  /**
   * The Host answered and there is more for it to do. Its ledger replays that
   * answer for the same idempotency key, so the next attempt needs its own.
   */
  freshKey?: boolean
}): Promise<MobileOutboundStatus> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.mobileOutboundQueue, db.connectorDrafts, db.messages, db.sessions],
    async () => {
      const row = await db.mobileOutboundQueue.get(opts.id)
      if (!row) return "deadlettered"
      const decision = decideNextAttempt({
        attempts: row.attempts,
        error: opts.error,
        nowMs: opts.nowMs,
        random: opts.random,
        ...(opts.forceRetryable ? { forceRetryable: true } : {}),
      })
      const next: MobileOutboundJobRow = {
        ...row,
        status: decision.status,
        attempts: decision.attempts,
        nextAttemptAt: decision.nextAttemptAt,
        lastError: decision.lastError,
      }
      if (opts.forgetOffer) delete next.offeredHostGeneration
      if (opts.freshKey) next.idempotencyKey = crypto.randomUUID()
      await db.mobileOutboundQueue.put(next)
      if (decision.status === "deadlettered") {
        await settleManualRelay(db, row, "failed")
        await settleDraftRelayDecision(db, row, "restore_pending")
      }
      return decision.status
    }
  )
}

export async function listByStatus(
  status: MobileOutboundStatus,
  scope = getActiveRuntimeTargetContext()
): Promise<MobileOutboundJobRow[]> {
  const collection = getDb().mobileOutboundQueue.where("status").equals(status)
  if (!scope) return collection.sortBy("createdAt")
  return collection
    .filter(
      (row) =>
        row.accountId === scope.accountId &&
        (row.targetId === scope.targetId ||
          (status === "deadlettered" && row.targetId === LEGACY_MIXED_TARGET_ID))
    )
    .sortBy("createdAt")
}

export async function hasOutboundRows(): Promise<boolean> {
  return (await getDb().mobileOutboundQueue.count()) > 0
}

export async function listAll(): Promise<MobileOutboundJobRow[]> {
  return getDb().mobileOutboundQueue.orderBy("createdAt").toArray()
}

export async function deleteRow(id: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [db.mobileOutboundQueue, db.messages, db.sessions], async () => {
    const row = await db.mobileOutboundQueue.get(id)
    if (!row) return
    if (row.status === "deadlettered") await settleManualRelay(db, row, "discarded")
    await db.mobileOutboundQueue.delete(id)
  })
}

/**
 * What {@link withdrawQueuedAction} did.
 *
 *   - `withdrawn`: removed before any attempt to send it; it will not run.
 *   - `withdrawn-unconfirmed`: removed, but an earlier attempt may have reached
 *     the Host before it went quiet (a retry that was backing off, or a claim
 *     whose dispatcher died), so the Host could still run it.
 *   - `in-flight`: a live dispatch holds it right now; the Host may already
 *     have it, so it was left alone.
 *   - `not-withdrawable`: a conversation send, or a row already past sending.
 *   - `gone`: nothing by that id is queued any more.
 */
export type WithdrawOutcome =
  "withdrawn" | "withdrawn-unconfirmed" | "in-flight" | "not-withdrawable" | "gone"

/**
 * Take back an action the user no longer wants sent.
 *
 * A `pending` row is always withdrawable. So is a `sending` row whose claim was
 * abandoned ({@link isAbandonedClaim}): its dispatcher is gone, and refusing
 * left the user staring at "Sending" with no way out. Only a claim a live
 * dispatcher is still renewing is refused. The read and the delete share a
 * transaction, so a runner that claims the row in between wins and this
 * answers `in-flight`.
 *
 * Channel rows (a conversation's sends) are refused. Their optimistic copy is
 * already on screen in order, so dropping one would leave a message the Host
 * never gets, sitting between ones it does. Standalone actions — a workflow
 * trigger, an approval — have no such shadow.
 */
export async function withdrawQueuedAction(
  id: string,
  nowMs: number = Date.now()
): Promise<WithdrawOutcome> {
  const db = getDb()
  return db.transaction(
    "rw",
    db.mobileOutboundQueue,
    db.connectorDrafts,
    db.messages,
    db.sessions,
    async (): Promise<WithdrawOutcome> => {
      const row = await db.mobileOutboundQueue.get(id)
      if (!row) return "gone"
      if (row.channel) return "not-withdrawable"
      if (row.status === "sending") {
        if (!isAbandonedClaim(row, nowMs)) return "in-flight"
        await db.mobileOutboundQueue.delete(id)
        await settleManualRelay(db, row, "uncertain")
        await settleDraftRelayDecision(db, row, "uncertain")
        return "withdrawn-unconfirmed"
      }
      if (row.status !== "pending") return "not-withdrawable"
      await db.mobileOutboundQueue.delete(id)
      if (row.attempts > 0) {
        await settleManualRelay(db, row, "uncertain")
        await settleDraftRelayDecision(db, row, "uncertain")
        return "withdrawn-unconfirmed"
      }
      await settleManualRelay(db, row, "discarded")
      await settleDraftRelayDecision(db, row, "restore_pending")
      return "withdrawn"
    }
  )
}

/** A conversation send {@link withdrawUnsentHostStateMessages} took back. */
export interface WithdrawnHostStateMessage {
  actionId: string
  messageId: string
  text: string
  /**
   * The files it carried. Only their references were queued — the bytes are
   * on the Host, staged for this send — so the composer can name them but not
   * re-attach them.
   */
  attachmentNames: string[]
}

/**
 * Take back the conversation sends Stop overtakes: `message.enqueue` rows on
 * `sessionId`'s channel that no Host can have seen (never claimed, never
 * offered), oldest first, together with the optimistic bubbles the replica
 * drew for them.
 *
 * Stop is delivered ahead of them (see {@link claimNext}). Left queued, each
 * would then start a fresh turn the moment the stopped one ended — exactly
 * what pressing Stop said not to do. They are the user's own words, so the
 * caller hands them back to the composer instead of dropping them.
 *
 * A row a Host may hold (offered, or on the wire right now) is left alone: it
 * owes a receipt, and withdrawing it here cannot unsend it.
 *
 * Returns nothing when the active target did not negotiate HostState.
 */
export async function withdrawUnsentHostStateMessages(
  sessionId: string
): Promise<WithdrawnHostStateMessage[]> {
  if (!sessionId) return []
  const target = await hostStateIntentTarget()
  if (!target) return []
  const { local, scope } = target
  const channel = sessionStateChannel(scope.targetId, sessionId)
  const db = getDb()
  const tables = [db.mobileOutboundQueue, db.messages, ...searchProjectionStores(db)]
  return db.transaction("rw", tables, async () => {
    const rows = await db.mobileOutboundQueue
      .where("status")
      .equals("pending")
      .filter(
        (row) =>
          row.protocol === "host-state" &&
          row.accountId === local.accountId &&
          row.targetId === local.targetId &&
          row.channel === channel &&
          row.attempts === 0 &&
          row.offeredHostGeneration === undefined
      )
      .toArray()
    const unsent = rows
      .flatMap((row) => {
        const action = queuedHostStateAction(row)
        return action?.action.kind === "message.enqueue"
          ? [{ row, action, intent: action.action }]
          : []
      })
      .sort((left, right) => (left.row.clientSeq ?? 0) - (right.row.clientSeq ?? 0))
    if (unsent.length === 0) return []
    await db.mobileOutboundQueue.bulkDelete(unsent.map(({ row }) => row.id))
    for (const { action, intent } of unsent) {
      const bubble = await db.messages.get(intent.messageId)
      const metadata = bubble?.metadata?.hostState as
        { actionId?: unknown; optimistic?: unknown } | undefined
      if (metadata?.actionId === action.actionId && metadata.optimistic === true) {
        await db.messages.delete(intent.messageId)
        await removeMessageProjections(db, [intent.messageId])
      }
    }
    // A regenerate is withdrawn like any send, but it is no words of the
    // user's to hand back: its question is already in the transcript, under
    // the id the caller would otherwise drop from view.
    return unsent
      .filter(({ intent }) => intent.branch?.kind !== "regenerate")
      .map(({ action, intent }) => ({
        actionId: action.actionId,
        messageId: intent.messageId,
        text: intent.text,
        attachmentNames: intent.attachments.map((attachment) => attachment.name),
      }))
  })
}

/**
 * Vacuum sent rows older than `keepMs`. Default: prune sent rows older than
 * 24 h. Deadletters stay for audit until manually cleared.
 */
export async function vacuumSent(keepMs: number = 24 * 60 * 60 * 1000): Promise<number> {
  const cutoff = Date.now() - keepMs
  const db = getDb()
  return db.transaction("rw", db.mobileOutboundQueue, async () => {
    const stale = await db.mobileOutboundQueue
      .where("status")
      .equals("sent")
      .filter((r) => r.createdAt < cutoff)
      .toArray()
    // The runner vacuums before claiming. Keep the last receipt until an older
    // unsequenced retry can be reconciled with it in orderLegacyPluginToggles.
    const receiptKey = (row: MobileOutboundJobRow) =>
      JSON.stringify([row.accountId, row.targetId, row.payload.id])
    const latest = new Map<string, MobileOutboundJobRow>()
    for (const row of stale) {
      if (!toggleChannel(row)) continue
      const key = receiptKey(row)
      if (row.createdAt > (latest.get(key)?.createdAt ?? -Infinity)) latest.set(key, row)
    }
    const retained = new Set<string>()
    if (latest.size) {
      await db.mobileOutboundQueue
        .where("status")
        .anyOf(IN_FLIGHT_STATUSES as MobileOutboundStatus[])
        .filter(needsToggleSequence)
        .each((row) => {
          const receipt = latest.get(receiptKey(row))
          if (receipt && row.createdAt < receipt.createdAt) retained.add(receipt.id)
        })
    }
    const expired = stale.filter((row) => !retained.has(row.id)).map((row) => row.id)
    if (expired.length) await db.mobileOutboundQueue.bulkDelete(expired)
    return expired.length
  })
}

/**
 * Reset a terminal row back to pending so the user can retry manually.
 *
 * The retry keeps its `actionId`, so a dispatch that actually reached the Host
 * before the client gave up is recognised by the Host's ledger as a duplicate
 * instead of applied twice. A HostState row gets a fresh transport
 * idempotency key, though: the retry may be re-based onto the Host's current
 * generation (below), which changes the request body, and the Host's RPC layer
 * refuses a changed body under a key it has already answered — the retry
 * failed as an idempotency conflict for as long as the old receipt lived. The
 * domain identity (`actionId`) is what deduplicates the intent; the transport
 * key only deduplicates one wire attempt. Other rows keep their key: their
 * Host arms deduplicate on it.
 *
 * Its `clientSeq`, though, is re-stamped to the tail of its channel. It has to
 * be: the row stopped blocking the channel the moment it went terminal, so
 * everything behind it has already been sent, and re-entering at the old
 * sequence would put it permanently at the head of a queue whose work is done —
 * blocking every future action on that session behind a row the Host will never
 * be asked for again.
 */
export async function retryDeadletter(id: string, nowMs: number = Date.now()): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [db.mobileOutboundQueue, db.messages, db.sessions], async () => {
    const row = await db.mobileOutboundQueue.get(id)
    if (!row) return
    if (row.targetId === LEGACY_MIXED_TARGET_ID) {
      throw new Error(
        "A legacy outbound action without an original runtime target cannot be retried."
      )
    }
    if (needsToggleSequence(row)) row.channel = toggleChannel(row)
    const clientSeq = row.channel
      ? await nextClientSeqForChannel(db, row, row.clientSeq)
      : row.clientSeq
    const next: MobileOutboundJobRow = {
      ...row,
      status: "pending",
      attempts: 0,
      nextAttemptAt: nowMs,
      lastError: undefined,
      rejectionCode: undefined,
      currentRevision: undefined,
      ...(clientSeq === undefined ? {} : { clientSeq }),
      ...(row.protocol === "host-state" ? { idempotencyKey: crypto.randomUUID() } : {}),
    }
    // A retry is the user re-sending on purpose. Forgetting the earlier offer
    // lets it be re-based onto the Host's current generation; without that a
    // row refused as `stale_host_generation` was re-sent with the same stale
    // stamp and refused again, forever.
    delete next.offeredHostGeneration
    await db.mobileOutboundQueue.put(next)
    await settleManualRelay(db, row, "pending")
  })
}

/**
 * One past the highest sequence still outstanding on the channel.
 *
 * Read through the `status` index, not a table walk. Only OUTSTANDING rows
 * matter: ordering exists so nothing overtakes a row the Host has not seen yet,
 * and a `sent` row has no successors waiting on it. Scanning them anyway meant
 * deserializing every row in the table — a day's worth of `sent` rows awaiting
 * the 24h vacuum included — while holding the retry's write transaction. It is
 * also the same basis `enqueueHostStateIntentIfAvailable` stamps a fresh
 * sequence from, so a retry and a new send now agree on where the tail is.
 */
async function nextClientSeqForChannel(
  db: CogniaDB,
  row: MobileOutboundJobRow,
  floor = 0
): Promise<number> {
  const outstanding = await db.mobileOutboundQueue
    .where("status")
    .anyOf(IN_FLIGHT_STATUSES as MobileOutboundStatus[])
    .filter(
      (candidate) =>
        candidate.accountId === row.accountId &&
        candidate.targetId === row.targetId &&
        candidate.channel === row.channel &&
        candidate.clientId === row.clientId
    )
    .toArray()
  // The row being retried is terminal, so it is not in `outstanding`; seeding
  // with its own sequence keeps the result strictly increasing even when the
  // channel has drained completely.
  return highestClientSeq(outstanding, floor) + 1
}

/** The highest `clientSeq` among `rows`, or `floor` when none is higher. */
function highestClientSeq(rows: readonly MobileOutboundJobRow[], floor = 0): number {
  return rows.reduce(
    (highest, row) =>
      typeof row.clientSeq === "number" ? Math.max(highest, row.clientSeq) : highest,
    floor
  )
}
