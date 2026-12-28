/**
 * Transactional state machine for two-phase thread handoff tickets.
 *
 * Manages offer freezing, capability preflight evaluation, idempotent target
 * acceptance, source/target commit proofs, and safe abort/cleanup in Dexie.
 */

import { isCanonicalSession } from "@cognia/agent-config-types/canonical-session"
import { invalidateSessionHistory } from "@/lib/sync/session-history"
import type {
  CanonicalSession,
  SessionFidelity,
} from "@cognia/agent-config-types/canonical-session"
import type {
  ThreadHandoffBlocker,
  ThreadHandoffPreflight,
  ThreadHandoffRole,
  ThreadHandoffTicket,
} from "@cognia/agent-config-types/thread-handoff"
import {
  validateThreadHandoffRefs,
  validateThreadHandoffTicket,
} from "@cognia/agent-config-types/thread-handoff"

import Dexie from "dexie"
import { computeStableDigest } from "@/lib/ai/agent/execution/fingerprint"
import { presetSatisfiesDeclared } from "@/lib/ai/agent/external/config/agent-binding"
import { settleHostDispatchByOutcome } from "@/lib/db/host-dispatch-queue"
import { getDb } from "@/lib/db/schema"
import { hasActiveRemovalLease } from "@/lib/workspace/workspace-removal"
import { isWorkspaceBeingRemoved } from "@/lib/workspace/workspace-removal-fence"
import { createSessionExecutionContext } from "@/lib/task-workspace/session-execution-context"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"
import {
  deleteUncommittedTargetSession,
  threadHandoffDeletionTables,
  ThreadHandoffConflictError,
} from "@/lib/db/thread-handoff-tickets"

function assertTicket(ticket: ThreadHandoffTicket): void {
  const errors = [...validateThreadHandoffTicket(ticket), ...validateThreadHandoffRefs(ticket)]
  if (errors.length > 0) throw new Error(`invalid thread handoff ticket: ${errors.join("; ")}`)
}

/** Optimistic concurrency guard verified when freezing a source session for handoff. */
export interface OfferThreadHandoffGuard {
  expectedTranscriptRevision?: number
  expectedMessageFingerprint?: string
}

/** Compute a deterministic digest over stored transcript rows to detect concurrent writes. */
export function computeStoredMessagesFingerprint(rows: readonly StoredMessage[]): string {
  return computeStableDigest(
    "thread-handoff-messages-v1",
    rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt,
      role: row.role,
      parts: row.parts,
      metadata: row.metadata,
    }))
  )
}

/** Freeze the source session and persist its handoff ticket in a single transaction. */
export async function offerThreadHandoff(
  proposed: ThreadHandoffTicket,
  at = Date.now(),
  guard?: OfferThreadHandoffGuard
): Promise<ThreadHandoffTicket> {
  assertTicket(proposed)
  if (proposed.role !== "source") throw new Error("thread_handoff_offer requires source role")
  const db = getDb()
  return db.transaction(
    "rw",
    [db.threadHandoffTickets, db.sessions, db.messages, db.projects],
    async () => {
      const existing = await db.threadHandoffTickets.get([proposed.ticketId, "source"])
      if (existing) return existing
      if (proposed.state !== "preparing") {
        throw new Error("thread_handoff_offer requires a preparing ticket")
      }
      const session = await db.sessions.get(proposed.source.sessionId)
      if (!session) throw new Error("thread_handoff_source_session_not_found")
      if (session.collaboration)
        throw new Error("thread_handoff_shared_session_requires_executor_transfer")
      // A conversation whose workspace is being removed is about to move or go
      //; freezing it for a handoff now would strand the ticket.
      const sourceProject = session.projectId ? await db.projects.get(session.projectId) : undefined
      if (isWorkspaceBeingRemoved(session.projectId) || hasActiveRemovalLease(sourceProject, at))
        throw new Error("thread_handoff_source_workspace_removing")
      if (session.handoffLock && session.handoffLock.ticketId !== proposed.ticketId) {
        throw new Error("thread_handoff_source_already_locked")
      }
      if (
        guard?.expectedTranscriptRevision !== undefined &&
        (session.transcriptRevision ?? 0) !== guard.expectedTranscriptRevision
      ) {
        throw new Error("thread_handoff_source_transcript_changed")
      }
      if (guard?.expectedMessageFingerprint !== undefined) {
        const currentRows = await db.messages
          .where("[sessionId+createdAt]")
          .between([session.id, Dexie.minKey], [session.id, Dexie.maxKey])
          .toArray()
        if (computeStoredMessagesFingerprint(currentRows) !== guard.expectedMessageFingerprint) {
          throw new Error("thread_handoff_source_transcript_changed")
        }
      }

      const frozen: ThreadHandoffTicket = {
        ...proposed,
        state: "frozen",
        updatedAt: at,
        history: [...proposed.history, { state: "frozen", at, actor: proposed.source.hostRef }],
      }
      assertTicket(frozen)
      await db.threadHandoffTickets.add(frozen)
      await db.sessions.update(session.id, {
        handoffLock: {
          ticketId: frozen.ticketId,
          state: "frozen",
          targetHostRef: frozen.target.hostRef,
          targetSessionId: frozen.target.sessionId,
          at,
        },
        updatedAt: at,
      })
      return frozen
    }
  )
}

/** Local host capabilities, models, workspaces, and attachments inspected during preflight. */
export interface ThreadHandoffPreflightEnvironment {
  capabilities: string[]
  hostOperations: Array<{ feature: string; operation?: string }>
  providerRefs: string[]
  models: string[]
  credentialProfileRefs: string[]
  workspaceRefs: string[]
  attachmentRefs: string[]
  protocolVersion: number
  nativeRuntimeAvailable: boolean
  /** Portable runtimes locally runnable on this target (used for engine match disclosure). */
  availableRuntimes?: Array<{ kind: "builtin" | "external"; family: string; agentId?: string }>
  /** Local character ids installed on this target (used for character binding disclosure). */
  characterIds?: string[]
}

/** Evaluate whether the target environment satisfies a handoff ticket's requirements and report blockers or degradations. */
export function preflightThreadHandoff(
  ticket: ThreadHandoffTicket,
  environment: ThreadHandoffPreflightEnvironment,
  checkedAt = Date.now()
): ThreadHandoffPreflight {
  assertTicket(ticket)
  const blockers: ThreadHandoffBlocker[] = []
  const missing = (
    required: readonly string[],
    available: readonly string[],
    kind: ThreadHandoffBlocker["kind"]
  ): void => {
    for (const ref of required) {
      if (!available.includes(ref)) blockers.push({ kind, ref, severity: "blocking" })
    }
  }

  missing(ticket.requirements.capabilities, environment.capabilities, "capability-missing")
  missing(ticket.requirements.providerRefs, environment.providerRefs, "provider-unavailable")
  missing(ticket.requirements.models, environment.models, "model-unavailable")
  missing(
    ticket.requirements.credentialProfileRefs,
    environment.credentialProfileRefs,
    "credential-missing"
  )
  for (const operation of ticket.requirements.hostOperations) {
    const supported = environment.hostOperations.some(
      (candidate) =>
        candidate.feature === operation.feature &&
        (operation.operation === undefined || candidate.operation === operation.operation)
    )
    if (!supported) {
      blockers.push({
        kind: "host-operation-missing",
        ref: operation.operation
          ? `${operation.feature}:${operation.operation}`
          : operation.feature,
        severity: "blocking",
      })
    }
  }
  if (
    ticket.requirements.minProtocolVersion !== undefined &&
    environment.protocolVersion < ticket.requirements.minProtocolVersion
  ) {
    blockers.push({
      kind: "protocol-incompatible",
      ref: String(ticket.requirements.minProtocolVersion),
      severity: "blocking",
    })
  }
  if (
    ticket.project.workspaceRef &&
    !environment.workspaceRefs.includes(ticket.project.workspaceRef)
  ) {
    blockers.push({
      kind: "workspace-unavailable",
      ref: ticket.project.workspaceRef,
      severity: "blocking",
    })
  }
  for (const attachment of ticket.attachments) {
    const ref = attachment.ref ?? attachment.attachmentId
    if (!environment.attachmentRefs.includes(ref)) {
      blockers.push({ kind: "attachment-unresolvable", ref, severity: "blocking" })
    }
  }

  let achievableFidelity: SessionFidelity = ticket.continuation.fidelity
  if (ticket.continuation.sdkSessionId && !environment.nativeRuntimeAvailable) {
    achievableFidelity = ticket.continuation.seedTranscript ? "contextual" : "unsupported"
    blockers.push({
      kind: "host-operation-missing",
      ref: `runtime:${ticket.continuation.sourceRuntime}`,
      severity: achievableFidelity === "unsupported" ? "blocking" : "degraded",
      detail:
        achievableFidelity === "contextual"
          ? "Native runtime handle is unavailable; continuation will use the seed transcript."
          : "Native runtime handle is unavailable and no seed transcript was provided.",
    })
  }
  if (
    ticket.continuation.runtimeFamily &&
    ticket.continuation.runtimeKind &&
    environment.availableRuntimes !== undefined
  ) {
    const requestedFamily = ticket.continuation.runtimeFamily
    const requestedKind = ticket.continuation.runtimeKind
    const matched = environment.availableRuntimes.some((candidate) => {
      if (candidate.kind !== requestedKind) return false
      return requestedKind === "builtin"
        ? candidate.family === requestedFamily
        : presetSatisfiesDeclared(requestedFamily, candidate.family)
    })
    if (!matched) {
      blockers.push({
        kind: "host-operation-missing",
        ref: `runtime:${requestedFamily}`,
        severity: "degraded",
        detail: `Requested execution engine (${requestedFamily}) is unavailable on this host; continuation will fall back to this host's available engine.`,
      })
    }
  }
  if (ticket.continuation.characterId && environment.characterIds !== undefined) {
    if (!environment.characterIds.includes(ticket.continuation.characterId)) {
      blockers.push({
        kind: "capability-missing",
        ref: `character:${ticket.continuation.characterId}`,
        severity: "degraded",
        detail: `Character (${ticket.continuation.characterId}) is not installed on this host; continuation will proceed without that character binding.`,
      })
    }
  }

  return {
    ok: blockers.every((blocker) => blocker.severity !== "blocking"),
    blockers,
    achievableFidelity,
    checkedAt,
  }
}

/** Payload submitted to the target host to accept an offered thread handoff. */
export interface AcceptThreadHandoffInput {
  ticket: ThreadHandoffTicket
  envelope: CanonicalSession
}

/** Proof returned by the target host confirming the handoff session was imported and locked. */
export interface AcceptedThreadHandoffProof {
  ticketId: string
  state: "accepted"
  targetHostRef: string
  targetSessionId: string
  sequenceDigest: string
}

/**
 * Target workspace and working directory resolved locally on the receiving host
 * for filing the continued session.
 */
export interface ThreadHandoffWorkspaceBinding {
  workspace?: {
    projectId: string
    /** The workspace's primary folder as this host has it recorded. */
    root?: { id?: string; path: string }
    environment?: EnvironmentChoice
  }
  /** The checkout the working copy became here, instead of the workspace's folder. */
  workingDir?: string
}

/** Verify integrity, import the canonical session on the target host, and transition the target ticket to accepted. */
export async function acceptThreadHandoff(
  input: AcceptThreadHandoffInput,
  deps: {
    now?: number
    importSession: (envelope: CanonicalSession, sessionId: string) => Promise<void>
    workspaceBinding?: ThreadHandoffWorkspaceBinding
  }
): Promise<{ ticket: ThreadHandoffTicket; proof: AcceptedThreadHandoffProof }> {
  assertTicket(input.ticket)
  if (
    !isCanonicalSession(input.envelope) ||
    input.envelope.header.sequenceDigest !== input.ticket.continuation.sequenceDigest
  ) {
    throw new Error("thread_handoff_envelope_integrity_failed")
  }
  const files = input.envelope.turns
    .flatMap((turn) => [
      ...(turn.parts ?? []),
      ...(turn.toolCalls ?? []).flatMap((call) => call.attachments ?? []),
    ])
    .filter((part) => part.type === "file")
  for (const file of files) {
    if (
      !input.ticket.attachments.some(
        (attachment) =>
          (attachment.ref === file.uri || attachment.attachmentId === file.uri) &&
          attachment.digest === file.digest &&
          attachment.byteLength === file.size
      )
    ) {
      throw new Error("thread_handoff_attachment_manifest_mismatch")
    }
  }
  if (input.ticket.role !== "target") throw new Error("thread_handoff_accept requires target role")
  if (!input.ticket.preflight?.ok) throw new Error("thread_handoff_preflight_blocked")
  const at = deps.now ?? Date.now()
  const sessionId = input.ticket.target.sessionId ?? `handoff-${input.ticket.ticketId}`
  const db = getDb()
  // Claim the target row in ONE transaction. Reading and then adding across
  // two awaits let a concurrent accept (a retry fired while the first was still
  // inside `importSession`) see no row, and the loser's `add()` then rejected
  // with a raw Dexie ConstraintError instead of taking the idempotent path.
  // Check an already-accepted/committed target BEFORE enforcing TTL so a
  // post-TTL retry can recover its existing acceptance proof (ADR-0103 / ADV07).
  const existing = await db.transaction("rw", db.threadHandoffTickets, async () => {
    const current = await db.threadHandoffTickets.get([input.ticket.ticketId, "target"])
    if (current) return current
    if (input.ticket.expiresAt <= at) throw new Error("thread_handoff_offer_expired")
    const preparing: ThreadHandoffTicket = {
      ...input.ticket,
      role: "target",
      state: "preparing",
      target: { ...input.ticket.target, sessionId },
      updatedAt: at,
    }
    assertTicket(preparing)
    await db.threadHandoffTickets.add(preparing)
    return preparing
  })
  if (
    existing.continuation.sequenceDigest !== input.ticket.continuation.sequenceDigest ||
    existing.target.hostRef !== input.ticket.target.hostRef ||
    existing.source.sessionId !== input.ticket.source.sessionId
  ) {
    throw new Error("thread_handoff_ticket_identity_mismatch")
  }
  if (existing.state === "accepted" || existing.state === "committed") {
    return {
      ticket: existing,
      proof: acceptedProof(existing, existing.target.sessionId ?? sessionId),
    }
  }
  if (input.ticket.expiresAt <= at || existing.expiresAt <= at) {
    throw new Error("thread_handoff_offer_expired")
  }

  if (existing.state !== "preparing" && existing.state !== "frozen") {
    throw new ThreadHandoffConflictError(existing, "accepted")
  }
  await deps.importSession(input.envelope, sessionId)
  let deletedOnAbort = false
  const outcome = await db.transaction(
    "rw",
    threadHandoffDeletionTables(db),
    async (): Promise<{ ok: true; ticket: ThreadHandoffTicket } | { ok: false; error: Error }> => {
      const current = await db.threadHandoffTickets.get([input.ticket.ticketId, "target"])
      if (!current) return { ok: false, error: new Error("thread_handoff_target_ticket_missing") }
      if (current.state === "accepted" || current.state === "committed") {
        return { ok: true, ticket: current }
      }
      if (current.state !== "preparing" && current.state !== "frozen") {
        // Close the ADV02 race where a concurrent sweep/abort retired the
        // ticket while `importSession` was writing the frozen target copy.
        if (await deleteUncommittedTargetSession(db, current)) deletedOnAbort = true
        return { ok: false, error: new ThreadHandoffConflictError(current, "accepted") }
      }
      const commitAt = deps.now ?? Date.now()
      if (current.expiresAt <= commitAt) {
        if (await deleteUncommittedTargetSession(db, current)) deletedOnAbort = true
        return { ok: false, error: new Error("thread_handoff_offer_expired") }
      }
      const history = [...current.history]
      if (current.state === "preparing") {
        history.push({ state: "frozen", at: commitAt, actor: current.target.hostRef })
      }
      history.push({ state: "accepted", at: commitAt, actor: current.target.hostRef })
      const next: ThreadHandoffTicket = {
        ...current,
        state: "accepted",
        target: { ...current.target, sessionId },
        updatedAt: commitAt,
        history,
      }
      const binding = deps.workspaceBinding
      const updated = await db.sessions.update(sessionId, {
        handoffLock: {
          ticketId: next.ticketId,
          state: "frozen",
          targetHostRef: next.target.hostRef,
          targetSessionId: sessionId,
          at: commitAt,
        },
        ...(binding ? continuedIn(sessionId, binding, commitAt) : {}),
        updatedAt: commitAt,
      })
      if (updated !== 1) {
        return { ok: false, error: new Error("thread_handoff_imported_session_missing") }
      }
      const projectId = binding?.workspace?.projectId
      if (projectId) {
        await db.messages.where("sessionId").equals(sessionId).modify({ projectId })
      }
      await db.threadHandoffTickets.put(next)
      return { ok: true, ticket: next }
    }
  )
  if (!outcome.ok) {
    if (deletedOnAbort) invalidateSessionHistory(sessionId)
    throw outcome.error
  }
  const accepted = outcome.ticket
  return { ticket: accepted, proof: acceptedProof(accepted, sessionId) }
}

/** The workspace, folder and environment of the continued conversation's row. */
function continuedIn(
  sessionId: string,
  { workspace, workingDir }: ThreadHandoffWorkspaceBinding,
  now: number
): Partial<Pick<ChatSession, "projectId" | "workingDir" | "executionContext">> {
  const projectRoot = workingDir ?? workspace?.root?.path
  return {
    ...(workspace ? { projectId: workspace.projectId } : {}),
    ...(workingDir ? { workingDir } : {}),
    // The environment is read from here at every turn.
    ...(workspace && projectRoot
      ? {
          executionContext: createSessionExecutionContext({
            sessionId,
            projectId: workspace.projectId,
            projectRoot,
            ...(workspace.root?.id ? { rootId: workspace.root.id } : {}),
            ...(workspace.environment && workspace.environment.kind !== "default"
              ? { environment: workspace.environment }
              : {}),
            requestedLocation: "local",
            isGitRepository: false,
            now,
          }),
        }
      : {}),
  }
}

function acceptedProof(ticket: ThreadHandoffTicket, sessionId: string): AcceptedThreadHandoffProof {
  return {
    ticketId: ticket.ticketId,
    state: "accepted",
    targetHostRef: ticket.target.hostRef,
    targetSessionId: sessionId,
    sequenceDigest: ticket.continuation.sequenceDigest,
  }
}

/** Proof returned by the source host confirming ownership transfer was committed. */
export interface SourceCommitProof {
  ticketId: string
  state: "committed"
  sourceHostRef: string
  sourceSessionId: string
  sequenceDigest: string
}

/** Input payload for committing either the source or target side of a handoff ticket. */
export type CommitThreadHandoffInput =
  | {
      ticketId: string
      role: "source"
      at?: number
      acceptedProof: AcceptedThreadHandoffProof
    }
  | {
      ticketId: string
      role: "target"
      at?: number
      sourceCommitProof: SourceCommitProof
    }

/**
 * Commit a source or target handoff ticket after verifying the peer's phase proof.
 *
 * A source commit settles the offer's delivery row in the same transaction. The
 * target may accept in time and prove it after the row's own deadline passed.
 */
export async function commitThreadHandoff(input: CommitThreadHandoffInput): Promise<{
  ticket: ThreadHandoffTicket
  proof: SourceCommitProof | { state: "committed" }
  /** The delivery had been reported as failed before this commit arrived. */
  correctedDeliveryFailure?: boolean
}> {
  const at = input.at ?? Date.now()
  const db = getDb()
  let correctedDeliveryFailure = false
  const stores = [db.threadHandoffTickets, db.sessions, db.hostDispatchQueue]
  const result = await db.transaction("rw", stores, async () => {
    const current = await db.threadHandoffTickets.get([input.ticketId, input.role])
    if (!current) throw new Error("thread_handoff_ticket_not_found")
    if (input.role === "source" && (current.state === "committed" || current.state === "frozen")) {
      // Rolled back with everything else when the proof below does not hold.
      const settled = await settleHostDispatchByOutcome(current.ticketId, { kind: "succeeded" }, at)
      correctedDeliveryFailure = settled.correctedFailure
    }
    if (current.state === "committed") {
      return {
        ticket: current,
        proof: input.role === "source" ? sourceProof(current) : { state: "committed" as const },
      }
    }

    if (input.role === "source") {
      if (current.state === "aborted") {
        throw new ThreadHandoffConflictError(current, "committed")
      }
      const proof = input.acceptedProof
      if (
        current.state !== "frozen" ||
        proof.ticketId !== current.ticketId ||
        proof.state !== "accepted" ||
        proof.targetHostRef !== current.target.hostRef ||
        (current.target.sessionId !== undefined &&
          proof.targetSessionId !== current.target.sessionId) ||
        proof.sequenceDigest !== current.continuation.sequenceDigest
      ) {
        throw new Error("thread_handoff_accepted_proof_invalid")
      }
      const committed: ThreadHandoffTicket = {
        ...current,
        state: "committed",
        target: { ...current.target, sessionId: proof.targetSessionId },
        updatedAt: at,
        history: [
          ...current.history,
          { state: "accepted", at, actor: proof.targetHostRef },
          { state: "committed", at, actor: current.source.hostRef },
        ],
      }
      await db.sessions.update(current.source.sessionId, {
        handoffLock: {
          ticketId: current.ticketId,
          state: "committed",
          targetHostRef: current.target.hostRef,
          targetSessionId: proof.targetSessionId,
          at,
        },
        updatedAt: at,
      })
      await db.threadHandoffTickets.put(committed)
      return { ticket: committed, proof: sourceProof(committed) }
    }

    const proof = input.sourceCommitProof
    if (
      current.state !== "accepted" ||
      proof.ticketId !== current.ticketId ||
      proof.state !== "committed" ||
      proof.sourceHostRef !== current.source.hostRef ||
      proof.sourceSessionId !== current.source.sessionId ||
      proof.sequenceDigest !== current.continuation.sequenceDigest
    ) {
      throw new Error("thread_handoff_commit_proof_invalid")
    }
    const committed: ThreadHandoffTicket = {
      ...current,
      state: "committed",
      updatedAt: at,
      history: [...current.history, { state: "committed", at, actor: current.target.hostRef }],
    }
    const sessionId = current.target.sessionId
    if (!sessionId) throw new Error("thread_handoff_target_session_missing")
    await db.sessions.update(sessionId, { handoffLock: undefined, updatedAt: at })
    await db.threadHandoffTickets.put(committed)
    return { ticket: committed, proof: { state: "committed" as const } }
  })
  invalidateSessionHistory(result.ticket.source.sessionId)
  if (result.ticket.target.sessionId) invalidateSessionHistory(result.ticket.target.sessionId)
  return correctedDeliveryFailure ? { ...result, correctedDeliveryFailure } : result
}

/** The commit proof a committed source ticket stands for, wherever it was read from. */
export function sourceProof(ticket: ThreadHandoffTicket): SourceCommitProof {
  return {
    ticketId: ticket.ticketId,
    state: "committed",
    sourceHostRef: ticket.source.hostRef,
    sourceSessionId: ticket.source.sessionId,
    sequenceDigest: ticket.continuation.sequenceDigest,
  }
}

/**
 * What is known of the target's copy when a source is given back.
 *
 * `unconfirmed` is a person's decision (ADR-0103 operator review), never a
 * timer's and never a peer's: the target could not be asked. It still leaves
 * one writable copy, because a target unlocks only on a source commit and an
 * aborted source can no longer commit. What it leaves is a read-only copy that
 * the target removes when it next learns the source's state.
 */
export type ThreadHandoffPeerDisposition = "not-accepted" | "deleted" | "unconfirmed"

/** Input payload for aborting an uncommitted source or target handoff ticket. */
export interface AbortThreadHandoffInput {
  ticketId: string
  role: ThreadHandoffRole
  at?: number
  peerDisposition?: ThreadHandoffPeerDisposition
}

/**
 * Abort an uncommitted handoff ticket, unlocking the source session or deleting
 * the uncommitted target copy. An aborted source calls its delivery off in the
 * same transaction, or the offer that was just refused would be sent again.
 */
export async function abortThreadHandoff(
  input: AbortThreadHandoffInput
): Promise<ThreadHandoffTicket> {
  const at = input.at ?? Date.now()
  const db = getDb()
  let deletedTargetSessionId: string | undefined
  const stores = [...threadHandoffDeletionTables(db), db.hostDispatchQueue]
  const ticket = await db.transaction("rw", stores, async () => {
    const current = await db.threadHandoffTickets.get([input.ticketId, input.role])
    if (!current) throw new Error("thread_handoff_ticket_not_found")
    if (input.role === "source" && current.state !== "committed") {
      await settleHostDispatchByOutcome(
        current.ticketId,
        { kind: "called-off", code: "handoff_aborted" },
        at
      )
    }
    if (current.state === "aborted") {
      // Idempotent cleanup: an interrupted import swept or aborted before
      // `accepted` may still have a frozen target copy in `db.sessions` (ADV02).
      if (input.role === "target" && (await deleteUncommittedTargetSession(db, current))) {
        deletedTargetSessionId = current.target.sessionId
      }
      return current
    }
    if (current.state === "committed") throw new ThreadHandoffConflictError(current, "aborted")
    if (current.state === "frozen" && input.role === "source" && !input.peerDisposition) {
      throw new Error("thread_handoff_abort requires proof that the target did not accept")
    }
    if (current.state === "accepted") {
      if (input.role !== "target" || input.peerDisposition !== "deleted") {
        throw new Error("thread_handoff_abort requires proof that the target copy was deleted")
      }
      if (await deleteUncommittedTargetSession(db, current, { force: true })) {
        deletedTargetSessionId = current.target.sessionId
      }
    } else if (input.role === "target") {
      if (await deleteUncommittedTargetSession(db, current)) {
        deletedTargetSessionId = current.target.sessionId
      }
    }

    const aborted: ThreadHandoffTicket = {
      ...current,
      state: "aborted",
      updatedAt: at,
      history: [
        ...current.history,
        { state: "aborted", at, actor: input.role, note: input.peerDisposition },
      ],
    }
    if (input.role === "source") {
      await db.sessions.update(current.source.sessionId, {
        handoffLock: undefined,
        updatedAt: at,
      })
    }
    await db.threadHandoffTickets.put(aborted)
    return aborted
  })
  if (deletedTargetSessionId) invalidateSessionHistory(deletedTargetSessionId)
  return ticket
}

/**
 * Record on the target that an offer was turned down, before the source is told.
 *
 * Without the record a repeat of the same offer, already on its way or sent
 * again because the refusal never arrived, asks the person the same question.
 * It is also what makes "not accepted" lasting: acceptance refuses an aborted
 * ticket.
 */
export async function declineThreadHandoff(
  offered: ThreadHandoffTicket,
  at = Date.now()
): Promise<ThreadHandoffTicket> {
  assertTicket(offered)
  if (offered.role !== "target") throw new Error("thread_handoff_decline requires target role")
  const db = getDb()
  const recorded = await db.transaction("rw", db.threadHandoffTickets, async () => {
    if (await db.threadHandoffTickets.get([offered.ticketId, "target"])) return undefined
    const declined: ThreadHandoffTicket = {
      ...offered,
      state: "aborted",
      updatedAt: at,
      history: [...offered.history, { state: "aborted", at, actor: "target", note: "declined" }],
    }
    await db.threadHandoffTickets.add(declined)
    return declined
  })
  // An acceptance that was interrupted left a row, and maybe a copy to remove.
  return recorded ?? abortThreadHandoff({ ticketId: offered.ticketId, role: "target", at })
}
