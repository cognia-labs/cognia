/**
 * Host-side synchronization service for mirrored chat state and remote actions.
 *
 * Manages action batching, retry backoff, runtime dispatch via agent RPC,
 * session hydration, and installation of host-state sync listeners for targets.
 */
import type { Table } from "dexie"
import { personChatCapability } from "@/lib/headless/person-chat"
import { archiveSessionScratchWorkspace } from "@/lib/task-workspace/managed-workspace"
import { contextEnvironment } from "@/lib/db/project-environments"
import {
  beginPairedTurnAdmission,
  TURN_STOPPED,
} from "@/lib/work-submission/paired-turn-admissions"
import { WorkSubmissionRejectedError } from "@/lib/work-submission/service"
import {
  canonicalHostStateJson,
  hostStateDigest,
  isHostStateAction,
  isHostStateAppliedAction,
  isHostStateSnapshot,
  isHostStateStatus,
  reduceHostStateIntent,
  intentRequiresRuntimeDispatch,
  OPEN_DECISION_STATUSES,
  callerMaySubmitHostStateIntent,
  personPartitionIntentDecision,
  HOST_STATE_INTENT_KINDS,
  hostStateIntentCapability,
  type HostStateActionReceipt,
  type HostStateAction,
  type HostStateIntentKind,
  type HostStateAttachmentRef,
  type HostStateMessageBranch,
  type HostStateAppliedAction,
  type HostStateChannelState,
  type HostStateDecision,
  type HostStateDecisionKind,
  type HostStateMutation,
  type HostStateOperation,
  type HostStateQueuedMessage,
  type HostStateRecoveryStatus,
  type HostStateSnapshotRequest,
  type HostStateSnapshot,
  type HostStateStatus,
  type HostStateSubmitCaller,
  type HostStateSubmitRequest,
  type HostStateSubmitResponse,
} from "@cognia/agent-config-types/host-state"
import {
  TERMINAL_TURN_STATUSES,
  hostStateIntentRequiresLiveControl,
  isTurnErrorCode,
  reduceHostStateMutation,
} from "@cognia/agent-config-types/host-state"
import { effectiveController } from "@/lib/companion/device-presence-registry"
import { hostRefusal, hostRetryDelayMs } from "@/lib/companion/host-manifest-retry"
import {
  publishOfferedHostStateActions,
  refreshOfferedHostStateActions,
  retractOfferedHostStateActions,
} from "@/lib/sync/host-state-offered-actions"
import { sessionIndexChannel, sessionStateChannel } from "@cognia/agent-config-types/host-state"
import type { HostStateTitleGenerator } from "./host-state-title"
import type { InterruptedHostStateTurn } from "@/lib/work-submission/host-adapter"
import { isResyncNotice } from "@/lib/tauri/resync-coordinator"
import { getCompanionConfigGeneration } from "@/lib/tauri/transport-companion"
import type { Transport } from "@/lib/tauri/transport-types"
import { loggers } from "@cognia/logging"
import { createDiagnostic, type CogniaDiagnostic } from "@cognia/diagnostics"
import { diagnoseCommandError } from "@/lib/diagnostics/adapters/from-command-error"
import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"
import { isCanonicalSession } from "@cognia/agent-config-types/canonical-session"
import type { ChatSession, SendContent, StoredMessage } from "@cognia/agent-config-types"
import type { SubmittedFile } from "@/lib/chat/attachments/dispatch"
import { deviceLocalDraftFields, rejoinDraftAttachments } from "./chat-draft-projection"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import {
  hasBrowserWindow,
  hostLockManager,
  webLockClaims,
  type OwnershipClaims,
} from "@/lib/locks/ownership-claims"

import {
  HOST_STATE_LEASE_HEARTBEAT_MS,
  HOST_STATE_META_ID,
  acquireHostStateLease,
  commitHostStateAction,
  commitHostStateRuntimeProjection,
  compactSessionIndexSummaries,
  drainHostStateAsideContextRetirement,
  getHostStateAction,
  getHostStateMeta,
  getHostStateSnapshot,
  HostSessionMoveRefusedError,
  hostStateActionPayloadSize,
  listHostStateSessionChannels,
  listPendingHostStateActions,
  markHostStateBroadcast,
  markHostStateDispatch,
  markHostStateSummary,
  pruneSettledHostStateActions,
  refreshHostStateFromRemoteSessions,
  releaseHostStateLease,
  renewHostStateLease,
  ownedSessionSeed,
  validateHostStateBusinessAction,
  type HostStateActionRow,
  type HostStateEndedTurn,
  type HostStateRuntimeTurnMemory,
  type HostStateRuntimeTurnMemoryChange,
} from "./host-state-store"
import { subscribeTopic } from "@/lib/runtime/topics"
import type {} from "@/types/account-sync/events"
import { markSessionDirty } from "@/lib/chat/search/indexer"
import { removeMessageProjections } from "@/lib/db/chat-search-text"
import { dropMirroredSessions, sessionCascadeStores } from "./handlers/sessions"
import { SessionHandoffLockedError } from "@/lib/chat/session-write-guard"
import { WorkspaceRemovalInProgressError } from "@/lib/workspace/workspace-removal-fence"
import {
  hostProjectIntentRejection,
  isHostProjectIntent,
  type HostProjectIntent,
} from "./host-state-project-writes"
import { pickReferenceMetadata } from "@/lib/chat/mentions/read"
import { carryPromptPreamble, stripPromptPreamble } from "@/lib/chat/prompt-preamble"
import { instantSessionTitle, isPlaceholderTitle } from "@/lib/chat/placeholder-title"
import { refusedHostMessageId } from "@/lib/chat/refused-host-message"
import { announceFileSpaceSessionsChanged } from "@/lib/filespace/lifecycle"
import { runtimeFailureSource, type TurnFailureSource } from "@/lib/perf/turn-failure-class"
import type { OwnerTurnLineDeps } from "./host-state-turn-line"
import type { setUpHostTurnEnvironment } from "@/lib/project-environment/host-turn-setup"
import {
  hostTurnObserver,
  startHostTurnInFlightReporter,
  type DispatchedHostTurnRail,
  type HostTurnObserver,
  type HostTurnOutcome,
} from "./host-turn-observer"

const hostStateLog = loggers.sync.child("host-state")

export const HOST_STATE_ACTION_TOPIC = "host-state://action"
export const MAX_HOST_STATE_SNAPSHOT_BYTES = 512 * 1024
export const MAX_HOST_STATE_ACTION_BATCH = 50
/** Backlog ceiling while a client is not `ready`. See `bufferEvent`. */
export const MAX_BUFFERED_HOST_STATE_EVENTS = 2_000
/**
 * Whether a fenced live control arrived after its turn (see
 * `HostStateTurnFence`). A control stamped while a turn ran is refused once a
 * different turn, or none, is the active one; an unstamped control is never.
 */
function supersededTurn(
  state: Extract<HostStateChannelState, { kind: "session" }>,
  expectedTurnId: string | undefined
): boolean {
  return expectedTurnId !== undefined && state.activeTurn?.turnId !== expectedTurnId
}

/** Turn statuses a steer or follow-up can still reach. */
const LIVE_TURN_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "awaiting-decision"])

/** Failed dispatches of one action before the Host abandons it. */
export const HOST_STATE_DISPATCH_MAX_ATTEMPTS = 6
export const HOST_STATE_DISPATCH_BASE_BACKOFF_MS = 5_000
export const HOST_STATE_DISPATCH_MAX_BACKOFF_MS = 5 * 60_000
/**
 * How long a `pending` row (or a pending broadcast) may sit before the
 * periodic sweep treats it as stranded. A submit commits the row and processes
 * it moments later in the same call; the sweep must not race that.
 */
export const HOST_STATE_REDRIVE_GRACE_MS = 30_000

/** Delay before retry `attempts + 1` of a failed dispatch. */
export function hostStateDispatchBackoffMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1)
  return Math.min(
    HOST_STATE_DISPATCH_BASE_BACKOFF_MS * 2 ** exponent,
    HOST_STATE_DISPATCH_MAX_BACKOFF_MS
  )
}

/**
 * When a failed dispatch of `kind` may be attempted again.
 *
 * A queued message is the user's next turn whenever it runs, so it is retried
 * across a restart. An answer to a permission or question prompt names a
 * request only the runtime that asked can take, so it is retried while that
 * runtime (this Host generation) lives. A steer, follow-up or stop names the
 * turn running when it was sent; delivered late it would act on whatever runs
 * then, so it is never retried at all.
 */
function dispatchRetryScope(kind: HostStateIntentKind): "always" | "generation" | "never" {
  switch (kind) {
    case "message.enqueue":
      return "always"
    case "approval.respond":
    case "elicitation.respond":
      return "generation"
    default:
      return "never"
  }
}

export interface HostStateRuntimeDispatchResult {
  correlationId?: string
}

/**
 * A dispatch the Host must never attempt again: a replay that may already have
 * had effects, or a failure no retry can change. `code` is what clients see.
 */
export class HostStateDispatchAbandonedError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = "HostStateDispatchAbandonedError"
  }
}

/**
 * Dispatch failures that describe the action or the Host, not the moment: a
 * retry would fail the same way, so the action is abandoned on the first one.
 */
const TERMINAL_DISPATCH_ERRORS: readonly string[] = [
  "host_state_session_id_required",
  "host_state_session_not_found",
  "host_state_runtime_not_builtin",
  "host_state_attachment_unavailable",
  "host_state_attachment_processing_failed",
  "host_state_elicitation_not_pending",
  "host_state_runtime_action_not_required",
]

export type HostStateRuntimeDispatcher = (
  action: HostStateAction
) => Promise<HostStateRuntimeDispatchResult | void>

interface AgentRpcHostStateDispatcherDependencies {
  sendMessage?: (sessionId: string, text: string, actionId: string) => Promise<void>
  steer?: (
    sessionId: string,
    text: string,
    priority: "now" | "next",
    actionId: string
  ) => Promise<void>
  abort?: (sessionId: string, actionId: string) => Promise<void>
  resolveApproval?: (
    sessionId: string,
    requestId: string,
    decision: "allow" | "allow_always" | "deny",
    actionId: string
  ) => Promise<void>
  resolveElicitation?: (sessionId: string, requestId: string, response: unknown) => Promise<void>
  /** Where a held-back send's `queue` events go; the brain's projection by default. */
  projectRuntimeEnvelope?: (envelope: AgentEventEnvelope) => Promise<void>
  /**
   * What the owner's rail reads to keep one turn per conversation:
   * whether a turn runs, and when the runtime ends one. The Host's HostState
   * record and the sidecar's events by default.
   */
  ownerTurnLine?: (action: HostStateAction) => OwnerTurnLineDeps
  /** Runs the setup of this Host's own environment before an owner's turn. */
  setUpEnvironment?: typeof setUpHostTurnEnvironment
  /** Told which runtime runs each send, and its turn id (ADR-0259 §7). */
  turnObserver?: HostTurnObserver
}

const LINE_TURN_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "awaiting-decision",
  "stopping",
])

/**
 * The owner's rail's line on a real Host: a turn runs while the
 * conversation's HostState record holds one, whoever started it; the
 * sidecar's `session_ended` (or its exit) ends the turn the line started.
 */
function hostOwnerTurnLine(action: HostStateAction): OwnerTurnLineDeps {
  return {
    turnRunning: async () => {
      const { state } = await getHostStateSnapshot(action.channel)
      if (state.kind !== "session") return false
      return Boolean(state.activeTurn) || LINE_TURN_STATUSES.has(state.turn)
    },
    watchTurnEnds: async (sessionId, onEnd) => {
      const { onClaudeMessage } = await import("@/lib/ai/agent/execution/sidecar-client")
      return onClaudeMessage((event) => {
        if (event.type === "sidecar_exited") onEnd()
        else if (event.type === "session_ended" && event.sessionId === sessionId) onEnd()
      })
    },
  }
}

/**
 * A `queue` event the Host raises for a send it holds back until the turn
 * before it ends: a member's tool-less turn (`person-chat`), or a send on the
 * owner's rail (`host-owner`).
 */
function hostQueueEnvelope(
  hostRef: "person-chat" | "host-owner",
  sessionId: string,
  actionId: string,
  sequence: number,
  event: AgentEventEnvelope["event"]
): AgentEventEnvelope {
  return {
    schemaVersion: 1,
    eventId: `${hostRef}:${actionId}:${sequence}`,
    sequence,
    sessionId,
    runId: actionId,
    turnId: actionId,
    attemptId: actionId,
    hostRef,
    runtime: "ai-sdk",
    timestamp: new Date().toISOString(),
    event,
  }
}

/**
 * Turn a queued message's attachment refs into the content the runtime is sent.
 *
 * Reuses `buildSendContent`, the same dispatcher the desktop composer runs, so
 * a phone-uploaded PDF is extracted, redacted and token-counted exactly the way
 * a dragged-in one is — a second path here would mean a remote image was
 * downscaled differently, or a remote document skipped the PII gate.
 *
 * A ref that no longer resolves throws rather than degrading to a text-only
 * prompt. The dispatch is retried and eventually surfaces as a failed action
 * the user can see; silently sending "have a look at this screenshot" with no
 * screenshot attached is the one outcome nobody can debug.
 */
/**
 * A branched turn's prompt, from the Host's own rows: a regenerate sends its
 * question again exactly as stored, files included; an edit sends the new
 * words with the original's files, as the desktop does
 * (`hooks/chat/agent-chat-edit-regenerate.ts`). A file the row can no longer
 * send (a native video, an image whose bytes are gone) is left out and logged.
 */
async function resolveBranchTurnPrompt(
  sessionId: string,
  messageId: string,
  text: string,
  branch: HostStateMessageBranch
): Promise<{
  content: SendContent
  manifest?: import("@/lib/chat/attachments/dispatch").AttachmentManifestEntry[]
}> {
  const sourceId = branch.kind === "regenerate" ? messageId : branch.editsMessageId
  const source = await getDb().messages.get(sourceId)
  if (!source || source.sessionId !== sessionId) throw new Error("host_state_message_not_found")
  const resend = await import("@/lib/chat/attachments/resend")
  let prompt: Awaited<ReturnType<typeof resolveBranchTurnPrompt>>
  let unavailable: string[]
  if (branch.kind === "regenerate") {
    const turn = await resend.resendableUserTurn(source.parts)
    prompt = { content: turn.content }
    unavailable = turn.unavailable
  } else {
    const carried = await resend.resendableAttachments(source.parts)
    unavailable = carried.unavailable
    const edited: SendContent =
      carried.blocks.length === 0
        ? text
        : text.trim()
          ? [...carried.blocks, { type: "text" as const, text }]
          : carried.blocks
    // The typed text goes with the original's envelope too: the references
    // the question was asked about, the snapshot the person approved.
    prompt = {
      content: carryPromptPreamble(source.parts, edited, carried.manifest.length),
      ...(carried.blocks.length > 0 ? { manifest: carried.manifest } : {}),
    }
  }
  if (unavailable.length > 0)
    hostStateLog.warn("branched turn could not resend every file", {
      sessionId,
      messageId,
      unavailable: unavailable.length,
    })
  return prompt
}

async function resolveOutboundAttachments(
  sessionId: string,
  text: string,
  attachments: readonly HostStateAttachmentRef[]
): Promise<{
  content: SendContent
  manifest?: import("@/lib/chat/attachments/dispatch").AttachmentManifestEntry[]
}> {
  const refs = attachments.filter(
    (attachment) => typeof attachment.ref === "string" && attachment.ref.length > 0
  )
  if (refs.length === 0) return { content: text }
  const [{ resolveAttachmentRef }, { buildSendContent }, { bytesToDataUrl }] = await Promise.all([
    import("@/lib/db/session-attachment-uploads"),
    import("@/lib/chat/attachments/dispatch"),
    import("@/lib/utils/image-bytes"),
  ])
  const files: SubmittedFile[] = []
  for (const attachment of refs) {
    const row = await resolveAttachmentRef(attachment.ref!, { sessionId })
    if (!row?.bytes) throw new Error("host_state_attachment_unavailable")
    files.push({
      id: attachment.ref!,
      url: bytesToDataUrl(row.bytes, row.mediaType),
      mediaType: row.mediaType,
      filename: row.name,
    })
  }
  const built = await buildSendContent(text, files)
  if (built.rejected.length) throw new Error("host_state_attachment_processing_failed")
  const { putSessionAsset } = await import("@/lib/db/session-assets")
  const saved = new Set<string>()
  for (const entry of built.manifest) {
    if (
      !entry?.original ||
      !entry.extractedContent ||
      saved.has(entry.extractedContent.attachmentId)
    )
      continue
    await putSessionAsset({
      sessionId,
      assetId: entry.extractedContent.attachmentId,
      blob: entry.original,
      filename: entry.filename,
      mediaType: entry.mediaType,
      extractedContent: entry.extractedContent,
    })
    saved.add(entry.extractedContent.attachmentId)
  }
  return { content: built.content, manifest: built.manifest }
}

/**
 * The runtime has the files the refs name. An owner's staging copy is dead
 * weight now and is released. A member's turn (`holdUntilSettled`, its work
 * submission) keeps the bytes until it settles (ADR-0253 §9 G25): a Host
 * restart retries the turn from the same refs, and the settlement releases
 * them (`releaseSettledSubmissionAttachments`).
 */
async function releaseHandedOffAttachments(
  attachments: readonly HostStateAttachmentRef[],
  holdUntilSettled: string | null
): Promise<void> {
  const refs = attachments
    .map((attachment) => attachment.ref)
    .filter((ref): ref is string => typeof ref === "string" && ref.length > 0)
  if (refs.length === 0) return
  const store = await import("@/lib/db/session-attachment-uploads")
  if (holdUntilSettled) await store.holdAttachmentRefs(refs, holdUntilSettled)
  else await store.consumeAttachmentRefs(refs)
}

/**
 * Adapter from HostState intents into the existing Agent RPC v2 command set.
 * The Host action id is always reused as the runtime command id so recovery
 * after a ledger commit cannot execute the same turn or decision twice.
 */
export function createAgentRpcHostStateDispatcher(
  dependencies: AgentRpcHostStateDispatcherDependencies = {}
): HostStateRuntimeDispatcher {
  return async (action) => {
    const sessionId = action.sessionId
    if (!sessionId) throw new Error("host_state_session_id_required")
    switch (action.action.kind) {
      case "message.enqueue": {
        // Durably accept before dispatching (ADR-0123). An attached client does
        // not run the chat controller, so this is the only point at which its
        // turn becomes recoverable. Non-fatal by construction: a ledger failure
        // must not swallow a message the user already sent.
        const [workSubmissionAdapter, { startWorkSubmissionLeaseHeartbeat }] = await Promise.all([
          import("@/lib/work-submission/host-adapter"),
          import("@/lib/work-submission/lease-heartbeat"),
        ])
        const receipt = await workSubmissionAdapter
          .acceptHostStateChatTurn(action)
          .catch((error) => {
            if (error instanceof WorkSubmissionRejectedError)
              throw new HostStateDispatchAbandonedError(error.code)
            console.error("acceptHostStateChatTurn failed", error)
            return null
          })
        const claim = receipt
          ? await workSubmissionAdapter.claimHostStateChatTurnForDispatch(action.actionId)
          : null
        if (claim === "owned_elsewhere") return
        if (claim === "recovery_required") {
          // An earlier attempt may have run tools. The submission is parked
          // for an explicit resume; sending it again here is the double
          // side effect the recovery plan exists to prevent.
          throw new HostStateDispatchAbandonedError("host_state_recovery_required")
        }
        // One signal from here until the turn is handed to a runtime: a Stop
        // (`interruptSession`) and a lost lease both end it, so neither starts
        // another step of it.
        const admission = beginPairedTurnAdmission(action.actionId, sessionId)
        let durableLeaseLost = false
        const stopAssemblyHeartbeat =
          receipt && claim === "claimed"
            ? startWorkSubmissionLeaseHeartbeat(receipt.submissionId, "host-state", {
                onError: (error) => console.error("HostState work lease renewal failed", error),
                onLeaseLost: () => {
                  durableLeaseLost = true
                  admission.abort(new HostStateDispatchAbandonedError("lease_lost"))
                },
              })
            : () => {}
        let handedOff = false
        // Set when the turn waits behind a running one (tool-less member chat,
        // or any send on the owner's rail).
        let deferred: Promise<void> | null = null
        let queueRef: "person-chat" | "host-owner" = "person-chat"
        // A member's turn (agent or tool-less chat) with a durable receipt
        // keeps its staged files until it settles; see
        // `releaseHandedOffAttachments`.
        let holdUntilSettled: string | null = null
        let project: (envelope: AgentEventEnvelope) => Promise<void> = async () => {}
        const queueEvent = (
          sequence: number,
          phase: "accepted" | "delivered" | "dropped",
          reason?: string
        ) =>
          project(
            hostQueueEnvelope(queueRef, sessionId, action.actionId, sequence, {
              kind: "queue",
              phase,
              queueId: action.actionId,
              delivery: "after-settle",
              ...(reason ? { reason } : {}),
            })
          )
        try {
          if (durableLeaseLost) return
          if (dependencies.sendMessage) {
            await dependencies.sendMessage(sessionId, action.action.text, action.actionId)
          } else {
            const [
              { getSession },
              { buildSendOptions },
              { prepareTranscriptRuntimeSend },
              { sendPrompt },
            ] = await Promise.all([
              import("@/lib/db/sessions"),
              import("@/hooks/chat/agent-chat-send-options"),
              import("@/lib/chat/transcript/runtime-send"),
              import("@/lib/ai/agent/execution/sidecar-client"),
            ])
            const session = await getSession(sessionId)
            if (!session) throw new Error("host_state_session_not_found")
            if (!receipt && session.projectThread?.parentExecutionRunId)
              throw new HostStateDispatchAbandonedError("host_state_thread_acceptance_unavailable")
            // Only the built-in rail is dispatched here. The chat controller
            // checks the same thing (`hostStateEligible`) before it enqueues;
            // an attached client that skipped the controller must be refused
            // for the same reason, because `buildSendOptions` would otherwise
            // stamp the host's composer runtime pick (Codex, OpenCode, ...)
            // onto a built-in `agent_send`, and the sidecar refuses that
            // adapter by throwing.
            const { sessionRuntimeRef } = await import("@/lib/agent/session-runtime-choice")
            const runtimeRef = sessionRuntimeRef(session)
            if (runtimeRef.kind !== "builtin") {
              throw new Error(`host_state_runtime_not_builtin:${runtimeRef.kind}`)
            }
            // A member partition runs its conversation as the org's
            // sandboxed agent when the Host offers execution and an agent
            // resolves; otherwise as tool-less chat. The policy is read
            // fresh, so an admin's change applies from the next turn.
            const capability = personChatCapability()
            const turnObserver = dependencies.turnObserver ?? hostTurnObserver
            // Provisional, so a send refused while its agent resolves is still
            // counted on its member's rail; settled once the runtime is chosen.
            turnObserver.dispatching(action.actionId, {
              rail:
                capability.execution === "sandboxed"
                  ? "member-agent"
                  : capability.chat === "tool-less"
                    ? "member-chat"
                    : "builtin",
            })
            let personAgent: { runtimeId: string; provider: string; model: string } | null = null
            const sandboxed = capability.execution === "sandboxed"
            if (sandboxed || (capability.chat === "tool-less" && session.agentRuntimeId)) {
              const [{ fetchPersonAgentPolicy, resolvePersonAgent }, { transport }] =
                await Promise.all([
                  import("@/lib/headless/person-agent"),
                  import("@/lib/tauri/transport-instance"),
                ])
              const policy = await fetchPersonAgentPolicy(transport)
              const resolution = resolvePersonAgent(
                session,
                sandboxed ? policy : { ...policy, execution: "none" },
                capability.chat === "tool-less"
              )
              if (resolution.kind === "refused")
                throw Object.assign(new Error(resolution.code), { code: resolution.code })
              if (resolution.kind === "agent")
                personAgent = {
                  runtimeId: resolution.runtimeId,
                  provider: resolution.provider,
                  model: resolution.model,
                }
            } else if (capability.chat === "tool-less") {
              // No agent to resolve, but the turn is booked at its model's
              // deployment price, which the policy read refreshes (ADR-0253
              // §10). A failed read keeps the last prices; it never refuses
              // the turn.
              const [{ fetchPersonAgentPolicy }, { transport }] = await Promise.all([
                import("@/lib/headless/person-agent"),
                import("@/lib/tauri/transport-instance"),
              ])
              try {
                await fetchPersonAgentPolicy(transport)
              } catch {
                // The last prices stand.
              }
            }
            const partitionChat = !personAgent && capability.chat === "tool-less"
            const rail: DispatchedHostTurnRail = personAgent
              ? "member-agent"
              : partitionChat
                ? "member-chat"
                : "builtin"
            // A member's agent runs its turn under the submitting action's id;
            // the other rails name theirs once the send is prepared, below.
            turnObserver.dispatching(action.actionId, {
              rail,
              ...(personAgent ? { turnId: action.actionId } : {}),
            })
            if ((partitionChat || personAgent) && receipt) holdUntilSettled = receipt.submissionId
            const options =
              partitionChat || personAgent
                ? undefined
                : await buildSendOptions(
                    session,
                    action.action.text,
                    undefined,
                    undefined,
                    undefined,
                    {
                      executionRunId: receipt?.runId ?? "",
                    }
                  )
            // Attachments become content here, not in the intent: the intent
            // carries refs so a 10 MB screenshot never rides the action ledger
            // (or the replay stream, or a queue row that gets retried). This is
            // the last point at which the bytes are still on the Host and the
            // prompt has not been built.
            const branch = action.action.branch
            const turnMessageId = action.action.messageId
            const prompt = branch
              ? await resolveBranchTurnPrompt(
                  sessionId,
                  action.action.messageId,
                  action.action.text,
                  branch
                )
              : await resolveOutboundAttachments(
                  sessionId,
                  action.action.text,
                  action.action.attachments
                )
            // A regenerate's row already records its files.
            if (prompt.manifest?.length) {
              const [{ makeUserMessage }, { commitMessageDelta }] = await Promise.all([
                import("@/lib/chat/sdk-message-adapter"),
                import("@/lib/db/messages"),
              ])
              const message = makeUserMessage(
                prompt.content,
                action.action.messageId,
                prompt.manifest
              )
              const existing = await getDb().messages.get(action.action.messageId)
              if (existing?.sessionId === sessionId)
                message.metadata = {
                  ...existing.metadata,
                  ...(message.metadata as Record<string, unknown> | undefined),
                }
              await commitMessageDelta(sessionId, { upserts: [message] })
            }
            const { withTranscriptRuntimeLock } =
              await import("@/lib/chat/transcript/revision-events")
            const dispatch = async (
              sendOptions: import("@cognia/agent-config-types").SendOptions,
              refreshed = false
            ) =>
              withTranscriptRuntimeLock(sessionId, async () => {
                const prepared = await prepareTranscriptRuntimeSend(sessionId, sendOptions, {
                  executionRunId: receipt?.runId,
                  // Partition RPC admits no runtimeStatus probe. Always hydrate
                  // from this account's canonical history, including after a restart.
                  // A branch rebuilds it too: the runtime's own history still
                  // holds the replies and the question the branch replaced.
                  ...(partitionChat || branch ? { replacesHistory: true } : {}),
                  // An edit or a regenerate: Claude Code cuts its own
                  // conversation after the kept reply when it can.
                  ...(branch ? { rewind: true } : {}),
                  currentMessageId:
                    action.action.kind === "message.enqueue" ? action.action.messageId : null,
                })
                if (receipt) {
                  await workSubmissionAdapter.bindHostStateChatTurnContext(action, prepared)
                  const { bindToolCallRun } = await import("@/lib/execution/acting-authority")
                  prepared.turnId ??= receipt.turnId
                  bindToolCallRun(sessionId, prepared.turnId, receipt.runId)
                }
                const dispatchedAs = {
                  rail,
                  ...(prepared.turnId ? { turnId: prepared.turnId } : {}),
                }
                if (prepared.turnId) turnObserver.dispatching(action.actionId, dispatchedAs)
                // Read from the rows the commit branched, so a dispatch retried
                // after a restart arms the same stamp.
                const arming = await import("@/lib/chat/branch-arming")
                const { hostStateBranchReplyArm } = await import("./host-state-branch")
                const question = await getDb().messages.get(turnMessageId)
                const rows = branch
                  ? await getDb()
                      .messages.where("[sessionId+createdAt]")
                      .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
                      .sortBy("createdAt")
                  : question
                    ? [question]
                    : []
                arming.armBranchReply(sessionId, {
                  ...(prepared.turnId ? { turnId: prepared.turnId } : {}),
                  ...hostStateBranchReplyArm(rows, { messageId: turnMessageId, branch }),
                })
                try {
                  // Handed to the runtime now: from here a start it does not
                  // name may be this send's turn (never while it assembles).
                  turnObserver.sending(action.actionId, dispatchedAs)
                  // Keep desktop renderer's `lastSendBySession` in sync with Host-dispatched
                  // turns so `agent-chat-events` stamps the actual turn model instead of a
                  // stale pre-switch desktop send.
                  try {
                    const { useChatStore } = await import("@/stores/chat")
                    useChatStore.getState().setLastSend(sessionId, {
                      content: prompt.content,
                      options: prepared,
                      attemptIndex: 0,
                    })
                  } catch {
                    // Headless/non-renderer Host has no chat store.
                  }
                  await sendPrompt(sessionId, prompt.content, prepared, {
                    commandId: refreshed ? `${action.actionId}:ticket-refresh` : action.actionId,
                    transcriptRuntime: "prepared",
                    signal: admission.signal,
                  })
                } catch (error) {
                  // A turn that never started must not leave its stamp armed.
                  arming.disarmBranchReply(sessionId)
                  throw error
                }
              })
            if (personAgent) {
              const { getPersonAgentRunner } = await import("@/lib/headless/person-agent")
              const runner = getPersonAgentRunner()
              if (!runner)
                throw Object.assign(new Error("execution_isolation_unavailable"), {
                  code: "execution_isolation_unavailable",
                })
              admission.signal.throwIfAborted()
              turnObserver.sending(action.actionId, { rail, turnId: action.actionId })
              await runner.startTurn({
                session,
                ...personAgent,
                prompt: prompt.content,
                actionId: action.actionId,
                messageId: action.action.messageId,
              })
            } else if (partitionChat) {
              const personChat = await import("@/lib/ai/agent/execution/person-chat-turn")
              project =
                dependencies.projectRuntimeEnvelope ??
                (await import("@/lib/companion/desktop-write-source")).projectBrainRuntimeEnvelope
              let queued = false
              const line = personChat.admitPersonChatTurn(sessionId, async () => {
                admission.setWaiting(false)
                admission.signal.throwIfAborted()
                if (queued) await queueEvent(1, "delivered")
                await personChat.sendPersonChatTurn(session, dispatch)
              })
              queued = line.queued
              if (queued) {
                admission.setWaiting(true)
                // A turn of this conversation is running. The member's message
                // waits for it on the Host, as an owner's waits in the sidecar,
                // and the dispatcher is free again: the rest happens when it
                // starts.
                await queueEvent(0, "accepted")
                deferred = line.started
              } else {
                await line.started
              }
            } else {
              // The owner's rail: one turn per conversation. The sidecar
              // restarts a session a send reaches mid-turn, cutting the running
              // turn short, so a send that finds one running waits here, as a
              // member's does above, and starts its own turn once that ends.
              queueRef = "host-owner"
              // Loaded only when a send has to wait: most find nothing running.
              project =
                dependencies.projectRuntimeEnvelope ??
                (async (envelope) =>
                  (
                    await import("@/lib/companion/desktop-write-source")
                  ).projectBrainRuntimeEnvelope(envelope))
              // The conversation's environment is set up first, as for a chat
              // typed on this Host.
              const needsSetup =
                options!.toolSurface !== "none" &&
                (await contextEnvironment(session.executionContext)).kind !== "none"
              const setUp = async () => {
                const setup = await (
                  dependencies.setUpEnvironment ??
                  (await import("@/lib/project-environment/host-turn-setup"))
                    .setUpHostTurnEnvironment
                )({
                  session,
                  ...(options!.cwd ? { executionRoot: options!.cwd } : {}),
                  ...(receipt ? { executionRunId: receipt.runId } : {}),
                  // A member's send never gets here: it is refused on
                  // arrival, or runs on one of the member rails above.
                  owner: true,
                  signal: admission.signal,
                })
                // A stopped setup reports its own failure, which is not why the
                // turn does not start.
                admission.signal.throwIfAborted()
                if (!setup.ok) {
                  hostStateLog.warn("the environment of a queued turn was not set up", {
                    actionId: action.actionId,
                    errorCode: setup.code,
                    reason: setup.message,
                  })
                  throw new HostStateDispatchAbandonedError(setup.code)
                }
              }
              let announce: (announcement: Promise<void>) => void = () => {}
              const announced = new Promise<void>((resolve) => {
                announce = resolve
              })
              const { admitOwnerTurn } = await import("./host-state-turn-line")
              const line = await admitOwnerTurn(
                sessionId,
                async (waited) => {
                  if (waited) await queueEvent(1, "delivered")
                  await dispatch(options!)
                },
                {
                  ...(dependencies.ownerTurnLine ?? hostOwnerTurnLine)(action),
                  signal: admission.signal,
                  setWaiting: admission.setWaiting,
                },
                needsSetup
                  ? async () => {
                      // A quick setup must not have the send reported as
                      // delivered before it is reported as waiting.
                      await announced
                      await setUp()
                    }
                  : undefined
              )
              if (line.queued) {
                announce(queueEvent(0, "accepted"))
                await announced
                deferred = line.started
              } else {
                await line.started
              }
            }
            // Only now: the runtime has the file, so the per-session staging
            // slot is freed. Before the send the staged copy is the only one.
            if (!deferred)
              await releaseHandedOffAttachments(action.action.attachments, holdUntilSettled)
          }
          if (durableLeaseLost) return
          if (deferred) {
            const { attachments } = action.action
            const holdFor = holdUntilSettled
            const started = async () => {
              await releaseHandedOffAttachments(attachments, holdFor)
              if (receipt && !durableLeaseLost) {
                await workSubmissionAdapter.markHostStateChatTurnStarted(action.actionId)
              }
            }
            const failed = async (error: unknown) => {
              stopAssemblyHeartbeat()
              if (durableLeaseLost) return
              const { personChatFailure } = await import("@/lib/gateway/person-model-ticket")
              const failure = personChatFailure(error)
              try {
                const { settleChatTurn } = await import("@/lib/work-submission/chat-adapter")
                await settleChatTurn({
                  runId: workSubmissionAdapter.hostStateRunId(action.actionId),
                  outcome: failure.code === TURN_STOPPED ? "cancelled" : "failed",
                  errorCode: failure.code,
                  resetAt: failure.resetAt,
                })
              } finally {
                // Out of the queue whatever the submission's bookkeeping did:
                // left there, the message reads as pending on every replica.
                await queueEvent(2, "dropped", failure.code)
              }
            }
            void deferred
              .finally(admission.end)
              .then(started, failed)
              .catch((error) =>
                hostStateLog.warn("queued turn did not settle cleanly", {
                  actionId: action.actionId,
                  error: error instanceof Error ? error.message : String(error),
                })
              )
            handedOff = true
            break
          }
          if (receipt) {
            await workSubmissionAdapter.markHostStateChatTurnStarted(action.actionId)
          }
          handedOff = true
        } catch (error) {
          // The submission's new owner sends it.
          if (durableLeaseLost) return
          const partition = personChatCapability()
          if (partition.chat === "tool-less" || partition.execution === "sandboxed") {
            const { personChatFailure } = await import("@/lib/gateway/person-model-ticket")
            const failure = personChatFailure(error)
            const { settleChatTurn } = await import("@/lib/work-submission/chat-adapter")
            await settleChatTurn({
              runId: workSubmissionAdapter.hostStateRunId(action.actionId),
              outcome: failure.code === TURN_STOPPED ? "cancelled" : "failed",
              errorCode: failure.code,
              resetAt: failure.resetAt,
            })
            throw new HostStateDispatchAbandonedError(failure.code)
          }
          if (admission.signal.aborted && error === admission.signal.reason) {
            if (receipt) {
              const { settleChatTurn } = await import("@/lib/work-submission/chat-adapter")
              await settleChatTurn({
                runId: receipt.runId,
                outcome: "cancelled",
                errorCode: TURN_STOPPED,
              })
            }
            // Stopped, so not a failure to try again.
            throw new HostStateDispatchAbandonedError(TURN_STOPPED)
          }
          throw error
        } finally {
          if (!deferred) admission.end()
          if (!handedOff) stopAssemblyHeartbeat()
        }
        break
      }
      case "turn.steer":
      case "turn.followup": {
        const priority = action.action.kind === "turn.steer" ? "now" : "next"
        if (dependencies.steer) {
          await dependencies.steer(sessionId, action.action.text, priority, action.actionId)
        } else {
          // A paired device's follow-up is a person's: the one steer entry,
          // live (ADR-0252 §5) — the sidecar's input, or the Squad run the
          // conversation is holding for.
          const { isSteerTaken, steerRun } = await import("@/lib/execution/steer")
          const outcome = await steerRun({
            target: { sessionId },
            origin: "person",
            content: action.action.text,
            priority,
            commandId: action.actionId,
          })
          // A Squad's durable hold for its teammates' next dispatch is taken
          // too: the device's own fallback would hand it the message twice.
          if (!isSteerTaken(outcome)) {
            throw new Error(
              outcome.status === "degraded"
                ? `steer degraded: ${outcome.reason}`
                : `steer ${outcome.status}`
            )
          }
        }
        break
      }
      case "turn.abort":
        if (personChatCapability().execution === "sandboxed") {
          // A member's agent turn stops through its own process; nothing of it
          // runs in the sidecar.
          const { getPersonAgentRunner } = await import("@/lib/headless/person-agent")
          if (await getPersonAgentRunner()?.abort(sessionId)) break
        }
        if (personChatCapability().chat === "tool-less") {
          const { forgetPersonChatTurn } = await import("@/lib/ai/agent/execution/person-chat-turn")
          forgetPersonChatTurn(sessionId)
        }
        if (dependencies.abort) {
          await dependencies.abort(sessionId, action.actionId)
        } else {
          const { interruptSession } = await import("@/lib/ai/agent/execution/sidecar-client")
          await interruptSession(sessionId, { commandId: action.actionId })
        }
        break
      case "approval.respond":
        if (dependencies.resolveApproval) {
          await dependencies.resolveApproval(
            sessionId,
            action.action.requestId,
            action.action.decision,
            action.actionId
          )
        } else {
          const [{ transport }, { peekRemoteApprovalContext, forgetRemoteApprovalContext }] =
            await Promise.all([
              import("@/lib/tauri"),
              import("@/lib/ai/agent/execution/sidecar-client"),
            ])
          const remoteExecutionContext = peekRemoteApprovalContext(
            sessionId,
            action.action.requestId
          )
          // A person answered on a paired device: record it as the desktop
          // modal does, so an outbound call's delivery names that person's
          // authorization and a refusal fences the recipient (ADR-0239).
          const { recordChatToolApprovalDecision } =
            await import("@/lib/policy/action-review/chat-tool-channel")
          await recordChatToolApprovalDecision(
            { sessionId, requestId: action.action.requestId },
            action.action.decision,
            undefined,
            { kind: "device", id: action.clientId }
          )
          try {
            await transport.call("agent_resolve_permission", {
              sessionId,
              requestId: action.action.requestId,
              decision: action.action.decision,
              commandId: action.actionId,
              ...(remoteExecutionContext ? { remoteExecutionContext } : {}),
            })
            const { clearApprovalBackstop } = await import("@/lib/companion/remote-attach-registry")
            clearApprovalBackstop(sessionId, action.action.requestId)
          } finally {
            forgetRemoteApprovalContext(sessionId, action.action.requestId)
          }
        }
        break
      case "elicitation.respond":
        if (dependencies.resolveElicitation) {
          await dependencies.resolveElicitation(
            sessionId,
            action.action.requestId,
            action.action.response
          )
        } else {
          const { useAskUserStore } = await import("@/stores/agent/ask-user-store")
          const state = useAskUserStore.getState()
          if (
            !state.active ||
            state.active.id !== action.action.requestId ||
            state.active.sessionId !== sessionId
          ) {
            throw new Error("host_state_elicitation_not_pending")
          }
          state.resolveActive(action.action.response as never)
        }
        break
      default:
        throw new Error("host_state_runtime_action_not_required")
    }
    return { correlationId: action.actionId }
  }
}

/** Chosen by the local brain profile, never from a client's request. */
export type HostStateAuthorizationStrategy = "device-grants" | "person-partition"

export interface HostStateServiceOptions {
  authorization?: HostStateAuthorizationStrategy
  accountId: string
  runtimeTargetId: string
  hostId: string
  ownerId: string
  now?: () => number
  dispatchRuntime?: (action: HostStateAction) => Promise<HostStateRuntimeDispatchResult | void>
  publish?: (topic: typeof HOST_STATE_ACTION_TOPIC, event: HostStateAppliedAction) => Promise<void>
  maxSnapshotBytes?: number
  maxActionBatch?: number
  /**
   * Carries out an accepted `session.delete` on this Host. Defaults to
   * `deleteSessionsWithTeardown` — the same cascade and teardown a desktop
   * delete runs. Injectable so the ledger ordering can be tested without the
   * sidecar and store side effects.
   */
  deleteSessions?: (sessionIds: readonly string[]) => Promise<void>
  /**
   * Carries out an accepted `project.update` / `project.archive` /
   * `project.remove` on this Host. Defaults to `applyHostProjectIntent`
   * — the project-store writes this Host's own workspace manager makes.
   * Injectable so the ledger ordering can be tested without the store.
   */
  applyProjectIntent?: (intent: HostProjectIntent) => Promise<void>
  /**
   * Relinks both workspace rosters after an applied `session.workspace` move.
   * Defaults to `relinkMovedSessionRoster` — the project-store writes a desktop
   * move makes. Injectable so the ledger can be tested without the store.
   */
  relinkSessionRoster?: (
    sessionId: string,
    previousProjectId: string | undefined,
    projectId: string
  ) => Promise<void>
  /**
   * Writes the model title a conversation gets once its first turn completes.
   * Defaults to `createHostStateTitleGenerator()` (`host-state-title.ts`).
   * Injectable so the channel commit can be tested without a model.
   */
  generateTitle?: HostStateTitleGenerator
  /**
   * A member's brain started by a Host that restarted under it (ADR-0253 §7).
   * Recovery then ends the turns the previous Host left in flight as
   * `host_restarted`, or sends them again where the organization asked for
   * that. Absent everywhere else, where recovery is what it always was.
   */
  hostRestart?: HostRestartRecovery
  /**
   * Times each turn and reports it once settled (ADR-0259 §7). The brain's
   * shared observer by default, which its dispatcher also tells.
   */
  turnObserver?: HostTurnObserver
  /**
   * Reports what that observer holds in flight while the service runs with its
   * heartbeat, until the returned stop. `startHostTurnInFlightReporter` by
   * default; tests pass their own.
   */
  startInFlightReporter?: (observer: HostTurnObserver) => () => void
  /**
   * Tells whether a lease's owner is still alive, so a desktop that quit or
   * crashed is replaced at once. `null` waits for its lease to lapse. Web Locks
   * by default, and only in a browser window: every window that can reach this
   * database shares them, while Node's are seen by one process.
   */
  ownerClaims?: OwnershipClaims | null
}

function windowOwnerClaims(): OwnershipClaims | null {
  const locks = hasBrowserWindow() ? hostLockManager() : undefined
  return locks ? webLockClaims(locks, "cognia:host-state-owner:") : null
}

/**
 * What recovery needs to finish a member's turns after a Host restart
 * (ADR-0253 §7). The person brain supplies it (`lib/headless/person-restart.ts`).
 */
export interface HostRestartRecovery {
  /** When the Host booted. A turn accepted before it was the previous Host's. */
  bootedAt: number
  /** The conversation's turns accepted before {@link bootedAt} that never settled. */
  interruptedTurns(sessionId: string): Promise<InterruptedHostStateTurn[]>
  /** Whether the organization asked for interrupted turns to be retried. */
  resumeEnabled(): Promise<boolean>
  /** End a turn that will not be retried, as `host_restarted`. */
  fail(turn: InterruptedHostStateTurn): Promise<void>
  /**
   * End a turn the person had already stopped: the previous Host acknowledged
   * the Stop and was waiting for the runtime to say so when it went away.
   */
  cancel(turn: InterruptedHostStateTurn): Promise<void>
  /** Tell the transcript the turn is being retried, before it is sent again. */
  markRetry(turn: InterruptedHostStateTurn): Promise<void>
  /** Let the dispatcher claim the turn's submission once more, and take that back. */
  permit(actionId: string): void
  revoke(actionId: string): void
}

/** The ADR-0253 §7 error code a turn the Host's restart ended carries. */
export const HOST_STATE_HOST_RESTARTED = "host_restarted"

/** One conversation whose turns a Host restart interrupted. */
interface RestartedChannel {
  channel: string
  sessionId: string
  /** Turns the previous Host had started, oldest first. */
  attempted: InterruptedHostStateTurn[]
  /** Messages still waiting behind them, in queue order. Never started. */
  queued: HostStateQueuedMessage[]
  /** Every interrupted submission, by action id. */
  submissions: Map<string, InterruptedHostStateTurn>
  /**
   * The previous Host had acknowledged a Stop for the running turn. Its
   * restart finished that Stop, so the turn is never sent again.
   */
  stopped: boolean
}

export interface HostStateService {
  /**
   * `recover: false` skips the ledger redrive and the orphan-turn settle. Only
   * for tests that assert on a pristine ledger; production must never pass it,
   * because skipping recovery is exactly the bug this replaced.
   */
  start(options?: {
    now?: number
    heartbeat?: boolean
    recover?: boolean
  }): Promise<HostStateStatus>
  stop(): Promise<void>
  snapshot(request: HostStateSnapshotRequest): Promise<HostStateSnapshot>
  /**
   * Apply a batch of client intents. `caller` is the server-verified device
   * identity and its current capabilities; every action is authorized against
   * it individually (see {@link hostStateIntentCapability}).
   */
  submit(
    request: HostStateSubmitRequest,
    caller: HostStateSubmitCaller
  ): Promise<HostStateSubmitResponse>
  status(): Promise<HostStateStatus>
  recover(): Promise<{ dispatched: number; broadcast: number }>
  /**
   * Resolves once the turns a Host restart interrupted have been ended or sent
   * again (ADR-0253 §7). That runs after `start()` reports, so a device's
   * first read never waits on an agent starting.
   */
  restartSettled(): Promise<void>
  /**
   * Retry what has come due: failed dispatches past their `nextDispatchAt`,
   * and rows stranded past {@link HOST_STATE_REDRIVE_GRACE_MS}. The lease
   * heartbeat calls this once recovery has finished.
   */
  sweep(): Promise<void>
  projectRuntimeEnvelope(envelope: AgentEventEnvelope): Promise<HostStateAppliedAction | null>
  /**
   * Title a conversation whose turn this Host stored without a
   * `message.enqueue`: a paired page ran it on an external agent. Given the
   * conversation's `first` message, its opening words replace the placeholder;
   * without one, a completed first turn gets the model-written title.
   */
  titleStoredTurn(sessionId: string, first?: { id: string; text: string }): Promise<void>
}

export interface InstalledHostStateSync {
  status: HostStateStatus
  resync(): Promise<void>
  hydrateSession(sessionId: string): Promise<void>
  stop(): void
}

/** Confirm one non-visible conversation before sending a scoped Host intent. */
export async function hydrateHostStateSession(options: {
  transport: Transport
  accountId: string
  runtimeTargetId: string
  sessionId: string
  assertCurrent: () => void
}): Promise<void> {
  const { assertCurrent } = options
  assertCurrent()
  const database = getDb()
  const check = () => {
    assertCurrent()
    if (getDb() !== database) throw new Error("host_state_sync_stopped")
  }
  const channel = sessionStateChannel(options.runtimeTargetId, options.sessionId)
  const snapshot = await options.transport.call<HostStateSnapshot>("host_state_snapshot", {
    accountId: options.accountId,
    runtimeTargetId: options.runtimeTargetId,
    channel,
  })
  check()
  if (!isHostStateSnapshot(snapshot) || snapshot.channel !== channel) {
    throw new Error("host_state_snapshot_malformed")
  }
  await persistConfirmedState(
    snapshot.state,
    snapshot.hostId,
    snapshot.hostGeneration,
    snapshot.cutHostSeq,
    check,
    "snapshot"
  )
  check()
}

interface HostStateSyncTarget {
  transport: Transport
  accountId: string
  runtimeTargetId: string
  signal?: AbortSignal
  onState?: (state: HostStateChannelState) => void
}

function captureHostStateScope(signal?: AbortSignal) {
  const database = captureDatabaseScope()
  const pairing = getCompanionConfigGeneration()
  return () => !signal?.aborted && database.isActive() && pairing === getCompanionConfigGeneration()
}

/**
 * Existing-Transport client bootstrap. It subscribes before snapshotting,
 * buffers the shared carrier stream, then applies only events newer than the
 * per-channel snapshot cut.
 */
export async function installHostStateSync(
  options: HostStateSyncTarget & { channels: () => Promise<string[]> }
): Promise<InstalledHostStateSync> {
  /** The local profile every request of this sync is scoped to. */
  const localAccountId = options.accountId
  let stopped = false
  let ready = false
  let lastHostSeq = 0
  let hostGeneration = 0
  let applying = Promise.resolve()
  const buffered: HostStateAppliedAction[] = []
  const cuts = new Map<string, number>()
  const inScope = captureHostStateScope(options.signal)
  const isCurrent = () => !stopped && inScope()
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error("host_state_sync_stopped")
  }

  assertCurrent()
  const unsubscribe = options.transport.subscribe<unknown>(HOST_STATE_ACTION_TOPIC, (event) => {
    // The gap this announces was recovered through `resync()`, which the
    // caller registers with the resync coordinator.
    if (!isCurrent() || isResyncNotice(event)) return
    if (!isHostStateAppliedAction(event)) {
      applying = applying
        .then(() => Promise.reject(new Error("host_state_event_malformed")))
        .catch(recoverFromApplyFailure)
      return
    }
    if (!ready) {
      bufferEvent(event)
      return
    }
    // The chain must never settle rejected: a rejected `applying` short-
    // circuits every later `.then`, which would silently stop applying
    // events forever AND make `resync()` (which awaits it) rethrow.
    applying = applying.then(() => applyEvent(event)).catch(recoverFromApplyFailure)
  })

  /**
   * While `!ready` the socket keeps producing events. Cap the backlog so a
   * recovery that never succeeds cannot grow it without bound — `takeSnapshots`
   * establishes a fresh cut anyway, so dropping the buffer is always safe.
   */
  function bufferEvent(event: HostStateAppliedAction): void {
    if (buffered.length >= MAX_BUFFERED_HOST_STATE_EVENTS) buffered.length = 0
    buffered.push(event)
  }

  const takeSnapshots = async (): Promise<void> => {
    assertCurrent()
    const channels = [...new Set(await options.channels())]
    assertCurrent()
    // A reconnect makes unrequested mirrors stale. Opening one later must
    // re-cut it, rather than treating an old in-memory cut as synchronized.
    cuts.clear()
    if (channels.length === 0) return
    const snapshots: HostStateSnapshot[] = []
    for (const channel of channels) {
      const snapshot = await takeChannelSnapshot(channel)
      snapshots.push(snapshot)
    }
    hostGeneration = snapshots[0]?.hostGeneration ?? hostGeneration
    lastHostSeq = Math.min(...snapshots.map((snapshot) => snapshot.cutHostSeq))
  }

  const applyEvent = async (event: HostStateAppliedAction): Promise<void> => {
    assertCurrent()
    if (event.hostGeneration < hostGeneration) return
    if (event.hostGeneration > hostGeneration) throw new Error("host_state_generation_reset")
    if (event.hostSeq <= lastHostSeq) return
    if (event.hostSeq !== lastHostSeq + 1) throw new Error("host_state_sequence_gap")
    lastHostSeq = event.hostSeq
    const cut = cuts.get(event.channel)
    if (!event.mutation) return
    if (cut === undefined) {
      if (!event.channel.startsWith(sessionStateChannel(options.runtimeTargetId, ""))) return
      // Subscribe to the shared stream once, hydrate only channels that
      // actually change. Subsequent events use that cut without another RPC.
      await takeChannelSnapshot(event.channel)
      return
    }
    if (event.hostSeq <= cut) return
    const current = await getDb().hostStateChannels.get(event.channel)
    assertCurrent()
    if (!current) throw new Error("host_state_channel_missing")
    const state = reduceHostStateMutation(current.state, event.mutation)
    const visibleState = await persistConfirmedState(
      state,
      event.hostId,
      event.hostGeneration,
      event.hostSeq,
      assertCurrent,
      "event",
      event.mutation.kind === "session.upserted" ? event.mutation.session.sessionId : undefined
    )
    assertCurrent()
    cuts.set(event.channel, event.hostSeq)
    options.onState?.(visibleState)
    if (event.mutation.kind === "session.upserted" && !event.mutation.session.tombstone) {
      const sessionChannel = sessionStateChannel(
        options.runtimeTargetId,
        event.mutation.session.sessionId
      )
      if (!cuts.has(sessionChannel)) await takeChannelSnapshot(sessionChannel)
    }
  }

  const takeChannelSnapshot = async (channel: string): Promise<HostStateSnapshot> => {
    assertCurrent()
    const snapshot = await options.transport.call<HostStateSnapshot>(
      "host_state_snapshot",
      { accountId: localAccountId, runtimeTargetId: options.runtimeTargetId, channel },
      { signal: options.signal }
    )
    assertCurrent()
    if (!isHostStateSnapshot(snapshot) || snapshot.channel !== channel) {
      throw new Error("host_state_snapshot_malformed")
    }
    const visibleState = await persistConfirmedState(
      snapshot.state,
      snapshot.hostId,
      snapshot.hostGeneration,
      snapshot.cutHostSeq,
      assertCurrent,
      "snapshot"
    )
    assertCurrent()
    cuts.set(channel, snapshot.cutHostSeq)
    options.onState?.(visibleState)
    return snapshot
  }

  /** Re-cut from authoritative snapshots, then replay whatever queued up. */
  const resyncNow = async (): Promise<void> => {
    clearRetry()
    ready = false
    await takeSnapshots()
    assertCurrent()
    ready = true
    const pending = buffered.slice().sort((left, right) => left.hostSeq - right.hostSeq)
    buffered.length = 0
    for (const event of pending) {
      await applyEvent(event)
    }
    retryAttempt = 0
  }

  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryAttempt = 0

  function clearRetry(): void {
    if (retryTimer !== null) clearTimeout(retryTimer)
    retryTimer = null
  }

  /**
   * Without a cut every later event only queues, and a healthy stream gives
   * nobody else a reason to ask for one, so an unfinished recovery asks again
   * itself. A Host that refuses for good is not asked again.
   */
  function scheduleRetry(error: unknown): void {
    if (!isCurrent() || retryTimer !== null) return
    const refusal = hostRefusal(error)
    if (refusal && !refusal.retryable) return
    retryTimer = setTimeout(
      () => {
        retryTimer = null
        applying = applying.then(async () => {
          if (!isCurrent() || ready) return
          await recoverOrRetry()
        })
      },
      hostRetryDelayMs(retryAttempt++, refusal?.retryAfterMs)
    )
  }

  async function recoverOrRetry(): Promise<void> {
    try {
      await resyncNow()
    } catch (error) {
      if (!isCurrent()) return
      ready = false
      hostStateLog.warn("recovery snapshot failed", {
        error: error instanceof Error ? error.message : String(error),
      })
      scheduleRetry(error)
    }
  }

  /**
   * A sequence gap or a Host generation reset means our projection is no longer
   * trustworthy, not that the stream is over. Drop back to `!ready` and re-cut;
   * if that also fails we stay `!ready` and try again on the retry schedule,
   * unless the caller's `resync()` gets there first.
   */
  async function recoverFromApplyFailure(error: unknown): Promise<void> {
    if (!isCurrent()) return
    ready = false
    buffered.length = 0
    hostStateLog.warn("applying a broadcast event failed; re-snapshotting", {
      error: error instanceof Error ? error.message : String(error),
    })
    await recoverOrRetry()
  }

  const readStatus = async (): Promise<HostStateStatus> => {
    assertCurrent()
    const value = await options.transport.call<unknown>(
      "host_state_status",
      { accountId: localAccountId, runtimeTargetId: options.runtimeTargetId },
      { signal: options.signal }
    )
    if (!isHostStateStatus(value)) throw new Error("host_state_status_malformed")
    return value
  }

  let published = false
  const stop = () => {
    if (stopped) return
    stopped = true
    options.signal?.removeEventListener("abort", stop)
    clearRetry()
    unsubscribe()
    if (published) retractOfferedHostStateActions(options.runtimeTargetId)
  }
  options.signal?.addEventListener("abort", stop, { once: true })
  let status: HostStateStatus
  try {
    await resyncNow()
    status = await readStatus()
    assertCurrent()
  } catch (error) {
    stop()
    throw error
  }
  // What this caller may submit here, for the composer and menus to offer
  // only that. Read again on every resync: a Host restarted with member
  // execution switched on or off answers differently.
  published = true
  publishOfferedHostStateActions(options.runtimeTargetId, status.supportedActions)

  return {
    get status() {
      return status
    },
    resync() {
      if (stopped) return Promise.resolve()
      // Serialize explicit recovery with both live events and on-demand reads.
      const result = applying.then(resyncNow)
      applying = result.catch(recoverFromApplyFailure)
      void result
        .then(readStatus)
        .then((fresh) => {
          if (!isCurrent()) return
          status = fresh
          refreshOfferedHostStateActions(options.runtimeTargetId, fresh.supportedActions)
        })
        .catch((error: unknown) => {
          if (!isCurrent()) return
          // The last answer stands; the Host still refuses what it refuses.
          hostStateLog.warn("status re-read after resync failed", {
            error: error instanceof Error ? error.message : String(error),
          })
        })
      return result
    },
    hydrateSession(sessionId) {
      if (stopped) return Promise.resolve()
      const channel = sessionStateChannel(options.runtimeTargetId, sessionId)
      const result = applying.then(async () => {
        assertCurrent()
        if (!cuts.has(channel)) await takeChannelSnapshot(channel)
      })
      applying = result.catch(recoverFromApplyFailure)
      return result
    },
    stop,
  }
}

export async function installHostStateSyncForTarget(
  options: HostStateSyncTarget
): Promise<InstalledHostStateSync> {
  const inScope = captureHostStateScope(options.signal)
  const [{ useChatStore }, { ensureHydrated }] = await Promise.all([
    import("@/stores/chat/chat-store"),
    import("./companion-sync"),
  ])
  if (!inScope()) throw new Error("host_state_sync_stopped")
  await ensureHydrated(options.signal)
  if (!inScope()) throw new Error("host_state_sync_stopped")
  const openSessionIds = async (): Promise<string[]> => {
    if (!inScope()) return []
    const state = useChatStore.getState()
    const ids = [
      ...new Set(
        [...state.openSessionIds, state.activeSessionId, state.splitSessionId].filter(
          (id): id is string => Boolean(id)
        )
      ),
    ]
    // Chat panes can briefly retain the previous target's IDs during a
    // switch. Only request IDs present in this target's local session index.
    const rows = await getDb().sessions.bulkGet(ids)
    return ids.filter((_id, index) => rows[index] !== undefined)
  }
  const sync = await installHostStateSync({
    ...options,
    channels: async () => [
      sessionIndexChannel(options.runtimeTargetId),
      ...(await openSessionIds()).map((id) => sessionStateChannel(options.runtimeTargetId, id)),
    ],
  })
  const hydrateOpenSessions = async () => {
    for (const sessionId of await openSessionIds()) {
      await sync.hydrateSession(sessionId)
    }
  }
  const unsubscribe = useChatStore.subscribe((state, previous) => {
    if (
      state.activeSessionId === previous.activeSessionId &&
      state.openSessionIds === previous.openSessionIds &&
      state.splitSessionId === previous.splitSessionId
    )
      return
    void hydrateOpenSessions().catch((error) => {
      if (!inScope()) return
      hostStateLog.warn("open session hydration failed", { error: String(error) })
    })
  })
  const stop = () => {
    options.signal?.removeEventListener("abort", stop)
    unsubscribe()
    sync.stop()
  }
  options.signal?.addEventListener("abort", stop, { once: true })
  try {
    // Covers a pane opened while the initial index request was in flight.
    await hydrateOpenSessions()
    if (!inScope()) throw new Error("host_state_sync_stopped")
    return {
      // A getter, not a spread: a resync replaces the status it re-read.
      get status() {
        return sync.status
      },
      resync: () => sync.resync(),
      hydrateSession: (sessionId) => sync.hydrateSession(sessionId),
      stop,
    }
  } catch (error) {
    stop()
    throw error
  }
}

async function persistConfirmedState(
  state: HostStateChannelState,
  hostId: string,
  hostGeneration: number,
  hostSeq: number,
  assertCurrent: () => void,
  /** A snapshot says how the Host is now, an event what one change did. */
  source: "snapshot" | "event",
  changedSessionId?: string
): Promise<HostStateChannelState> {
  assertCurrent()
  const db = getDb()
  const channelRow = {
    channel: state.channel,
    hostId,
    hostGeneration,
    hostSeq,
    revision: state.revision,
    digest: hostStateDigest(state),
    state,
    updatedAt: Date.now(),
  }
  const commit = async <T>(related: Table[], project: () => Promise<T>): Promise<T> => {
    const tables = [db.hostStateChannels, db.sessions, ...related]
    const projection = await db.transaction("rw", tables, async () => {
      await db.hostStateChannels.put(channelRow)
      const result = await project()
      assertCurrent()
      return result
    })
    assertCurrent()
    return projection
  }
  if (state.kind === "session-index") {
    const summaries = changedSessionId
      ? state.sessions.filter((summary) => summary.sessionId === changedSessionId)
      : state.sessions
    const deletedIds = summaries
      .filter((summary) => summary.tombstone)
      .map((summary) => summary.sessionId)
    const live = summaries.filter((summary) => !summary.tombstone)
    await commit(deletedIds.length > 0 ? sessionCascadeStores(db) : [], async () => {
      if (deletedIds.length > 0) await dropMirroredSessions(db, deletedIds)
      if (live.length === 0) return
      const existingRows = await db.sessions.bulkGet(live.map((summary) => summary.sessionId))
      const now = Date.now()
      await db.sessions.bulkPut(
        live.map((summary, index) => {
          const existing = existingRows[index]
          return {
            ...(existing ?? {
              id: summary.sessionId,
              programmaticCreator: "host-state",
              title: summary.title ?? "New conversation",
              titleAuto: !summary.title,
              createdAt: now,
            }),
            ...(summary.title ? { title: summary.title } : {}),
            transcriptRevision: summary.transcriptRevision,
            archivedAt:
              summary.conversation === "archived" ? (existing?.archivedAt ?? now) : undefined,
            updatedAt: now,
            // The Host lists it, so the row is still the Host's to remove
            // (`SyncCursor.rebuild`), not one edited here.
            syncedFromHostAt: now,
          }
        })
      )
    })
    return state
  }
  if (state.tombstone) {
    // The Host deleted this conversation (`session.tombstoned`). Mirror the
    // index branch above — drop the local rows — and stop here: the draft
    // `put` below would otherwise re-create a draft for a conversation that no
    // longer exists anywhere.
    await commit(sessionCascadeStores(db), () => dropMirroredSessions(db, [state.sessionId]))
    const { useChatStore } = await import("@/stores/chat/chat-store")
    assertCurrent()
    const chat = useChatStore.getState()
    chat.setSessionStatus(state.sessionId, "idle")
    if (chat.activeSessionId === state.sessionId) chat.setActiveSession(null)
    return state
  }
  const { optimisticState, dirty } = await commit(
    [...sessionCascadeStores(db), db.mobileOutboundQueue],
    async () => {
      const optimisticState = await projectPendingHostStateActions(state, db)
      const existingDraft = await db.chatDrafts.get(state.sessionId)
      // Each file rejoins its own local bytes, one for one.
      const attachments = rejoinDraftAttachments(
        optimisticState.draft.attachments,
        existingDraft?.attachments
      )
      const projectedAt = Date.now()
      const projection: Partial<ChatSession> & { syncedFromHostAt: number } = {
        ...(optimisticState.title ? { title: optimisticState.title } : {}),
        archivedAt: optimisticState.conversation === "archived" ? projectedAt : undefined,
        updatedAt: projectedAt,
        syncedFromHostAt: projectedAt,
      }
      await Promise.all([
        db.sessions.update(state.sessionId, projection),
        db.chatDrafts.put({
          sessionId: state.sessionId,
          text: optimisticState.draft.text,
          updatedAt: Date.now(),
          revision: optimisticState.draft.revision,
          attachmentRefs: optimisticState.draft.attachments,
          ...(attachments.length > 0 ? { attachments } : {}),
          // `put` replaces the whole row, and the wire format carries text and
          // attachments only — so without this the arriving snapshot would silently
          // erase what only THIS device holds: template values, folded link
          // targets, pasted bodies and staged chips.
          ...deviceLocalDraftFields(existingDraft, optimisticState.draft.text),
        }),
      ])
      const dirty = await materializeOptimisticMessages(optimisticState, db)
      return { optimisticState, dirty }
    }
  )
  if (dirty) markSessionDirty(state.sessionId)
  const [{ useChatStore }, { chatTurnHostPhase, noteChatTurnOnHost }] = await Promise.all([
    import("@/stores/chat/chat-store"),
    import("@/lib/execution/chat-lease"),
  ])
  assertCurrent()
  // A turn the Host has been running since before this client attached keeps
  // its real start: without it the run clock would count from the moment this
  // snapshot landed — on a relaunch, from app launch.
  const activeTurnStartedAt = optimisticState.activeTurn?.startedAt
  const chat = useChatStore.getState()
  const failure = turnFailureDiagnostic(optimisticState)
  const shown = chat.sessions[state.sessionId]?.errorDiagnostic ?? null
  if (failure) {
    // Shown once per failure: a member who dismissed it keeps it dismissed
    // through every later snapshot of the same state, and through a restart
    // of the Host or of this client (ADR-0253 G17).
    if (!projectedFailures().has(failure.id)) {
      rememberProjectedFailure(failure.id)
      // The device that sent the turn already shows the Host's answer, which
      // says more than the code the state carries.
      if (shown?.code !== failure.code) chat.setSessionDiagnostic(state.sessionId, failure)
    }
  } else if (shown?.id.startsWith(HOST_STATE_FAILURE_DIAGNOSTIC_PREFIX)) {
    // Only the failure this projection put up; a send path's own diagnostic
    // is that path's to clear.
    chat.setSessionDiagnostic(state.sessionId, null)
  }
  const status = chatStoreStatusForTurn(optimisticState)
  const running = status === "streaming" || status === "awaiting_approval"
  if (LINE_TURN_STATUSES.has(state.turn)) {
    noteChatTurnOnHost(state.sessionId, "running")
    forgetTurnFailures(state.sessionId)
  }
  // Until the Host runs a send of this device, a settled turn is the one
  // before it: a cleared draft or a picked model must not end the send. Once
  // the Host has accepted it, a snapshot without a turn is the end of one that
  // ran while the connection was down.
  const phase = chatTurnHostPhase(state.sessionId)
  const aboutThisTurn =
    phase === undefined || phase === "running" || (phase === "accepted" && source === "snapshot")
  // An error turn already carries its diagnostic, and setting a bare status
  // would wipe it.
  if (!failure && (running || aboutThisTurn)) {
    chat.setSessionStatus(
      state.sessionId,
      status,
      typeof activeTurnStartedAt === "number" ? { startedAt: activeTurnStartedAt } : undefined
    )
  }
  return optimisticState
}

const HOST_STATE_FAILURE_DIAGNOSTIC_PREFIX = "host-state-failure:"
const MAX_PROJECTED_FAILURES = 256
const PROJECTED_FAILURES_STORAGE_KEY = "cognia.hostState.projectedFailures"
let projectedFailureIds: Set<string> | null = null

function failureStorage(): Storage | null {
  return typeof localStorage === "undefined" ? null : localStorage
}

/**
 * The failures this device has already put up as a banner.
 *
 * Kept in `localStorage`, not in memory alone: a banner is about what this
 * device showed, and a reload or a relaunch (one a Host restart can cause)
 * must not bring back a failure the member already saw and dismissed. Reads
 * never throw — a corrupt value costs one banner reappearing.
 */
function projectedFailures(): Set<string> {
  if (projectedFailureIds) return projectedFailureIds
  let stored: string[] = []
  try {
    const parsed: unknown = JSON.parse(
      failureStorage()?.getItem(PROJECTED_FAILURES_STORAGE_KEY) ?? "[]"
    )
    if (Array.isArray(parsed)) stored = parsed.filter((id): id is string => typeof id === "string")
  } catch {
    // Treated as empty.
  }
  projectedFailureIds = new Set(stored.slice(-MAX_PROJECTED_FAILURES))
  return projectedFailureIds
}

/**
 * A turn runs again, so the next one to fail is another failure. Its id can be
 * the same: a turn no queued send started is known by the transcript it failed
 * on, which a failed turn leaves as it was.
 */
function forgetTurnFailures(sessionId: string): void {
  const ids = projectedFailures()
  const ofTurns = `${HOST_STATE_FAILURE_DIAGNOSTIC_PREFIX}${sessionId}:turn:`
  const stale = [...ids].filter((id) => id.startsWith(ofTurns))
  if (stale.length === 0) return
  for (const id of stale) ids.delete(id)
  storeProjectedFailures(ids)
}

function rememberProjectedFailure(id: string): void {
  const ids = projectedFailures()
  ids.add(id)
  // Insertion order: the oldest goes first.
  for (const oldest of ids) {
    if (ids.size <= MAX_PROJECTED_FAILURES) break
    ids.delete(oldest)
  }
  storeProjectedFailures(ids)
}

function storeProjectedFailures(ids: ReadonlySet<string>): void {
  try {
    failureStorage()?.setItem(PROJECTED_FAILURES_STORAGE_KEY, JSON.stringify([...ids]))
  } catch {
    // A full or blocked quota costs the memory across restarts, not the banner.
  }
}

/** Forget the in-memory copy, as a relaunched client starts. Tests only. */
export function __resetProjectedFailuresForTesting(): void {
  projectedFailureIds = null
}

/**
 * Why the member's last send went nowhere, as the chat banner shows it: the
 * code a failed turn settled with, or the code the Host refused the send
 * itself with (an agent the organization does not allow is refused before any
 * turn starts). Only a code the diagnostics catalog knows becomes a banner;
 * anything else keeps the plain error status, as before.
 *
 * The id is stable for one failure, so a later snapshot of the same state does
 * not replace the banner (and lose a dismissal) on every revision. A failed
 * turn is keyed by the send that started it; one no send started (a resumed
 * turn, or one whose send aged out of the retained operations) by the
 * transcript it failed on, which a Host restart or an unrelated mutation does
 * not move. Never by `revision`, which moves on every snapshot.
 */
function turnFailureDiagnostic(
  state: Extract<HostStateChannelState, { kind: "session" }>
): CogniaDiagnostic | null {
  const failedTurn = state.turn === "retryable-error" || state.turn === "fatal-error"
  const lastSend = state.operations
    .filter((item) => item.kind === "message.enqueue")
    .reduce<HostStateOperation | undefined>(
      (latest, item) => (!latest || item.createdAt >= latest.createdAt ? item : latest),
      undefined
    )
  const refusedSend =
    lastSend?.status === "failed" && lastSend.errorCode && state.turn !== "running"
      ? lastSend
      : undefined
  const [code, key] =
    failedTurn && state.turnErrorCode
      ? [
          state.turnErrorCode,
          lastSend ? `turn:${lastSend.actionId}` : `turn:t${state.transcriptRevision}`,
        ]
      : refusedSend?.errorCode
        ? [refusedSend.errorCode, `send:${refusedSend.actionId}`]
        : [undefined, undefined]
  if (!code) return null
  const decoded = diagnoseCommandError({
    code,
    message: code,
    retryable: failedTurn ? state.turn === "retryable-error" : false,
    structured: true,
  })
  if (decoded.code === "unknown") return null
  return createDiagnostic(decoded.code, {
    source: "chat",
    message: decoded.message,
    retryable: decoded.retryable,
    id: `${HOST_STATE_FAILURE_DIAGNOSTIC_PREFIX}${state.sessionId}:${key}:${code}`,
  })
}

async function projectPendingHostStateActions(
  confirmed: Extract<HostStateChannelState, { kind: "session" }>,
  db: ReturnType<typeof getDb>
): Promise<Extract<HostStateChannelState, { kind: "session" }>> {
  const rows = await db.mobileOutboundQueue
    .where("status")
    .anyOf("pending", "sending")
    .filter((row) => row.protocol === "host-state" && row.channel === confirmed.channel)
    // Preserve primary-key order for equal client sequences across statuses.
    .sortBy("id")
  const actions = rows
    .sort((left, right) => (left.clientSeq ?? 0) - (right.clientSeq ?? 0))
    .flatMap((row) => {
      const payloadActions = (row.payload as { actions?: unknown }).actions
      if (!Array.isArray(payloadActions) || payloadActions.length !== 1) return []
      return isHostStateAction(payloadActions[0]) ? [payloadActions[0]] : []
    })
  return actions.reduce((projected, action) => {
    // The broadcast can beat its submit receipt. Once the Host knows this
    // enqueue, a still-`sending` outbox row must not queue it again or clear a
    // newer draft — especially after the Host has permanently dropped it.
    if (
      action.action.kind === "message.enqueue" &&
      confirmed.operations.some((operation) => operation.actionId === action.actionId)
    )
      return projected
    return reduceHostStateIntent(projected, action)
  }, confirmed)
}

async function materializeOptimisticMessages(
  state: Extract<HostStateChannelState, { kind: "session" }>,
  db: ReturnType<typeof getDb>
): Promise<boolean> {
  let inserted = false
  for (const queued of state.queue) {
    if (await db.messages.get(queued.messageId)) continue
    const session = await db.sessions.get(state.sessionId)
    // Whitelist the reference subset the queue item carried: a remote client
    // wrote these fields, so they re-validate through `isContextRef` /
    // `readPromptPreambleSummary` before they can land on a local row.
    const referenceMetadata = pickReferenceMetadata({
      mentions: queued.mentions,
      promptPreamble: queued.promptPreamble,
    })
    const message: StoredMessage = {
      id: queued.messageId,
      sessionId: state.sessionId,
      ...(session?.projectId ? { projectId: session.projectId } : {}),
      role: "user",
      parts: [{ type: "text", text: queued.text }],
      metadata: {
        hostState: {
          actionId: queued.actionId,
          clientId: queued.clientId,
          attachmentRefs: queued.attachments,
          optimistic: true,
        },
        ...referenceMetadata,
      },
      createdAt: Date.now(),
    }
    await db.messages.put(message)
    inserted = true
  }

  // A failed operation still in `queue` is waiting for a dispatch retry.
  // Only its removal confirms that this intent will never reach the runtime.
  // Keep that distinction local: neither the Host transcript nor the shared
  // draft (and its client-authored revision) should change to recover a send.
  const refused = state.operations.filter(
    (operation) =>
      operation.kind === "message.enqueue" &&
      operation.status === "failed" &&
      operation.errorCode &&
      !state.queue.some((queued) => queued.actionId === operation.actionId)
  )
  if (refused.length > 0) {
    const localMessages = await db.messages.where("sessionId").equals(state.sessionId).toArray()
    // A reconnect may first observe the dropped snapshot, missing the queued
    // event entirely. This device's durable outbox still holds the submission.
    const outbound = await db.mobileOutboundQueue
      .filter((row) => row.protocol === "host-state" && row.channel === state.channel)
      .toArray()
    for (const operation of refused) {
      const retainedId = refusedHostMessageId(operation.actionId)
      if (await db.messages.get(retainedId)) continue
      let message = localMessages.find(
        (candidate) =>
          (candidate.metadata?.hostState as { actionId?: unknown } | undefined)?.actionId ===
          operation.actionId
      )
      if (!message) {
        const row = outbound.find((candidate) => candidate.actionId === operation.actionId)
        const actions = (row?.payload as { actions?: unknown } | undefined)?.actions
        const action = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined
        if (!isHostStateAction(action) || action.action.kind !== "message.enqueue") continue
        // A canonical message with this id wins, even if it carries no local
        // HostState metadata. Never turn an actual delivery into a refusal.
        if (await db.messages.get(action.action.messageId)) continue
        message = {
          id: action.action.messageId,
          sessionId: state.sessionId,
          role: "user",
          parts: [{ type: "text", text: action.action.text }],
          metadata: {
            hostState: {
              actionId: action.actionId,
              clientId: action.clientId,
              attachmentRefs: action.action.attachments,
              optimistic: true,
            },
            ...pickReferenceMetadata(action.action),
          },
          createdAt: action.createdAt,
        }
      }
      const hostState = message.metadata?.hostState as
        { optimistic?: unknown; refusal?: unknown } | undefined
      if (!hostState || hostState.refusal || message.role !== "user") continue
      await db.messages.put({
        ...message,
        // Never share the Host's id: sync_pull and legacy history hydration
        // can keep upserting its unconfirmed enqueue placeholder under it.
        id: retainedId,
        metadata: {
          ...message.metadata,
          hostState: {
            ...hostState,
            optimistic: true,
            refusal: { code: operation.errorCode, at: operation.updatedAt, messageId: message.id },
          },
        },
      })
    }
  }

  const terminalRows = await db.mobileOutboundQueue
    .where("status")
    .anyOf("rejected", "conflicted")
    .filter((row) => row.protocol === "host-state" && row.channel === state.channel)
    .toArray()
  for (const row of terminalRows) {
    const actions = (row.payload as { actions?: unknown }).actions
    const action = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined
    if (!isHostStateAction(action) || action.action.kind !== "message.enqueue") continue
    const message = await db.messages.get(action.action.messageId)
    const metadata = message?.metadata?.hostState as
      { actionId?: unknown; optimistic?: unknown } | undefined
    if (metadata?.actionId === action.actionId && metadata.optimistic === true) {
      const messageId = action.action.messageId
      await db.messages.delete(messageId)
      await removeMessageProjections(db, [messageId])
    }
  }
  return inserted
}

export function createHostStateService(options: HostStateServiceOptions): HostStateService {
  /** The local profile this Host state is scoped to. */
  const localAccountId = options.accountId
  const now = options.now ?? Date.now
  const maxSnapshotBytes = options.maxSnapshotBytes ?? MAX_HOST_STATE_SNAPSHOT_BYTES
  const maxActionBatch = options.maxActionBatch ?? MAX_HOST_STATE_ACTION_BATCH
  const turns = options.turnObserver ?? hostTurnObserver
  const startInFlightReporter =
    options.startInFlightReporter ??
    ((observer: HostTurnObserver) => startHostTurnInFlightReporter({ observer }))
  const ownerClaims = options.ownerClaims === undefined ? windowOwnerClaims() : options.ownerClaims
  let releaseOwnerClaim: (() => void) | null = null
  let generation: number | null = null
  let heartbeat: ReturnType<typeof setInterval> | null = null
  let heartbeatTicks = 0
  /** Stops the in-flight reporter this service started (ADR-0259 §7). */
  let stopInFlightReporter: (() => void) | null = null
  let stopRemoteSyncListener: (() => void) | null = null
  let recovery: HostStateRecoveryStatus = "recovering"
  /** Actions whose dispatch is running now, so a sweep never sends one twice. */
  const inFlight = new Set<string>()
  let sweeping: Promise<void> | null = null
  /** The turns a Host restart interrupted, being ended or sent again. */
  let restartWork: Promise<void> = Promise.resolve()

  const assertRequestScope = (requestedLocalAccountId: string, runtimeTargetId: string): void => {
    if (requestedLocalAccountId !== localAccountId || runtimeTargetId !== options.runtimeTargetId) {
      throw new Error("host_state_scope_mismatch")
    }
  }

  /** The owner the lease names, when no window of this app is that owner any more. */
  const findGoneOwner = async (): Promise<string | undefined> => {
    if (!ownerClaims || !releaseOwnerClaim) return undefined
    // The row first: an owner claims before it takes the lease, so a claim
    // missing afterwards was given up.
    const owner = (await getDb().hostStateMeta.get(HOST_STATE_META_ID))?.leaseOwnerId
    if (!owner || owner === options.ownerId) return undefined
    const alive = await ownerClaims.held().catch(() => null)
    return alive && !alive.has(owner) ? owner : undefined
  }

  const dropOwnerClaim = (): void => {
    releaseOwnerClaim?.()
    releaseOwnerClaim = null
  }

  const service: HostStateService = {
    /**
     * Bring the Host back up, in an order that never reports state it has not
     * yet checked.
     *
     * 1. Take the lease — winning it is what proves the previous owner is gone,
     *    and an owner whose window is gone need not be waited for — and start
     *    renewing it, so a long recovery cannot outlive it.
     * 2. Settle turns the previous owner left in flight. Nothing is running any
     *    more — the runtime went with it — so a channel still reading `running`
     *    is lying to every replica that reads it. Queued messages survive this.
     * 3. Redrive the ledger: actions left mid-dispatch or mid-broadcast by that
     *    owner, each through its own failure. This is the step production never
     *    took. `recover()` existed and was exercised only by tests, so after a
     *    restart a half-dispatched send simply sat in the ledger forever, and
     *    the client that submitted it waited on a receipt that was never coming.
     * 4. Only then report `ready`. From here the heartbeat also sweeps the
     *    ledger for retries that come due.
     *
     * A failure in 2 or 3 lands on `degraded` rather than throwing: the Host is
     * still the only writer and refusing to start would strand every client,
     * but it must say that what it holds may be stale instead of presenting it
     * as fresh.
     */
    async start(startOptions = {}) {
      releaseOwnerClaim ??= (await ownerClaims?.hold(options.ownerId).catch(() => null)) ?? null
      const acquired = await acquireHostStateLease({
        hostId: options.hostId,
        ownerId: options.ownerId,
        goneOwnerId: await findGoneOwner(),
        now: startOptions.now ?? now(),
      }).catch((error: unknown) => {
        dropOwnerClaim()
        throw error
      })
      generation = acquired.hostGeneration
      recovery = "recovering"

      // Before recovery, not after it: redriving a backlog can take longer than
      // the lease lives, and a lease that lapses mid-recovery hands the Host to
      // another owner while this one is still dispatching.
      if (startOptions.heartbeat !== false && !heartbeat) {
        heartbeatTicks = 0
        heartbeat = setInterval(() => {
          if (generation === null) return
          heartbeatTicks += 1
          void renewHostStateLease({
            ownerId: options.ownerId,
            hostGeneration: generation,
            now: now(),
          })
            .then(() => {
              if (recovery !== "recovering") {
                void sweepDue()
                if (heartbeatTicks % 60 === 0) {
                  void pruneSettledHostStateActions({ now: now() }).catch(() => undefined)
                }
              }
            })
            .catch(() => undefined)
        }, HOST_STATE_LEASE_HEARTBEAT_MS)
      }
      if (!stopRemoteSyncListener) {
        // Account sync publishes each remote apply's tables as a topic, so
        // this service hears it without importing account sync (ADR-0250 §14).
        stopRemoteSyncListener = subscribeTopic("account-sync.remote-changes", (change) => {
          if (!change || generation === null) return
          if (change.tables.has("sessions")) {
            void refreshHostStateFromRemoteSessions(now()).catch(() => undefined)
          }
        })
      }
      // A turn that never settles is never reported; what the brain holds in
      // flight is, every few seconds, for as long as this service runs.
      if (startOptions.heartbeat !== false && !stopInFlightReporter) {
        stopInFlightReporter = startInFlightReporter(turns)
      }

      if (startOptions.recover !== false) {
        try {
          // Settle first, then redrive. Settling expires what the dead runtime
          // held open but keeps queued messages and their operations; redriving
          // first meant a queued message restarted here could be read back as
          // the dead owner's turn and marked lost the moment it started.
          const unsettled = await settleOrphanedTurns()
          const redriven = await redrive(await listPendingHostStateActions(), { startup: true })
          void pruneSettledHostStateActions({ now: now() }).catch(() => undefined)
          recovery = unsettled.failed + redriven.failedRows > 0 ? "degraded" : "ready"
          // After the ledger, so a retried turn is never read back as a
          // stranded action; in the background, so no device read waits on an
          // agent starting (ADR-0253 §7).
          if (unsettled.restarted.length > 0) {
            restartWork = finishRestartedTurns(unsettled.restarted).catch((error) =>
              hostStateLog.error("finishing turns a Host restart interrupted failed", {
                error: error instanceof Error ? error.message : String(error),
              })
            )
          }
        } catch (error) {
          recovery = "degraded"
          hostStateLog.error("recovery failed; serving degraded", {
            hostId: options.hostId,
            hostGeneration: acquired.hostGeneration,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      } else {
        recovery = "ready"
      }
      return service.status()
    },

    async stop() {
      if (heartbeat) clearInterval(heartbeat)
      heartbeat = null
      stopInFlightReporter?.()
      stopInFlightReporter = null
      stopRemoteSyncListener?.()
      stopRemoteSyncListener = null
      const held = generation
      generation = null
      recovery = "recovering"
      if (held === null) return dropOwnerClaim()
      // A lease that cannot be given up lapses by itself.
      await releaseHostStateLease({
        ownerId: options.ownerId,
        hostGeneration: held,
        now: now(),
      }).catch((error: unknown) =>
        hostStateLog.warn("releasing the Host state lease failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      )
      dropOwnerClaim()
    },

    async snapshot(request) {
      assertClosedSnapshotRequest(request)
      assertRequestScope(request.accountId, request.runtimeTargetId)
      let snapshot = await getHostStateSnapshot(request.channel)
      const encoder = new TextEncoder()
      let bytes = encoder.encode(canonicalHostStateJson(snapshot)).byteLength
      if (bytes > maxSnapshotBytes && snapshot.state.kind === "session-index") {
        // Bound tombstoned summaries first so accumulated deleted sessions
        // never push `session-index` past the 512 KiB snapshot ceiling.
        let sessionState = snapshot.state
        for (const maxTombstones of [256, 64, 0]) {
          const compactedSessions = compactSessionIndexSummaries(
            sessionState.sessions,
            now(),
            maxTombstones
          )
          sessionState = { ...sessionState, sessions: compactedSessions }
          const nextSnapshot: HostStateSnapshot = {
            ...snapshot,
            state: sessionState,
            digest: hostStateDigest(sessionState),
          }
          const nextBytes = encoder.encode(canonicalHostStateJson(nextSnapshot)).byteLength
          snapshot = nextSnapshot
          bytes = nextBytes
          if (bytes <= maxSnapshotBytes) break
        }
        if (bytes > maxSnapshotBytes) {
          const trimmedSessions = sessionState.sessions.map((summary) =>
            summary.title && summary.title.length > 96
              ? { ...summary, title: summary.title.slice(0, 96) }
              : summary
          )
          sessionState = { ...sessionState, sessions: trimmedSessions }
          snapshot = { ...snapshot, state: sessionState, digest: hostStateDigest(sessionState) }
          bytes = encoder.encode(canonicalHostStateJson(snapshot)).byteLength
        }
      }
      if (bytes > maxSnapshotBytes) throw new Error("host_state_snapshot_too_large")
      return snapshot
    },

    async submit(request, caller) {
      assertClosedSubmitRequest(request, maxActionBatch)
      assertRequestScope(request.accountId, request.runtimeTargetId)
      assertCaller(caller)
      const results: HostStateActionReceipt[] = []
      for (const action of request.actions) {
        assertRequestScope(action.accountId, action.runtimeTargetId)
        if (action.hostId !== options.hostId) throw new Error("stale_host_generation")
        if (hostStateActionPayloadSize(action) > maxSnapshotBytes) {
          throw new Error("host_state_action_too_large")
        }
        // Authorize BEFORE the ledger. A precondition failure is a legitimate
        // client racing the Host, so it is committed as a rejected row and
        // broadcast; an authorization failure is a device reaching for
        // something it may never do, and must not be able to append to durable
        // Host state or fan an event out to every replica at all.
        const partitionDecision =
          options.authorization === "person-partition"
            ? personPartitionIntentDecision(action.action.kind, personChatCapability())
            : undefined
        if (partitionDecision && !partitionDecision.allowed) {
          const meta = await getHostStateMeta()
          results.push({
            actionId: action.actionId,
            outcome: "rejected",
            hostGeneration: meta.hostGeneration,
            hostSeq: meta.hostSeq,
            rejection: { code: partitionDecision.code, message: partitionDecision.code },
          })
          continue
        }
        if (!partitionDecision && !callerMaySubmitHostStateIntent(caller, action.action)) {
          results.push(await forbiddenReceipt(action, caller))
          continue
        }
        // Holding the grant is not the same as being the one driving. While a
        // device is the effective controller of a session, a live-only intent
        // from anyone else is refused: those intents name state the runtime is
        // holding open right now, and a second client acting on its own view of
        // "what is the run waiting for" aborts turns the controller started or
        // answers prompts it is already looking at.
        if (isSecondClaimant(action, caller, now())) {
          results.push(await notControllerReceipt(action, caller))
          continue
        }
        // A message may only carry attachments this caller actually uploaded
        // into this session. Checked here rather than at dispatch alone
        // because a ref that will never resolve should be refused while the
        // client is still holding the composer open and can re-stage the file
        // — discovering it minutes later, from a failed dispatch, means the
        // user sees a sent message that never carried its screenshot.
        const badRef = await unresolvableAttachmentRef(action, caller)
        if (badRef) {
          results.push(await attachmentRefReceipt(action, caller, badRef))
          continue
        }
        const snapshot = await getHostStateSnapshot(action.channel)
        const precondition = await validateHostStateBusinessAction(action)
        let decision: ReturnType<typeof mutationForAction> = precondition
          ? {
              rejection: {
                ...precondition,
                currentRevision: snapshot.revision,
              },
            }
          : mutationForAction(snapshot.state, action, now())
        if (action.action.kind === "session.delete" && decision.mutation) {
          decision = await carryOutSessionDelete(action, snapshot.revision, decision)
        }
        if (isHostProjectIntent(action.action) && !decision.rejection) {
          decision = await carryOutProjectIntent(action, snapshot.revision, decision)
        }
        const sessionSeed =
          action.action.kind === "session.create" && decision.mutation
            ? await ownedSessionSeed(action.action.seed, {
                partition: options.authorization === "person-partition",
              })
            : undefined
        // Renamed first, so no confirmed state carries the message under the
        // placeholder. The rename moved the channel's revision, so the queued
        // message is built again from the state it now lands on: built from
        // the snapshot above it would repeat the rename's revision.
        if (
          action.action.kind === "message.enqueue" &&
          decision.mutation &&
          (await nameFromFirstMessage(action))
        ) {
          decision = mutationForAction(
            (await getHostStateSnapshot(action.channel)).state,
            action,
            now()
          )
        }
        // The workspace the conversation is leaving, read before the commit
        // rewrites the row, for the roster relink below.
        const movedFrom =
          action.action.kind === "session.workspace" && !decision.rejection
            ? { projectId: (await getDb().sessions.get(action.sessionId!))?.projectId }
            : undefined
        const committed = await commitMovingRace(action, snapshot.revision, () =>
          commitHostStateAction({
            action,
            ...(sessionSeed ? { sessionSeed } : {}),
            mutation: decision.mutation,
            rejection: decision.rejection,
            runtimeDispatchRequired: requiresRuntimeDispatch(action),
            now: now(),
          })
        )
        if (
          movedFrom &&
          action.action.kind === "session.workspace" &&
          committed.event.outcome === "applied" &&
          !committed.duplicate
        ) {
          await relinkRoster(action.sessionId!, movedFrom.projectId, action.action.projectId)
        }
        // A paired client's archive or restore suspends or resumes this
        // Host's live file shares now (ADR-0222 §10). Deletes announce from
        // `deleteSessionsWithTeardown`, which carried them out above.
        if (
          action.action.kind === "session.archive" &&
          committed.event.outcome === "applied" &&
          !committed.duplicate
        ) {
          announceFileSpaceSessionsChanged([action.sessionId!])
        }
        if (
          action.action.kind === "message.enqueue" &&
          action.sessionId &&
          committed.event.outcome === "applied" &&
          !committed.duplicate
        ) {
          turns.accepted(action.actionId, action.sessionId)
        }
        const row = await getHostStateAction(action.hostGeneration, action.actionId)
        if (!row) throw new Error("host_state_ledger_missing")
        // The action is committed: the receipt is the answer whatever happens
        // next. A dispatch failure is recorded on the row and published as the
        // operation's `failed`; failing the submit instead made the transport
        // cache that error as the answer to this idempotency key, so the
        // client's retry replayed it while the Host held a durable action
        // nothing would send. A broadcast or summary failure leaves the row
        // pending for the sweep.
        try {
          await processRow(row)
        } catch (error) {
          hostStateLog.warn("committed action left for the sweep", {
            actionId: action.actionId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        results.push(receiptFromEvent(committed.event, committed.duplicate))
      }
      return { results }
    },

    async status() {
      const [meta, pending] = await Promise.all([getHostStateMeta(), listPendingHostStateActions()])
      return {
        recovery,
        ...(options.authorization === "person-partition"
          ? {
              supportedActions: HOST_STATE_INTENT_KINDS.filter(
                (kind) => personPartitionIntentDecision(kind, personChatCapability()).allowed
              ),
            }
          : {}),
        hostId: meta.hostId,
        hostGeneration: meta.hostGeneration,
        hostSeq: meta.hostSeq,
        leaseExpiresAt: meta.leaseExpiresAt,
        pendingDispatch: pending.filter(
          (row) => row.dispatchState === "pending" || row.dispatchState === "failed"
        ).length,
        pendingBroadcast: pending.filter(
          (row) => row.broadcastState === "pending" || row.summaryState === "pending"
        ).length,
      }
    },

    async recover() {
      const result = await redrive(await listPendingHostStateActions(), { startup: false })
      return { dispatched: result.dispatched, broadcast: result.broadcast }
    },

    restartSettled() {
      return restartWork
    },

    sweep() {
      return sweepDue()
    },

    async titleStoredTurn(sessionId, first) {
      if (!first) return titleAfterFirstTurn(sessionId)
      const channel = sessionStateChannel(options.runtimeTargetId, sessionId)
      await nameFromWords(channel, first.id, first.text)
    },

    async projectRuntimeEnvelope(envelope) {
      if (generation === null) throw new Error("host_state_lease_missing")
      // A subagent's text is not the answer the person is waiting for.
      if (envelope.event.kind === "text-delta" && !envelope.parentRunId) {
        turns.text(envelope.sessionId, envelope.turnId)
      }
      if (!isProjectableRuntimeEvent(envelope)) return null
      // A failure can be the refusal of a turn that never started; the send it
      // belongs to is the one whose turn id it names (`hoststate:<action>` on
      // the built-in rail, the action id itself for a member's agent).
      const runIdOf =
        envelope.event.kind === "failure"
          ? (await import("@/lib/work-submission/host-adapter")).hostStateRunId
          : undefined
      const sendOfTurn = (actionId: string) =>
        actionId === envelope.turnId || runIdOf?.(actionId) === envelope.turnId
      const committed = await commitHostStateRuntimeProjection({
        hostId: options.hostId,
        hostGeneration: generation,
        ownerId: options.ownerId,
        channel: sessionStateChannel(options.runtimeTargetId, envelope.sessionId),
        envelopeId: envelope.eventId,
        envelopeDigest: hostStateDigest(envelope),
        mutation: (state, memory) =>
          mutationForRuntimeEnvelope(state, envelope, memory, sendOfTurn),
        turnMemory: (before, mutation, memory) =>
          runtimeTurnMemoryChange(before, mutation, envelope, memory),
        now: now(),
      })
      // The late end of a superseded turn: nothing to record or broadcast.
      if (!committed.event && !committed.duplicate) return null
      const event = envelope.event
      observeProjection(envelope.sessionId, committed, {
        turnId: envelope.turnId,
        ...(event.kind === "failure"
          ? { failure: runtimeFailureSource(event.code, event.message) }
          : {}),
      })
      const row = await getHostStateAction(generation, `runtime:${envelope.eventId}`)
      if (!row) throw new Error("host_state_ledger_missing")
      await processRow(row)
      const settled = committed.event?.outcome === "applied" ? committed.event.mutation : undefined
      if (
        !committed.duplicate &&
        settled?.kind === "turn.settled" &&
        settled.turn === "completed"
      ) {
        // After the settle is out, and off this call: the title pipeline loads
        // the model client the first time, and the turn's own settle and live
        // frames go first.
        const sessionId = envelope.sessionId
        setTimeout(() => {
          void titleAfterFirstTurn(sessionId).catch((error) => {
            hostStateLog.warn("model title not written", {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            })
          })
        }, 0)
      }
      return committed.event
    },
  }

  /**
   * Upgrade a conversation's preview title to a model-written one once its
   * first turn completes (`host-state-title.ts`), in the channel, so every
   * device and the sidebar take it as they take a rename.
   *
   * Only while the conversation is machine-titled: a title someone chose
   * (`titleAuto: false`, or a channel title that is neither the placeholder
   * nor the first message's preview) is kept, and the commit re-reads the
   * channel so a rename that landed while the model ran wins. One per
   * conversation: its envelope id is the session's. A failed broadcast is
   * left for the sweep, like any committed row's.
   */
  async function titleAfterFirstTurn(sessionId: string): Promise<void> {
    if (generation === null) return
    const session = await getDb().sessions.get(sessionId)
    if (!session || session.titleAuto === false) return
    const channel = sessionStateChannel(options.runtimeTargetId, sessionId)
    const { state } = await getHostStateSnapshot(channel)
    if (state.kind !== "session") return
    const [{ listMessages }, title] = await Promise.all([
      import("@/lib/db/messages"),
      import("./host-state-title"),
    ])
    const currentTitle = state.title ?? ""
    // This Host-owned title job writes only the owner's session projection.
    // Model consumers still re-derive the title's source taint at their boundary.
    const { prepareOwnerHistory } = await import("@/lib/execution/personal-visibility")
    const history = await prepareOwnerHistory(await listMessages(sessionId), { session })
    if (history.withheldMessageIds.length) return
    const source = title.hostStateTitleSource(history.messages, currentTitle)
    if (!source) return
    const generate = options.generateTitle ?? title.createHostStateTitleGenerator()
    const written =
      (await generate({ session, ...source, currentTitle })) ??
      // This process's own chat view may be titling the same conversation (a
      // desktop Host with it open); its title lands on the row, not the
      // channel, and is taken from there instead of asking twice.
      (await title.deviceWrittenTitle(sessionId, source.sourceText, currentTitle))
    if (!written || generation === null) return
    const envelopeId = `model-title:${sessionId}`
    const committed = await commitHostStateRuntimeProjection({
      hostId: options.hostId,
      hostGeneration: generation,
      ownerId: options.ownerId,
      channel,
      envelopeId,
      envelopeDigest: hostStateDigest({ sessionId, title: written }),
      mutation: (current) =>
        current.kind === "session" && current.title === state.title
          ? { kind: "session.renamed", title: written, revision: current.revision + 1 }
          : null,
      now: now(),
    })
    if (!committed.event || committed.duplicate) return
    const row = await getHostStateAction(generation, `runtime:${envelopeId}`)
    try {
      if (row) await processRow(row)
    } catch (error) {
      hostStateLog.warn("model title left for the sweep", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Give a conversation still on its placeholder its first message's opening
   * words as its title, in the channel.
   *
   * The `sessions` row takes them when the message is committed
   * (`host-state-store.ts`), but the channel kept the title `session.create`
   * gave it, and every replica writes the channel's title over its own row on
   * each confirmed update. So a paired browser's conversation flipped to the
   * preview and back to "New conversation" for good. A `session.renamed` of the
   * Host's own, committed just before the message is queued, keeps the two in
   * step, and every client already knows the mutation.
   *
   * Read inside the commit, so a rename that landed meanwhile wins. Its id is
   * the message's action id, so a redelivered send names nothing twice.
   *
   * The title is never worth the message: once the rename is committed, a
   * failed broadcast leaves its row for the sweep, as a committed action's
   * does, and the message is still queued. True when this call renamed.
   */
  async function nameFromFirstMessage(action: HostStateAction): Promise<boolean> {
    if (action.action.kind !== "message.enqueue") return false
    return nameFromWords(action.channel, action.actionId, action.action.text)
  }

  async function nameFromWords(channel: string, sourceId: string, text: string): Promise<boolean> {
    if (generation === null) return false
    // The person's words, not the context envelope in front of them (audit D02).
    const title = instantSessionTitle(stripPromptPreamble(text))
    if (!title) return false
    const envelopeId = `instant-title:${sourceId}`
    const committed = await commitHostStateRuntimeProjection({
      hostId: options.hostId,
      hostGeneration: generation,
      ownerId: options.ownerId,
      channel,
      envelopeId,
      envelopeDigest: hostStateDigest({ actionId: sourceId, title }),
      mutation: (state) =>
        state.kind === "session" && isPlaceholderTitle(state.title)
          ? { kind: "session.renamed", title, revision: state.revision + 1 }
          : null,
      now: now(),
    })
    if (!committed.event || committed.duplicate) return false
    const row = await getHostStateAction(generation, `runtime:${envelopeId}`)
    try {
      if (row) await processRow(row)
    } catch (error) {
      hostStateLog.warn("first-message title left for the sweep", {
        actionId: sourceId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  /**
   * Run an accepted delete BEFORE its ledger row exists.
   *
   * The cascade touches a dozen tables plus the sidecar, the scheduler and the
   * sandbox, so it cannot share the ledger's transaction. Of the two orders
   * left, only this one keeps the Host honest: were the tombstone committed
   * first, a cascade that then failed would leave every replica deleting a
   * conversation the Host still holds. Here the worst case is the reverse — the
   * rows are gone and the ledger commit fails — which the client's retry turns
   * into a `session_not_found` receipt while `sessions` table sync already
   * carries the deletion's tombstones.
   *
   * A redelivered action id that already has a ledger row is never re-run:
   * that row is the answer, even when it recorded a refusal.
   */
  async function carryOutSessionDelete(
    action: HostStateAction,
    currentRevision: number,
    accepted: ReturnType<typeof mutationForAction>
  ): Promise<ReturnType<typeof mutationForAction>> {
    if (await getHostStateAction(action.hostGeneration, action.actionId)) return accepted
    const deleteSessions =
      options.deleteSessions ??
      (async (ids: readonly string[]) => {
        const { deleteSessionsWithTeardown } = await import("@/lib/chat/session-deletion")
        await deleteSessionsWithTeardown(ids)
      })
    try {
      await archiveSessionScratchWorkspace(action.sessionId!)
      await deleteSessions([action.sessionId!])
      return accepted
    } catch (error) {
      // A lock taken after validation, or a teardown the cascade refused. The
      // rows are intact (the cascade is one transaction), so say so.
      const locked = error instanceof SessionHandoffLockedError
      hostStateLog.warn("session delete refused", {
        sessionId: action.sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
      return {
        rejection: {
          code: locked ? error.code : "host_state_session_delete_failed",
          message: locked
            ? "The session is read-only during a handoff."
            : "The Host could not delete the session.",
          currentRevision,
        },
      }
    }
  }

  /**
   * Carry a workspace intent out before its ledger row is committed, as a
   * delete is: the write goes through the project store (and a removal through
   * its stages), none of which a ledger transaction can hold. A refusal from
   * the store (a running or locked conversation, a removal already under way,
   * one that stopped part way) becomes the receipt's rejection, so the client
   * hears why; the row is left as the store left it. A replay of an action the
   * ledger already holds is answered from the ledger, not carried out again.
   */
  async function carryOutProjectIntent(
    action: HostStateAction,
    currentRevision: number,
    accepted: ReturnType<typeof mutationForAction>
  ): Promise<ReturnType<typeof mutationForAction>> {
    if (await getHostStateAction(action.hostGeneration, action.actionId)) return accepted
    if (!isHostProjectIntent(action.action)) return accepted
    const apply =
      options.applyProjectIntent ??
      (async (intent: HostProjectIntent) => {
        const { applyHostProjectIntent } = await import("./host-state-project-writes")
        await applyHostProjectIntent(intent)
      })
    try {
      await apply(action.action)
      return accepted
    } catch (error) {
      const rejection = hostProjectIntentRejection(error) ?? {
        code: "host_state_project_write_failed",
        message: "The Host could not change the workspace.",
      }
      hostStateLog.warn("workspace intent refused", {
        kind: action.action.kind,
        projectId: action.action.projectId,
        code: rejection.code,
        error: error instanceof Error ? error.message : String(error),
      })
      return { rejection: { ...rejection, currentRevision } }
    }
  }

  /**
   * Commit an action, turning a workspace move that went invalid between
   * validation and commit into the rejection validation would have returned.
   * The commit re-plans inside its transaction and rolls back; without this the
   * whole submit batch would error, and the client would see a transport
   * failure for what is an ordinary refusal. A handoff lock taken in the same
   * window is a refusal too. Any other failure still throws.
   */
  async function commitMovingRace(
    action: HostStateAction,
    currentRevision: number,
    commit: () => ReturnType<typeof commitHostStateAction>
  ): ReturnType<typeof commitHostStateAction> {
    try {
      return await commit()
    } catch (error) {
      if (action.action.kind !== "session.workspace") throw error
      const rejection =
        error instanceof HostSessionMoveRefusedError
          ? error.rejection
          : error instanceof SessionHandoffLockedError
            ? { code: error.code, message: "The session is read-only during a handoff." }
            : error instanceof WorkspaceRemovalInProgressError
              ? { code: error.code, message: "The session's workspace is being removed." }
              : null
      if (!rejection) throw error
      hostStateLog.warn("session move refused at commit", {
        sessionId: action.sessionId,
        code: rejection.code,
      })
      return commitHostStateAction({
        action,
        rejection: { ...rejection, currentRevision },
        runtimeDispatchRequired: requiresRuntimeDispatch(action),
        now: now(),
      })
    }
  }

  /**
   * Relink the workspace rosters of a committed move. After the commit, not in
   * it: the rosters live in the project store, whose rows its own `persist()`
   * writes, and a ledger-transaction write would be overwritten by the next
   * one. A roster that fails to relink is logged and left: the move itself is
   * committed and broadcast, the session's `projectId` is what every list and
   * count reads, and failing the receipt would invite a retry the ledger
   * already answers as a duplicate.
   */
  async function relinkRoster(
    sessionId: string,
    previousProjectId: string | undefined,
    projectId: string
  ): Promise<void> {
    const relink =
      options.relinkSessionRoster ??
      (async (id: string, previous: string | undefined, next: string) => {
        const { relinkMovedSessionRoster } = await import("./host-state-session-move")
        await relinkMovedSessionRoster(id, previous, next)
      })
    try {
      await relink(sessionId, previousProjectId, projectId)
    } catch (error) {
      hostStateLog.warn("workspace roster relink failed", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Work every row through its own failure. One poisoned action (a payload a
   * dispatch always throws on, a publish that keeps failing) used to end the
   * whole pass, stranding every unrelated action queued behind it.
   */
  async function redrive(
    rows: readonly HostStateActionRow[],
    context: { startup: boolean }
  ): Promise<{ dispatched: number; broadcast: number; failedRows: number }> {
    let dispatched = 0
    let broadcast = 0
    let failedRows = 0
    for (const row of rows) {
      const beforeDispatch = row.dispatchState
      const beforeBroadcast = row.broadcastState
      try {
        await processRow(row, context)
        if (beforeDispatch === "pending" || beforeDispatch === "failed") dispatched += 1
        if (beforeBroadcast === "pending") broadcast += 1
      } catch (error) {
        failedRows += 1
        hostStateLog.error("redrive of one action failed", {
          actionId: row.actionId,
          hostGeneration: row.hostGeneration,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { dispatched, broadcast, failedRows }
  }

  /**
   * The periodic half of recovery. Startup redrive alone left a failed
   * dispatch, or a broadcast that threw, waiting for the next Host restart; the
   * sweep retries what is due (`nextDispatchAt`, or stranded past the grace
   * window) on the lease heartbeat, one pass at a time.
   */
  function sweepDue(): Promise<void> {
    if (sweeping) return sweeping
    sweeping = (async () => {
      try {
        const at = now()
        const due = (await listPendingHostStateActions()).filter((row) => {
          if (inFlight.has(actionKey(row))) return false
          if (row.dispatchState === "failed") return (row.nextDispatchAt ?? 0) <= at
          return row.updatedAt + HOST_STATE_REDRIVE_GRACE_MS <= at
        })
        if (due.length > 0) await redrive(due, { startup: false })
      } catch (error) {
        hostStateLog.warn("sweep failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        sweeping = null
      }
    })()
    return sweeping
  }

  function actionKey(row: Pick<HostStateActionRow, "hostGeneration" | "actionId">): string {
    return `${row.hostGeneration}\u0000${row.actionId}`
  }

  async function processRow(
    row: HostStateActionRow,
    context: { startup?: boolean } = {}
  ): Promise<void> {
    if (row.asideContextRetirement) {
      await drainHostStateAsideContextRetirement(row.hostGeneration, row.actionId)
      row.asideContextRetirement = undefined
    }
    if (row.dispatchState === "pending" || row.dispatchState === "failed") {
      // Another call is dispatching this very row; it owns the rest of it too.
      if ((await dispatchRow(row, context)) === "busy") return
    }
    if (row.broadcastState === "pending") {
      if (!options.publish) throw new Error("host_state_event_publisher_unavailable")
      await options.publish(HOST_STATE_ACTION_TOPIC, row.event)
      await markHostStateBroadcast(row.hostGeneration, row.actionId)
      row.broadcastState = "completed"
    }
    if (row.summaryState === "pending") {
      await projectSessionSummary(row)
      await markHostStateSummary(row.hostGeneration, row.actionId)
      row.summaryState = "completed"
    }
  }

  async function dispatchRow(
    row: HostStateActionRow,
    context: { startup?: boolean }
  ): Promise<"busy" | "settled"> {
    const key = actionKey(row)
    if (inFlight.has(key)) return "busy"
    if (!row.action) {
      await abandonDispatch(row, "host_state_recovery_payload_missing")
      return "settled"
    }
    if (options.authorization === "person-partition") {
      const decision = personPartitionIntentDecision(row.action.action.kind, personChatCapability())
      if (!decision.allowed) {
        await abandonDispatch(row, decision.code)
        return "settled"
      }
    }
    const scope = dispatchRetryScope(row.action.action.kind)
    // A previous generation's runtime is gone. Its live controls and prompt
    // answers have nothing left to act on — or, worse, would act on a turn
    // that started since — so a restart abandons them instead of replaying.
    if (context.startup && scope !== "always" && generation !== null) {
      if (row.hostGeneration < generation) {
        await abandonDispatch(row, "host_state_host_restarted")
        return "settled"
      }
    }
    if (row.dispatchState === "failed" && scope === "never") {
      await abandonDispatch(row, row.lastErrorCode ?? "runtime_dispatch_failed")
      return "settled"
    }
    if (!options.dispatchRuntime) throw new Error("host_state_runtime_dispatch_unavailable")
    inFlight.add(key)
    try {
      if (row.action.action.kind === "message.enqueue" && row.action.sessionId) {
        turns.admitted(row.actionId, row.action.sessionId)
      }
      let result: HostStateRuntimeDispatchResult | void
      try {
        result = await options.dispatchRuntime(row.action)
      } catch (error) {
        await recordDispatchFailure(row, error, scope)
        return "settled"
      }
      await markHostStateDispatch(row.hostGeneration, row.actionId, {
        state: "completed",
        runtimeCorrelation: result?.correlationId,
      })
      row.dispatchState = "completed"
      // Only an enqueue gets a second word from the runtime — its
      // `queue`/`accepted` event, keyed by the submitting action id — so only
      // an enqueue waits on `dispatching`. Everything else (an abort, a
      // steer, a decision answer) is confirmed by the dispatch call itself
      // returning; parking those on `dispatching` meant they could only ever
      // end up `expired` when the turn settled, so a stop that was honoured
      // was indistinguishable from one that was lost.
      await commitOperationStatus(row, {
        status: row.action.action.kind === "message.enqueue" ? "dispatching" : "acknowledged",
        ...(result?.correlationId ? { correlationId: result.correlationId } : {}),
      })
      return "settled"
    } finally {
      inFlight.delete(key)
    }
  }

  /**
   * Record a failed dispatch: retried later with backoff when its intent may
   * be, abandoned when it may not or when the failure cannot improve. Either
   * way the operation is published `failed` — without that a client is left on
   * `accepted` and, for an abort or a decision answer, with the asking-state it
   * took still held. The reducer gives both back when it sees `failed`, and
   * lets a later successful retry move the operation on again.
   */
  async function recordDispatchFailure(
    row: HostStateActionRow,
    error: unknown,
    scope: "always" | "generation" | "never"
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error)
    const errorCode =
      error instanceof HostStateDispatchAbandonedError
        ? error.code
        : (TERMINAL_DISPATCH_ERRORS.find((code) => message.includes(code)) ??
          (error instanceof Error ? error.name : "runtime_dispatch_failed"))
    const attempts = (row.dispatchAttempts ?? 0) + 1
    const terminal =
      error instanceof HostStateDispatchAbandonedError ||
      TERMINAL_DISPATCH_ERRORS.includes(errorCode) ||
      scope === "never" ||
      attempts >= HOST_STATE_DISPATCH_MAX_ATTEMPTS
    hostStateLog.warn("runtime dispatch failed", {
      actionId: row.actionId,
      kind: row.action?.action.kind,
      attempts,
      terminal,
      error: message,
    })
    if (terminal) {
      await abandonDispatch(row, errorCode, attempts)
      return
    }
    await markHostStateDispatch(row.hostGeneration, row.actionId, {
      state: "failed",
      errorCode,
      attempts,
      nextDispatchAt: now() + hostStateDispatchBackoffMs(attempts),
    })
    row.dispatchState = "failed"
    row.dispatchAttempts = attempts
    row.lastErrorCode = errorCode
    await commitOperationStatus(row, { status: "failed", errorCode }).catch(() => undefined)
  }

  async function abandonDispatch(
    row: HostStateActionRow,
    errorCode: string,
    attempts = row.dispatchAttempts
  ): Promise<void> {
    await markHostStateDispatch(row.hostGeneration, row.actionId, {
      state: "abandoned",
      errorCode,
      ...(attempts === undefined ? {} : { attempts }),
    })
    row.dispatchState = "abandoned"
    row.lastErrorCode = errorCode
    // An abandoned send will never be delivered, so its message leaves the
    // queue with it. Failing only the operation left the message queued and
    // the turn `queued` behind it, so the conversation read as busy for good.
    await commitOperationStatus(row, {
      status: "failed",
      errorCode,
      dropQueued: row.action?.action.kind === "message.enqueue",
    }).catch(() => undefined)
  }

  /**
   * Record where a submitted intent got to, as its own confirmed mutation.
   *
   * Separate from the ledger's `dispatchState`, which is the Host's private
   * retry bookkeeping and never reaches a client. Only intents that go to the
   * runtime have an operation to move; everything else was already settled when
   * it was written.
   */
  async function commitOperationStatus(
    row: HostStateActionRow,
    change: {
      status: HostStateOperation["status"]
      errorCode?: string
      correlationId?: string
      /** Fail a send for good: its message leaves the queue too. */
      dropQueued?: boolean
    }
  ): Promise<void> {
    if (generation === null) throw new Error("host_state_lease_missing")
    if (!row.action || !intentRequiresRuntimeDispatch(row.action.action.kind)) return
    const { dropQueued, ...recorded } = change
    // Its own id: a retried send already recorded `failed` once, and the
    // ledger would take a second `failed` for that same projection.
    const dropping = dropQueued === true && change.status === "failed" && !!change.errorCode
    const envelopeId = `operation:${row.actionId}:${dropping ? "dropped" : change.status}`
    const at = now()
    const committed = await commitHostStateRuntimeProjection({
      hostId: options.hostId,
      hostGeneration: generation,
      ownerId: options.ownerId,
      channel: row.channel,
      envelopeId,
      envelopeDigest: hostStateDigest({ actionId: row.actionId, ...recorded }),
      mutation: (state) =>
        dropping && change.errorCode
          ? {
              kind: "message.dropped",
              actionId: row.actionId,
              errorCode: change.errorCode,
              at,
              revision: state.revision + 1,
            }
          : {
              kind: "operation.changed",
              actionId: row.actionId,
              status: change.status,
              ...(change.errorCode ? { errorCode: change.errorCode } : {}),
              ...(change.correlationId ? { correlationId: change.correlationId } : {}),
              // The reducer has no clock; this is the one it stamps `updatedAt` with.
              at,
              revision: state.revision + 1,
            },
      now: at,
    })
    observeProjection(row.action.sessionId, committed, {})
    const operationRow = await getHostStateAction(generation, `runtime:${envelopeId}`)
    if (operationRow) await processRow(operationRow)
  }

  /**
   * Close out turns a previous owner left running.
   *
   * Winning the lease means that owner is gone, and its runtime went with it —
   * so any channel still reading `queued` / `running` / `awaiting-decision` /
   * `stopping` describes work that stopped without ever saying so. Projecting a
   * lost runtime is exactly the right shape for it: the reducer interrupts the
   * open decisions, expires the operations that can no longer be acknowledged,
   * and lands the turn on `retryable-error` — resumable, because the
   * conversation itself survived.
   */
  async function settleOrphanedTurns(): Promise<{
    failed: number
    restarted: RestartedChannel[]
  }> {
    if (generation === null) throw new Error("host_state_lease_missing")
    const channels = await listHostStateSessionChannels()
    let failed = 0
    const restarted: RestartedChannel[] = []
    for (const channel of channels) {
      try {
        const interrupted = await settleOrphanedTurn(channel)
        if (interrupted) restarted.push(interrupted)
      } catch (error) {
        failed += 1
        hostStateLog.error("settling an orphaned turn failed", {
          channel,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { failed, restarted }
  }

  async function settleOrphanedTurn(channel: string): Promise<RestartedChannel | null> {
    if (generation === null) throw new Error("host_state_lease_missing")
    const snapshot = await getHostStateSnapshot(channel)
    if (snapshot.state.kind !== "session") return null
    const session = snapshot.state
    const { turn } = session
    const restart = options.hostRestart
    if (
      turn !== "queued" &&
      turn !== "running" &&
      turn !== "awaiting-decision" &&
      turn !== "stopping"
    ) {
      // Nothing was in flight, so a submission the previous Host left open
      // describes no turn anyone is waiting on. Close it; never send it again.
      if (restart) {
        for (const stale of await restart.interruptedTurns(session.sessionId)) {
          await restart.fail(stale)
        }
      } else {
        // Between two turns: a send the previous Host was about to start.
        await dropOwnerQueueAfterRestart(channel, session.queue)
      }
      return null
    }
    const envelopeId = `recovery:${generation}:${channel}`
    const lost = await commitHostStateRuntimeProjection({
      hostId: options.hostId,
      hostGeneration: generation,
      ownerId: options.ownerId,
      channel,
      envelopeId,
      envelopeDigest: hostStateDigest({ recovery: generation, channel }),
      mutation: (state) => ({
        kind: "runtime.changed",
        runtime: "unavailable",
        revision: state.revision + 1,
      }),
      now: now(),
    })
    // The turn the previous owner was running ends here, once, on the
    // `other` rail: nothing of it was timed by this process. A turn that was
    // only queued had not started, and its messages are sent or dropped below.
    const ran = turn !== "queued"
    const orphanTurnId = session.activeTurn?.turnId ?? envelopeId
    const reportOrphan = (event: HostStateAppliedAction, outcome: HostTurnOutcome, code: string) =>
      turns.settled(
        session.sessionId,
        orphanTurnId,
        outcome,
        { from: "cognia", code },
        appliedTurnIdentity(event)
      )
    // ADR-0253 §7: a turn the previous Host held is one its restart
    // interrupted, and the member is told so rather than that the runtime
    // went away. A brain that crashed under a live Host keeps the runtime loss.
    const interrupted = restart ? await restart.interruptedTurns(session.sessionId) : []
    const startedBefore =
      restart !== undefined && (session.activeTurn?.startedAt ?? Infinity) < restart.bootedAt
    const endsWithRuntimeLoss = !restart || (interrupted.length === 0 && !startedBefore)
    // Counted on the commit, before its publication can fail: a recovery that
    // re-publishes the row later does not come back here.
    if (endsWithRuntimeLoss && ran && !lost.duplicate && lost.event?.outcome === "applied") {
      reportOrphan(lost.event, "failed", "host_state_runtime_unavailable")
    }
    const row = await getHostStateAction(generation, `runtime:${envelopeId}`)
    if (row) await processRow(row)
    if (!restart) await dropOwnerQueueAfterRestart(channel, session.queue)
    if (!restart || endsWithRuntimeLoss) return null
    // A Stop the previous Host acknowledged is finished by its restart: the
    // turn reads as stopped, not as one the restart broke and may retry.
    const stopped = turn === "stopping"
    const restartedId = `recovery:${generation}:${channel}:host-restarted`
    const ended = await commitHostStateRuntimeProjection({
      hostId: options.hostId,
      hostGeneration: generation,
      ownerId: options.ownerId,
      channel,
      envelopeId: restartedId,
      envelopeDigest: hostStateDigest({
        recovery: generation,
        channel,
        code: HOST_STATE_HOST_RESTARTED,
      }),
      mutation: (state) =>
        stopped
          ? { kind: "turn.settled", turn: "aborted", revision: state.revision + 1 }
          : {
              kind: "turn.settled",
              turn: "retryable-error",
              errorCode: HOST_STATE_HOST_RESTARTED,
              revision: state.revision + 1,
            },
      now: now(),
    })
    if (ran && !ended.duplicate && ended.event?.outcome === "applied") {
      // Mirrors the settle above. A turn sent again after the restart is a
      // turn of its own, timed from its resend.
      reportOrphan(ended.event, stopped ? "cancelled" : "failed", HOST_STATE_HOST_RESTARTED)
    }
    const restartedRow = await getHostStateAction(generation, `runtime:${restartedId}`)
    if (restartedRow) await processRow(restartedRow)
    const queuedIds = new Set(session.queue.map((item) => item.actionId))
    return {
      channel,
      sessionId: session.sessionId,
      attempted: interrupted.filter((item) => !queuedIds.has(item.actionId)),
      queued: session.queue,
      submissions: new Map(interrupted.map((item) => [item.actionId, item])),
      stopped,
    }
  }

  /**
   * End or retry what a Host restart interrupted (ADR-0253 §7).
   *
   * Off (the default): every interrupted turn ends `host_restarted` and the
   * messages queued behind it are dropped with the same code, so nothing is
   * left reading as pending. On: a turn the previous Host had started is sent
   * again after the transcript says so, since a tool effect of its first
   * attempt may repeat; queued messages, which never started, are simply
   * delivered. A turn is sent again with the files it carried, which its
   * Host held for it until it settles (ADR-0253 §9 G25); one whose words
   * cannot be read back, or whose files are no longer held, ends
   * `host_restarted` either way.
   */
  async function finishRestartedTurns(channels: readonly RestartedChannel[]): Promise<void> {
    const restart = options.hostRestart
    if (!restart) return
    const resume = await restart.resumeEnabled().catch((error) => {
      hostStateLog.warn("resumeAfterRestart unreadable; ending interrupted turns", {
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    })
    for (const channel of channels) {
      try {
        await finishRestartedChannel(restart, channel, resume)
      } catch (error) {
        hostStateLog.error("finishing an interrupted conversation failed", {
          channel: channel.channel,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  async function finishRestartedChannel(
    restart: HostRestartRecovery,
    channel: RestartedChannel,
    resume: boolean
  ): Promise<void> {
    for (const turn of channel.attempted) {
      // Whatever the organization chose, a turn the person stopped stays
      // stopped: sending it again would undo their Stop.
      if (channel.stopped) {
        await restart.cancel(turn)
        continue
      }
      if (!resume || turn.text === null || turn.messageId === null || turn.attachmentsLost) {
        await restart.fail(turn)
        continue
      }
      await restart.markRetry(turn)
      await redispatchAfterRestart(restart, channel, turn, {
        actionId: turn.actionId,
        clientId: "host-restart",
        messageId: turn.messageId,
        text: turn.text,
        attachments: turn.attachments,
      })
    }
    for (const item of channel.queued) {
      const submission = channel.submissions.get(item.actionId)
      if (!resume) {
        if (submission) await restart.fail(submission)
        await dropQueuedAfterRestart(channel.channel, item.actionId)
        continue
      }
      await redispatchAfterRestart(restart, channel, submission ?? null, item)
    }
  }

  async function redispatchAfterRestart(
    restart: HostRestartRecovery,
    channel: RestartedChannel,
    submission: InterruptedHostStateTurn | null,
    message: Pick<
      HostStateQueuedMessage,
      "actionId" | "clientId" | "messageId" | "text" | "attachments" | "mentions" | "promptPreamble"
    >
  ): Promise<void> {
    if (generation === null) throw new Error("host_state_lease_missing")
    const queued = channel.queued.some((item) => item.actionId === message.actionId)
    const giveUp = async () => {
      if (submission) await restart.fail(submission)
      if (queued) await dropQueuedAfterRestart(channel.channel, message.actionId)
    }
    if (!options.dispatchRuntime) return giveUp()
    const action: HostStateAction = {
      channel: channel.channel,
      accountId: localAccountId,
      runtimeTargetId: options.runtimeTargetId,
      hostId: options.hostId,
      hostGeneration: generation,
      sessionId: channel.sessionId,
      clientId: message.clientId,
      clientSeq: 0,
      actionId: message.actionId,
      createdAt: now(),
      action: {
        kind: "message.enqueue",
        messageId: message.messageId,
        text: message.text,
        attachments: message.attachments,
        ...(message.mentions ? { mentions: message.mentions } : {}),
        ...(message.promptPreamble ? { promptPreamble: message.promptPreamble } : {}),
      },
    }
    restart.permit(message.actionId)
    // Sent again by this Host: timed from now, its accept time went with the
    // previous one.
    turns.admitted(message.actionId, channel.sessionId)
    try {
      await options.dispatchRuntime(action)
    } catch (error) {
      restart.revoke(message.actionId)
      turns.sendEnded(
        message.actionId,
        {
          from: "cognia",
          code:
            error instanceof HostStateDispatchAbandonedError
              ? error.code
              : HOST_STATE_HOST_RESTARTED,
        },
        // One resend per restart generation.
        `host-restart-resend\u001f${options.hostId}\u001f${generation}\u001f${message.actionId}`
      )
      hostStateLog.warn("a turn interrupted by a Host restart was not sent again", {
        actionId: message.actionId,
        error: error instanceof Error ? error.message : String(error),
      })
      // The dispatcher already ended an abandoned turn with its own code.
      if (error instanceof HostStateDispatchAbandonedError) {
        if (queued) await dropQueuedAfterRestart(channel.channel, message.actionId, error.code)
        return
      }
      await giveUp()
    }
  }

  /**
   * An owner Host has no restart recovery (`hostRestart`) to send again what
   * waited behind a running turn in the previous process (F05: the owner's
   * rail holds such a send until that turn ends). The message ends
   * `host_restarted`, so no replica keeps showing it as pending, and its
   * sender sees it refused. One whose dispatch never finished is not dropped:
   * the startup redrive sends it, as it always has.
   */
  async function dropOwnerQueueAfterRestart(
    channel: string,
    queue: readonly Pick<HostStateQueuedMessage, "actionId">[]
  ): Promise<void> {
    if (queue.length === 0) return
    const redriven = new Set(
      (await listPendingHostStateActions())
        .filter((row) => row.dispatchState === "pending" || row.dispatchState === "failed")
        .map((row) => row.actionId)
    )
    for (const item of queue) {
      if (!redriven.has(item.actionId)) await dropQueuedAfterRestart(channel, item.actionId)
    }
  }

  async function dropQueuedAfterRestart(
    channel: string,
    actionId: string,
    errorCode: string = HOST_STATE_HOST_RESTARTED
  ): Promise<void> {
    if (generation === null) throw new Error("host_state_lease_missing")
    const envelopeId = `restart-drop:${generation}:${actionId}`
    const at = now()
    const committed = await commitHostStateRuntimeProjection({
      hostId: options.hostId,
      hostGeneration: generation,
      ownerId: options.ownerId,
      channel,
      envelopeId,
      envelopeDigest: hostStateDigest({ restartDrop: generation, actionId, errorCode }),
      mutation: (state) => ({
        kind: "message.dropped",
        actionId,
        errorCode,
        at,
        revision: state.revision + 1,
      }),
      now: at,
    })
    observeProjection(undefined, committed, {})
    const row = await getHostStateAction(generation, `runtime:${envelopeId}`)
    if (row) await processRow(row)
  }

  /**
   * Tell the turn observer what a freshly applied runtime projection did: a
   * turn started, a turn settled, or a send ended without one. A duplicate
   * commit or an unapplied one says nothing new, so each is observed once.
   */
  function observeProjection(
    sessionId: string | undefined,
    committed: { event: HostStateAppliedAction | null; duplicate: boolean },
    context: { turnId?: string; failure?: TurnFailureSource }
  ): void {
    if (committed.duplicate || committed.event?.outcome !== "applied") return
    const mutation = committed.event.mutation
    if (!mutation) return
    if (mutation.kind === "turn.started" && sessionId) {
      turns.started(sessionId, mutation.turnId)
    } else if (mutation.kind === "turn.settled" && sessionId && context.turnId) {
      turns.settled(
        sessionId,
        context.turnId,
        hostTurnOutcome(mutation.turn),
        context.failure ?? { from: "unknown" },
        appliedTurnIdentity(committed.event)
      )
    } else if (mutation.kind === "message.dropped") {
      turns.sendEnded(
        mutation.actionId,
        runtimeFailureSource(mutation.errorCode),
        appliedTurnIdentity(committed.event)
      )
    }
  }

  async function projectSessionSummary(source: HostStateActionRow): Promise<void> {
    if (generation === null) throw new Error("host_state_lease_missing")
    const snapshot = await getHostStateSnapshot(source.channel)
    if (snapshot.state.kind !== "session") return
    const session = snapshot.state
    const indexChannel = sessionIndexChannel(options.runtimeTargetId)
    const envelopeId = `session-index:${source.actionId}`
    await commitHostStateRuntimeProjection({
      hostId: options.hostId,
      hostGeneration: generation,
      ownerId: options.ownerId,
      channel: indexChannel,
      envelopeId,
      envelopeDigest: hostStateDigest({
        source: source.payloadDigest,
        sessionId: session.sessionId,
      }),
      mutation: (state) => {
        if (state.kind !== "session-index") throw new Error("host_state_channel_mismatch")
        return {
          kind: "session.upserted",
          revision: state.revision + 1,
          session: {
            sessionId: session.sessionId,
            ...(session.title ? { title: session.title } : {}),
            conversation: session.conversation,
            turn: session.turn,
            revision: session.revision,
            transcriptRevision: session.transcriptRevision,
            ...(session.tombstone ? { tombstone: session.tombstone } : {}),
          },
        }
      },
      now: now(),
    })
    const indexRow = await getHostStateAction(generation, `runtime:${envelopeId}`)
    if (!indexRow) throw new Error("host_state_ledger_missing")
    await processRow(indexRow)
  }

  return service
}

function isProjectableRuntimeEvent(envelope: AgentEventEnvelope): boolean {
  const event = envelope.event
  // `requires-action` says a decision is blocking without naming it. The
  // decision events carry the request itself, and projecting the bare hint
  // would set `awaiting-decision` over an empty decision list — a turn frozen
  // on a prompt no client can render or answer.
  if (event.kind === "session-state" && event.state === "requires-action") return false
  return [
    "lifecycle",
    "permission-request",
    "permission-resolved",
    "elicitation-request",
    "elicitation-resolved",
    "queue",
    "session-state",
    "failure",
  ].includes(event.kind)
}

/**
 * Provenance for a decision raised by a subagent rather than the main loop.
 *
 * `parentRunId` is the only signal the envelope carries: a run with a parent is
 * a subagent run. Surfacing it matters because the prompt a user is asked to
 * approve may come from work they never directly started, and the answer still
 * goes back to the real ephemeral request — the origin is provenance, not a
 * routing hint.
 */
function decisionOrigin(envelope: AgentEventEnvelope): HostStateDecision["origin"] {
  return envelope.parentRunId ? { subagentId: envelope.runId } : undefined
}

/**
 * The one place a runtime event becomes confirmed HostState.
 *
 * Everything here is an observation, never a request. That asymmetry with
 * {@link mutationForAction} is the point: a client asks, and only what the
 * runtime reports moves the turn, the decisions or the transcript.
 */
function mutationForRuntimeEnvelope(
  state: HostStateChannelState,
  envelope: AgentEventEnvelope,
  memory: HostStateRuntimeTurnMemory = { endedTurns: [] },
  sendOfTurn: (actionId: string) => boolean = (actionId) => actionId === envelope.turnId
): HostStateMutation | null {
  if (state.kind !== "session") throw new Error("host_state_channel_mismatch")
  const revision = state.revision + 1
  const event = envelope.event
  const at = parseRuntimeTimestamp(envelope.timestamp)
  const ended = memory.endedTurns.find((item) => item.turnId === envelope.turnId)
  // An event from a turn the runtime already ended: a late copy, not a new
  // turn under the same id (an id can repeat: a send without a turn id of its
  // own runs as the same one each time).
  const staleEndedStart = isStaleEndedTurnStart(state, envelope, ended, at)
  if (isTerminalRuntimeEvent(event)) {
    const end = endOfTurn(state, envelope, ended !== undefined)
    if (end === "ignore") return null
    if (end === "unstarted" && event.kind === "failure") {
      // A turn refused before it started: the send that asked for it ends
      // here, with the runtime's reason, instead of staying queued behind a
      // turn that will never run.
      const send = state.queue.find((item) => sendOfTurn(item.actionId))
      if (send) {
        return {
          kind: "message.dropped",
          actionId: send.actionId,
          errorCode: event.code || "turn_error",
          at,
          revision,
        }
      }
      // A refusal no queued send asked for ends nothing more than a settled
      // conversation already shows.
      if (TERMINAL_TURN_STATUSES.includes(state.turn)) return null
    }
  }
  switch (event.kind) {
    case "lifecycle":
      if (event.phase === "started") {
        if (staleEndedStart && state.activeTurn?.turnId !== envelope.turnId) return null
        return { kind: "turn.started", turnId: envelope.turnId, startedAt: at, revision }
      }
      // `ended` AND `interrupted` both close exactly one turn, and neither ends
      // the conversation — that is `conversation`'s axis. Treating this as the
      // end of the conversation is what locked a composer the user could
      // legitimately keep typing into.
      //
      // They are still two different outcomes. The `turn.abort` operation is
      // not a substitute: a desktop Stop and a killed sidecar interrupt the
      // turn without any client having submitted one, so collapsing this into
      // `completed` reported work that was cut short as having finished
      // normally, on every replica.
      return {
        kind: "turn.settled",
        turn: event.phase === "interrupted" ? "aborted" : "completed",
        revision,
      }
    case "permission-request":
      return {
        kind: "decision.requested",
        decision: {
          requestId: event.requestId,
          kind: "tool-approval",
          status: "pending",
          label: event.toolName,
          requestedAt: at,
          ...(decisionOrigin(envelope) ? { origin: decisionOrigin(envelope) } : {}),
        },
        revision,
      }
    case "permission-resolved":
      return { kind: "decision.settled", requestId: event.requestId, status: "resolved", revision }
    case "elicitation-request":
      return {
        kind: "decision.requested",
        decision: {
          requestId: event.requestId,
          kind: "elicitation",
          status: "pending",
          label: event.prompt,
          requestedAt: at,
          ...(decisionOrigin(envelope) ? { origin: decisionOrigin(envelope) } : {}),
        },
        revision,
      }
    case "elicitation-resolved":
      return { kind: "decision.settled", requestId: event.requestId, status: "resolved", revision }
    case "queue":
      // `queueId` is the submitting action's id — the dispatcher passes it
      // through — so a queue event is the runtime acknowledging that exact
      // operation. `dropped` is the case that used to vanish: the message left
      // the queue with the session still reading "queued" and nothing to say it
      // was never delivered.
      if (event.phase === "accepted") {
        return {
          kind: "operation.changed",
          actionId: event.queueId,
          status: "acknowledged",
          at,
          revision,
        }
      }
      if (event.phase === "delivered") {
        return { kind: "message.dequeued", actionId: event.queueId, revision }
      }
      // `dropped` leaves the queue too. Marking only the operation `failed`
      // left the message itself in `queue` forever — every replica kept showing
      // a send that would never happen, `materializeOptimisticMessages` kept
      // rewriting it into the transcript, and the turn stayed `queued` behind
      // it. `message.dropped` does both halves in one mutation: the reason is
      // recorded on the operation AND the row leaves the queue.
      return {
        kind: "message.dropped",
        actionId: event.queueId,
        errorCode: event.reason ?? "host_state_queue_dropped",
        at,
        revision,
      }
    case "session-state":
      // `requires-action` never reaches here (see `isProjectableRuntimeEvent`).
      if (event.state !== "running") return { kind: "turn.settled", turn: "completed", revision }
      // `running` is a state report, and the built-in rail's only start
      // signal. Of the running turn it re-states the turn, from when it
      // started. Of a turn the runtime ended, one made before that end is a
      // late copy: applied, it re-opened the settled turn or took the place
      // of the turn running now, whose own end was then thrown away as
      // another turn's.
      if (state.activeTurn?.turnId === envelope.turnId) {
        return {
          kind: "turn.started",
          turnId: envelope.turnId,
          startedAt: state.activeTurn.startedAt,
          revision,
        }
      }
      if (staleEndedStart) return null
      return { kind: "turn.started", turnId: envelope.turnId, startedAt: at, revision }
    case "failure":
      // The runtime already knows whether trying again could work. Collapsing
      // both into one error state made every failure look permanent, so a
      // client could not honestly offer "retry".
      //
      // The code goes with it so a member reads "monthly limit reached"
      // rather than a bare failure. Only a code: the message can carry a
      // provider's body.
      return {
        kind: "turn.settled",
        turn: event.retryable === true ? "retryable-error" : "fatal-error",
        ...(isTurnErrorCode(event.code) ? { errorCode: event.code } : {}),
        revision,
      }
    default:
      throw new Error("host_state_runtime_event_not_projectable")
  }
}

function isTerminalRuntimeEvent(event: AgentEventEnvelope["event"]): boolean {
  return (
    event.kind === "failure" ||
    (event.kind === "lifecycle" && event.phase !== "started") ||
    (event.kind === "session-state" && event.state !== "running")
  )
}

/**
 * What a terminal event of `envelope`'s turn ends.
 *
 * Every terminal event names the turn it ends. With a turn running, only that
 * turn's end applies: one for another turn is the late end of a superseded
 * one, and applied it aborted the turn that replaced it and interrupted that
 * turn's pending approvals. With none running, an end of a turn the runtime
 * already ended (`ended`) is a second end of it, and would overwrite its
 * outcome (a failure read back as completed). An end of any other turn is the
 * runtime's first word about it: a turn refused before it started.
 */
function endOfTurn(
  state: Extract<HostStateChannelState, { kind: "session" }>,
  envelope: AgentEventEnvelope,
  ended: boolean
): "active" | "unstarted" | "ignore" {
  if (state.activeTurn) return state.activeTurn.turnId === envelope.turnId ? "active" : "ignore"
  if (ended) return "ignore"
  // A refusal says why; any other end of a turn that never started has
  // nothing to end once the conversation has settled.
  if (envelope.event.kind === "failure") return "unstarted"
  return TERMINAL_TURN_STATUSES.includes(state.turn) ? "ignore" : "unstarted"
}

/**
 * What an applied runtime projection teaches the Host-only turn memory: the
 * turn a settle or a refusal ended, the active turn another start superseded,
 * and a turn that starts again under its old id (a resend after a restart).
 */
/**
 * Whether a `lifecycle: started` or `session-state: running` envelope belongs
 * to an already-ended turn rather than a fresh turn reusing the same id
 * (audit A16).
 *
 * Wall-clock timestamps alone miss two real cases: a fast turn whose `running`
 * and `ended` share one millisecond (`at === ended.at`), and clock jitter on a
 * late frame whose `sequence` is strictly earlier than the terminal event's.
 * While a different turn is actively running, an ended turn's same-ms or
 * same-attempt start/running frame must never preempt it.
 */
function isStaleEndedTurnStart(
  state: Extract<HostStateChannelState, { kind: "session" }>,
  envelope: AgentEventEnvelope,
  ended: HostStateEndedTurn | undefined,
  at: number
): boolean {
  if (!ended) return false
  if (at < ended.at) return true
  const hasBothAttempts = ended.attemptId !== undefined && Boolean(envelope.attemptId)
  const differentAttempt = hasBothAttempts && envelope.attemptId !== ended.attemptId
  const beforeEndSequence =
    ended.endSequence !== undefined &&
    Number.isFinite(envelope.sequence) &&
    envelope.sequence < ended.endSequence
  const otherTurnActive = Boolean(state.activeTurn && state.activeTurn.turnId !== envelope.turnId)

  if (at === ended.at) {
    // A genuinely distinct retry attempt in the same millisecond is allowed when
    // idle, never when another turn is actively running.
    if (differentAttempt) return otherTurnActive
    if (otherTurnActive) return true
    if (beforeEndSequence) return true
    if (ended.superseded) return true
    return false
  }

  // `at > ended.at`:
  // - While another turn is active, only a demonstrably new attempt may
  //   preempt it — never the same ended/superseded attempt or a legacy
  //   attempt-less ended record.
  if (otherTurnActive) return !differentAttempt
  // - While idle, a superseded turn's old loop (same attempt or attempt-less)
  //   must not reopen the conversation after the replacement finished; a
  //   cleanly settled turn reused at a strictly later millisecond (e.g.
  //   unstamped sends or person-agent where `started` is at sequence >= 1)
  //   starts normally.
  if (ended.superseded && !differentAttempt) return true
  return false
}

function endedTurnFromEnvelope(
  turnId: string,
  at: number,
  envelope: AgentEventEnvelope
): HostStateEndedTurn {
  return {
    turnId,
    at,
    ...(envelope.attemptId ? { attemptId: envelope.attemptId } : {}),
    ...(Number.isFinite(envelope.sequence) ? { endSequence: envelope.sequence } : {}),
  }
}

function runtimeTurnMemoryChange(
  before: HostStateChannelState,
  mutation: HostStateMutation,
  envelope: AgentEventEnvelope,
  memory: HostStateRuntimeTurnMemory = { endedTurns: [] }
): HostStateRuntimeTurnMemoryChange | null {
  if (before.kind !== "session") return null
  const at = parseRuntimeTimestamp(envelope.timestamp)
  switch (mutation.kind) {
    case "turn.started":
      return {
        resumed: mutation.turnId,
        activeTurnAttemptId: envelope.attemptId ?? null,
        ...(before.activeTurn && before.activeTurn.turnId !== mutation.turnId
          ? {
              ended: [
                {
                  turnId: before.activeTurn.turnId,
                  at,
                  ...(memory.activeTurnAttemptId !== undefined
                    ? { attemptId: memory.activeTurnAttemptId }
                    : {}),
                  superseded: true,
                },
              ],
            }
          : {}),
      }
    case "turn.settled":
      return {
        activeTurnAttemptId: null,
        ended: [endedTurnFromEnvelope(before.activeTurn?.turnId ?? envelope.turnId, at, envelope)],
      }
    case "message.dropped":
      // Only the refusal above ends a turn with a drop; a runtime's own queue
      // drop is about a message, and its envelope may name the running turn.
      return envelope.event.kind === "failure"
        ? { ended: [endedTurnFromEnvelope(envelope.turnId, at, envelope)] }
        : null
    default:
      return null
  }
}

/**
 * The durable identity of the applied change that ended a turn: its Host,
 * channel and place in that channel's ledger. A report derived from it is the
 * same report however often it is sent (ADR-0259 §7).
 */
function appliedTurnIdentity(event: HostStateAppliedAction): string {
  return [
    "host-state-applied",
    event.hostId,
    event.channel,
    event.hostGeneration,
    event.hostSeq,
  ].join("\u001f")
}

/** A settled turn's outcome for the turn metrics (ADR-0259 §7). */
function hostTurnOutcome(
  turn: Extract<HostStateMutation, { kind: "turn.settled" }>["turn"]
): HostTurnOutcome {
  if (turn === "completed") return "completed"
  if (turn === "aborted") return "cancelled"
  return "failed"
}

function parseRuntimeTimestamp(value: string): number {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) throw new Error("host_state_runtime_timestamp_invalid")
  return timestamp
}

/**
 * Reject a submit whose caller identity never reached the Host.
 *
 * The Rust RPC layer injects it on every `host_state_submit`, so an absent
 * caller means the request arrived through a path that skipped
 * `bind_authority` — which is exactly the path an attacker would want. Failing
 * the whole batch is deliberate: silently treating it as "no grants" would
 * return per-action receipts that read like an ordinary permission denial and
 * hide a routing bug.
 */
function assertCaller(caller: HostStateSubmitCaller | undefined): asserts caller {
  if (!caller || typeof caller.deviceId !== "string" || !caller.deviceId) {
    throw new Error("host_state_caller_unbound")
  }
  // The adapter passes a non-array through untouched precisely so this can
  // fire; coercing it to `[]` there made the whole check unreachable.
  if (!Array.isArray(caller.grants)) throw new Error("host_state_caller_unbound")
  if (caller.grants.some((grant) => typeof grant !== "string")) {
    throw new Error("host_state_caller_unbound")
  }
}

/**
 * Receipt for an action the caller is not authorized to submit. Reports the
 * capability that was missing so the client can explain *which* grant to ask
 * for rather than showing an undifferentiated "forbidden".
 */
async function forbiddenReceipt(
  action: HostStateAction,
  caller: HostStateSubmitCaller
): Promise<HostStateActionReceipt> {
  const meta = await getHostStateMeta()
  const capability = hostStateIntentCapability(action.action)
  hostStateLog.warn("refusing an action the device is not granted", {
    deviceId: caller.deviceId,
    intent: action.action.kind,
    capability,
  })
  return {
    actionId: action.actionId,
    outcome: "rejected",
    hostGeneration: meta.hostGeneration,
    hostSeq: meta.hostSeq,
    rejection: {
      code: "host_state_forbidden",
      message: `the device is not authorized for ${action.action.kind}`,
    },
  }
}

/**
 * True when a live-only intent arrives from someone other than the device
 * currently driving the session.
 *
 * Deliberately NOT a grant check — that already happened — and deliberately not
 * "is the caller attached". Requiring an attachment would refuse every client
 * that drives a companion host through the ordinary chat surface
 * (`use-agent-chat-controller`), which submits `turn.abort` and
 * `approval.respond` and never calls `session_attach`; making them all attach
 * belongs with the shared composer, not with this gate. What this DOES refuse
 * is the case the attach lease exists to decide: somebody is already holding
 * the wheel, so nobody else may steer, abort, or answer.
 *
 * Safe intents skip it entirely — a draft, a queued message and a follow-up
 * describe work to do next, and the queue decides when it runs.
 */
function isSecondClaimant(
  action: HostStateAction,
  caller: HostStateSubmitCaller,
  at: number
): boolean {
  if (!hostStateIntentRequiresLiveControl(action.action.kind)) return false
  const sessionId = action.sessionId
  // A live-only intent with no session names no live state; there is nothing to
  // be the controller OF, and refusing it would be refusing on a technicality.
  if (!sessionId) return false
  const controller = effectiveController(sessionId, at)
  return controller !== null && controller !== caller.deviceId
}

/**
 * The first attachment ref on a `message.enqueue` that this caller cannot use
 * here, or null when every ref checks out (including when there are none).
 *
 * Three ways a ref fails, and all three are the same answer to the client:
 * it names an upload that never committed, one that belongs to another device,
 * or one staged against a different session. Naming which would tell a device
 * whether an id it guessed exists.
 */
async function unresolvableAttachmentRef(
  action: HostStateAction,
  caller: HostStateSubmitCaller
): Promise<string | null> {
  if (action.action.kind !== "message.enqueue") return null
  const refs = action.action.attachments
    .map((attachment) => attachment.ref)
    .filter((ref): ref is string => typeof ref === "string" && ref.length > 0)
  if (refs.length === 0) return null
  const sessionId = action.sessionId
  if (!sessionId) return refs[0] ?? null
  const { resolveAttachmentRef } = await import("@/lib/db/session-attachment-uploads")
  for (const ref of refs) {
    const row = await resolveAttachmentRef(ref, { sessionId, deviceId: caller.deviceId })
    if (!row) return ref
  }
  return null
}

/** Receipt for a message whose attachment the Host cannot hand to the runtime. */
async function attachmentRefReceipt(
  action: HostStateAction,
  caller: HostStateSubmitCaller,
  ref: string
): Promise<HostStateActionReceipt> {
  const meta = await getHostStateMeta()
  hostStateLog.warn("refusing a message whose attachment ref does not resolve", {
    deviceId: caller.deviceId,
    ref,
  })
  return {
    actionId: action.actionId,
    outcome: "rejected",
    hostGeneration: meta.hostGeneration,
    hostSeq: meta.hostSeq,
    rejection: {
      code: "host_state_attachment_unavailable",
      message: "an attachment on this message is no longer available on the host",
    },
  }
}

/**
 * Receipt for a live-only intent from a device that is not the one driving the
 * session. Distinct from {@link forbiddenReceipt}: the grant is fine and
 * nothing needs to be re-authorized — the client refreshes and sees who holds
 * the session, or takes over once that lease lapses.
 */
async function notControllerReceipt(
  action: HostStateAction,
  caller: HostStateSubmitCaller
): Promise<HostStateActionReceipt> {
  const meta = await getHostStateMeta()
  hostStateLog.warn("refusing a live-only intent from a non-controller", {
    deviceId: caller.deviceId,
    intent: action.action.kind,
  })
  return {
    actionId: action.actionId,
    outcome: "rejected",
    hostGeneration: meta.hostGeneration,
    hostSeq: meta.hostSeq,
    rejection: {
      code: "host_state_not_controller",
      message: "another device is currently controlling the session",
    },
  }
}

function receiptFromEvent(
  event: HostStateAppliedAction,
  duplicate: boolean
): HostStateActionReceipt {
  return {
    actionId: event.origin?.actionId ?? "server",
    outcome: duplicate ? "duplicate" : event.outcome,
    hostGeneration: event.hostGeneration,
    hostSeq: event.hostSeq,
    ...(event.rejection ? { rejection: event.rejection } : {}),
  }
}

/**
 * What one client-submitted intent does to confirmed HostState.
 *
 * The rule: an intent may record that something was *asked for* and may never
 * record it *done*. Anything the runtime has to carry out becomes an
 * {@link HostStateOperation}; the effect arrives later, from
 * {@link mutationForRuntimeEnvelope}. Intents that are pure Host bookkeeping —
 * rename, archive, draft, transcript surgery — have no runtime step and apply
 * in full.
 */
function mutationForAction(
  state: HostStateChannelState,
  action: HostStateAction,
  now: number
): {
  mutation?: HostStateMutation
  rejection?: { code: string; message: string; currentRevision?: number }
} {
  if (state.kind !== "session") return {}
  if (state.tombstone) {
    return {
      rejection: {
        code: "session_deleted",
        message: "The session has been deleted.",
        currentRevision: state.revision,
      },
    }
  }
  const revision = state.revision + 1
  const operation = (targetRequestId?: string): HostStateOperation => ({
    actionId: action.actionId,
    kind: action.action.kind,
    status: "accepted",
    clientId: action.clientId,
    createdAt: now,
    updatedAt: now,
    ...(targetRequestId ? { targetRequestId } : {}),
  })

  if (
    (action.action.kind === "turn.steer" ||
      action.action.kind === "turn.followup" ||
      action.action.kind === "turn.abort") &&
    supersededTurn(state, action.action.expectedTurnId)
  ) {
    return {
      rejection: {
        code: "host_state_turn_superseded",
        message: "The turn this was meant for is no longer running.",
        currentRevision: state.revision,
      },
    }
  }
  switch (action.action.kind) {
    case "session.rename":
      return { mutation: { kind: "session.renamed", title: action.action.title, revision } }
    // Pure `sessions`-row bookkeeping: nothing the channel carries changes, so
    // the action is applied with no mutation and replicas learn the new row
    // through `sessions` table sync.
    case "session.pin":
    case "session.folder":
    case "session.order":
    // A workspace move lands on the `sessions` row too (`projectId`,
    // `executionContext`, `folderId`); the channel carries none of them. So
    // does a model pick (`model`, `providerOverride`), and an engine or mode
    // pick (`runtimeRef`, `composition`), and an environment (`executionContext`).
    case "session.workspace":
    case "session.model":
    case "session.environment":
    case "session.runtime":
      return {}
    // Folder and workspace intents address the session index, which returns
    // above before this switch; listed so a new intent cannot fall through
    // unpriced.
    case "folder.create":
    case "folder.rename":
    case "folder.reorder":
    case "folder.delete":
    case "project.update":
    case "project.archive":
    case "project.remove":
      return {}
    case "session.delete":
      return {
        mutation: {
          kind: "session.tombstoned",
          deletedAt: now,
          // Stamped with the real ledger position inside the commit.
          hostSeq: 0,
          revision,
        },
      }
    case "session.archive":
      return {
        mutation: {
          kind: "conversation.changed",
          conversation: action.action.archived ? "archived" : "present",
          revision,
        },
      }
    case "draft.replace":
      return {
        mutation: {
          kind: "draft.replaced",
          text: action.action.text,
          attachments: action.action.attachments,
          draftRevision: state.draft.revision + 1,
          revision,
        },
      }
    case "message.enqueue":
      // A member's sandboxed agent is a separate process whose history a
      // branch cannot rewind.
      if (action.action.branch && personChatCapability().execution === "sandboxed") {
        return {
          rejection: {
            code: "host_state_branch_unavailable",
            message: "This Host cannot regenerate or edit a member's conversation.",
            currentRevision: state.revision,
          },
        }
      }
      // A branch re-runs or rewords a turn the conversation has finished. While
      // one runs, waits or stops, the turn it would branch is not settled, and
      // a send queued behind it would make the branch answer the wrong turn.
      if (
        action.action.branch &&
        (LIVE_TURN_STATUSES.has(state.turn) ||
          state.turn === "stopping" ||
          state.queue.some((queued) => queued.actionId !== action.actionId))
      ) {
        return {
          rejection: {
            code: "host_state_turn_running",
            message: "Wait for the running turn to finish.",
            currentRevision: state.revision,
          },
        }
      }
      return {
        mutation: {
          kind: "message.queued",
          draftRevision: state.draft.revision + 1,
          message: {
            actionId: action.actionId,
            messageId: action.action.messageId,
            text: action.action.text,
            attachments: action.action.attachments,
            clientId: action.clientId,
            ...(action.action.mentions ? { mentions: action.action.mentions } : {}),
            ...(action.action.promptPreamble
              ? { promptPreamble: action.action.promptPreamble }
              : {}),
          },
          operation: operation(),
          revision,
        },
      }
    case "turn.steer":
    case "turn.followup":
      // A steer names the turn running when it was typed. Delivered after that
      // turn ended — a send that waited in an outbox, a retry after a
      // reconnect — it would otherwise reach the runtime with nothing running
      // and ride into whatever turn starts next. Refused, so the client can
      // send the words as a message of their own instead.
      if (!LIVE_TURN_STATUSES.has(state.turn)) {
        return {
          rejection: {
            code: "host_state_turn_not_running",
            message: "No turn is running to steer.",
            currentRevision: state.revision,
          },
        }
      }
      return { mutation: { kind: "operation.accepted", operation: operation(), revision } }
    case "turn.abort":
      // No status change of its own. A steer that fails to dispatch used to
      // leave the session reading "queued" forever; an abort that failed used
      // to leave it reading "aborted" while the run kept producing. The
      // operation is the whole of what the Host can honestly assert.
      return { mutation: { kind: "operation.accepted", operation: operation(), revision } }
    case "approval.respond":
    case "elicitation.respond": {
      // Bound to a local before the callbacks below: narrowing does not survive
      // into a function expression, so `action.action.requestId` read as the
      // un-narrowed union inside them.
      const intent = action.action
      const decision = state.decisions.find((item) => item.requestId === intent.requestId)
      if (!decision || !OPEN_DECISION_STATUSES.includes(decision.status)) {
        return alreadyResolved(state.revision)
      }
      if (!decisionAcceptsIntent(decision.kind, intent.kind)) {
        return {
          rejection: {
            code: "host_state_decision_kind_mismatch",
            message: "That answer does not fit the request.",
            currentRevision: state.revision,
          },
        }
      }
      // First valid writer wins. A second client answering the same prompt is
      // told so and refreshes, rather than silently overwriting an answer that
      // is already on its way to the runtime.
      if (decision.status === "responding" && decision.respondingActionId !== action.actionId) {
        return {
          rejection: {
            code: "host_state_decision_conflicted",
            message: "Another device is already answering this request.",
            currentRevision: state.revision,
          },
        }
      }
      if (decision.hostOnly) {
        return {
          rejection: {
            code: "host_state_decision_host_only",
            message: "This request is too large to answer remotely.",
            currentRevision: state.revision,
          },
        }
      }
      return {
        mutation: {
          kind: "operation.accepted",
          operation: operation(intent.requestId),
          revision,
        },
      }
    }
    case "transcript.edit":
    case "transcript.truncate":
      return {
        mutation: {
          kind: "transcript.revised",
          transcriptRevision: state.transcriptRevision + 1,
          revision,
        },
      }
    case "session.create":
      return {
        mutation: {
          kind: "session.renamed",
          title: action.action.title?.trim() || "New conversation",
          revision,
        },
      }
    case "session.import":
      return isCanonicalSession(action.action.envelope)
        ? {
            mutation: {
              kind: "session.imported",
              title: action.action.envelope.header.title?.trim() || "Imported conversation",
              transcriptRevision: action.action.envelope.turns.length,
              revision,
            },
          }
        : {
            rejection: {
              code: "host_state_invalid_canonical_session",
              message: "The import envelope is not a valid canonical session.",
              currentRevision: state.revision,
            },
          }
  }
}

/**
 * Whether an answer of this intent kind fits a decision of that kind.
 *
 * A locked computer-use consent is an approval in shape, so it accepts
 * `approval.respond`; an elicitation carries a structured answer and accepts
 * only `elicitation.respond`. Without this a malformed client could resolve a
 * tool approval by submitting free-form JSON to it.
 */
function decisionAcceptsIntent(
  decisionKind: HostStateDecisionKind,
  intentKind: "approval.respond" | "elicitation.respond"
): boolean {
  return decisionKind === "elicitation"
    ? intentKind === "elicitation.respond"
    : intentKind === "approval.respond"
}

/**
 * Turn state projected onto the desktop chat store's coarser vocabulary.
 *
 * The store has no notion of a turn that is stopping or one that failed
 * retryably; `stopping` reads as still streaming (because it is), and both
 * error turns read as errors.
 */
function chatStoreStatusForTurn(
  state: Extract<HostStateChannelState, { kind: "session" }>
): "streaming" | "awaiting_approval" | "error" | "idle" {
  switch (state.turn) {
    case "running":
    case "queued":
    case "stopping":
      return "streaming"
    case "awaiting-decision":
      return "awaiting_approval"
    case "retryable-error":
    case "fatal-error":
      return "error"
    case "idle":
    case "completed":
    // An aborted turn is over and not an error: the composer unlocks, the same
    // as a clean finish. The distinction lives in `turn`, which surfaces stop
    // separately from success.
    case "aborted":
      return "idle"
  }
}

function alreadyResolved(currentRevision: number) {
  return {
    rejection: {
      code: "already_resolved",
      message: "The request has already been resolved.",
      currentRevision,
    },
  }
}

function requiresRuntimeDispatch(action: HostStateAction): boolean {
  return intentRequiresRuntimeDispatch(action.action.kind)
}

function assertClosedSnapshotRequest(value: HostStateSnapshotRequest): void {
  if (
    !value ||
    typeof value !== "object" ||
    !hasOnlyKeys(value, ["accountId", "runtimeTargetId", "channel"]) ||
    typeof value.accountId !== "string" ||
    typeof value.runtimeTargetId !== "string" ||
    typeof value.channel !== "string"
  ) {
    throw new Error("host_state_invalid_snapshot_request")
  }
}

function assertClosedSubmitRequest(value: HostStateSubmitRequest, maxBatch: number): void {
  if (
    !value ||
    typeof value !== "object" ||
    !hasOnlyKeys(value, ["accountId", "runtimeTargetId", "actions"]) ||
    typeof value.accountId !== "string" ||
    typeof value.runtimeTargetId !== "string" ||
    !Array.isArray(value.actions) ||
    value.actions.length === 0 ||
    value.actions.length > maxBatch ||
    !value.actions.every(isHostStateAction)
  ) {
    throw new Error("host_state_invalid_submit_request")
  }
}

function hasOnlyKeys(value: object, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}
