/**
 * Standalone mobile receiver flow for inbound companion thread handoffs.
 *
 * Downloads and verifies canonical attachments, runs local preflight checks,
 * imports the handed-off session, and completes the two-phase commit with the source host.
 */

import type { CanonicalSession } from "@cognia/agent-config-types/canonical-session"
import type {
  ThreadHandoffPreflight,
  ThreadHandoffTicket,
} from "@cognia/agent-config-types/thread-handoff"

import { localThreadHandoffAttachmentRefs, receiveThreadHandoffAttachments } from "./attachments"
import { withLocalFileRefs } from "@/lib/db/message-media-versions"
import { transport } from "@/lib/tauri/transport-instance"
import {
  importHandoffSession,
  canonicalTurnToHandoffMessage,
  resolveHandoffTargetContinuation,
} from "@/lib/chat/import-handoff-session"
import { getDb } from "@/lib/db/schema"
import { getThreadHandoffTicket } from "@/lib/db/thread-handoff-tickets"
import { issueHostAdminLease } from "@/lib/tauri/admin-lease"

import { ThreadHandoffClient } from "./client"
import {
  buildThreadHandoffPreflightEnvironment,
  resolveThreadHandoffWorkspaceBinding,
  type ThreadHandoffBindingSources,
} from "./host-dispatch"
import type { ThreadHandoffOfferFrame } from "./orchestrator"
import {
  abortThreadHandoff,
  acceptThreadHandoff,
  commitThreadHandoff,
  declineThreadHandoff,
  preflightThreadHandoff,
  sourceProof,
  type AcceptedThreadHandoffProof,
  type SourceCommitProof,
  type ThreadHandoffPreflightEnvironment,
  type ThreadHandoffWorkspaceBinding,
} from "./service"

/** Inbound mobile handoff offer paired with its locally evaluated preflight result. */
export interface PreparedInboundThreadHandoff {
  frame: ThreadHandoffOfferFrame
  ticket: ThreadHandoffTicket
  preflight: ThreadHandoffPreflight
}

type SourceClient = Pick<ThreadHandoffClient, "status" | "abort">

/** The device the conversation was on has taken it back; nothing of it stays here. */
export class ThreadHandoffWithdrawnError extends Error {
  constructor() {
    super("thread_handoff_withdrawn")
    this.name = "ThreadHandoffWithdrawnError"
  }
}

/**
 * Turn an offer down. The refusal is recorded here first, so it holds when the
 * source cannot be reached now: a repeat of the offer is answered with it, and
 * so is the next comparison in {@link settleInboundThreadHandoffs}.
 */
export async function declineInboundThreadHandoff(
  ticket: ThreadHandoffTicket,
  client: SourceClient = new ThreadHandoffClient()
): Promise<"source-told" | "recorded"> {
  const declined = await declineThreadHandoff(ticket)
  try {
    await tellSourceDeclined(declined, client)
    return "source-told"
  } catch {
    return "recorded"
  }
}

const SOURCE_TOLD = "source told"

async function tellSourceDeclined(
  declined: ThreadHandoffTicket,
  client: SourceClient
): Promise<void> {
  await client.abort(declined.ticketId, "source", "not-accepted")
  await getDb().threadHandoffTickets.put({
    ...declined,
    history: [
      ...declined.history,
      { state: "aborted", at: Date.now(), actor: "target", note: SOURCE_TOLD },
    ],
  })
}

/**
 * Compare this phone's open handoffs with the device they came from.
 *
 * The source decides: a copy accepted here stays read-only until the source
 * commits, and is deleted when the source has taken the conversation back. A
 * source still waiting is left to the person, whose consent its commit needs.
 */
export async function settleInboundThreadHandoffs(
  client: SourceClient = new ThreadHandoffClient(),
  now = Date.now()
): Promise<void> {
  const open = await getDb()
    .threadHandoffTickets.filter(
      (ticket) =>
        ticket.role === "target" &&
        (ticket.state === "accepted" ||
          (ticket.state === "aborted" &&
            ticket.expiresAt > now &&
            ticket.history.at(-1)?.note !== SOURCE_TOLD))
    )
    .toArray()
  const failures: unknown[] = []
  for (const ticket of open) {
    try {
      if (ticket.state === "aborted") await tellSourceDeclined(ticket, client)
      else await settleAccepted(ticket, client)
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw failures[0]
}

/** Follow the source's decision for one accepted copy. `undefined` while it has made none. */
async function settleAccepted(
  ticket: ThreadHandoffTicket,
  client: SourceClient
): Promise<ThreadHandoffTicket | undefined> {
  const source = await client.status(ticket.ticketId, "source")
  if (source?.state === "aborted") {
    return abortThreadHandoff({
      ticketId: ticket.ticketId,
      role: "target",
      peerDisposition: "deleted",
    })
  }
  if (source?.state !== "committed") return undefined
  const committed = await commitThreadHandoff({
    ticketId: ticket.ticketId,
    role: "target",
    sourceCommitProof: sourceProof(source),
  })
  return committed.ticket
}

/**
 * Ask the source to commit. When it will not, its state says why: a source that
 * was taken back while this phone was accepting ends the handoff here too.
 */
async function commitAtSource(
  ticket: ThreadHandoffTicket,
  commit: () => Promise<{ proof: SourceCommitProof }>
): Promise<SourceCommitProof> {
  try {
    return (await commit()).proof
  } catch (error) {
    const settled = await settleAccepted(ticket, new ThreadHandoffClient()).catch(() => undefined)
    if (settled?.state === "aborted") throw new ThreadHandoffWithdrawnError()
    if (settled?.state === "committed") return sourceProof(settled)
    throw error
  }
}

/**
 * Fetch attachments and run local preflight for an inbound mobile handoff offer.
 * Null when it is addressed elsewhere or this phone has already answered it.
 */
export async function prepareInboundThreadHandoff(
  frame: ThreadHandoffOfferFrame,
  ownDeviceId: string,
  dependencies: {
    environment?: (ticket: ThreadHandoffTicket) => Promise<ThreadHandoffPreflightEnvironment>
    source?: SourceClient
    now?: () => number
  } = {}
): Promise<PreparedInboundThreadHandoff | null> {
  if (
    frame.ticket.role !== "target" ||
    frame.ticket.target.kind !== "mobile" ||
    frame.ticket.target.hostRef !== ownDeviceId
  ) {
    return null
  }
  const answered = await getThreadHandoffTicket(frame.ticket.ticketId, "target")
  if (answered?.state === "committed") return null
  if (answered?.state === "aborted") {
    // The source is still asking, so it has not heard. The Host sends the
    // offer again when this fails as well.
    await tellSourceDeclined(answered, dependencies.source ?? new ThreadHandoffClient())
    return null
  }
  if (!dependencies.environment) await receiveThreadHandoffAttachments(frame.ticket, transport)
  const environment = await (dependencies.environment ?? buildThreadHandoffPreflightEnvironment)(
    frame.ticket
  )
  const preflight = preflightThreadHandoff(
    frame.ticket,
    environment,
    dependencies.now?.() ?? Date.now()
  )
  return {
    frame,
    preflight,
    ticket: { ...frame.ticket, preflight },
  }
}

async function importCanonicalSession(
  envelope: CanonicalSession,
  sessionId: string,
  handoffLock: import("@cognia/agent-config-types").ChatSession["handoffLock"],
  ticket: ThreadHandoffTicket,
  workspaceBinding?: ThreadHandoffWorkspaceBinding
): Promise<void> {
  const { continuation } = ticket
  // File parts point at the bytes the receive verified, which may sit under a
  // version key rather than the source's key (ADR-0262, audit F03).
  const [attachmentRefs, resolvedContinuation] = await Promise.all([
    localThreadHandoffAttachmentRefs(ticket),
    resolveHandoffTargetContinuation(continuation),
  ])
  // The marker is written by the import itself, not patched on afterwards:
  // a retry (the first accept crashed between the import and the ticket
  // transaction) must recognise its own row as a prior handoff, or the
  // collision guard diverts to a fresh id and the accept can never complete.
  const imported = await importHandoffSession({
    sessionId,
    ...(workspaceBinding?.workspace ? { projectId: workspaceBinding.workspace.projectId } : {}),
    title: envelope.header.title,
    messages: envelope.turns.map((turn) => {
      const message = canonicalTurnToHandoffMessage(turn)
      return message.parts
        ? { ...message, parts: withLocalFileRefs(message.parts, attachmentRefs) }
        : message
    }),
    historicalState: envelope,
    // Preflight validates these target capabilities. Source machine paths and
    // permission modes must not become target execution authority.
    meta: resolvedContinuation,
    handoffSource: "thread-handoff",
    handoffLock,
  })
  if (imported.id !== sessionId) throw new Error("thread_handoff_target_session_collision")
}

/** Injectable dependencies for completing or resuming an inbound mobile handoff. */
export interface CompleteInboundThreadHandoffDependencies {
  importSession?: (envelope: CanonicalSession, sessionId: string) => Promise<void>
  bindingSources?: ThreadHandoffBindingSources
  issueLease?: (operations: string[]) => Promise<{ token: string }>
  commitSource?: (
    ticketId: string,
    proof: AcceptedThreadHandoffProof,
    adminLease: string
  ) => Promise<{ proof: SourceCommitProof }>
  commitTarget?: typeof commitThreadHandoff
  now?: () => number
}

/** Accept a preflighted inbound handoff, commit the source host, and unlock the imported local session. */
export async function completeInboundThreadHandoff(
  prepared: PreparedInboundThreadHandoff,
  dependencies: CompleteInboundThreadHandoffDependencies = {}
): Promise<ThreadHandoffTicket> {
  if (!prepared.preflight.ok) throw new Error("thread_handoff_preflight_blocked")
  const now = dependencies.now?.() ?? Date.now()
  // An offer can sit on this screen for longer than the source waited for it.
  const offered = await new ThreadHandoffClient().status(prepared.ticket.ticketId, "source")
  if (offered?.state === "aborted") throw new ThreadHandoffWithdrawnError()
  // Resolve and bind the requested target workspace before importing so
  // the session and all its messages land in the preflighted project rather
  // than whichever activeProjectId the mobile UI currently has selected.
  const workspaceBinding = await resolveThreadHandoffWorkspaceBinding(
    prepared.ticket,
    dependencies.bindingSources
  )
  if (
    prepared.ticket.project.workspaceRef &&
    !workspaceBinding.workspace &&
    !workspaceBinding.workingDir
  ) {
    throw new Error("thread_handoff_workspace_unavailable")
  }
  const accepted = await acceptThreadHandoff(
    { ticket: prepared.ticket, envelope: prepared.frame.envelope },
    {
      now,
      workspaceBinding,
      importSession:
        dependencies.importSession ??
        ((envelope, sessionId) =>
          importCanonicalSession(
            envelope,
            sessionId,
            {
              ticketId: prepared.ticket.ticketId,
              state: "frozen",
              targetHostRef: prepared.ticket.target.hostRef,
              targetSessionId: sessionId,
              at: now,
            },
            prepared.ticket,
            workspaceBinding
          )),
    }
  )
  const lease = await (dependencies.issueLease ?? ((ops) => issueHostAdminLease(ops)))([
    "thread_handoff_commit",
  ])
  const client = new ThreadHandoffClient()
  const commitSource =
    dependencies.commitSource ??
    ((ticketId, proof, adminLease) => client.commitSource(ticketId, proof, adminLease))
  const sourceCommitProof = await commitAtSource(accepted.ticket, () =>
    commitSource(accepted.ticket.ticketId, accepted.proof, lease.token)
  )
  const target = await (dependencies.commitTarget ?? commitThreadHandoff)({
    ticketId: accepted.ticket.ticketId,
    role: "target",
    sourceCommitProof,
    at: dependencies.now?.() ?? Date.now(),
  })
  return target.ticket
}

/** Resume the source and target commit steps for a mobile handoff already in the accepted state. */
export async function resumeAcceptedThreadHandoff(
  ticket: ThreadHandoffTicket,
  dependencies: Omit<CompleteInboundThreadHandoffDependencies, "importSession"> = {}
): Promise<ThreadHandoffTicket> {
  if (ticket.role !== "target" || ticket.state !== "accepted" || !ticket.target.sessionId) {
    throw new Error("thread_handoff_target_not_accepted")
  }
  const acceptedProof: AcceptedThreadHandoffProof = {
    ticketId: ticket.ticketId,
    state: "accepted",
    targetHostRef: ticket.target.hostRef,
    targetSessionId: ticket.target.sessionId,
    sequenceDigest: ticket.continuation.sequenceDigest,
  }
  const lease = await (dependencies.issueLease ?? ((ops) => issueHostAdminLease(ops)))([
    "thread_handoff_commit",
  ])
  const client = new ThreadHandoffClient()
  const commitSource =
    dependencies.commitSource ??
    ((ticketId, proof, adminLease) => client.commitSource(ticketId, proof, adminLease))
  const sourceCommitProof = await commitAtSource(ticket, () =>
    commitSource(ticket.ticketId, acceptedProof, lease.token)
  )
  const target = await (dependencies.commitTarget ?? commitThreadHandoff)({
    ticketId: ticket.ticketId,
    role: "target",
    sourceCommitProof,
    at: dependencies.now?.() ?? Date.now(),
  })
  return target.ticket
}
