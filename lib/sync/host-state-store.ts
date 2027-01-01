/**
 * Persistent IndexedDB store for host-state synchronization metadata, leases,
 * channel projections, and action logs.
 *
 * Manages lease acquisition and heartbeats, session index compaction,
 * tombstones, runtime turn memory, and atomic action/projection commits.
 */
import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import { chosenEnvironment } from "@/lib/db/project-environments"
import { EnvironmentUnavailableError } from "@/lib/project-environment/environment-choice"
import {
  contextWithEnvironment,
  createSessionExecutionContext,
} from "@/lib/task-workspace/session-execution-context"
import { primaryRootOf } from "@/lib/workspace/roots"
import Dexie from "dexie"
import { loggers } from "@cognia/logging"
import { archiveSessionScratchWorkspace } from "@/lib/task-workspace/managed-workspace"
import { deviceLocalDraftFields, rejoinDraftAttachments } from "./chat-draft-projection"
import { messageMediaRefRows } from "@/lib/db/message-media-refs"
import { resolveCanonicalRefs, withLocalFileRefs } from "@/lib/db/message-media-versions"
import {
  canonicalTurnToHandoffMessage,
  resolveHandoffTargetContinuation,
  type ResolvedHandoffTargetContinuation,
} from "@/lib/chat/import-handoff-session"
import {
  canonicalHostStateJson,
  createEmptyHostStateSession,
  hostStateIntentTargetsSessionIndex,
  hostStateDigest,
  isHostStateAction,
  isHostStateMutation,
  reduceHostStateMutation,
  sessionIndexChannel,
  sessionStateChannel,
  type HostStateActionOutcome,
  type HostStateAction,
  type HostStateAppliedAction,
  type HostStateChannelState,
  type HostStateMutation,
  type HostStateSessionSeed,
  type HostStateSessionSummary,
  type HostStateSnapshot,
} from "@cognia/agent-config-types/host-state"

import { getDb } from "@/lib/db/schema"
import { hostStateActionHasPendingWork } from "@/lib/db/host-state-actions"
import { findRuntimeById } from "@/lib/ai/agent/external/config/install-catalog"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import {
  isCanonicalSession,
  type CanonicalSession,
} from "@cognia/agent-config-types/canonical-session"
import { isPlaceholderTitle } from "@/lib/ai/generation/run-title-task"
import { instantSessionTitle } from "@/lib/chat/placeholder-title"
import { markSessionDirty } from "@/lib/chat/search/indexer"
import { removeMessageProjections, searchProjectionStores } from "@/lib/db/chat-search-text"
import { recordTombstones } from "@/lib/db/tombstones"
import {
  carryPromptPreamble,
  stripPromptPreamble,
  stripPromptPreambleFromParts,
} from "@/lib/chat/prompt-preamble"
import { pickReferenceMetadata } from "@/lib/chat/mentions/read"
import { stampOrganizationalWrite } from "@/lib/db/session-row-stamps"
import { restampSessionOwnedRows, sessionOwnedRowTables } from "@/lib/db/project-scope"
import {
  folderWriteTables,
  writeFolderCreate,
  writeFolderDelete,
  writeFolderRename,
  writeFolderReorder,
} from "@/lib/db/session-folders"
import {
  assertSessionWritable,
  SessionHandoffLockedError,
  type SessionWriteOperation,
} from "@/lib/chat/session-write-guard"
import { hostSessionMoveRejection, planHostSessionMove } from "./host-state-session-move"
import { validateHostProjectIntent } from "./host-state-project-writes"
import { continuationOwnerOf, isBranched, visibleThread } from "@/lib/chat/branch-visibility"
import { idsCutAfter } from "@/lib/chat/thread-removal"
import { WorkspaceRemovalInProgressError } from "@/lib/workspace/workspace-removal-fence"
import {
  hostStateBranchRejection,
  planEditBranch,
  planRegenerateBranch,
  type BranchIntent,
} from "./host-state-branch"
import {
  listSessionBoundAsides,
  retireAsideParentContext,
} from "@/lib/db/resource-workbench-sessions"
import { isRoutingPlaceholderModel } from "@cognia/provider-routing/alias-resolver"
import { buildCoherentSessionModelPatch } from "@/lib/ai/model-options"

export const HOST_STATE_META_ID = "singleton" as const
export const HOST_STATE_LEASE_TTL_MS = 30_000
export const HOST_STATE_LEASE_HEARTBEAT_MS = 10_000
/** Tombstones retained in `session-index` snapshots before GC (prevents 512 KiB cliff). */
export const HOST_STATE_INDEX_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const HOST_STATE_MAX_INDEX_TOMBSTONES = 256
/** Default retention for settled `hostStateActions` rows. */
export const HOST_STATE_ACTION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const HOST_STATE_MAX_SETTLED_ACTIONS = 1_000

/**
 * Keep every live session summary while bounding tombstoned summaries by TTL
 * and recency cap so `session-index` never hits the 512 KiB snapshot limit.
 */
export function compactSessionIndexSummaries(
  summaries: readonly HostStateSessionSummary[],
  now: number = Date.now(),
  maxTombstones: number = HOST_STATE_MAX_INDEX_TOMBSTONES,
  tombstoneTtlMs: number = HOST_STATE_INDEX_TOMBSTONE_TTL_MS
): HostStateSessionSummary[] {
  const cutoff = now - tombstoneTtlMs
  const live: HostStateSessionSummary[] = []
  const tombstones: HostStateSessionSummary[] = []
  for (const summary of summaries) {
    if (!summary.tombstone) {
      live.push(summary)
      continue
    }
    if (summary.tombstone.deletedAt >= cutoff) {
      tombstones.push(summary)
    }
  }
  if (maxTombstones <= 0 || tombstones.length === 0) return live
  if (tombstones.length <= maxTombstones) return [...live, ...tombstones]
  tombstones.sort(
    (a, b) =>
      (b.tombstone?.deletedAt ?? 0) - (a.tombstone?.deletedAt ?? 0) ||
      (b.tombstone?.hostSeq ?? 0) - (a.tombstone?.hostSeq ?? 0)
  )
  return [...live, ...tombstones.slice(0, maxTombstones)]
}

export interface HostStateChannelRow {
  channel: string
  /** Present on v168+ confirmed replicas; absent only on pre-HostState rows. */
  hostId?: string
  hostGeneration: number
  hostSeq: number
  revision: number
  digest: string
  state: HostStateChannelState
  updatedAt: number
  /**
   * Host-only, never published or part of `digest`: the turns of this
   * conversation its runtime ended, or another turn's start superseded, with
   * the runtime's time of that end, newest last
   * ({@link HOST_STATE_ENDED_TURN_MEMORY} at most). The runtime projection
   * reads it to tell a late or repeated event of a finished turn from the
   * first word of a new one. A turn the Host's own recovery settled is not
   * here: a resend runs it again under the same id.
   */
  endedTurns?: HostStateEndedTurn[]
  /**
   * Host-only, never published or part of `digest`: the `attemptId` of the
   * currently active turn (`state.activeTurn`), so superseding it records the
   * exact attempt that was displaced (audit A16).
   */
  activeTurnAttemptId?: string
}

/** One turn the runtime ended, at the runtime's time of that end (epoch ms). */
export interface HostStateEndedTurn {
  turnId: string
  at: number
  /** Attempt that ended, when known; distinguishes stale events of the same attempt from a new one. */
  attemptId?: string
  /** Sequence number of the terminal event, when known; earlier sequences of the same turn are stale. */
  endSequence?: number
  /** True when another turn displaced this one before it emitted its own terminal event. */
  superseded?: boolean
}

/** Ended turns a conversation's channel row remembers. */
export const HOST_STATE_ENDED_TURN_MEMORY = 32

/** The Host-only turn memory a runtime projection decides with. */
export interface HostStateRuntimeTurnMemory {
  /** See {@link HostStateChannelRow.endedTurns}. */
  endedTurns: readonly HostStateEndedTurn[]
  /** Attempt id of `state.activeTurn`, when known. */
  activeTurnAttemptId?: string
}

/** What one applied runtime projection teaches the turn memory. */
export interface HostStateRuntimeTurnMemoryChange {
  /** Turns that ended, or were superseded, with this mutation. */
  ended?: HostStateEndedTurn[]
  /** A turn that runs again under an id it ended with before. */
  resumed?: string
  /** Updated attempt id of `state.activeTurn` (`null` clears it; `undefined` preserves it). */
  activeTurnAttemptId?: string | null
}

/** The turn memory after one applied change, bounded, newest last. */
export function nextEndedTurns(
  current: readonly HostStateEndedTurn[] | undefined,
  change: HostStateRuntimeTurnMemoryChange | null | undefined
): HostStateEndedTurn[] {
  let next = (current ?? []).filter((item) => item.turnId !== change?.resumed)
  for (const ended of change?.ended ?? []) {
    next = next.filter((item) => item.turnId !== ended.turnId)
    next.push({
      turnId: ended.turnId,
      at: ended.at,
      ...(ended.attemptId !== undefined ? { attemptId: ended.attemptId } : {}),
      ...(ended.endSequence !== undefined ? { endSequence: ended.endSequence } : {}),
      ...(ended.superseded ? { superseded: true } : {}),
    })
  }
  return next.slice(-HOST_STATE_ENDED_TURN_MEMORY)
}

export interface HostStateActionRow {
  hostGeneration: number
  actionId: string
  channel: string
  hostSeq: number
  outcome: HostStateActionOutcome
  /** Durable post-commit work: runtime IPC must run outside the ledger transaction. */
  asideContextRetirement?: { clearedAt: number; asideIds: string[] }
  payloadDigest: string
  /**
   * Retained while dispatch/broadcast recovery is pending, and dropped once
   * every obligation settles ({@link compactSettledAction}): the receipt and
   * `payloadDigest` are all a duplicate needs, and keeping the full intent kept
   * every message the Host was ever sent, verbatim, for good.
   */
  action?: HostStateAction
  event: HostStateAppliedAction
  /**
   * `failed` is retried (`nextDispatchAt`); `abandoned` is a dispatch the Host
   * will never attempt again — a live control that missed its turn, or a
   * failure that cannot improve — and was reported to clients as failed.
   */
  dispatchState: "not-required" | "pending" | "completed" | "failed" | "abandoned"
  broadcastState: "pending" | "completed"
  /** Session-channel mutations must also be durably reflected into the session index. */
  summaryState: "not-required" | "pending" | "completed"
  runtimeCorrelation?: string
  lastErrorCode?: string
  /** Failed dispatch attempts so far; absent before the first failure. */
  dispatchAttempts?: number
  /** When a `failed` dispatch is next due. Absent means due now. */
  nextDispatchAt?: number
  createdAt: number
  updatedAt: number
}

export interface HostStateMetaRow {
  id: typeof HOST_STATE_META_ID
  hostId: string
  hostGeneration: number
  hostSeq: number
  leaseOwnerId: string
  leaseExpiresAt: number
  updatedAt: number
}

export type HostStateStoreErrorCode =
  | "host_state_invalid_action"
  | "host_state_invalid_mutation"
  | "host_state_channel_mismatch"
  | "host_state_lease_missing"
  | "host_state_lease_held"
  | "host_state_lease_expired"
  | "host_state_session_not_found"
  | "host_state_message_not_found"
  | "host_state_regenerate_anchor_moved"
  | "host_state_folder_not_found"
  | "host_state_session_move_refused"
  | "host_state_action_conflict"
  | "host_state_attachment_unresolvable"
  | "stale_host_generation"

export class HostStateStoreError extends Error {
  constructor(
    readonly code: HostStateStoreErrorCode,
    message: string = code
  ) {
    super(message)
    this.name = "HostStateStoreError"
  }
}

/**
 * A workspace move that was valid at validation and is not at commit: a turn
 * started, the destination was deleted or the folder moved in between. The
 * transaction rolls back; `rejection` is the receipt the service commits in
 * its place, the same one validation would have produced.
 */
export class HostSessionMoveRefusedError extends HostStateStoreError {
  constructor(readonly rejection: { code: string; message: string }) {
    super("host_state_session_move_refused", rejection.message)
    this.name = "HostSessionMoveRefusedError"
  }
}

export interface HostStateLeaseInput {
  hostId: string
  ownerId: string
  /**
   * An owner known to be gone: its lease is taken over without waiting for it to
   * lapse. Named rather than a flag, so a lease someone else took meanwhile holds.
   */
  goneOwnerId?: string
  now?: number
  ttlMs?: number
}

export async function acquireHostStateLease(input: HostStateLeaseInput): Promise<HostStateMetaRow> {
  const db = getDb()
  const now = input.now ?? Date.now()
  const ttlMs = normalizeTtl(input.ttlMs)
  return db.transaction("rw", db.hostStateMeta, db.hostStateChannels, db.sessions, async () => {
    const current = await db.hostStateMeta.get(HOST_STATE_META_ID)
    if (
      current &&
      current.leaseExpiresAt > now &&
      current.leaseOwnerId !== input.goneOwnerId &&
      (current.leaseOwnerId !== input.ownerId || current.hostId !== input.hostId)
    ) {
      throw new HostStateStoreError("host_state_lease_held")
    }
    if (
      current &&
      current.leaseExpiresAt > now &&
      current.leaseOwnerId === input.ownerId &&
      current.hostId === input.hostId
    ) {
      const renewed = { ...current, leaseExpiresAt: now + ttlMs, updatedAt: now }
      await db.hostStateMeta.put(renewed)
      return renewed
    }

    const hostGeneration = (current?.hostGeneration ?? 0) + 1
    const next: HostStateMetaRow = {
      id: HOST_STATE_META_ID,
      hostId: input.hostId,
      hostGeneration,
      hostSeq: 0,
      leaseOwnerId: input.ownerId,
      leaseExpiresAt: now + ttlMs,
      updatedAt: now,
    }
    await db.hostStateMeta.put(next)
    await refreshHostStateGeneration(db, next, now)
    return next
  })
}

/**
 * A new generation starts from the business rows that survived shutdown,
 * including account-sync changes made while no Host owned the live channels.
 * Keep durable runtime/draft state for recovery; only refresh session metadata
 * and index membership. Renewals never rewrite the current ordered stream.
 */
async function refreshHostStateGeneration(
  db: ReturnType<typeof getDb>,
  meta: HostStateMetaRow,
  now: number
): Promise<void> {
  const rows = await db.hostStateChannels.toArray()
  if (rows.length === 0) return
  const sessions = new Map((await db.sessions.toArray()).map((session) => [session.id, session]))
  const channels = new Map(rows.map((row) => [row.channel, row]))
  for (const row of rows) {
    if (row.state.kind !== "session" || row.state.tombstone) continue
    const session = sessions.get(row.state.sessionId)
    row.state = session
      ? { ...row.state, ...sessionProjectionMetadata(session) }
      : reduceHostStateMutation(row.state, {
          kind: "session.tombstoned",
          deletedAt: now,
          hostSeq: 0,
          revision: row.state.revision,
        })
  }
  for (const row of rows) {
    if (row.state.kind === "session-index") {
      const summaries = new Map(row.state.sessions.map((summary) => [summary.sessionId, summary]))
      for (const session of sessions.values()) {
        if (!summaries.has(session.id)) {
          summaries.set(session.id, {
            sessionId: session.id,
            ...sessionProjectionMetadata(session),
            turn: "idle",
            revision: 0,
          })
        }
      }
      const rebuilt = Array.from(summaries.values(), (summary): HostStateSessionSummary => {
        const channel = channels.get(`${row.channel}/${encodeURIComponent(summary.sessionId)}`)
        const state = channel?.state
        // A session channel carries the latest runtime state even if the
        // previous owner stopped before publishing its index summary.
        if (state?.kind === "session") {
          return {
            sessionId: state.sessionId,
            ...(state.title !== undefined ? { title: state.title } : {}),
            conversation: state.conversation,
            turn: state.turn,
            revision: state.revision,
            transcriptRevision: state.transcriptRevision,
            ...(state.tombstone ? { tombstone: state.tombstone } : {}),
          }
        }
        if (summary.tombstone) return summary
        const session = sessions.get(summary.sessionId)
        return session
          ? { ...summary, ...sessionProjectionMetadata(session) }
          : {
              ...summary,
              conversation: "tombstoned",
              turn: "idle",
              tombstone: { deletedAt: now, hostSeq: 0 },
            }
      })
      row.state = {
        ...row.state,
        sessions: compactSessionIndexSummaries(rebuilt, now),
      }
    }
    row.hostId = meta.hostId
    row.hostGeneration = meta.hostGeneration
    row.hostSeq = 0
    row.digest = hostStateDigest(row.state)
    row.updatedAt = now
  }
  await db.hostStateChannels.bulkPut(rows)
}

/**
 * Incrementally reconcile live HostState channels (`session` & `session-index`)
 * after Account Sync applies remote changes to `sessions`, preserving the
 * active `hostGeneration` and `hostSeq`.
 */
export async function refreshHostStateFromRemoteSessions(
  now: number = Date.now()
): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.hostStateChannels, db.sessions, async () => {
    const rows = await db.hostStateChannels.toArray()
    if (rows.length === 0) return 0
    const sessions = new Map((await db.sessions.toArray()).map((session) => [session.id, session]))
    const channels = new Map(rows.map((row) => [row.channel, row]))
    const dirty: HostStateChannelRow[] = []

    for (const row of rows) {
      if (row.state.kind !== "session") continue
      const session = sessions.get(row.state.sessionId)
      const beforeDigest = row.digest
      if (session) {
        const meta = sessionProjectionMetadata(session)
        row.state = {
          ...row.state,
          ...meta,
          ...(row.state.tombstone ? { tombstone: undefined } : {}),
        }
      } else if (!row.state.tombstone) {
        row.state = reduceHostStateMutation(row.state, {
          kind: "session.tombstoned",
          deletedAt: now,
          hostSeq: row.hostSeq,
          revision: row.state.revision + 1,
        })
      }
      const nextDigest = hostStateDigest(row.state)
      if (nextDigest !== beforeDigest) {
        row.revision = row.state.revision
        row.digest = nextDigest
        row.updatedAt = now
        dirty.push(row)
      }
    }

    for (const row of rows) {
      if (row.state.kind !== "session-index") continue
      const beforeDigest = row.digest
      const summaries = new Map(row.state.sessions.map((summary) => [summary.sessionId, summary]))
      for (const session of sessions.values()) {
        if (!summaries.has(session.id)) {
          summaries.set(session.id, {
            sessionId: session.id,
            ...sessionProjectionMetadata(session),
            turn: "idle",
            revision: 0,
          })
        }
      }
      const rebuilt = Array.from(summaries.values(), (summary): HostStateSessionSummary => {
        const channel = channels.get(`${row.channel}/${encodeURIComponent(summary.sessionId)}`)
        const state = channel?.state
        if (state?.kind === "session") {
          return {
            sessionId: state.sessionId,
            ...(state.title !== undefined ? { title: state.title } : {}),
            conversation: state.conversation,
            turn: state.turn,
            revision: state.revision,
            transcriptRevision: state.transcriptRevision,
            ...(state.tombstone ? { tombstone: state.tombstone } : {}),
          }
        }
        const session = sessions.get(summary.sessionId)
        if (session) {
          const { tombstone: _cleared, ...rest } = summary
          return { ...rest, ...sessionProjectionMetadata(session) }
        }
        if (summary.tombstone) return summary
        return {
          ...summary,
          conversation: "tombstoned",
          turn: "idle",
          tombstone: { deletedAt: now, hostSeq: row.hostSeq },
        }
      })
      const compacted = compactSessionIndexSummaries(rebuilt, now)
      row.state = {
        ...row.state,
        sessions: compacted,
      }
      const nextDigest = hostStateDigest(row.state)
      if (nextDigest !== beforeDigest) {
        row.state = { ...row.state, revision: row.state.revision + 1 }
        row.revision = row.state.revision
        row.digest = hostStateDigest(row.state)
        row.updatedAt = now
        dirty.push(row)
      }
    }

    if (dirty.length > 0) await db.hostStateChannels.bulkPut(dirty)
    return dirty.length
  })
}

function sessionProjectionMetadata(session: ChatSession) {
  return {
    title: session.title,
    conversation: session.archivedAt !== undefined ? ("archived" as const) : ("present" as const),
    transcriptRevision: session.transcriptRevision ?? 0,
  }
}

/**
 * Extend the lease of the owner that still holds this generation, also after it
 * lapsed: a computer that slept longer than the TTL wakes with an expired lease,
 * and refusing it there left the Host refusing every action until a restart.
 * Taking a lapsed lease over always starts a new generation, so an unchanged
 * owner and generation prove that nobody did.
 */
export async function renewHostStateLease(input: {
  ownerId: string
  hostGeneration: number
  now?: number
  ttlMs?: number
}): Promise<HostStateMetaRow> {
  const db = getDb()
  const now = input.now ?? Date.now()
  const ttlMs = normalizeTtl(input.ttlMs)
  return db.transaction("rw", db.hostStateMeta, async () => {
    const current = await db.hostStateMeta.get(HOST_STATE_META_ID)
    if (!current) throw new HostStateStoreError("host_state_lease_missing")
    if (current.hostGeneration !== input.hostGeneration || current.leaseOwnerId !== input.ownerId) {
      throw new HostStateStoreError("stale_host_generation")
    }
    const renewed = { ...current, leaseExpiresAt: now + ttlMs, updatedAt: now }
    await db.hostStateMeta.put(renewed)
    return renewed
  })
}

/**
 * Give the lease up at an orderly stop, so the next owner need not wait for it
 * to lapse: for those thirty seconds after a Host restart every paired client
 * was refused with `host_state_lease_held` and its live connection stayed
 * closed. The generation stays; the next owner starts a new one as usual. A
 * lease somebody else holds by now is left alone.
 */
export async function releaseHostStateLease(input: {
  ownerId: string
  hostGeneration: number
  now?: number
}): Promise<void> {
  const db = getDb()
  const now = input.now ?? Date.now()
  await db.transaction("rw", db.hostStateMeta, async () => {
    const current = await db.hostStateMeta.get(HOST_STATE_META_ID)
    if (
      !current ||
      current.hostGeneration !== input.hostGeneration ||
      current.leaseOwnerId !== input.ownerId ||
      current.leaseExpiresAt <= now
    )
      return
    await db.hostStateMeta.put({ ...current, leaseExpiresAt: now, updatedAt: now })
  })
}

export interface CommitHostStateActionInput {
  action: HostStateAction
  /**
   * For a `session.create`: the subset of its seed this Host owns
   * ({@link ownedSessionSeed}). The projection writes only this, never the
   * seed as it arrived on the wire; absent means a bare row.
   */
  sessionSeed?: HostStateSessionSeed
  mutation?: HostStateMutation
  runtimeDispatchRequired?: boolean
  rejection?: { code: string; message: string; currentRevision?: number }
  now?: number
}

const ENVIRONMENT_UNAVAILABLE = {
  code: "host_state_environment_unavailable",
  message: "The chosen environment is unavailable on this Host.",
}

/**
 * Only the ledger transaction can verify that the selected checkout still
 * exists. An unowned workspace is fine for a bare chat, never for a turn
 * that would run in a directory the operator did not choose.
 */
async function placementForCreate(
  db: ReturnType<typeof getDb>,
  input: CommitHostStateActionInput,
  now: number
): Promise<{
  context?: ChatSession["executionContext"]
  rejection?: CommitHostStateActionInput["rejection"]
}> {
  const action = input.action.action
  if (action.kind !== "session.create" || !action.seed?.execution) return {}
  const { projectId, execution } = input.sessionSeed ?? {}
  const project = projectId ? await db.projects.get(projectId) : undefined
  if (!project || !execution) {
    return {
      rejection: {
        code: "host_state_project_not_found",
        message: "The chosen workspace is unavailable on this Host.",
      },
    }
  }
  const requestedId = action.seed.execution.rootId
  const root = requestedId
    ? project.roots.find((candidate) => candidate.id === requestedId)
    : primaryRootOf(project)
  if (!root?.path) {
    return {
      rejection: {
        code: "host_state_root_not_found",
        message: "The chosen workspace folder is unavailable on this Host.",
      },
    }
  }
  if (execution.environment?.kind === "environment") {
    const environment = await db.projectEnvironments.get(execution.environment.environmentId)
    if (!environment?.isEnabled || environment.projectId !== project.id) {
      return { rejection: ENVIRONMENT_UNAVAILABLE }
    }
  }
  return {
    context: createSessionExecutionContext({
      sessionId: input.action.sessionId!,
      projectId: project.id,
      projectRoot: root.path,
      rootId: root.id,
      ...(execution.environment ? { environment: execution.environment } : {}),
      requestedLocation: execution.location,
      isGitRepository: true,
      base: execution.base,
      worktreeName: execution.worktreeName,
      ...(execution.mode === "permanent" ? { environmentKind: "permanent" as const } : {}),
      now,
    }),
  }
}

export interface CommitHostStateActionResult {
  event: HostStateAppliedAction
  snapshot: HostStateSnapshot
  duplicate: boolean
}

export interface CommitHostStateRuntimeProjectionInput {
  hostId: string
  hostGeneration: number
  ownerId: string
  channel: string
  envelopeId: string
  envelopeDigest: string
  /**
   * The mutation to commit, read from the channel inside the transaction,
   * with the channel's Host-only turn memory. `null` commits nothing: the
   * projection no longer applies to the state it found (a conversation
   * someone renamed meanwhile keeps its title).
   */
  mutation: (
    state: HostStateChannelState,
    memory: HostStateRuntimeTurnMemory
  ) => HostStateMutation | null
  /**
   * What the applied mutation teaches the turn memory, given the state it
   * applied to. Only a runtime's own events say a turn ended; the Host's
   * recovery projections leave this out.
   */
  turnMemory?: (
    before: HostStateChannelState,
    mutation: HostStateMutation,
    memory: HostStateRuntimeTurnMemory
  ) => HostStateRuntimeTurnMemoryChange | null
  now?: number
}

/** Commit a canonical runtime-event projection into the same ordered ledger. */
export async function commitHostStateRuntimeProjection(
  input: CommitHostStateRuntimeProjectionInput
): Promise<{ event: HostStateAppliedAction | null; duplicate: boolean }> {
  const db = getDb()
  const now = input.now ?? Date.now()
  const actionId = `runtime:${input.envelopeId}`
  return db.transaction(
    "rw",
    db.hostStateMeta,
    db.hostStateChannels,
    db.hostStateActions,
    db.sessions,
    db.chatDrafts,
    async () => {
      const meta = await db.hostStateMeta.get(HOST_STATE_META_ID)
      if (!meta) throw new HostStateStoreError("host_state_lease_missing")
      if (
        meta.hostId !== input.hostId ||
        meta.hostGeneration !== input.hostGeneration ||
        meta.leaseOwnerId !== input.ownerId
      ) {
        throw new HostStateStoreError("stale_host_generation")
      }
      if (meta.leaseExpiresAt <= now) throw new HostStateStoreError("host_state_lease_expired")
      const existing = await db.hostStateActions.get([meta.hostGeneration, actionId])
      if (existing) return { event: existing.event, duplicate: true }

      const current = await getOrCreateChannel(input.channel, meta, db, now)
      const hostSeq = meta.hostSeq + 1
      const memory: HostStateRuntimeTurnMemory = {
        endedTurns: current.endedTurns ?? [],
        ...(current.activeTurnAttemptId !== undefined
          ? { activeTurnAttemptId: current.activeTurnAttemptId }
          : {}),
      }
      const mutation = input.mutation(current.state, memory)
      if (!mutation) return { event: null, duplicate: false }
      const state = reduceHostStateMutation(current.state, mutation)
      const memoryChange = input.turnMemory?.(current.state, mutation, memory)
      const endedTurns = nextEndedTurns(current.endedTurns, memoryChange)
      const activeTurnAttemptId =
        state.kind === "session" && state.activeTurn
          ? memoryChange?.activeTurnAttemptId === null
            ? undefined
            : (memoryChange?.activeTurnAttemptId ?? current.activeTurnAttemptId)
          : undefined
      const event: HostStateAppliedAction = {
        channel: input.channel,
        hostId: meta.hostId,
        hostGeneration: meta.hostGeneration,
        hostSeq,
        outcome: "applied",
        mutation,
      }
      // A title the Host gives a conversation (its first message's preview, or
      // the model's title after the first turn) is a machine title: its own
      // row takes it with the channel, as a replica's does from the broadcast,
      // and auto-titling may still replace it.
      if (mutation.kind === "session.renamed" && state.kind === "session") {
        await db.sessions.update(state.sessionId, {
          title: mutation.title,
          titleAuto: true,
          updatedAt: now,
        })
      }
      await Promise.all([
        db.hostStateChannels.put({
          channel: input.channel,
          hostId: meta.hostId,
          hostGeneration: meta.hostGeneration,
          hostSeq,
          revision: state.revision,
          digest: hostStateDigest(state),
          state,
          updatedAt: now,
          ...(endedTurns.length > 0 ? { endedTurns } : {}),
          ...(activeTurnAttemptId !== undefined ? { activeTurnAttemptId } : {}),
        }),
        db.hostStateActions.put({
          hostGeneration: meta.hostGeneration,
          actionId,
          channel: input.channel,
          hostSeq,
          outcome: "applied",
          payloadDigest: input.envelopeDigest,
          event,
          dispatchState: "not-required",
          broadcastState: "pending",
          summaryState: isSessionStateChannel(input.channel) ? "pending" : "not-required",
          runtimeCorrelation: input.envelopeId,
          createdAt: now,
          updatedAt: now,
        }),
        db.hostStateMeta.put({ ...meta, hostSeq, updatedAt: now }),
      ])
      return { event, duplicate: false }
    }
  )
}

export async function commitHostStateAction(
  input: CommitHostStateActionInput
): Promise<CommitHostStateActionResult> {
  if (!isHostStateAction(input.action)) {
    throw new HostStateStoreError("host_state_invalid_action")
  }
  // The mutation is broadcast verbatim to every replica, so a malformed one
  // poisons all of them at once. The action was already checked here; the
  // mutation was not, and a missing field surfaced only as a canonical-JSON
  // failure from deep inside the write transaction.
  if (input.mutation && !isHostStateMutation(input.mutation)) {
    throw new HostStateStoreError("host_state_invalid_mutation")
  }
  assertActionChannel(input.action)
  const db = getDb()
  const now = input.now ?? Date.now()
  const [handoffMediaRefs, handoffContinuation] = await Promise.all([
    threadHandoffImportMediaRefs(input.action),
    threadHandoffImportTargetContinuation(input.action),
  ])
  const actionPayloadDigest = hostStateActionPayloadDigest(input.action)
  const result = await db.transaction(
    "rw",
    [
      db.hostStateMeta,
      db.hostStateChannels,
      db.hostStateActions,
      db.sessions,
      db.chatDrafts,
      db.messages,
      db.messageMediaRefs,
      db.threadHandoffTickets,
      // A `session.workspace` move re-plans against the destination workspace
      // inside this transaction (and the session's folder, already below),
      // and re-stamps the conversation's own rows with it.
      db.projects,
      db.projectEnvironments,
      ...sessionOwnedRowTables(db),
      // The folder intents write `sessionFolders`, unfile member sessions and
      // tombstone a deleted folder, all inside this ledger transaction. The
      // tombstones serve the message deletes below too.
      ...folderWriteTables(db),
      // A truncate or a regenerate deletes messages, and their index with them.
      ...searchProjectionStores(db),
    ],
    async () => {
      const meta = await db.hostStateMeta.get(HOST_STATE_META_ID)
      if (!meta) throw new HostStateStoreError("host_state_lease_missing")
      if (
        meta.hostGeneration !== input.action.hostGeneration ||
        meta.hostId !== input.action.hostId
      ) {
        throw new HostStateStoreError("stale_host_generation")
      }
      if (meta.leaseExpiresAt <= now) throw new HostStateStoreError("host_state_lease_expired")

      const existing = await db.hostStateActions.get([
        input.action.hostGeneration,
        input.action.actionId,
      ])
      if (existing) {
        // An action id names one intent. A different payload under a known id
        // is a client bug or a replay of something else, and answering it with
        // the original receipt would tell that client its new intent landed.
        if (existing.payloadDigest !== actionPayloadDigest) {
          throw new HostStateStoreError("host_state_action_conflict")
        }
        const snapshot = await snapshotInTransaction(input.action.channel, meta, db, now)
        return { event: existing.event, snapshot, duplicate: true }
      }
      const current = await getOrCreateChannel(input.action.channel, meta, db, now)
      const hostSeq = meta.hostSeq + 1
      // A tombstone records the ledger position it was written at, and only
      // this transaction knows it: the caller built the mutation from a
      // snapshot, and a runtime projection may have landed in between.
      const mutation =
        input.mutation?.kind === "session.tombstoned"
          ? { ...input.mutation, hostSeq }
          : input.mutation
      const conflict =
        requiresMatchingRevision(input.action) && input.action.baseRevision !== current.revision
      const placement = input.rejection || conflict ? {} : await placementForCreate(db, input, now)
      const rejection = input.rejection ?? placement.rejection
      const event: HostStateAppliedAction = rejection
        ? {
            channel: input.action.channel,
            hostId: meta.hostId,
            hostGeneration: meta.hostGeneration,
            hostSeq,
            origin: actionOrigin(input.action),
            outcome: "rejected",
            rejection,
          }
        : conflict
          ? {
              channel: input.action.channel,
              hostId: meta.hostId,
              hostGeneration: meta.hostGeneration,
              hostSeq,
              origin: actionOrigin(input.action),
              outcome: "conflicted",
              rejection: {
                code: "host_state_revision_conflict",
                message: "The action base revision does not match the authoritative channel.",
                currentRevision: current.revision,
              },
            }
          : {
              channel: input.action.channel,
              hostId: meta.hostId,
              hostGeneration: meta.hostGeneration,
              hostSeq,
              origin: actionOrigin(input.action),
              outcome: "applied",
              ...(mutation ? { mutation } : {}),
            }
      const state =
        rejection || conflict || !mutation
          ? current.state
          : reduceHostStateMutation(current.state, mutation)
      const nextChannel: HostStateChannelRow = {
        channel: current.channel,
        hostId: meta.hostId,
        hostGeneration: meta.hostGeneration,
        hostSeq,
        revision: state.revision,
        digest: hostStateDigest(state),
        state,
        updatedAt: now,
        // A client's action ends no turn; the runtime's memory carries over.
        ...(current.endedTurns?.length ? { endedTurns: current.endedTurns } : {}),
        ...(current.activeTurnAttemptId !== undefined
          ? { activeTurnAttemptId: current.activeTurnAttemptId }
          : {}),
      }
      const nextMeta = { ...meta, hostSeq, updatedAt: now }
      const clearedAsides =
        event.outcome === "applied" &&
        input.action.action.kind === "transcript.truncate" &&
        !input.action.action.afterMessageId
          ? await listSessionBoundAsides(input.action.sessionId!, db)
          : []
      const actionRow: HostStateActionRow = {
        hostGeneration: meta.hostGeneration,
        actionId: input.action.actionId,
        channel: input.action.channel,
        hostSeq,
        outcome: event.outcome,
        ...(clearedAsides.length > 0
          ? {
              asideContextRetirement: {
                clearedAt: Math.max(
                  now,
                  Date.now(),
                  ...clearedAsides.map(
                    (aside) =>
                      Math.max(aside.asideParentClearedAt ?? 0, aside.lastMessageAt ?? 0) + 1
                  )
                ),
                asideIds: clearedAsides.map((aside) => aside.id),
              },
            }
          : {}),
        payloadDigest: actionPayloadDigest,
        action: input.action,
        event,
        dispatchState:
          rejection || conflict || !input.runtimeDispatchRequired ? "not-required" : "pending",
        broadcastState: "pending",
        // Only a change to the channel can change its index summary. The
        // list-organization intents commit with no mutation (their effect is
        // the `sessions` row, which table sync carries), and re-broadcasting an
        // identical summary for each of them would fan one pin out as N writes.
        summaryState:
          event.outcome === "applied" && mutation && isSessionStateChannel(input.action.channel)
            ? "pending"
            : "not-required",
        createdAt: now,
        updatedAt: now,
      }
      await Promise.all([
        db.hostStateChannels.put(nextChannel),
        db.hostStateActions.put(actionRow),
        db.hostStateMeta.put(nextMeta),
        ...(rejection || conflict
          ? []
          : [
              persistBusinessProjection(
                db,
                input.action,
                event,
                now,
                input.sessionSeed,
                handoffMediaRefs,
                handoffContinuation,
                placement.context
              ),
            ]),
      ])
      return {
        event,
        snapshot: snapshotFromRow(nextChannel, nextMeta),
        duplicate: false,
      }
    }
  )
  if (
    result.event.outcome === "applied" &&
    input.action.action.kind === "transcript.truncate" &&
    !input.action.action.afterMessageId
  ) {
    // Provider retirement calls IPC; keep it outside the committed ledger
    // transaction. Partial truncation keeps the existing lazy cursor behavior.
    try {
      await drainHostStateAsideContextRetirement(
        input.action.hostGeneration,
        input.action.actionId,
        db
      )
    } catch (error) {
      // The clear is already durable. Keep its receipt usable and its pending
      // work recoverable by processRow/startup/heartbeat, like runtime dispatch.
      loggers.sync.warn("[host-state] aside context retirement pending", {
        actionId: input.action.actionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return result
}

/** Replay only unfinished asides, including after a failed close or Host restart. */
export async function drainHostStateAsideContextRetirement(
  hostGeneration: number,
  actionId: string,
  db = getDb()
): Promise<void> {
  const key: [number, string] = [hostGeneration, actionId]
  const work = (await db.hostStateActions.get(key))?.asideContextRetirement
  if (!work) return
  let failure: unknown
  for (const id of work.asideIds) {
    try {
      await retireAsideParentContext(id, db, work.clearedAt)
      await db.transaction("rw", db.hostStateActions, async () => {
        const row = await db.hostStateActions.get(key)
        if (row?.asideContextRetirement?.clearedAt !== work.clearedAt) return
        const remaining = row.asideContextRetirement.asideIds.filter((asideId) => asideId !== id)
        await db.hostStateActions.put(
          compactSettledAction({
            ...row,
            asideContextRetirement: remaining.length ? { ...work, asideIds: remaining } : undefined,
          })
        )
      })
    } catch (error) {
      failure ??= error
    }
  }
  if (failure) throw failure
}

/**
 * Every session channel this Host holds durable state for.
 *
 * Used by recovery to find turns a previous owner left in flight. Returns the
 * channels, not the states, so the caller reads each through the same snapshot
 * path everything else uses rather than trusting a raw row.
 */
export async function listHostStateSessionChannels(): Promise<string[]> {
  const rows = await getDb().hostStateChannels.toArray()
  return rows.map((row) => row.channel).filter(isSessionStateChannel)
}

export async function getHostStateSnapshot(channel: string): Promise<HostStateSnapshot> {
  const db = getDb()
  const now = Date.now()
  return db.transaction(
    "rw",
    db.hostStateMeta,
    db.hostStateChannels,
    db.sessions,
    db.chatDrafts,
    async () => {
      const meta = await db.hostStateMeta.get(HOST_STATE_META_ID)
      if (!meta) throw new HostStateStoreError("host_state_lease_missing")
      return snapshotInTransaction(channel, meta, db, now)
    }
  )
}

async function snapshotInTransaction(
  channel: string,
  meta: HostStateMetaRow,
  db: ReturnType<typeof getDb>,
  now: number
): Promise<HostStateSnapshot> {
  const row = await getOrCreateChannel(channel, meta, db, now)
  return snapshotFromRow(row, meta)
}

async function getOrCreateChannel(
  channel: string,
  meta: HostStateMetaRow,
  db: ReturnType<typeof getDb>,
  now: number
): Promise<HostStateChannelRow> {
  const existing = await db.hostStateChannels.get(channel)
  if (existing) return existing
  const state = await materializeInitialState(db, channel)
  const row: HostStateChannelRow = {
    channel,
    hostId: meta.hostId,
    hostGeneration: meta.hostGeneration,
    hostSeq: meta.hostSeq,
    revision: state.revision,
    digest: hostStateDigest(state),
    state,
    updatedAt: now,
  }
  await db.hostStateChannels.put(row)
  return row
}

export async function getHostStateMeta(): Promise<HostStateMetaRow> {
  const meta = await getDb().hostStateMeta.get(HOST_STATE_META_ID)
  if (!meta) throw new HostStateStoreError("host_state_lease_missing")
  return meta
}

export async function listPendingHostStateActions(): Promise<HostStateActionRow[]> {
  const table = getDb().hostStateActions
  const [dispatchRows, broadcastRows, summaryRows, retirementRows] = await Promise.all([
    table.where("dispatchState").anyOf("pending", "failed").toArray(),
    table.where("broadcastState").equals("pending").toArray(),
    table.where("summaryState").equals("pending").toArray(),
    table.where("asideContextRetirement.clearedAt").above(0).toArray(),
  ])
  const unique = new Map<string, HostStateActionRow>()
  for (const group of [dispatchRows, broadcastRows, summaryRows, retirementRows]) {
    for (const row of group) {
      if (!hostStateActionHasPendingWork(row)) continue
      unique.set(`${row.hostGeneration}:${row.actionId}`, row)
    }
  }
  return [...unique.values()].sort((a, b) => a.hostSeq - b.hostSeq)
}

/**
 * Prune settled `hostStateActions` rows older than `retentionMs` or beyond
 * `maxRetained` (using the v267 `updatedAt` index). Never removes any action
 * that still has pending dispatch, broadcast, summary, or aside-retirement work.
 */
export async function pruneSettledHostStateActions(
  options: { retentionMs?: number; maxRetained?: number; now?: number } = {}
): Promise<number> {
  const retentionMs = options.retentionMs ?? HOST_STATE_ACTION_RETENTION_MS
  const maxRetained = options.maxRetained ?? HOST_STATE_MAX_SETTLED_ACTIONS
  const now = options.now ?? Date.now()
  const cutoff = now - retentionMs
  const table = getDb().hostStateActions

  const deleteKeys: [number, string][] = []
  const staleCandidates = await table.where("updatedAt").below(cutoff).toArray()
  for (const row of staleCandidates) {
    if (!hostStateActionHasPendingWork(row)) {
      deleteKeys.push([row.hostGeneration, row.actionId])
    }
  }
  if (deleteKeys.length > 0) {
    await table.bulkDelete(deleteKeys)
  }

  let removed = deleteKeys.length
  const remainingCount = await table.count()
  if (remainingCount > maxRetained) {
    const excess = remainingCount - maxRetained
    const oldest = await table
      .orderBy("updatedAt")
      .limit(excess + 64)
      .toArray()
    const overflowKeys: [number, string][] = []
    for (const row of oldest) {
      if (overflowKeys.length >= excess) break
      if (!hostStateActionHasPendingWork(row)) {
        overflowKeys.push([row.hostGeneration, row.actionId])
      }
    }
    if (overflowKeys.length > 0) {
      await table.bulkDelete(overflowKeys)
      removed += overflowKeys.length
    }
  }
  return removed
}

export async function getHostStateAction(
  hostGeneration: number,
  actionId: string
): Promise<HostStateActionRow | undefined> {
  return getDb().hostStateActions.get([hostGeneration, actionId])
}

/**
 * The part of a `session.create` seed this Host owns.
 *
 * A paired client's workspaces and agents are often its own (a fresh headless
 * Host has none at all), so an id the Host does not have is normal, not an
 * error: refusing it would refuse every new chat. The conversation is created
 * without that attribution instead, so a Host row never points at nothing.
 * The composer picks (model, provider) name nothing the Host stores and are
 * kept. Resolved before the ledger transaction, because agents also resolve
 * through plugin overlay packs outside Dexie.
 */
export async function ownedSessionSeed(
  seed: HostStateSessionSeed | undefined,
  options: { partition?: boolean } = {}
): Promise<HostStateSessionSeed | undefined> {
  if (!seed) return undefined
  const project =
    !options.partition && seed.projectId ? await getDb().projects.get(seed.projectId) : undefined
  const projectOwned = Boolean(project)
  let characterOwned = false
  if (seed.characterId) {
    if (options.partition) {
      // Plugin overlays belong to the operator profile, not this person's DB.
      characterOwned = Boolean(await getDb().characters.get(seed.characterId))
    } else {
      const { resolveCharacterById } = await import("@/lib/db/characters")
      characterOwned = Boolean(await resolveCharacterById(seed.characterId))
    }
  }
  let execution: HostStateSessionSeed["execution"]
  // Only persist execution placement on the Host when this Host actually owns
  // the referenced project. Synthesizing an empty `projectId: ""` / `projectRoot: ""`
  // context for an unowned project would sync back and wipe mobile's local choice.
  if (!options.partition && projectOwned && project && seed.execution) {
    const validRootId =
      seed.execution.rootId && project.roots.some((r) => r.id === seed.execution!.rootId)
        ? seed.execution.rootId
        : undefined
    execution = {
      location: seed.execution.location,
      ...(seed.execution.mode ? { mode: seed.execution.mode } : {}),
      ...(validRootId ? { rootId: validRootId } : {}),
      ...(seed.execution.environment ? { environment: seed.execution.environment } : {}),
      ...(seed.execution.location === "managedWorktree" && seed.execution.worktreeName
        ? { worktreeName: seed.execution.worktreeName }
        : {}),
      ...(seed.execution.base ? { base: seed.execution.base } : {}),
    }
  }
  const owned: HostStateSessionSeed = {
    ...(projectOwned ? { projectId: seed.projectId } : {}),
    ...(characterOwned ? { characterId: seed.characterId } : {}),
    ...(seed.model ? { model: seed.model } : {}),
    ...(seed.provider ? { provider: seed.provider } : {}),
    // Only a partition runs Host-bundled agents; the org allowlist is
    // checked at every turn, so a runtime the org later removes is refused
    // then rather than frozen in here.
    ...(options.partition && seed.agentRuntimeId && findRuntimeById(seed.agentRuntimeId)
      ? { agentRuntimeId: seed.agentRuntimeId }
      : {}),
    ...(execution ? { execution } : {}),
  }
  return Object.keys(owned).length > 0 ? owned : undefined
}

export async function validateHostStateBusinessAction(
  action: HostStateAction
): Promise<{ code: string; message: string } | undefined> {
  if (hostStateIntentTargetsSessionIndex(action.action.kind)) {
    return validateFolderAction(action)
  }
  if (!action.sessionId) {
    return { code: "host_state_session_id_required", message: "The action requires a session id." }
  }
  const db = getDb()
  const session = await db.sessions.get(action.sessionId)
  if (action.action.kind === "session.create" || action.action.kind === "session.import") {
    if (session && action.action.kind === "session.import") {
      // Cross-generation retry of an in-flight thread handoff (ADV07): if a
      // previous generation already imported this exact ticket's frozen target
      // session before `accepted` landed, recognise our own row instead of
      // failing with `host_state_session_exists`.
      const handoffTicketId = threadHandoffImportTicketId(action)
      if (
        handoffTicketId &&
        session.handoffSource === "thread-handoff" &&
        session.handoffLock?.ticketId === handoffTicketId &&
        session.handoffLock.state === "frozen" &&
        isCanonicalSession(action.action.envelope)
      ) {
        const handoff = await db.threadHandoffTickets.get([handoffTicketId, "target"])
        if (
          handoff &&
          (handoff.state === "preparing" || handoff.state === "frozen") &&
          handoff.target.sessionId === action.sessionId &&
          handoff.continuation.sequenceDigest === action.action.envelope.header.sequenceDigest
        ) {
          return undefined
        }
      }
    }
    return session
      ? {
          code: "host_state_session_exists",
          message: "The continuation session id already exists.",
        }
      : undefined
  }
  if (!session) {
    return { code: "session_not_found", message: "The session does not exist on this Host." }
  }
  const writeOperation = sessionWriteOperationFor(action.action.kind)
  if (writeOperation) {
    // The same gate every desktop writer passes (`assertSessionsWritable` in
    // `lib/db/sessions.ts`): a conversation frozen for a cross-host handoff is
    // read-only, and a remote device must not be the way around that.
    try {
      assertSessionWritable(session, writeOperation)
    } catch (error) {
      if (error instanceof SessionHandoffLockedError) {
        return { code: error.code, message: "The session is read-only during a handoff." }
      }
      if (error instanceof WorkspaceRemovalInProgressError) {
        return { code: error.code, message: "The session's workspace is being removed." }
      }
      throw error
    }
  }
  if (action.action.kind === "session.workspace") {
    // The Host's own rows decide, not the client's view of them: the same
    // planner a desktop move runs, against this session, this workspace and
    // this folder, with the channel's turn standing in for "running" when the
    // turn was started by a client rather than on this desktop.
    const channel = await db.hostStateChannels.get(action.channel)
    const plan = await planHostSessionMove(db, {
      session,
      projectId: action.action.projectId,
      ...(channel?.state.kind === "session" ? { turn: channel.state.turn } : {}),
      now: Date.now(),
    })
    return plan.ok ? undefined : hostSessionMoveRejection(plan.reason)
  }
  if (action.action.kind === "session.model") {
    const { provider, model } = action.action
    if (provider !== null || model === null) return undefined
    // Each device keeps its own aliases, and one this Host lacks would run as a
    // model of that name on its default provider.
    const settings = await db.settings.get("singleton")
    return isRoutingPlaceholderModel(model, settings?.modelMappings)
      ? undefined
      : { code: "host_state_model_alias_unknown", message: "This Host has no such model alias." }
  }
  if (action.action.kind === "session.environment") {
    const session = await db.sessions.get(action.sessionId)
    const projectId = session?.executionContext?.projectId ?? session?.projectId
    const project = projectId ? await db.projects.get(projectId) : undefined
    if (!projectId || (!session?.executionContext && !primaryRootOf(project ?? {}))) {
      return { code: "host_state_workspace_required", message: "The chat has no workspace." }
    }
    const chosen = await chosenEnvironment(projectId, action.action.environment)
    return chosen.kind === "unavailable"
      ? {
          code: "host_state_environment_unavailable",
          message: new EnvironmentUnavailableError(chosen).message,
        }
      : undefined
  }
  if (action.action.kind === "message.enqueue" && action.action.branch) {
    return validateBranchEnqueue(
      db,
      session,
      {
        messageId: action.action.messageId,
        branch: action.action.branch,
      },
      action.actionId
    )
  }
  if (action.action.kind === "message.enqueue") {
    const existing = await db.messages.get(action.action.messageId)
    const existingActionId = (existing?.metadata?.hostState as { actionId?: unknown } | undefined)
      ?.actionId
    return existing && existingActionId !== action.actionId
      ? { code: "host_state_message_id_exists", message: "The message id already exists." }
      : undefined
  }
  if (action.action.kind === "transcript.edit") {
    const message = await db.messages.get(action.action.messageId)
    return !message || message.sessionId !== action.sessionId
      ? { code: "host_state_message_not_found", message: "The transcript message was not found." }
      : undefined
  }
  if (action.action.kind === "transcript.truncate" && action.action.afterMessageId) {
    const message = await db.messages.get(action.action.afterMessageId)
    return !message || message.sessionId !== action.sessionId
      ? { code: "host_state_message_not_found", message: "The transcript boundary was not found." }
      : undefined
  }
  return undefined
}

/** The session's rows in transcript order, as the branch rules read them. */
function sessionRowsInOrder(db: ReturnType<typeof getDb>, sessionId: string) {
  return db.messages
    .where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .sortBy("createdAt")
}

/**
 * What a message added to the thread the Host shows hangs off
 * (`continuationOwnerOf`). Most threads never fork, and their newest message
 * says so; only a forked one is read whole.
 */
async function continuationOwner(
  db: ReturnType<typeof getDb>,
  session: ChatSession
): Promise<string | undefined> {
  const newest = await db.messages
    .where("[sessionId+createdAt]")
    .between([session.id, 0], [session.id, Number.MAX_SAFE_INTEGER])
    .reverse()
    .filter((row) => row.role !== "system")
    .first()
  if (!newest || !isBranched(newest)) return undefined
  return continuationOwnerOf(
    visibleThread(await sessionRowsInOrder(db, session.id), session.activeBranchByGroup ?? {})
  )
}

/**
 * A regenerate must name the last question; an edit, an earlier question of
 * this session and a new id.
 */
async function validateBranchEnqueue(
  db: ReturnType<typeof getDb>,
  session: ChatSession,
  intent: BranchIntent,
  actionId: string
): Promise<{ code: string; message: string } | undefined> {
  if (intent.branch.kind === "edit") {
    const existing = await db.messages.get(intent.messageId)
    const existingActionId = (existing?.metadata?.hostState as { actionId?: unknown } | undefined)
      ?.actionId
    if (existing && existingActionId !== actionId) {
      return { code: "host_state_message_id_exists", message: "The message id already exists." }
    }
    // A replay of an edit the Host already wrote finds its own replacement
    // last; the original is still where it was.
    if (existing) return undefined
  }
  return (
    hostStateBranchRejection(
      await sessionRowsInOrder(db, session.id),
      session.activeBranchByGroup ?? {},
      intent
    ) ?? undefined
  )
}

/**
 * Preconditions of the session-index intents (folders and workspaces), which
 * name no session.
 *
 * A `folder.create` must mint a new id (a second create under the same id is a
 * different folder colliding, not a retry — a retry is the same action id and
 * the ledger answers it before this runs). A rename or delete must name a
 * folder the Host holds. A delete also passes every member through the same
 * handoff gate the desktop's `deleteFolder` does: unfiling a conversation
 * frozen for a handoff is a write to it. A reorder has none — ids the Host
 * does not hold are ignored by the writer.
 */
async function validateFolderAction(
  action: HostStateAction
): Promise<{ code: string; message: string } | undefined> {
  if (action.sessionId !== undefined) {
    return {
      code: "host_state_session_id_forbidden",
      message: "A folder action names no session.",
    }
  }
  const db = getDb()
  const intent = action.action
  switch (intent.kind) {
    case "folder.create":
      return (await db.sessionFolders.get(intent.folderId))
        ? { code: "host_state_folder_exists", message: "The folder id already exists." }
        : undefined
    case "folder.rename":
      return (await db.sessionFolders.get(intent.folderId))
        ? undefined
        : {
            code: "host_state_folder_not_found",
            message: "The folder does not exist on this Host.",
          }
    case "folder.delete": {
      if (!(await db.sessionFolders.get(intent.folderId))) {
        return {
          code: "host_state_folder_not_found",
          message: "The folder does not exist on this Host.",
        }
      }
      const members = await db.sessions.where("folderId").equals(intent.folderId).toArray()
      try {
        for (const member of members) assertSessionWritable(member, "metadata")
      } catch (error) {
        if (error instanceof SessionHandoffLockedError) {
          return {
            code: error.code,
            message: "A conversation in the folder is read-only during a handoff.",
          }
        }
        throw error
      }
      return undefined
    }
    // The workspace intents read the Host's `projects` rows; a busy or locked
    // conversation is the store's admission when the service carries one out.
    case "project.update":
    case "project.archive":
    case "project.remove":
      return validateHostProjectIntent(intent)
    default:
      return undefined
  }
}

/**
 * The handoff-lock operation an intent performs on its session row, or null
 * for intents that do not write it through the product write gate.
 */
function sessionWriteOperationFor(
  kind: HostStateAction["action"]["kind"]
): SessionWriteOperation | null {
  switch (kind) {
    case "session.rename":
      return "title"
    case "session.archive":
    case "session.pin":
    case "session.folder":
    case "session.order":
    case "session.workspace":
    case "session.model":
    case "session.environment":
    case "session.runtime":
      return "metadata"
    case "session.delete":
      return "delete"
    default:
      return null
  }
}

export async function markHostStateDispatch(
  hostGeneration: number,
  actionId: string,
  result: {
    state: "completed" | "failed" | "abandoned"
    runtimeCorrelation?: string
    errorCode?: string
    /** Only with `failed`: the attempt count so far and when the next is due. */
    attempts?: number
    nextDispatchAt?: number
  },
  now = Date.now()
): Promise<void> {
  await patchHostStateAction(hostGeneration, actionId, {
    dispatchState: result.state,
    runtimeCorrelation: result.runtimeCorrelation,
    lastErrorCode: result.errorCode,
    dispatchAttempts: result.attempts,
    nextDispatchAt: result.state === "failed" ? result.nextDispatchAt : undefined,
    updatedAt: now,
  })
}

export async function markHostStateBroadcast(
  hostGeneration: number,
  actionId: string,
  now = Date.now()
): Promise<void> {
  await patchHostStateAction(hostGeneration, actionId, {
    broadcastState: "completed",
    updatedAt: now,
  })
}

export async function markHostStateSummary(
  hostGeneration: number,
  actionId: string,
  now = Date.now()
): Promise<void> {
  await patchHostStateAction(hostGeneration, actionId, {
    summaryState: "completed",
    updatedAt: now,
  })
}

/**
 * Drop the retained intent of a row with nothing left to do. Only the
 * receipt (`event`) and `payloadDigest` answer a redelivery; the intent itself
 * is recovery input, and a settled row needs none.
 */
function compactSettledAction(row: HostStateActionRow): HostStateActionRow {
  if (row.action === undefined || hostStateActionHasPendingWork(row)) return row
  const { action: _action, ...rest } = row
  return rest
}

async function patchHostStateAction(
  hostGeneration: number,
  actionId: string,
  patch: Partial<HostStateActionRow>
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.hostStateActions, async () => {
    const row = await db.hostStateActions.get([hostGeneration, actionId])
    if (!row) return
    const next: Record<string, unknown> = { ...row }
    for (const [key, value] of Object.entries(patch)) {
      // `undefined` clears, the way the `update` this replaced did.
      if (value === undefined) delete next[key]
      else next[key] = value
    }
    await db.hostStateActions.put(compactSettledAction(next as unknown as HostStateActionRow))
  })
}

function emptyStateForChannel(channel: string): HostStateChannelState {
  const match = /^cognia:\/\/target\/([^/]+)\/sessions(?:\/([^/]+))?$/.exec(channel)
  if (!match) throw new HostStateStoreError("host_state_channel_mismatch")
  if (!match[2]) return { kind: "session-index", channel, revision: 0, sessions: [] }
  return createEmptyHostStateSession(channel, decodeURIComponent(match[2]))
}

async function materializeInitialState(
  db: ReturnType<typeof getDb>,
  channel: string
): Promise<HostStateChannelState> {
  const base = emptyStateForChannel(channel)
  if (base.kind === "session-index") {
    const sessions = await db.sessions.toArray()
    return {
      ...base,
      sessions: sessions.map((session) => ({
        sessionId: session.id,
        title: session.title,
        conversation:
          session.archivedAt !== undefined ? ("archived" as const) : ("present" as const),
        // A freshly materialized index knows nothing about turns in flight —
        // the runtime tells the Host that, and until it does `idle` is the
        // only honest answer.
        turn: "idle" as const,
        revision: 0,
        transcriptRevision: 0,
      })),
    }
  }
  // Both rows require WebCrypto decryption. Resolve each hold before starting
  // the next: overlapping Dexie.waitFor holds in one transaction can deadlock
  // when both the session and draft already contain encrypted content.
  const session = await db.sessions.get(base.sessionId)
  const draft = await db.chatDrafts.get(base.sessionId)
  return {
    ...base,
    ...(session?.title ? { title: session.title } : {}),
    transcriptRevision: session?.transcriptRevision ?? 0,
    conversation: session?.archivedAt !== undefined ? ("archived" as const) : ("present" as const),
    draft: {
      text: draft?.text ?? "",
      attachments:
        draft?.attachmentRefs ??
        (draft?.attachments ?? []).map(({ name, mediaType, size }) => ({ name, mediaType, size })),
      revision: draft?.revision ?? 0,
    },
  }
}

/**
 * Apply a folder intent through the same repository the desktop writes with
 * (`lib/db/session-folders.ts`), inside the ledger transaction — its tables
 * are part of it (`folderWriteTables`). A lock or a vanished folder that lands
 * between validation and commit throws here and rolls the ledger back.
 */
async function persistFolderProjection(action: HostStateAction, now: number): Promise<void> {
  const intent = action.action
  switch (intent.kind) {
    case "folder.create":
      await writeFolderCreate({
        id: intent.folderId,
        projectId: intent.projectId,
        name: intent.name,
        now,
      })
      return
    case "folder.rename":
      if (!(await writeFolderRename(intent.folderId, intent.name, now))) {
        throw new HostStateStoreError("host_state_folder_not_found")
      }
      return
    case "folder.reorder":
      await writeFolderReorder(intent.projectId, intent.orderedIds, now)
      return
    case "folder.delete":
      await writeFolderDelete(intent.folderId, now)
      return
    // Carried out through the project store BEFORE the ledger commit (see
    // `carryOutProjectIntent` in `host-state-service.ts`); nothing is left
    // for the ledger transaction to write.
    case "project.update":
    case "project.archive":
    case "project.remove":
      return
    default:
      return
  }
}

/** The ticket id of a `thread-handoff:<ticketId>:import` action, or null for any other action. */
function threadHandoffImportTicketId(action: HostStateAction): string | null {
  if (action.action.kind !== "session.import") return null
  if (!action.actionId.startsWith("thread-handoff:") || !action.actionId.endsWith(":import")) {
    return null
  }
  return action.actionId.slice("thread-handoff:".length, -":import".length)
}

/**
 * For a thread-handoff import, the local ref each attachment's file parts must
 * point at (ADR-0262, audit F03): the verified copy may sit under a version
 * key rather than the source's key. `undefined` for any other action, `null`
 * when an attachment has no verified local copy (the projection then refuses
 * the import). Resolved before the ledger transaction, because matching reads
 * and hashes media, which a Dexie transaction cannot wait on.
 */
async function threadHandoffImportMediaRefs(
  action: HostStateAction
): Promise<ReadonlyMap<string, string> | null | undefined> {
  const ticketId = threadHandoffImportTicketId(action)
  if (!ticketId) return undefined
  const ticket = await getDb().threadHandoffTickets.get([ticketId, "target"])
  if (!ticket) return undefined
  return resolveCanonicalRefs(ticket.attachments)
}

/**
 * Payload digest used to detect conflicting replays under a known `actionId`.
 * Thread-handoff imports retry the same `thread-handoff:<ticketId>:import`
 * actionId with a freshly sampled `createdAt` (ADV07), so normalize the
 * volatile timestamp out of the digest while keeping the envelope and routing
 * fields pinned.
 */
function hostStateActionPayloadDigest(action: HostStateAction): string {
  return hostStateDigest(threadHandoffImportTicketId(action) ? { ...action, createdAt: 0 } : action)
}

async function threadHandoffImportTargetContinuation(
  action: HostStateAction
): Promise<ResolvedHandoffTargetContinuation | undefined> {
  const ticketId = threadHandoffImportTicketId(action)
  if (!ticketId) return undefined
  const ticket = await getDb().threadHandoffTickets.get([ticketId, "target"])
  if (!ticket) return undefined
  return resolveHandoffTargetContinuation(ticket.continuation)
}

async function persistBusinessProjection(
  db: ReturnType<typeof getDb>,
  action: HostStateAction,
  event: HostStateAppliedAction,
  now: number,
  sessionSeed?: HostStateSessionSeed,
  handoffMediaRefs?: ReadonlyMap<string, string> | null,
  handoffContinuation?: ResolvedHandoffTargetContinuation,
  executionContext?: ChatSession["executionContext"]
): Promise<void> {
  if (event.outcome !== "applied") return
  if (hostStateIntentTargetsSessionIndex(action.action.kind)) {
    await persistFolderProjection(action, now)
    return
  }
  if (!action.sessionId) return
  // A delete is carried out BEFORE its ledger row is committed (see
  // `createHostStateService().submit`): the cascade spans tables and external
  // teardown no single ledger transaction can hold, and the row being gone is
  // the fact the tombstone then records.
  if (action.action.kind === "session.delete") return
  const session = await db.sessions.get(action.sessionId)
  if (
    !session &&
    action.action.kind !== "session.create" &&
    action.action.kind !== "session.import"
  ) {
    throw new HostStateStoreError("host_state_session_not_found")
  }
  switch (action.action.kind) {
    case "session.create": {
      const seed = sessionSeed
      await db.sessions.add({
        id: action.sessionId,
        programmaticCreator: "host-state",
        title: action.action.title?.trim() || "New conversation",
        titleAuto: !action.action.title,
        transcriptRevision: 0,
        createdAt: now,
        updatedAt: now,
        ...(seed?.projectId ? { projectId: seed.projectId } : {}),
        ...(seed?.characterId ? { characterId: seed.characterId } : {}),
        ...(seed?.model ? { model: seed.model } : {}),
        ...(seed?.provider ? { providerOverride: seed.provider } : {}),
        ...(seed?.agentRuntimeId ? { agentRuntimeId: seed.agentRuntimeId } : {}),
        ...(executionContext ? { executionContext } : {}),
      })
      return
    }
    case "session.import": {
      if (!isCanonicalSession(action.action.envelope)) {
        throw new HostStateStoreError("host_state_invalid_action")
      }
      const canonical = action.action.envelope as CanonicalSession
      const title = canonical.header.title?.trim() || "Imported conversation"
      const messages: StoredMessage[] = canonical.turns.map((turn, index) => {
        const message = canonicalTurnToHandoffMessage(turn)
        return {
          id: `${action.sessionId}:${turn.turnId}`,
          sessionId: action.sessionId!,
          role: turn.role,
          parts: handoffMediaRefs
            ? withLocalFileRefs(message.parts!, handoffMediaRefs)
            : message.parts!,
          metadata: message.metadata as Record<string, unknown> | undefined,
          createdAt: now + index,
        }
      })
      const seedTranscript = canonical.turns
        .filter((turn) => turn.metadata?.contextCleared !== true)
        .map(
          (turn) =>
            `${turn.role === "assistant" ? "Assistant" : turn.role === "user" ? "User" : "System"}: ${turn.text}`
        )
        .join("\n\n")
      const handoffTicketId = threadHandoffImportTicketId(action)
      const handoff = handoffTicketId
        ? await db.threadHandoffTickets.get([handoffTicketId, "target"])
        : undefined
      if (
        handoff &&
        (handoff.target.sessionId !== action.sessionId ||
          handoff.continuation.sequenceDigest !== canonical.header.sequenceDigest ||
          (handoff.state !== "preparing" && handoff.state !== "frozen"))
      ) {
        throw new HostStateStoreError("host_state_invalid_action")
      }
      // Every file part must point at bytes the handoff verified. A ticket
      // that appeared after the refs were resolved has none resolved yet.
      if (handoff && handoff.attachments.length > 0 && !handoffMediaRefs) {
        throw new HostStateStoreError("host_state_attachment_unresolvable")
      }
      // Cross-generation retry of an already-imported frozen handoff copy
      // (ADV07): the prior ledger transaction already persisted the session,
      // messages, and media refs atomically, so keep them intact instead of
      // colliding on `db.sessions.add`.
      if (
        session &&
        handoff &&
        session.handoffSource === "thread-handoff" &&
        session.handoffLock?.ticketId === handoff.ticketId &&
        session.handoffLock.state === "frozen"
      ) {
        await db.sessions.update(action.sessionId, { updatedAt: now })
        return
      }
      const importCanonicalState = {
        ...(canonical.checkpoints?.length ? { checkpoints: canonical.checkpoints } : {}),
        ...(canonical.tasks?.length ? { tasks: canonical.tasks } : {}),
        ...(canonical.plans?.length ? { plans: canonical.plans } : {}),
        ...(canonical.goals?.length ? { goals: canonical.goals } : {}),
        ...(canonical.history?.length ? { history: canonical.history } : {}),
        ...(canonical.interAgentMessages?.length
          ? { interAgentMessages: canonical.interAgentMessages }
          : {}),
      }
      const hasHistoricalState = Object.keys(importCanonicalState).length > 0
      const resolvedContinuation = handoffContinuation
      await db.sessions.add({
        id: action.sessionId,
        programmaticCreator: "host-state",
        ...(handoff
          ? {
              handoffLock: {
                ticketId: handoff.ticketId,
                state: "frozen" as const,
                targetHostRef: handoff.target.hostRef,
                targetSessionId: action.sessionId,
                at: now,
              },
            }
          : {}),
        title,
        titleAuto: false,
        kind: "direct",
        ...(resolvedContinuation?.model ? { model: resolvedContinuation.model } : {}),
        ...(resolvedContinuation?.provider
          ? { providerOverride: resolvedContinuation.provider }
          : {}),
        ...(resolvedContinuation?.systemPrompt
          ? { systemPrompt: resolvedContinuation.systemPrompt }
          : {}),
        ...(resolvedContinuation?.characterId
          ? { characterId: resolvedContinuation.characterId }
          : {}),
        ...(resolvedContinuation?.runtimeRef
          ? { runtimeRef: resolvedContinuation.runtimeRef }
          : {}),
        ...(resolvedContinuation?.engineMode
          ? { engineMode: resolvedContinuation.engineMode }
          : {}),
        handoffSource: "thread-handoff",
        ...(hasHistoricalState ? { importCanonicalState } : {}),
        transcriptRevision: canonical.turns.length,
        branchKind: "direct",
        ...(seedTranscript
          ? { branchSeed: { kind: "transcript" as const, content: seedTranscript } }
          : {}),
        lastMessagePreview: previewOfText(canonical.turns.at(-1)?.text),
        lastMessageAt: messages.at(-1)?.createdAt,
        createdAt: now,
        updatedAt: now,
      })
      if (messages.length > 0) {
        await db.messages.bulkAdd(messages)
        const refs = messages.flatMap((message) =>
          messageMediaRefRows(message.id, message.sessionId, message.parts)
        )
        if (refs.length > 0) await db.messageMediaRefs.bulkPut(refs)
      }
      if (messages.length > 0) markSessionDirty(messages[0].sessionId)
      return
    }
    // Rename and archive re-apply the handoff gate here as well as in
    // validation, like the list-organization writes below: a lock taken
    // between the two must still refuse the write (and roll the ledger back).
    case "session.rename":
      assertSessionWritable(session, "title")
      // A title someone chose: auto-titling leaves it alone from now on, as
      // a local rename does (`hooks/chat/use-sessions.ts`).
      await db.sessions.update(action.sessionId, {
        title: action.action.title,
        titleAuto: false,
        updatedAt: now,
      })
      return
    case "session.archive":
      assertSessionWritable(session, "metadata")
      if (action.action.archived) {
        // Keep the ledger atomic across host filesystem I/O. A failed archive
        // rolls back both the session flag and the action, so replay can retry.
        await Dexie.waitFor(archiveSessionScratchWorkspace(session!))
      }
      await db.sessions.update(action.sessionId, {
        archivedAt: action.action.archived ? now : undefined,
        updatedAt: now,
      })
      return
    // The three list-organization writes below mirror their desktop
    // repositories in `lib/db/sessions.ts` field for field
    // (`bulkSetSessionsPinned`, `assignSessionToFolder`, `setSessionOrder`),
    // and stamp the row through the same `stampOrganizationalWrite`.
    // They cannot call them: those open their own transactions and this one
    // already holds the ledger. The handoff gate is re-applied here so a lock
    // taken between validation and commit still refuses the write.
    case "session.pin": {
      assertSessionWritable(session, "metadata")
      const pinned = action.action.pinned
      await db.sessions
        .where("id")
        .equals(action.sessionId)
        .modify((row) => {
          row.pinned = pinned
          stampOrganizationalWrite(row, now)
        })
      return
    }
    case "session.folder": {
      assertSessionWritable(session, "metadata")
      const folderId = action.action.folderId
      await db.sessions
        .where("id")
        .equals(action.sessionId)
        .modify((row) => {
          if (folderId === null) delete row.folderId
          else row.folderId = folderId
          stampOrganizationalWrite(row, now)
        })
      return
    }
    case "session.order": {
      assertSessionWritable(session, "metadata")
      const { manualOrder, sectionKey } = action.action
      await db.sessions
        .where("id")
        .equals(action.sessionId)
        .modify((row) => {
          row.manualOrder = manualOrder
          row.manualOrderSection = sectionKey
          stampOrganizationalWrite(row, now)
        })
      return
    }
    // A workspace move, re-planned here against the rows this transaction
    // holds: a turn that started, a workspace that was deleted or a lock that
    // was taken since validation refuses the write and rolls the ledger back.
    // Field for field the write a desktop move makes through `updateSession`
    // (`hooks/workspace/use-move-session-workspace.ts`). The rosters are
    // relinked by the service once this commits (`relinkMovedSessionRoster`).
    case "session.workspace": {
      assertSessionWritable(session, "metadata")
      const channel = await db.hostStateChannels.get(action.channel)
      const plan = await planHostSessionMove(db, {
        session: session!,
        projectId: action.action.projectId,
        ...(channel?.state.kind === "session" ? { turn: channel.state.turn } : {}),
        now,
      })
      if (!plan.ok) {
        throw new HostSessionMoveRefusedError(hostSessionMoveRejection(plan.reason))
      }
      await db.sessions.update(action.sessionId, {
        projectId: plan.projectId,
        executionContext: plan.executionContext,
        // A folder of the old workspace cannot hold it any more.
        ...(plan.clearFolder ? { folderId: undefined } : {}),
        updatedAt: now,
      })
      // The conversation's messages, goals, plans and artifacts follow it, so
      // deleting the workspace it left later keeps them.
      await restampSessionOwnedRows(action.sessionId, plan.projectId, now, db)
      return
    }
    // The write `lib/chat/session-model-choice.ts` makes on the device that
    // picked, by the same rule. The next turn reads it: `buildSendOptions` for
    // a built-in session, the org policy resolution for a member's, which also
    // restarts an agent process whose model changed.
    case "session.model": {
      assertSessionWritable(session, "metadata")
      await db.sessions.update(action.sessionId, {
        ...buildCoherentSessionModelPatch({
          nextModel: action.action.model ?? undefined,
          nextProvider: action.action.provider ?? undefined,
          session: session ?? {},
          settings: await db.settings.get("singleton").catch(() => undefined),
        }),
        updatedAt: now,
      })
      return
    }
    // The write `lib/chat/session-environment-choice.ts` makes on the device
    // that picked. The next turn reads the choice from this row.
    case "session.environment": {
      assertSessionWritable(session, "metadata")
      if (!session) return
      const projectId = session.executionContext?.projectId ?? session.projectId
      const project = projectId ? await db.projects.get(projectId) : undefined
      await db.sessions.update(action.sessionId, {
        executionContext: contextWithEnvironment(session, project, action.action.environment, now),
        updatedAt: now,
      })
      return
    }
    // The engine, composition and engine-mode pick a paired client makes
    // through `lib/agent/session-runtime-choice.ts`, field for field. The next
    // turn reads them from this row (`sessionRuntimeRef`, `sessionComposition`,
    // `engineMode`).
    case "session.runtime": {
      assertSessionWritable(session, "metadata")
      const { engine, composition, engineMode } = action.action
      await db.sessions.update(action.sessionId, {
        ...(engine ? { runtimeRef: { kind: "builtin" as const, engine } } : {}),
        ...(composition
          ? {
              composition,
              squadId:
                composition.orchestration === "team" ? composition.orchestrationRef : undefined,
            }
          : {}),
        ...(engineMode ? { engineMode } : {}),
        updatedAt: now,
      })
      return
    }
    case "draft.replace": {
      // `put` replaces the whole row and the wire format carries text and
      // attachment metadata only, so what only this device holds — staged
      // bytes, template values, folded link targets, pasted bodies, staged
      // chips — has to be read back and re-attached; otherwise a remote draft
      // edit silently empties them. Files rejoin their own bytes one for
      // one.
      const existing = await db.chatDrafts.get(action.sessionId)
      const attachments = rejoinDraftAttachments(action.action.attachments, existing?.attachments)
      await db.chatDrafts.put({
        sessionId: action.sessionId,
        text: action.action.text,
        updatedAt: now,
        revision:
          event.mutation?.kind === "draft.replaced" ? event.mutation.draftRevision : undefined,
        originClientId: action.clientId,
        attachmentRefs: action.action.attachments,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...deviceLocalDraftFields(existing, action.action.text),
      })
      return
    }
    case "message.enqueue": {
      const branch = action.action.branch
      if (branch?.kind === "regenerate") {
        // The question is already in the transcript: no row is added, and the
        // replies under it become siblings of the one the turn will write.
        const plan = planRegenerateBranch(
          await sessionRowsInOrder(db, action.sessionId),
          session?.activeBranchByGroup ?? {},
          action.action.messageId
        )
        if (!plan) throw new HostStateStoreError("host_state_regenerate_anchor_moved")
        if (plan.upserts.length > 0) await db.messages.bulkPut(plan.upserts)
        markSessionDirty(action.sessionId)
        await db.sessions.update(action.sessionId, {
          activeBranchByGroup: plan.picks,
          updatedAt: now,
        })
        return
      }
      const editPlan =
        branch?.kind === "edit"
          ? planEditBranch(
              await sessionRowsInOrder(db, action.sessionId),
              session?.activeBranchByGroup ?? {},
              branch.editsMessageId
            )
          : null
      if (branch?.kind === "edit" && !editPlan) {
        throw new HostStateStoreError("host_state_message_not_found")
      }
      if (editPlan && editPlan.upserts.length > 0) await db.messages.bulkPut(editPlan.upserts)
      const ownerId = editPlan
        ? editPlan.ownerId
        : session
          ? await continuationOwner(db, session)
          : undefined
      // An edit is drafted from the typed text alone. The original's envelope
      // and references go with it, as on the desktop
      // (`hooks/chat/agent-chat-edit-regenerate.ts`): the snapshot the person
      // approved, not one rebuilt from the records now.
      const edited =
        editPlan && branch?.kind === "edit" ? await db.messages.get(branch.editsMessageId) : null
      const carried = edited ? carryPromptPreamble(edited.parts, action.action.text) : null
      const text = typeof carried === "string" ? carried : action.action.text
      // Named and previewed by the person's words, not the context envelope a
      // message sent with references opens with (audit D02).
      const instantTitle = instantSessionTitle(stripPromptPreamble(action.action.text))
      const message: StoredMessage = {
        id: action.action.messageId,
        sessionId: action.sessionId,
        ...(session?.projectId ? { projectId: session.projectId } : {}),
        role: "user",
        parts: [{ type: "text", text }],
        metadata: {
          hostState: {
            actionId: action.actionId,
            clientId: action.clientId,
            attachmentRefs: action.action.attachments,
          },
          // What it was sent with, re-validated the way every replica's
          // optimistic row is: the backlink index and the reference card read
          // this row once the queue entry is gone.
          ...(pickReferenceMetadata(action.action) ??
            (edited ? pickReferenceMetadata(edited.metadata) : undefined)),
          // The replacement joins the original's group in the next slot.
          ...(editPlan ? { branchGroupId: editPlan.groupId, branchIndex: editPlan.index } : {}),
          ...(ownerId !== undefined ? { branchOwnerId: ownerId } : {}),
        },
        createdAt: now,
      }
      await db.messages.put(message)
      markSessionDirty(action.sessionId)
      await db.chatDrafts.delete(action.sessionId)
      // `transcriptRevision` deliberately does NOT move here, and the channel's
      // `message.queued` mutation carries none either. It is the key clients
      // reconcile on, and a queued message whose dispatch later fails would
      // have invited every replica to refetch a page that gained a user turn
      // and no answer, with nothing to say the send never left. The message row
      // exists (the queue carries it); the fate of the send is reported by its
      // operation, and the revision moves when the runtime confirms transcript
      // content.
      await db.sessions.update(action.sessionId, {
        ...(instantTitle && isPlaceholderTitle(session?.title)
          ? { title: instantTitle, titleAuto: true }
          : {}),
        lastMessagePreview: previewOfText(action.action.text),
        lastMessageAt: now,
        updatedAt: now,
        // The newest sibling is the one shown when nothing is picked: the edit.
        ...(editPlan ? { activeBranchByGroup: editPlan.picks } : {}),
      })
      return
    }
    case "transcript.edit": {
      const message = await db.messages.get(action.action.messageId)
      if (!message || message.sessionId !== action.sessionId) {
        throw new HostStateStoreError("host_state_message_not_found")
      }
      const nonTextParts = message.parts.filter(
        (part) => !part || typeof part !== "object" || part.type !== "text"
      )
      await db.messages.update(message.id, {
        parts: [{ type: "text", text: action.action.text }, ...nonTextParts],
      })
      await db.sessions.update(action.sessionId, {
        transcriptRevision:
          event.mutation?.kind === "transcript.revised"
            ? event.mutation.transcriptRevision
            : (session?.transcriptRevision ?? 0) + 1,
        updatedAt: now,
        ...(session?.lastMessageAt === message.createdAt
          ? {
              lastMessagePreview: previewOfText(action.action.text),
            }
          : {}),
      })
      return
    }
    case "transcript.truncate": {
      if (action.action.kind !== "transcript.truncate") return
      const messages = await sessionRowsInOrder(db, action.sessionId)
      const { afterMessageId } = action.action
      const removedIds = idsCutAfter(messages, session?.activeBranchByGroup ?? {}, afterMessageId)
      if (!removedIds) throw new HostStateStoreError("host_state_message_not_found")
      if (removedIds.length > 0) {
        await recordTombstones("messages", removedIds, now, undefined, db)
        await Promise.all([
          db.messages.bulkDelete(removedIds),
          db.messageMediaRefs.where("messageId").anyOf(removedIds).delete(),
        ])
        await removeMessageProjections(db, removedIds)
        markSessionDirty(action.sessionId)
      }
      const last = messages.find((message) => message.id === afterMessageId)
      const lastText = last
        ? stripPromptPreambleFromParts(last.parts)
            .filter((part) => part && typeof part === "object" && part.type === "text")
            .map((part) => (part as { text?: unknown }).text)
            .filter((value): value is string => typeof value === "string")
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 120)
        : undefined
      await db.sessions.update(action.sessionId, {
        transcriptRevision:
          event.mutation?.kind === "transcript.revised"
            ? event.mutation.transcriptRevision
            : (session?.transcriptRevision ?? 0) + 1,
        lastMessagePreview: lastText,
        lastMessageAt: last?.createdAt,
        updatedAt: now,
      })
      return
    }
    default:
      return
  }
}

function snapshotFromRow(row: HostStateChannelRow, meta: HostStateMetaRow): HostStateSnapshot {
  const state = projectRemoteDocumentData(row.state, false)
  return {
    channel: row.channel,
    hostId: meta.hostId,
    hostGeneration: meta.hostGeneration,
    cutHostSeq: meta.hostSeq,
    revision: row.revision,
    digest: state === row.state ? row.digest : hostStateDigest(state),
    state,
  }
}

function assertActionChannel(action: HostStateAction): void {
  const expected = action.sessionId
    ? sessionStateChannel(action.runtimeTargetId, action.sessionId)
    : sessionIndexChannel(action.runtimeTargetId)
  if (expected !== action.channel) {
    throw new HostStateStoreError("host_state_channel_mismatch")
  }
}

function isSessionStateChannel(channel: string): boolean {
  return /^cognia:\/\/target\/[^/]+\/sessions\/[^/]+$/.test(channel)
}

function actionOrigin(action: HostStateAction): NonNullable<HostStateAppliedAction["origin"]> {
  return { clientId: action.clientId, clientSeq: action.clientSeq, actionId: action.actionId }
}

function requiresMatchingRevision(action: HostStateAction): boolean {
  return [
    "session.rename",
    "session.archive",
    "draft.replace",
    "transcript.edit",
    "transcript.truncate",
  ].includes(action.action.kind)
}

function normalizeTtl(value: number | undefined): number {
  const ttl = value ?? HOST_STATE_LEASE_TTL_MS
  if (!Number.isSafeInteger(ttl) || ttl <= 0)
    throw new Error("HostState lease TTL must be positive")
  return ttl
}

export function hostStateActionPayloadSize(action: HostStateAction): number {
  return new TextEncoder().encode(canonicalHostStateJson(action)).byteLength
}

/** A conversation list's preview of a message's text: the person's words, folded. */
function previewOfText(text: string | undefined): string | undefined {
  return text === undefined
    ? undefined
    : stripPromptPreamble(text).replace(/\s+/g, " ").trim().slice(0, 120)
}
