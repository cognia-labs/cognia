/**
 * Run a host-owned external agent for a client that cannot run one itself.
 *
 * This is the execution half of the host-owned configuration plane. The
 * browser holds the Composer and the host holds the process, so a turn crosses
 * the boundary three times: the client asks, the host runs and streams back,
 * and the client answers whatever the agent stops to ask about. Each of those
 * legs reuses something that already exists rather than inventing a peer:
 *
 *   - **Admission** is `admitExternalAgentRun` — the stamp check plus the live
 *     readiness re-derivation, which also hands back the leased revision. The
 *     configuration that mounts is the one the host stored, never the one the
 *     caller sent.
 *   - **Execution** is `ExternalAgentManager.execute`, the same call the
 *     desktop Composer makes. A remote turn is not a different product.
 *   - **Delivery** is `publishHostEventStrict`, which resolves to a Tauri
 *     `emit` on the desktop and to `companion_event_publish` on the brain, then
 *     rides the companion `EventBus` — whose frames already carry a monotonic
 *     sequence and a replay-from-cursor subscription. There is no second event
 *     bridge here because there does not need to be one. The bus can only
 *     replay what reached it, so a frame whose publish fails is retried here,
 *     an active run heartbeats, and the terminal frame is sent again after the
 *     run settles (audit F1).
 *
 * What this module genuinely adds is the run's own bookkeeping: which revision
 * is mounted, a per-run sequence so a client can dedupe a replayed frame, one
 * authoritative terminal event, and a decision registry that makes an answer
 * one-time and device-scoped.
 */

import {
  bindPersonalEgressOptions,
  type PersonalEgressContext,
} from "@/lib/execution/personal-egress"
import { z } from "zod"
import type { ExternalAgentManager } from "../../manager"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { publishHostEventStrict } from "@/lib/companion/host-event-publisher"
import { isHeadlessHost } from "@/lib/platform/detect"
import type {
  AcpConfigOption,
  AcpElicitationResponse,
  AcpMcpServerConfig,
  AcpPermissionOption,
  AcpPermissionResponse,
  ExternalAgentCogniaModelBinding,
  ExternalAgentConfig,
  ExternalAgentEvent,
  ExternalAgentImageContent,
  ExternalAgentImageWithheldReason,
  ExternalAgentResult,
  ExternalAgentTokenUsage,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type {
  ExternalAgentConfigRecord,
  ExternalAgentConfigStamp,
} from "@/types/agent/external-agent-config-store"
import type { ApprovalDecision } from "@cognia/agent-config-types"
import type { ResourceChange } from "@/lib/task-workspace/types"
import type { SessionWorkspaceBaseSpec } from "@cognia/plugin-contract/types/execution-context"
import { externalAgentWorkspaceCaptureSupport } from "@/lib/task-workspace/capture-support"

import { mountHostConfigAgent, resetHostConfigMountsForTests } from "../../config/host-config-mount"
import { holdPersonSpawn } from "@/lib/sandbox/spawn-placement-registry"
import type { ExecutionOrigin } from "@/types/execution/origin"
import { admitExternalAgentRun, releaseExternalAgentRun } from "../../policy/run-admission"
import type { RunAdmissionRefusal } from "../../policy/run-admission"
import { pickPermissionOptionId } from "../../session/chat-decision-bridge"
import { emitHostExternalTurnEnded } from "../../session/external-turn-events"
import {
  reportableConfigOptions,
  type ExternalAgentModelSurface,
  type ExternalAgentThinkingSurface,
} from "../../session/session-models"

/** The channel every frame of a remote external run is published on. */
export const EXTERNAL_RUN_EVENT_TOPIC = "external-agent://session-event"

/**
 * How long a question waits for an answer before the host decides for the user.
 *
 * A remote client can close its tab mid-turn, and the agent would then hold a
 * process open forever waiting for a permission that is never coming. Denying
 * is the only safe expiry: the alternative — timing out into an allow — would
 * turn "the user walked away" into "the user consented".
 */
export const DECISION_TIMEOUT_MS = 120_000

/**
 * How often an active run tells its client it is still alive.
 *
 * A client subscribed to a healthy channel cannot tell a long silent turn from
 * one whose remaining frames never reached the bus. Advertised as the
 * `external_agent_run_heartbeat` capability, so only a client that knows a
 * heartbeat is coming treats its absence as lost control.
 */
export const REMOTE_RUN_HEARTBEAT_MS = 10_000

/**
 * Waits between attempts to publish one frame. A frame that still fails is
 * given up and becomes a gap the client can see; the frames behind it wait for
 * the attempts, so the order on the bus holds.
 */
export const FRAME_PUBLISH_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 4_000]

/**
 * When the terminal frame is published again after the run settled. Same
 * `seq`, so a client that already has it discards the copy as a replay, and
 * one whose copy was lost in transit still ends the turn with the Host's own
 * outcome instead of waiting for a frame that is never coming.
 */
export const TERMINAL_RETRANSMIT_DELAYS_MS: readonly number[] = [3_000, 20_000]

export interface RemoteRunRequest {
  runId: string
  /** The client's chat session. Frames are addressed to it, not to the agent's. */
  chatSessionId: string
  stamp: ExternalAgentConfigStamp
  prompt: string
  /**
   * Model id this turn runs on, chosen from the configuration's own catalog.
   *
   * The host-owned lane had no model axis at all, so a conversation bound to a
   * host configuration ran on whatever the agent defaults to no matter what
   * the composer's picker said. The local lane has passed this to
   * `manager.execute` since it existed, and this is the same value reaching
   * the same call from the other side of the wire.
   */
  model?: string
  /** Thinking level for this turn, in the app's vocabulary (`low` to `max`). */
  reasoningEffort?: string
  systemPrompt?: string
  allowedTools?: string[]
  /** Resume an agent session this run already created. */
  externalSessionId?: string
  /** Retire this conversation's retained session and ignore all resume hints. */
  resetExternalSession?: boolean
  /**
   * The Cognia provider/model this turn runs on through the Host's gateway,
   * resolved against the Host's own settings and vault (ADR-0090,
   * 2026-10-02). Three states, kept distinct all the way to the manager:
   * absent inherits the Host configuration's own setting, `null` selects the
   * agent's native model configuration, and a binding selects Cognia.
   */
  cogniaModel?: ExternalAgentCogniaModelBinding | null
  /**
   * The authenticated caller, injected host-side by the RPC layer. Recorded so
   * a decision can only be answered by the device that was shown the question.
   */
  callerDeviceId?: string
  /**
   * Whether that caller is a device of this Host's owner, as the RPC layer
   * verified it. Only the owner's turn may start the setup of the Host's own
   * environment, which runs with the owner's secrets.
   */
  ownerTurn?: boolean
  /**
   * The turn's images, staged on this Host through the chunked upload plane,
   * in turn order. Item `i` was staged under {@link remoteRunAttachmentScope}
   * `(runId, i)`, so a ref staged for any other run or position resolves to
   * nothing. What the agent cannot see is reported on the run's stream.
   */
  attachments?: RemoteRunAttachment[]
  /**
   * Who caused the turn (ADR-0248). `person` holds the agent as a person's
   * for as long as the run lasts, so a sandbox its mount or a respawn starts
   * queues ahead of automation and may use the share kept for a person
   * (ADR-0269 §4). Absent is derived. Only a single-user Host runs this
   * service, and there the caller's word for its own work is taken.
   */
  origin?: ExecutionOrigin
}

/**
 * `origin` off the wire, or a refusal naming the field. Absent stays absent:
 * the turn is derived.
 */
export function parseRemoteRunOrigin(value: unknown): ExecutionOrigin | undefined {
  if (value === undefined) return undefined
  if (value === "person" || value === "derived") return value
  throw new Error('external_agent_run_turn.origin must be "person" or "derived"')
}

/**
 * Most images one run takes. Above any turn the composer can build (six
 * attachments, at most twelve sampled frames each), and small enough that the
 * refs fit the run-turn request with room to spare.
 */
export const REMOTE_RUN_MAX_ATTACHMENTS = 96

/**
 * `attachments` off the wire, or a refusal naming the field. Every item names
 * a ref, a file name and a media type, and nothing else rides along.
 */
export function parseRemoteRunAttachments(value: unknown): RemoteRunAttachment[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > REMOTE_RUN_MAX_ATTACHMENTS) {
    throw new Error(
      `external_agent_run_turn.attachments must be an array of at most ${REMOTE_RUN_MAX_ATTACHMENTS} items`
    )
  }
  return value.map((item, index) => {
    const entry = item as Partial<Record<keyof RemoteRunAttachment, unknown>> | null
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).some((key) => key !== "ref" && key !== "name" && key !== "mediaType") ||
      typeof entry.ref !== "string" ||
      !entry.ref ||
      typeof entry.name !== "string" ||
      typeof entry.mediaType !== "string"
    ) {
      throw new Error(
        `external_agent_run_turn.attachments[${index}] must be { ref, name, mediaType }`
      )
    }
    return { ref: entry.ref, name: entry.name, mediaType: entry.mediaType }
  })
}

/**
 * `answers` off the wire for `external_agent_resolve_decision`.
 *
 * Strictly validates `Record<string, string[]>` so malformed payloads fail
 * loudly instead of silently sending empty answers to Codex / MCP forms.
 */
export function parseRemoteDecisionAnswers(value: unknown): Record<string, string[]> | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("external_agent_resolve_decision.answers must be a record of string arrays")
  }
  const parsed: Record<string, string[]> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!key || !Array.isArray(entry) || !entry.every((item) => typeof item === "string")) {
      throw new Error(`external_agent_resolve_decision.answers[${key}] must be an array of strings`)
    }
    parsed[key] = [...entry]
  }
  return parsed
}

/** One staged image of a run, as the client names it. */
export interface RemoteRunAttachment {
  ref: string
  name: string
  mediaType: string
}

/**
 * Why a run's images did not reach the Host's agent: the agent's own verdict
 * (`agent`, `model`), or `upload` when a staged ref no longer resolves (the
 * staging expired, or it was not staged for this run).
 */
export interface RemoteAttachmentsWithheldFrame {
  reason: ExternalAgentImageWithheldReason | "upload"
  count: number
  model?: string
}

/**
 * The upload scope image `index` of run `runId` is staged under.
 *
 * One scope per image rather than the chat session: the Host stages at most
 * six unconsumed uploads per scope and device, and a turn can carry more
 * frames than that from one sampled video. Derived from the run, so the Host
 * accepts only refs staged for exactly this turn.
 */
export function remoteRunAttachmentScope(runId: string, index: number): string {
  return `external-run:${runId}:${index}`
}

/** One frame on the wire. */
export interface RemoteRunFrame {
  runId: string
  chatSessionId: string
  /**
   * Per-run and monotonic from 1. The bus has its own global sequence and its
   * own replay cursor — this exists so a client can tell whether a frame it is
   * seeing is one it already applied, which the bus cursor alone cannot answer
   * once frames from other topics are interleaved.
   */
  seq: number
  event: ExternalAgentEvent
  operationResult?: { requestId: string; value?: unknown; error?: string }
  /** Set on the single frame that ends the run. */
  terminal?: "completed" | "failed" | "cancelled"
  /** Present on `failed`. Never carries a stack or a host path. */
  error?: string
  /**
   * Set on the one frame that reports which of the run's images the agent was
   * not handed. Like `operationResult`, its `event` is only a carrier.
   */
  attachmentsWithheld?: RemoteAttachmentsWithheldFrame
  /**
   * A liveness frame, not part of the turn: the run is still active and every
   * frame up to `seq` has been published or given up. Sent with frame `seq` 0,
   * which every client already discards as a replay (a client built before
   * heartbeats ignores it), so its `event` is only a carrier.
   */
  heartbeat?: { seq: number }
  /** On the terminal frame: the turn's token usage as the Host's manager settled it. */
  tokenUsage?: ExternalAgentTokenUsage
  /** Bounded ledger identities only. File metadata and bodies remain on the owning Host. */
  workspace?: RemoteRunWorkspace
  workspaceUnavailable?:
    "no-workspace" | "capture-failed" | "remote-filesystem" | "unsupported-runtime"
}

export interface RemoteRunWorkspace {
  bundleTurnId?: string
  runs: Array<{
    runId: string
    taskId: string
    workspaceRoot: string
    executionRoot: string
    origin: { kind: "local" }
  }>
}

interface RemoteRunWorkspaceLease extends RemoteRunWorkspace {
  workingDirectory: string
  settle: (
    state: "ready" | "failed" | "cancelled",
    executorStop?: Promise<void>
  ) => Promise<ResourceChange[]>
  abort?: () => Promise<unknown>
}

export type RemoteRunStart =
  | { started: true; runId: string; agentId: string }
  | { started: false; refusal: RunAdmissionRefusal }

// ---------------------------------------------------------------------------
// Run + decision state
// ---------------------------------------------------------------------------

interface PendingDecision {
  runId: string
  chatSessionId: string
  kind: "permission" | "elicitation" | "question"
  agentId: string
  /** The agent's own session id — where the answer has to be delivered. */
  externalSessionId: string
  /** The id the adapter is waiting on. */
  responseRequestId: string
  /** Only this device may answer. Undefined when the host started the run. */
  deviceId?: string
  options?: AcpPermissionOption[]
  /** Original event payload so a reopened client can render the exact prompt. */
  event: ExternalAgentEvent
  createdAt: number
  expiresAt?: number
  reply?: (response: AcpPermissionResponse) => void
  timer?: ReturnType<typeof setTimeout>
  /**
   * The answer being handed to the adapter. The decision stays registered
   * until that succeeds, so a failed hand-over can be answered again; a second
   * answer waits for this one.
   */
  delivering?: Promise<void>
  /** The expiry came due while an answer was in flight; apply it if that fails. */
  expireWhenDelivered?: boolean
}

export interface RemoteExternalRunOutcomeSnapshot {
  runId: string
  chatSessionId: string
  agentId: string
  externalSessionId?: string
  state: "running" | "completed" | "failed" | "cancelled" | "unknown"
  seq: number
  error?: string
  finalResponse?: string
  finalResponseTruncated?: true
  tokenUsage?: ExternalAgentTokenUsage
  settledAt?: number
  workspaceUnavailable?: RemoteRunFrame["workspaceUnavailable"]
}

export interface RemoteExternalPendingDecisionSnapshot {
  decisionId: string
  runId: string
  kind: PendingDecision["kind"]
  agentId: string
  externalSessionId: string
  responseRequestId: string
  createdAt: number
  expiresAt?: number
  event: ExternalAgentEvent
}

export interface RemoteExternalRunInspection {
  run?: RemoteExternalRunOutcomeSnapshot
  activeRuns: Array<{
    runId: string
    chatSessionId: string
    agentId: string
    externalSessionId?: string
    seq: number
  }>
  pendingDecisions: RemoteExternalPendingDecisionSnapshot[]
}

/** Bounded retention for settled run outcomes so clients can verify F8/F9 without blind retry. */
const RECENT_OUTCOME_TTL_MS = 30 * 60_000
const RECENT_OUTCOME_MAX = 200

interface RecordedRunOutcome {
  runId: string
  chatSessionId: string
  agentId: string
  deviceId?: string
  externalSessionId?: string
  state: "completed" | "failed" | "cancelled" | "unknown"
  seq: number
  error?: string
  finalResponse?: string
  finalResponseTruncated?: true
  tokenUsage?: ExternalAgentTokenUsage
  settledAt: number
  workspaceUnavailable?: RemoteRunFrame["workspaceUnavailable"]
}

const MAX_PERSISTED_OUTCOMES_PER_SESSION = 20
// Keep the old per-session budget, sharing it across responses so a long
// answer can be recovered in full when the other recent turns are small.
const SESSION_RESPONSE_CHARS = 65_536 * MAX_PERSISTED_OUTCOMES_PER_SESSION

const recentRunOutcomes = new Map<string, RecordedRunOutcome>()

function recordSettledOutcome(entry: RecordedRunOutcome): void {
  const cutoff = entry.settledAt - RECENT_OUTCOME_TTL_MS
  for (const [id, existing] of recentRunOutcomes) {
    if (existing.settledAt < cutoff) recentRunOutcomes.delete(id)
  }
  recentRunOutcomes.delete(entry.runId)
  recentRunOutcomes.set(entry.runId, entry)
  while (recentRunOutcomes.size > RECENT_OUTCOME_MAX) {
    const oldest = recentRunOutcomes.keys().next().value
    if (!oldest) break
    recentRunOutcomes.delete(oldest)
  }
}

export interface PersistedSessionOwnerRecord {
  agentId: string
  sessionId: string
  chatSessionId: string
  deviceId?: string
  revision: string
}

interface ActiveRun {
  runId: string
  chatSessionId: string
  agentId: string
  revision: string
  deviceId?: string
  seq: number
  /** The highest `seq` whose publish has finished, delivered or given up. */
  sentSeq?: number
  /** Liveness for the client while the run is active. */
  heartbeat?: ReturnType<typeof setInterval>
  /** The usage the manager settled the turn with, for the terminal frame. */
  tokenUsage?: ExternalAgentTokenUsage
  /** Set by whichever path ends the run first; the fence for the rest. */
  settled: boolean
  externalSessionId?: string
  /** The turn was asked to run on a Cognia model (a gateway task). */
  cogniaBound: boolean
  cancel?: () => void
  /**
   * The tail of this run's publish chain. Frames are appended to it rather
   * than published concurrently, because two in-flight publishes can reach the
   * bus in either order and the client drops any frame whose `seq` it has
   * already passed — so an overtaken frame would be lost, not reordered.
   */
  publishing: Promise<void>
  workspace?: RemoteRunWorkspaceLease
  workspacePending?: boolean
  execution?: Promise<void>
  workspaceUnavailable?: RemoteRunFrame["workspaceUnavailable"]
  finalResponse?: string
  finalResponseTruncated?: true
  finalOutcome?: "completed" | "failed" | "cancelled"
  executorStop?: Promise<void>
  confirmExecutorStop?: () => void
}

const runs = new Map<string, ActiveRun>()
/**
 * Synchronously reserved `runId`s in flight between admission and `runs.set`
 * so concurrent submissions with the same `runId` cannot race past `runs.has`
 * and spawn duplicate executions sharing one lease/active slot, and so a
 * `cancelRemoteExternalRun` arriving during admission/mount cancels cleanly.
 */
interface StartingRunEntry {
  chatSessionId: string
  agentId: string
  deviceId?: string
  cancelled: boolean
}
const startingRuns = new Map<string, StartingRunEntry>()
const decisions = new Map<string, PendingDecision>()

/** A remote correlation id is not an execution row. Mint the Host-owned run. */
export async function beginRemotePersonalRun(sessionId: string): Promise<{
  /** The run that carries this turn's personal sources. */
  executionRunId: string
  context: PersonalEgressContext
  finish(outcome?: "completed" | "failed" | "cancelled"): Promise<void>
}> {
  const { startToolExecutionRun, finishToolExecutionRun, resolveExecutingRun } =
    await import("@/lib/execution/acting-authority")
  const parent = await resolveExecutingRun(sessionId)
  const run = await startToolExecutionRun(sessionId, {
    parentRunId: parent?.id,
    title: "Remote external turn",
  })
  const { bindExternalRunAuthority } = await import("../../policy/run-authority")
  return {
    executionRunId: run.id,
    context: bindExternalRunAuthority(
      { personalSources: [{ executionRunId: run.id }, { sessionId, sessionDerived: true }] },
      run.id
    ),
    finish: (outcome = "completed") =>
      finishToolExecutionRun(run.id, outcome === "cancelled" ? "cancelled" : outcome === "failed"),
  }
}

export interface RemoteRunDeps {
  beginPersonalRun: typeof beginRemotePersonalRun
  admit: typeof admitExternalAgentRun
  release: typeof releaseExternalAgentRun
  /** Rejects when the frame did not reach the bus, so it can be retried. */
  publish: (topic: string, payload: unknown) => Promise<void>
  getManager: () => Promise<ExternalRunManager>
  now: () => number
  /** Waits between publish retries. */
  sleep: (ms: number) => Promise<void>
  /**
   * The run's staged images as prompt content, or `null` when any of them no
   * longer resolves for this run and caller (or is not a portable image).
   */
  loadAttachments: (
    runId: string,
    attachments: readonly RemoteRunAttachment[],
    callerDeviceId: string | undefined
  ) => Promise<ExternalAgentImageContent[] | null>
  /** Spend the run's refs once the turn is over, freeing their bytes. */
  consumeAttachments: (refs: readonly string[]) => Promise<void>
  /**
   * Where the turn runs on an always-on Host (ADR-0224): the chat
   * session's project and working directory, placed in its runtime
   * environment before the agent starts. Answers the working directory the
   * turn hands the agent; throws when the environment is refused. Desktop
   * Hosts resolve their own session/project cwd through the same boundary.
   */
  placeRun: (input: {
    agentId: string
    chatSessionId: string
    manager: ExternalRunManager
  }) => Promise<{
    workingDirectory?: string
    captureUnavailable?: RemoteRunFrame["workspaceUnavailable"]
    observeInPlace?: boolean
    base?: SessionWorkspaceBaseSpec
    projectId?: string
    environmentKind?: "managed" | "permanent"
    worktreeName?: string
  }>
  /**
   * Optional Host-local Cognia MCP Tool Host lease for a remote external turn
   * (D4 + 雷 7): exposes `cognia-tools`, `cognia-plugin-tools`, and proxied
   * Host workspace MCP servers (`/mcp/<name>`) without requiring a client
   * reverse tunnel.
   */
  startHostToolHost?: (input: {
    run: ActiveRun
    agentId: string
    config: ExternalAgentConfig
    workingDirectory?: string
    signal: AbortSignal
    askPermission: (
      request: import("@cognia/agent-config-types").PermissionRequestEvent,
      signal: AbortSignal
    ) => Promise<import("@/lib/ai/agent/execution/capture-types").CapturePermissionDecision>
  }) => Promise<{
    mcpServers: AcpMcpServerConfig[]
    sandboxToolHostLeaseId?: string
    close: () => Promise<void>
  } | null>
  /** Host-local capture authority, independent of a renderer's selected remote Host. */
  openWorkspace: (input: {
    runId: string
    chatSessionId: string
    agentId: string
    workingDirectory: string
    observeInPlace?: boolean
    base?: SessionWorkspaceBaseSpec
    projectId?: string
    environmentKind?: "managed" | "permanent"
    worktreeName?: string
  }) => Promise<RemoteRunWorkspaceLease | null>
  /** Mount/place the actual alias, after acquisition; report remote-only filesystems. */
  prepareExecution: (input: {
    agentId: string
    chatSessionId: string
    manager: ExternalRunManager
    workingDirectory?: string
    projectPath?: string
    /** The run that carries the turn's personal sources. */
    executionRunId?: string
    /** `RemoteRunRequest.ownerTurn`. */
    ownerTurn?: boolean
    signal?: AbortSignal
  }) => Promise<{ captureAvailable: boolean }>
  /** Notify the authorized device when an external run blocks on user input. */
  notifyNeedsInput: (input: {
    sessionId: string
    decisionId: string
    deviceId?: string
    runId?: string
  }) => Promise<void>
  /** Persist native session ownership across Host restarts. */
  persistSessionOwner: (record: PersistedSessionOwnerRecord) => Promise<void>
  /** Recover persisted native session ownership after a Host restart. */
  loadSessionOwner: (
    agentId: string,
    sessionId: string,
    chatSessionId: string
  ) => Promise<PersistedSessionOwnerRecord | null>
  /** Clear persisted native session ownership when a session is reset/closed. */
  forgetPersistedSessionOwner: (
    agentId: string,
    sessionId: string,
    chatSessionId: string
  ) => Promise<void>
  /** Persist a start marker or terminal result across Host restarts. */
  persistRunOutcome: (entry: RecordedRunOutcome) => Promise<void>
  /** Read a persisted paired run outcome by `runId` after Host restart. */
  loadPersistedRunOutcome: (
    chatSessionId: string,
    runId: string
  ) => Promise<RecordedRunOutcome | null>
}

/** The slice of `ExternalAgentManager` this module uses. */
export interface ExternalRunManager extends Partial<
  Pick<
    ExternalAgentManager,
    | "getSession"
    | "getNativeSubagents"
    | "listGooseChildren"
    | "inspectGooseChild"
    | "prepareGooseRecovery"
    | "changeNativeSubagentModel"
    | "getSessionOperationCapabilities"
    | "refreshSessionCommands"
    | "executeSessionCommand"
    | "enqueueSessionInput"
    | "clearSessionInputQueue"
    | "setSessionQueuePolicy"
    | "setSessionRuntimeControls"
    | "getSessionRuntimeState"
    | "abortSessionRetry"
    | "getSessionEntries"
    | "getSessionTree"
    | "forkSession"
    | "cloneSession"
    | "renameSession"
    | "archiveSession"
    | "unarchiveSession"
    | "exportSessionHtml"
    | "executeSessionShell"
    | "abortSessionShell"
    | "cancel"
    | "steerSession"
    | "addEventListener"
    | "reconnect"
  >
> {
  resolveConversationSessionId: ExternalAgentManager["resolveConversationSessionId"]
  closeSession: ExternalAgentManager["closeSession"]
  getAgent(agentId: string): unknown | undefined
  addAgent(config: ExternalAgentConfig, options?: { connect?: boolean }): Promise<unknown>
  removeAgent(agentId: string): Promise<void>
  /** {@link ExternalAgentManager.resolvePromptAttachments}; absent on a stub that takes no images. */
  resolvePromptAttachments?: ExternalAgentManager["resolvePromptAttachments"]
  execute(
    agentId: string,
    prompt: string,
    options?: {
      sessionId?: string
      resetExternalSession?: boolean
      model?: string
      attachments?: ExternalAgentImageContent[]
      reasoningEffort?: string
      systemPrompt?: string
      allowedTools?: string[]
      cogniaModel?: ExternalAgentCogniaModelBinding | null
      workingDirectory?: string
      context?: {
        custom: { chatSessionId: string; deliveryOriginRunRef?: string; callerDeviceId?: string }
      }
      onEvent?: (event: ExternalAgentEvent) => void
      signal?: AbortSignal
    },
    onExecutorStopped?: () => void
  ): Promise<ExternalAgentResult>
  respondToPermission(
    agentId: string,
    sessionId: string,
    response: AcpPermissionResponse
  ): Promise<void>
  respondToElicitation(agentId: string, response: AcpElicitationResponse): Promise<void>
  /**
   * What the session's agent offers on its model and thinking axes. Optional
   * so a manager without it simply reports nothing, which the client renders
   * as "the models arrive with a turn" rather than as a failure.
   */
  fetchSessionModelSurface?(
    agentId: string,
    sessionId: string
  ): Promise<
    | {
        status: "ok"
        data: { models: ExternalAgentModelSurface; thinking: ExternalAgentThinkingSurface }
      }
    | { status: "unsupported" }
    | { status: "error"; error: Error }
  >
  /** The session's raw config options, when the adapter keeps them synchronously. */
  getConfigOptions?(
    agentId: string,
    sessionId: string
  ):
    | { status: "ok"; data: AcpConfigOption[] }
    | { status: "unsupported" }
    | { status: "error"; error: Error }
}

async function defaultStartHostToolHost(input: {
  run: ActiveRun
  agentId: string
  config: ExternalAgentConfig
  workingDirectory?: string
  signal: AbortSignal
  askPermission: (
    request: import("@cognia/agent-config-types").PermissionRequestEvent,
    signal: AbortSignal
  ) => Promise<import("@/lib/ai/agent/execution/capture-types").CapturePermissionDecision>
}): Promise<{
  mcpServers: AcpMcpServerConfig[]
  sandboxToolHostLeaseId?: string
  close: () => Promise<void>
} | null> {
  const { isTauri } = await import("@/lib/tauri")
  if (!isHeadlessHost() && !isTauri()) return null
  const [
    { buildDeclaredCapabilityProfile },
    { deduplicateExternalBridgeBuiltins },
    { createRendererToolHost },
    { getSession },
    { getSettings },
    { resolveSendOptions },
  ] = await Promise.all([
    import("../../capability/capability-profile"),
    import("../../capability/bridge-dedup"),
    import("../../session/renderer-tool-host"),
    import("@/lib/db/sessions"),
    import("@/lib/db/settings"),
    import("@/lib/claude/build-options"),
  ])
  const profile = buildDeclaredCapabilityProfile({ protocol: input.config.protocol })
  const mcpLevel = profile.effective.mcp.level
  if (mcpLevel !== "native" && mcpLevel !== "equivalent") return null

  const [session, appSettings] = await Promise.all([
    getSession(input.run.chatSessionId).catch(() => undefined),
    getSettings().catch(() => undefined),
  ])
  const resolved = await resolveSendOptions({
    session: session ?? null,
    appSettings: appSettings ?? undefined,
    externalRuntimeId: input.agentId,
    personalCredentialContext: {
      sessionId: input.run.chatSessionId,
      executionRunId: input.run.runId,
      externalEngine: true,
    },
    ...(input.workingDirectory ? { cwdOverride: input.workingDirectory } : {}),
  })
  const bridgedSendOptions = {
    ...resolved,
    ...(input.workingDirectory ? { cwd: input.workingDirectory } : {}),
    builtinTools: deduplicateExternalBridgeBuiltins(
      resolved.builtinTools,
      profile,
      appSettings?.externalAgentBridgeFullBuiltins === true
    ),
  }
  const host = createRendererToolHost(input.run.chatSessionId)
  try {
    const started = await host.start({
      agentId: input.agentId,
      deferSandbox: true,
      sendOptions: bridgedSendOptions,
      signal: input.signal,
      onPermissionRequest: input.askPermission,
    })
    return {
      mcpServers: [...started.mcpServers, ...(started.proxiedMcpServers ?? [])],
      ...(started.sandboxToolHostLeaseId
        ? { sandboxToolHostLeaseId: started.sandboxToolHostLeaseId }
        : {}),
      close: () => host.close(),
    }
  } catch {
    await host.close().catch(() => undefined)
    return null
  }
}

const defaultDeps: RemoteRunDeps = {
  beginPersonalRun: beginRemotePersonalRun,
  admit: admitExternalAgentRun,
  release: releaseExternalAgentRun,
  publish: publishHostEventStrict,
  getManager: async () => {
    const { getExternalAgentManager } = await import("../../manager")
    return getExternalAgentManager() as unknown as ExternalRunManager
  },
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      ;(timer as { unref?: () => void }).unref?.()
    }),
  loadAttachments: async (runId, attachments, callerDeviceId) => {
    const [{ resolveAttachmentRef }, { bytesToBase64, isPortableImageType }] = await Promise.all([
      import("@/lib/db/session-attachment-uploads"),
      import("@/lib/utils/image-bytes"),
    ])
    const images: ExternalAgentImageContent[] = []
    for (const [index, attachment] of attachments.entries()) {
      const row = await resolveAttachmentRef(attachment.ref, {
        sessionId: remoteRunAttachmentScope(runId, index),
        ...(callerDeviceId ? { deviceId: callerDeviceId } : {}),
      })
      // The media type the Host sniffed at commit, not the one the client
      // declared: only bytes that really are a portable image go to an agent.
      if (!row?.bytes || !isPortableImageType(row.mediaType)) return null
      images.push({
        type: "image",
        source: { type: "base64", data: bytesToBase64(row.bytes), mediaType: row.mediaType },
      })
    }
    return images
  },
  consumeAttachments: async (refs) => {
    const { consumeAttachmentRefs } = await import("@/lib/db/session-attachment-uploads")
    await consumeAttachmentRefs(refs)
  },
  placeRun: defaultPlaceRemoteRun,
  prepareExecution: defaultPrepareRemoteExecution,
  startHostToolHost: defaultStartHostToolHost,
  openWorkspace: async (input) => {
    const { openHostTaskWorkspaceTurn } = await import("@/lib/task-workspace/host-turn")
    return openHostTaskWorkspaceTurn({
      ...input,
      agentKind: "external",
      executorStopRequired: true,
    })
  },
  notifyNeedsInput: async (input) => {
    const { notifyExternalDecisionNeedsInput } =
      await import("@/lib/companion/needs-input-notifier")
    await notifyExternalDecisionNeedsInput(input)
  },
  persistSessionOwner: defaultPersistSessionOwner,
  loadSessionOwner: defaultLoadSessionOwner,
  forgetPersistedSessionOwner: defaultForgetPersistedSessionOwner,
  persistRunOutcome: defaultPersistRunOutcome,
  loadPersistedRunOutcome: defaultLoadPersistedRunOutcome,
}

type SessionWithExternalOwners = {
  remoteExternalOwners?: Record<string, { deviceId?: string; revision: string; updatedAt: number }>
  remoteExternalRunOutcomes?: Record<string, RecordedRunOutcome>
}

export async function defaultPersistRunOutcome(entry: RecordedRunOutcome): Promise<void> {
  const { getDb } = await import("@/lib/db/schema")
  const db = getDb()
  const compact: RecordedRunOutcome = {
    ...entry,
    ...(entry.finalResponse && entry.finalResponse.length > SESSION_RESPONSE_CHARS
      ? {
          finalResponse: entry.finalResponse.slice(0, SESSION_RESPONSE_CHARS),
          finalResponseTruncated: true as const,
        }
      : {}),
  }
  await db.sessions
    .where("id")
    .equals(entry.chatSessionId)
    .modify((session) => {
      const target = session as unknown as SessionWithExternalOwners
      const current = target.remoteExternalRunOutcomes ?? {}
      const next: Record<string, RecordedRunOutcome> = { [entry.runId]: compact }
      let remaining = SESSION_RESPONSE_CHARS - (compact.finalResponse?.length ?? 0)
      const recent = Object.values(current)
        .filter((row) => row.runId !== entry.runId)
        .sort((a, b) => b.settledAt - a.settledAt)
      for (const row of recent.slice(0, MAX_PERSISTED_OUTCOMES_PER_SESSION - 1)) {
        const length = row.finalResponse?.length ?? 0
        if (length > remaining) continue
        remaining -= length
        next[row.runId] = row
      }
      target.remoteExternalRunOutcomes = next
    })
    .catch(() => undefined)
}

export async function defaultLoadPersistedRunOutcome(
  chatSessionId: string,
  runId: string
): Promise<RecordedRunOutcome | null> {
  const { getDb } = await import("@/lib/db/schema")
  const session = await getDb()
    .sessions.get(chatSessionId)
    .catch(() => undefined)
  const stored = (session as unknown as SessionWithExternalOwners | undefined)
    ?.remoteExternalRunOutcomes?.[runId]
  if (!stored || stored.runId !== runId) return null
  return stored
}

export async function defaultPersistSessionOwner(
  record: PersistedSessionOwnerRecord
): Promise<void> {
  const { getDb } = await import("@/lib/db/schema")
  const db = getDb()
  const key = `${record.agentId}:${record.sessionId}`
  await db.sessions
    .where("id")
    .equals(record.chatSessionId)
    .modify((session) => {
      const target = session as unknown as SessionWithExternalOwners
      const current = target.remoteExternalOwners ?? {}
      target.remoteExternalOwners = {
        ...current,
        [key]: {
          ...(record.deviceId ? { deviceId: record.deviceId } : {}),
          revision: record.revision,
          updatedAt: deps.now(),
        },
      }
    })
    .catch(() => undefined)
}

export async function defaultLoadSessionOwner(
  agentId: string,
  sessionId: string,
  chatSessionId: string
): Promise<PersistedSessionOwnerRecord | null> {
  const { getDb } = await import("@/lib/db/schema")
  const session = await getDb()
    .sessions.get(chatSessionId)
    .catch(() => undefined)
  const entry = (session as unknown as SessionWithExternalOwners | undefined)
    ?.remoteExternalOwners?.[`${agentId}:${sessionId}`]
  if (!entry || typeof entry.revision !== "string") return null
  return {
    agentId,
    sessionId,
    chatSessionId,
    ...(entry.deviceId ? { deviceId: entry.deviceId } : {}),
    revision: entry.revision,
  }
}

export async function defaultForgetPersistedSessionOwner(
  agentId: string,
  sessionId: string,
  chatSessionId: string
): Promise<void> {
  const { getDb } = await import("@/lib/db/schema")
  const key = `${agentId}:${sessionId}`
  await getDb()
    .sessions.where("id")
    .equals(chatSessionId)
    .modify((session) => {
      const target = session as unknown as SessionWithExternalOwners
      if (!target.remoteExternalOwners || !(key in target.remoteExternalOwners)) return
      const next = { ...target.remoteExternalOwners }
      delete next[key]
      target.remoteExternalOwners = next
    })
    .catch(() => undefined)
}

/**
 * Default Host run placement: resolves cwd with validated handoff `workingDir`
 * first, then materialized/selected executionContext root, then project
 * root, then agent default cwd; forwards the session's Git baseline and
 * worktree choices to Task Workspace.
 */
export async function defaultPlaceRemoteRun(
  {
    agentId,
    chatSessionId,
    manager,
  }: {
    agentId: string
    chatSessionId: string
    manager: ExternalRunManager
  },
  overrides?: {
    hostWorkingDirectory?: (input: {
      cwd?: string
      project?: unknown
    }) => Promise<string | undefined>
  }
) {
  const [{ getSession }, { resolveSessionWorkspaceRoot }] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/task-workspace/session-execution-context"),
  ])
  const session = await getSession(chatSessionId)
  const context = session?.executionContext
  const projectId = context?.projectId || session?.projectId
  // A workspace whose folder is not on this Host runs in a clone of its
  // repository (ADR-0224).
  const [{ getDb }, { hostWorkingDirectory, HostProjectSourceError, knownHostRoots }] =
    await Promise.all([
      import("@/lib/db/schema"),
      import("@/lib/remote-host/code-supply/host-project-source"),
    ])
  const project = projectId ? await getDb().projects.get(projectId) : undefined
  const { allRootPaths } = await import("@/lib/workspace/roots")
  const agent = manager.getAgent(agentId) as { config?: ExternalAgentConfig } | undefined
  // A validated handoff checkout (`session.workingDir` on a thread-handoff
  // session) wins over project defaults, matching the built-in engine.
  // On non-handoff sessions, explicit executionContext placement takes priority
  // over legacy `session.workingDir` so F2's checkout/worktree choice holds.
  const sessionWorkingDir = session?.workingDir?.trim() || undefined
  const isThreadHandoff = session?.handoffSource === "thread-handoff"
  const materializedRoot =
    context?.worktreePath || context?.execution?.bundleId
      ? resolveSessionWorkspaceRoot(context)
      : undefined
  const selectedProjectRoot =
    context?.rootId && project
      ? project.roots.find((root) => root.id === context.rootId)?.path
      : undefined
  const requiresSelectedRoot =
    context?.rootId && !materializedRoot && !(isThreadHandoff && sessionWorkingDir)
  if (requiresSelectedRoot && !selectedProjectRoot) {
    throw new HostProjectSourceError(
      context.projectId,
      "The selected checkout is no longer available."
    )
  }
  const contextRoot = context ? resolveSessionWorkspaceRoot(context) : undefined
  const resolveHostCwd = overrides?.hostWorkingDirectory ?? hostWorkingDirectory
  const cwd = await resolveHostCwd({
    cwd:
      materializedRoot ??
      (isThreadHandoff ? sessionWorkingDir : undefined) ??
      selectedProjectRoot ??
      contextRoot ??
      sessionWorkingDir ??
      (project ? allRootPaths(project)[0] : undefined) ??
      agent?.config?.process?.cwd,
    project,
  })
  // A Host may map a primary folder to its repository clone. The same
  // repository is not a substitute for another root in a multi-root project.
  if (requiresSelectedRoot && project && cwd !== selectedProjectRoot) {
    const inPrimaryClone =
      selectedProjectRoot === allRootPaths(project)[0] &&
      cwd &&
      knownHostRoots(project.id).includes(cwd)
    if (!inPrimaryClone) {
      throw new HostProjectSourceError(project.id, "The Host resolved a different checkout.")
    }
  }
  const support = externalAgentWorkspaceCaptureSupport(agent?.config)
  const base: SessionWorkspaceBaseSpec | undefined =
    context?.execution?.base ??
    (context?.baseRef?.trim() ? { kind: "gitRef", gitRef: context.baseRef.trim() } : undefined)
  // On a handed-off checkout without an already-materialized Host bundle,
  // observe in place rather than opening a nested worktree.
  const observeInPlace =
    context?.location === "local" ||
    Boolean(isThreadHandoff && sessionWorkingDir && !materializedRoot)
  return {
    ...(cwd ? { workingDirectory: cwd } : {}),
    ...(!support.available ? { captureUnavailable: support.reason } : {}),
    ...(observeInPlace ? { observeInPlace: true } : {}),
    ...(base ? { base } : {}),
    ...(projectId ? { projectId } : {}),
    ...(context?.execution?.mode === "permanent" ? { environmentKind: "permanent" as const } : {}),
    ...(context?.location === "managedWorktree" && context.requestedWorktreeName
      ? { worktreeName: context.requestedWorktreeName }
      : {}),
  }
}

/**
 * Default Host execution environment placement.
 *
 * Headless Hosts place every project run via `ensureHostAgentPlacement`
 * (container default unless opted out). Paired desktop Hosts resolve the
 * session's project runtime environment via `placeAgentRun` — the same gate
 * desktop-local turns use (`ensureExternalAgentReady`) — refusing unready or
 * disallowed environments before spawn and restarting connected agents that
 * live in a different environment.
 */
export async function defaultPrepareRemoteExecution(
  {
    agentId,
    chatSessionId,
    manager,
    workingDirectory,
    projectPath,
    executionRunId,
    ownerTurn,
    signal,
  }: {
    agentId: string
    chatSessionId: string
    manager: ExternalRunManager
    workingDirectory?: string
    projectPath?: string
    executionRunId?: string
    ownerTurn?: boolean
    signal?: AbortSignal
  },
  overrides?: {
    isHeadless?: () => boolean
    setUpEnvironment?: typeof import("@/lib/project-environment/host-turn-setup").setUpHostTurnEnvironment
    placeAgentRun?: typeof import("@/lib/sandbox/run-environment").placeAgentRun
    agentNeedsRespawn?: typeof import("@/lib/sandbox/run-environment").agentNeedsRespawn
  }
): Promise<{ captureAvailable: boolean }> {
  const { getSession } = await import("@/lib/db/sessions")
  const session = await getSession(chatSessionId)
  const context = session?.executionContext
  const projectId = context?.projectId || session?.projectId
  const environmentId = context?.environmentId ?? context?.execution?.environmentId

  if (environmentId) {
    // Removal after session creation must not switch an explicit pick to the
    // project's default environment or to a bare process.
    const { getDb } = await import("@/lib/db/schema")
    const environment = await getDb().projectEnvironments.get(environmentId)
    if (!environment?.isEnabled || environment.projectId !== projectId) {
      const { RunEnvironmentRefusedError } = await import("@/lib/sandbox/run-environment")
      throw new RunEnvironmentRefusedError(
        "catalog_entry_unavailable",
        "The selected environment is no longer available on this Host."
      )
    }
  }

  if ((overrides?.isHeadless ?? isHeadlessHost)()) {
    const { ensureHostAgentPlacement } = await import("@/lib/sandbox/host-agent-placement")
    const placement = await ensureHostAgentPlacement(
      {
        agentId,
        ...(projectId ? { projectId } : {}),
        ...(environmentId ? { environmentId } : {}),
        ...(workingDirectory ? { cwd: workingDirectory } : {}),
        ...(projectPath ? { projectPath } : {}),
      },
      {
        getAgent: (id) => manager.getAgent(id) as { connectionStatus?: string } | undefined,
        reconnect: async (id) => {
          if (!manager.reconnect) throw new Error("this agent manager cannot restart an agent")
          await manager.reconnect(id)
        },
      }
    )
    return {
      captureAvailable: !(
        placement.kind === "resolved" &&
        placement.outcome.kind === "placed" &&
        placement.outcome.target?.kind === "remote"
      ),
    }
  }

  // The setup of the Host's own environment runs before the agent starts, as
  // for a turn typed on this Host.
  if (session?.executionContext?.environmentId) {
    const setUp =
      overrides?.setUpEnvironment ??
      (await import("@/lib/project-environment/host-turn-setup")).setUpHostTurnEnvironment
    const executionRoot = workingDirectory ?? projectPath
    const setup = await setUp({
      session,
      ...(executionRoot ? { executionRoot } : {}),
      ...(executionRunId ? { executionRunId } : {}),
      owner: ownerTurn === true,
      ...(signal ? { signal } : {}),
    })
    signal?.throwIfAborted()
    if (!setup.ok) throw Object.assign(new Error(setup.message), { code: setup.code })
  }

  // Paired desktop Host: apply the project's configured runtime environment
  // (off-path is a cheap no-op when the project has no runtime selection).
  // When `!projectId`, clear any stale spawn placement left by an earlier run
  // on the same reused `agentId` and reconnect if it was running inside a
  // container/remote environment.
  const [
    { getDb },
    { agentNeedsRespawn, placeAgentRun, recordRunEnvironmentOutcome, RunEnvironmentRefusedError },
    { clearSpawnPlacement },
  ] = await Promise.all([
    import("@/lib/db/schema"),
    import("@/lib/sandbox/run-environment"),
    import("@/lib/sandbox/spawn-placement-registry"),
  ])
  if (!projectId) {
    clearSpawnPlacement(agentId)
    recordRunEnvironmentOutcome(agentId, { kind: "off" })
    const agent = manager.getAgent(agentId) as { connectionStatus?: string } | undefined
    if (
      agent?.connectionStatus === "connected" &&
      (overrides?.agentNeedsRespawn ?? agentNeedsRespawn)(agentId, { kind: "off" })
    ) {
      if (!manager.reconnect) throw new Error("this agent manager cannot restart an agent")
      await manager.reconnect(agentId)
    }
    return { captureAvailable: true }
  }
  const project = await getDb().projects.get(projectId)
  const outcome = await (overrides?.placeAgentRun ?? placeAgentRun)({
    agentId,
    projectId,
    ...(environmentId ? { environmentId } : {}),
    project: project ?? null,
    executionRoot: workingDirectory ?? projectPath ?? null,
    surface: "interactive",
  })
  if (outcome.kind === "refused") {
    const message = await import("@/lib/sandbox/environment-outcome-message")
      .then((module) => module.outcomeMessage(outcome))
      .catch(() => undefined)
    throw new RunEnvironmentRefusedError(outcome.code, message ?? outcome.code, outcome.detail)
  }
  const agent = manager.getAgent(agentId) as { connectionStatus?: string } | undefined
  if (
    agent?.connectionStatus === "connected" &&
    (overrides?.agentNeedsRespawn ?? agentNeedsRespawn)(agentId, outcome)
  ) {
    if (!manager.reconnect) throw new Error("this agent manager cannot restart an agent")
    await manager.reconnect(agentId)
  }
  return {
    captureAvailable: !(outcome.kind === "placed" && outcome.target?.kind === "remote"),
  }
}

let deps: RemoteRunDeps = defaultDeps

/** Test seam — returns a restore function. */
export function __setRemoteRunDepsForTests(next: Partial<RemoteRunDeps>): () => void {
  const previous = deps
  deps = { ...deps, ...next }
  return () => {
    deps = previous
  }
}

/** Test seam — forget every run, decision and mount. */
export function __resetRemoteRunStateForTests(): void {
  for (const decision of decisions.values()) {
    if (decision.timer) clearTimeout(decision.timer)
  }
  for (const run of runs.values()) if (run.heartbeat) clearInterval(run.heartbeat)
  for (const timer of terminalRetransmits) clearTimeout(timer)
  terminalRetransmits.clear()
  for (const watch of sessionWatches.values()) {
    clearTimeout(watch.timer)
    watch.unsubscribe()
  }
  sessionWatches.clear()
  for (const owner of sessionOwners.values()) {
    owner.unsubscribe?.()
    if (owner.timer) clearTimeout(owner.timer)
  }
  sessionOwners.clear()
  recentRunOutcomes.clear()
  startingRuns.clear()
  runs.clear()
  decisions.clear()
  resetHostConfigMountsForTests()
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

/**
 * Publish one frame, in `seq` order.
 *
 * The sequence is assigned synchronously, but the publish itself is appended
 * to the run's chain rather than started immediately: the bus is reached over
 * a transport that does not promise to deliver two concurrent sends in the
 * order they were made, so the order has to hold on this side.
 *
 * A failed publish is retried ({@link FRAME_PUBLISH_RETRY_DELAYS_MS}) before
 * the chain moves on: the bus only replays what reached it, and a frame lost
 * here is a hole in the reply, or, for the terminal frame, a turn that never
 * ends on the client.
 *
 * Returns the promise for THIS frame; a rejection (every attempt failed) is
 * the caller's to handle. The chain itself absorbs the failure so one
 * unpublishable frame does not poison every later one, including the terminal
 * frame.
 */
function emit(
  run: ActiveRun,
  event: ExternalAgentEvent,
  terminal?: RemoteRunFrame["terminal"],
  error?: string,
  operationResult?: RemoteRunFrame["operationResult"],
  attachmentsWithheld?: RemoteRunFrame["attachmentsWithheld"]
): Promise<void> {
  return publishInOrder(
    run,
    nextFrame(run, event, terminal, error, operationResult, attachmentsWithheld)
  )
}

function nextFrame(
  run: ActiveRun,
  event: ExternalAgentEvent,
  terminal?: RemoteRunFrame["terminal"],
  error?: string,
  operationResult?: RemoteRunFrame["operationResult"],
  attachmentsWithheld?: RemoteRunFrame["attachmentsWithheld"]
): RemoteRunFrame {
  run.seq += 1
  return {
    runId: run.runId,
    chatSessionId: run.chatSessionId,
    seq: run.seq,
    event,
    ...(terminal ? { terminal } : {}),
    ...(error ? { error } : {}),
    ...(operationResult ? { operationResult } : {}),
    ...(attachmentsWithheld ? { attachmentsWithheld } : {}),
    ...(terminal && run.tokenUsage ? { tokenUsage: run.tokenUsage } : {}),
    ...(terminal && run.workspace && !run.workspaceUnavailable
      ? {
          workspace: {
            ...(run.workspace.bundleTurnId ? { bundleTurnId: run.workspace.bundleTurnId } : {}),
            runs: run.workspace.runs,
          },
        }
      : {}),
    ...(terminal && run.workspaceUnavailable
      ? { workspaceUnavailable: run.workspaceUnavailable }
      : {}),
  }
}

function publishInOrder(run: ActiveRun, frame: RemoteRunFrame): Promise<void> {
  const published = run.publishing.then(() =>
    publishFrame(frame).finally(() => {
      run.sentSeq = Math.max(run.sentSeq ?? 0, frame.seq)
    })
  )
  run.publishing = published.catch(() => undefined)
  return published
}

async function publishFrame(frame: RemoteRunFrame): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await deps.publish(EXTERNAL_RUN_EVENT_TOPIC, frame)
      return
    } catch (error) {
      const delay = FRAME_PUBLISH_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) throw error
      await deps.sleep(delay)
    }
  }
}

/**
 * Tell the client, every {@link REMOTE_RUN_HEARTBEAT_MS}, that this run is
 * still active and how far its frames have gone. Outside the publish chain on
 * purpose: a heartbeat is about the publish path being alive, and one stuck
 * behind a retrying frame would say nothing new. One in flight at a time.
 */
function startHeartbeat(run: ActiveRun): void {
  let inFlight = false
  const timer = setInterval(() => {
    if (run.settled) {
      clearInterval(timer)
      return
    }
    if (inFlight) return
    inFlight = true
    const frame: RemoteRunFrame = {
      runId: run.runId,
      chatSessionId: run.chatSessionId,
      seq: 0,
      heartbeat: { seq: run.sentSeq ?? 0 },
      event: { type: "progress", timestamp: new Date(deps.now()), message: "", progress: 0 },
    }
    void deps
      .publish(EXTERNAL_RUN_EVENT_TOPIC, frame)
      .catch(() => undefined)
      .finally(() => {
        inFlight = false
      })
  }, REMOTE_RUN_HEARTBEAT_MS)
  // A brain must be able to exit with a run's timer pending.
  ;(timer as { unref?: () => void }).unref?.()
  run.heartbeat = timer
}

const terminalRetransmits = new Set<ReturnType<typeof setTimeout>>()

function retransmitTerminal(frame: RemoteRunFrame): void {
  for (const delay of TERMINAL_RETRANSMIT_DELAYS_MS) {
    const timer = setTimeout(() => {
      terminalRetransmits.delete(timer)
      void deps.publish(EXTERNAL_RUN_EVENT_TOPIC, frame).catch(() => undefined)
    }, delay)
    ;(timer as { unref?: () => void }).unref?.()
    terminalRetransmits.add(timer)
  }
}

/**
 * How long the end of a turn waits for the session's model report. ACP answers
 * from the session it already holds; Pi asks its process, which is the one
 * that can be slow. The terminal frame must not wait on it for longer.
 */
export const MODEL_REPORT_TIMEOUT_MS = 5_000

/**
 * Tell the client which models the session it just ran on offers.
 *
 * A paired client has no handle on the Host's agent session, so without this
 * its model picker had two options: spawn a second copy of the agent on the
 * Host to ask (which it did, under the same process id as the running copy),
 * or show nothing. The run stream is already the one channel between the two,
 * so the session's options ride it as the `config_options_update` an ACP
 * agent would have pushed itself. Sent after the turn, because that is when the
 * model this conversation asked for (`applyModelToSession`) has been applied.
 *
 * Best-effort by construction: a failure to read costs the client its list
 * until the next turn, never the turn's terminal frame.
 */
async function reportSessionModels(run: ActiveRun, manager: ExternalRunManager): Promise<void> {
  const sessionId = run.externalSessionId
  if (!sessionId || run.settled || !manager.fetchSessionModelSurface) return
  // A gateway task's child is released when the turn ends, and what it would
  // report is the task's own `cognia/<model>` route — not the agent's native
  // models. Sending that would teach the client's picker a list the agent does
  // not have, so a Cognia-bound turn reports nothing.
  if (run.cogniaBound || isGatewayTaskSessionId(sessionId)) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const surface = await Promise.race([
      manager.fetchSessionModelSurface(run.agentId, sessionId),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), MODEL_REPORT_TIMEOUT_MS)
      }),
    ])
    if (!surface || surface.status !== "ok" || run.settled) return
    const raw = manager.getConfigOptions?.(run.agentId, sessionId)
    const configOptions = reportableConfigOptions(
      raw?.status === "ok" ? raw.data : undefined,
      surface.data
    )
    if (configOptions.length === 0) return
    await emit(run, {
      type: "config_options_update",
      sessionId,
      timestamp: new Date(deps.now()),
      configOptions,
    } as ExternalAgentEvent)
  } catch {
    // See the docstring: the report is never worth a turn.
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Gateway task sessions (`gatewaySessionId` in `config/gateway-task`). */
const GATEWAY_SESSION_PREFIX = "cognia-gateway:"

function isGatewayTaskSessionId(sessionId: string | undefined): boolean {
  return !!sessionId && sessionId.startsWith(GATEWAY_SESSION_PREFIX)
}

const TERMINAL_REASON = {
  completed: "completed",
  failed: "error",
  cancelled: "cancelled",
} as const

/**
 * End the run exactly once.
 *
 * Every path that can finish a turn calls this — the adapter's own
 * `session_end`, a thrown execute, an explicit cancel, a disconnect — and the
 * `settled` flag is what keeps a client from seeing two contradictory endings
 * for one run. The lease is released here and only here.
 *
 * The release is in a `finally` because it is the only thing that can undo it:
 * the run is already out of `runs`, so a throw from the terminal publish would
 * leave the revision leased by a run nobody can reach, and
 * `collectExternalAgentConfigRevisions` never collects a leased revision.
 */
async function settle(
  run: ActiveRun,
  terminal: Exclude<RemoteRunFrame["terminal"], undefined>,
  error?: string
): Promise<"completed" | "failed" | "cancelled"> {
  if (run.settled) return run.finalOutcome ?? terminal
  run.settled = true
  if (run.heartbeat) clearInterval(run.heartbeat)
  releaseDecisionsForRun(run.runId, "abandoned")
  // Keep `run` in `runs` while `workspace.settle(...)` runs so `runStatus`
  // queries never observe a transient `"unknown"` window that unlocks blind Retry.
  // `run.settled = true` already fences duplicate settles and late frames.
  let finalTerminal: "completed" | "failed" | "cancelled" = terminal
  try {
    let finalError = error
    if (run.workspace) {
      try {
        const settleState =
          terminal === "completed" ? "ready" : terminal === "cancelled" ? "cancelled" : "failed"
        await (run.executorStop
          ? run.workspace.settle(settleState, run.executorStop)
          : run.workspace.settle(settleState))
      } catch {
        finalTerminal = "failed"
        finalError = "Workspace changes could not be captured."
        run.workspaceUnavailable = "capture-failed"
      }
    }
    run.finalOutcome = finalTerminal
    // A synthesized `session_end` rather than whatever the adapter last said.
    // The adapter emits one only on the paths it knows about — a thrown
    // execute, an abort and a dropped connection all end the turn without it —
    // so the client would otherwise have to infer the ending from silence.
    const frame = nextFrame(
      run,
      {
        type: "session_end",
        sessionId: run.externalSessionId,
        timestamp: new Date(deps.now()),
        reason: TERMINAL_REASON[finalTerminal],
        ...(finalError ? { error: finalError } : {}),
      },
      finalTerminal,
      finalError
    )
    const outcomeRecord: RecordedRunOutcome = {
      runId: run.runId,
      chatSessionId: run.chatSessionId,
      agentId: run.agentId,
      ...(run.deviceId ? { deviceId: run.deviceId } : {}),
      ...(run.externalSessionId ? { externalSessionId: run.externalSessionId } : {}),
      state: finalTerminal,
      seq: frame.seq,
      ...(finalError ? { error: finalError } : {}),
      ...(run.finalResponseTruncated ? { finalResponseTruncated: true as const } : {}),
      ...(run.finalResponse !== undefined ? { finalResponse: run.finalResponse } : {}),
      ...(run.tokenUsage ? { tokenUsage: run.tokenUsage } : {}),
      settledAt: deps.now(),
      ...(run.workspaceUnavailable ? { workspaceUnavailable: run.workspaceUnavailable } : {}),
    }
    recordSettledOutcome(outcomeRecord)
    if (runs.get(run.runId) === run) {
      runs.delete(run.runId)
    }
    await deps.persistRunOutcome(outcomeRecord).catch(() => undefined)
    const published = publishInOrder(run, frame)
    // After the first attempt has finished, so a copy never overtakes the
    // frames queued ahead of the original.
    void published.catch(() => undefined).finally(() => retransmitTerminal(frame))
    await published
  } finally {
    if (runs.get(run.runId) === run) {
      runs.delete(run.runId)
    }
    await deps.release(run.runId)
    emitHostExternalTurnEnded(run.chatSessionId)
  }
  return finalTerminal
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

/** The chat-side id for one question. Unique per run so two runs cannot collide. */
export function remoteDecisionId(runId: string, responseRequestId: string): string {
  return `${runId}:${responseRequestId}`
}

function registerDecision(run: ActiveRun, event: ExternalAgentEvent): void {
  const kind: PendingDecision["kind"] =
    event.type === "permission_request"
      ? "permission"
      : event.type === "async_questions"
        ? "question"
        : "elicitation"
  const request = (event as { request?: Record<string, unknown> }).request
  const responseRequestId =
    kind === "permission"
      ? (request?.requestId as string) || (request?.id as string) || ""
      : kind === "question"
        ? ((event as { requestId?: string }).requestId ?? "")
        : (request?.id as string) || ""
  if (!responseRequestId) return

  const externalSessionId =
    ((event as { sessionId?: string }).sessionId ||
      (request?.sessionId as string) ||
      run.externalSessionId) ??
    ""
  const id = remoteDecisionId(run.runId, responseRequestId)
  if (decisions.has(id)) return

  const isNonBlockingQuestion = kind === "question"
  let timer: ReturnType<typeof setTimeout> | undefined
  if (!isNonBlockingQuestion) {
    timer = setTimeout(() => {
      void expireDecision(id)
    }, DECISION_TIMEOUT_MS)
    // Node keeps the event loop alive for a pending timer, which would stop a
    // brain process from exiting for two minutes after its last turn.
    ;(timer as { unref?: () => void }).unref?.()
  }

  const createdAt = deps.now()
  decisions.set(id, {
    runId: run.runId,
    chatSessionId: run.chatSessionId,
    kind,
    agentId: run.agentId,
    externalSessionId,
    responseRequestId,
    deviceId: run.deviceId,
    options: request?.options as AcpPermissionOption[] | undefined,
    event,
    createdAt,
    ...(isNonBlockingQuestion ? {} : { expiresAt: createdAt + DECISION_TIMEOUT_MS, timer }),
  })
  // Only blocking approvals/elicitations wake a backgrounded phone; non-blocking
  // `async_questions` (`isBlocking: false`) let the turn continue and manage
  // their own expiry in Codex.
  if (!isNonBlockingQuestion) {
    void deps
      .notifyNeedsInput({
        sessionId: run.chatSessionId,
        decisionId: id,
        deviceId: run.deviceId,
        runId: run.runId,
      })
      .catch(() => undefined)
  }
}

function forget(id: string): PendingDecision | undefined {
  const decision = decisions.get(id)
  if (!decision) return undefined
  if (decision.timer) clearTimeout(decision.timer)
  decisions.delete(id)
  return decision
}

function releaseDecisionsForRun(runId: string, _reason: "abandoned"): void {
  for (const [id, decision] of decisions) {
    if (decision.runId !== runId) continue
    if (decision.timer) clearTimeout(decision.timer)
    decisions.delete(id)
    if (decision.reply) {
      decision.reply({
        requestId: decision.responseRequestId,
        granted: false,
        optionId: pickPermissionOptionId("deny", decision.options),
        reason: "Run ended",
      })
    }
  }
}

/** The answer sent when nobody answered. Deny, never allow. See the constant. */
async function expireDecision(id: string): Promise<void> {
  const held = decisions.get(id)
  if (!held) return
  // An answer is on its way to the adapter. If it lands, this expiry is moot;
  // if it fails, the deny is applied then (see `resolveRemoteDecision`).
  if (held.delivering) {
    held.expireWhenDelivered = true
    return
  }
  const decision = forget(id)
  if (!decision) return
  const manager = await deps.getManager()
  try {
    if (decision.kind === "permission") {
      const response = {
        requestId: decision.responseRequestId,
        granted: false,
        optionId: pickPermissionOptionId("deny", decision.options),
      }
      if (decision.reply) decision.reply(response)
      else await manager.respondToPermission(decision.agentId, decision.externalSessionId, response)
    } else if (decision.kind === "question") {
      await manager.respondToPermission(decision.agentId, decision.externalSessionId, {
        requestId: decision.responseRequestId,
        granted: false,
      })
    } else {
      await manager.respondToElicitation(decision.agentId, {
        requestId: decision.responseRequestId,
        action: "cancel",
      })
    }
  } catch {
    // The agent is usually already gone — that is often WHY nobody answered.
  }
}

export type ResolveDecisionOutcome =
  { resolved: true } | { resolved: false; reason: "unknown" | "wrong-device" }

/**
 * Answer one question.
 *
 * Refuses an id it does not hold — which covers a replay, an expiry that
 * already fired, and a run that has since settled — and refuses a device other
 * than the one the question was addressed to. Both are `resolved: false` rather
 * than a throw: neither is an error on the host, and the client needs to tell
 * them apart to know whether to re-read or to give up.
 *
 * The question is forgotten only once the adapter has taken the answer. A
 * hand-over that throws leaves it registered, its expiry still running, so the
 * client's retry reaches the agent instead of `unknown` while the agent keeps
 * waiting (audit F3). A second answer arriving meanwhile waits for the first:
 * if that one lands, the second is `unknown`; if it fails, the second is tried.
 */
export async function resolveRemoteDecision(input: {
  decisionId: string
  callerDeviceId?: string
  decision?: ApprovalDecision
  elicitation?: AcpElicitationResponse
  answers?: Record<string, string[]>
}): Promise<ResolveDecisionOutcome> {
  let held = decisions.get(input.decisionId)
  while (held?.delivering) {
    await held.delivering.catch(() => undefined)
    held = decisions.get(input.decisionId)
  }
  if (!held) return { resolved: false, reason: "unknown" }
  if (held.deviceId && input.callerDeviceId !== held.deviceId) {
    // Deliberately left pending: the rightful device may still answer, and
    // consuming it here would let any paired device cancel someone else's turn.
    return { resolved: false, reason: "wrong-device" }
  }

  const pending = held
  const delivery = deliverDecision(pending, input)
  pending.delivering = delivery
  try {
    await delivery
  } catch (error) {
    pending.delivering = undefined
    if (pending.expireWhenDelivered) {
      pending.expireWhenDelivered = false
      await expireDecision(input.decisionId)
    }
    throw error
  }
  forget(input.decisionId)
  return { resolved: true }
}

async function deliverDecision(
  held: PendingDecision,
  input: {
    decision?: ApprovalDecision
    elicitation?: AcpElicitationResponse
    answers?: Record<string, string[]>
  }
): Promise<void> {
  const manager = await deps.getManager()
  if (held.kind === "permission") {
    const hasAnswers = input.answers !== undefined
    const decision: ApprovalDecision = input.decision ?? (hasAnswers ? "allow" : "deny")
    const granted = decision !== "deny"
    const response: AcpPermissionResponse = {
      requestId: held.responseRequestId,
      granted,
      ...(decision === "allow_always" ? { rememberChoice: true, scope: "session" as const } : {}),
      ...(granted && hasAnswers
        ? { answers: input.answers }
        : { optionId: pickPermissionOptionId(decision, held.options) }),
    }
    if (held.reply) held.reply(response)
    else await manager.respondToPermission(held.agentId, held.externalSessionId, response)
  } else if (held.kind === "question") {
    const granted = input.decision !== "deny" && input.answers !== undefined
    const response: AcpPermissionResponse = {
      requestId: held.responseRequestId,
      granted,
      ...(granted && input.answers ? { answers: input.answers } : {}),
    }
    if (held.reply) held.reply(response)
    else await manager.respondToPermission(held.agentId, held.externalSessionId, response)
  } else {
    await manager.respondToElicitation(held.agentId, {
      ...(input.elicitation ?? { action: "cancel" }),
      requestId: held.responseRequestId,
    })
  }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/**
 * Admit, mount and start a turn. Resolves as soon as the run is *accepted* —
 * the turn itself streams over the event topic, because a client that had to
 * hold an RPC open for the whole turn would lose it to any reconnect.
 *
 * A `runId` already streaming is refused rather than replaced. The id is the
 * client's only handle on the turn, and both runs would share it: the first to
 * settle would delete the other's entry from `runs` and release the lease it
 * is still executing under, after which its cancel answers "nothing to stop"
 * and its revision is collectable out from under it.
 */
/**
 * The run's staged images this Host's agent can see, after telling the client
 * about the rest.
 *
 * Decided here, inside the run, rather than before `started` is answered: the
 * verdict can need the agent's handshake (ACP negotiates image input), and
 * spawning an agent inside the start RPC would hold the client's request open
 * for as long as a cold start takes.
 */
async function deliverableRunImages(
  run: ActiveRun,
  manager: ExternalRunManager,
  request: RemoteRunRequest,
  staged: readonly RemoteRunAttachment[]
): Promise<ExternalAgentImageContent[]> {
  if (staged.length === 0) return []
  const withheld = (frame: RemoteAttachmentsWithheldFrame) =>
    emit(
      run,
      { type: "progress", timestamp: new Date(deps.now()), message: "", progress: 0 },
      undefined,
      undefined,
      undefined,
      frame
    ).catch(() => undefined)
  const images = await deps.loadAttachments(request.runId, staged, request.callerDeviceId)
  if (!images) {
    await withheld({ reason: "upload", count: staged.length })
    return []
  }
  if (!manager.resolvePromptAttachments) return images
  const verdict = await manager.resolvePromptAttachments(run.agentId, images, {
    ...(!request.resetExternalSession && request.externalSessionId
      ? { sessionId: request.externalSessionId }
      : {}),
    ...(request.resetExternalSession === true ? { resetExternalSession: true } : {}),
    ...(request.model ? { model: request.model } : {}),
    ...(request.cogniaModel !== undefined ? { cogniaModel: request.cogniaModel } : {}),
  })
  if (verdict.withheld) await withheld(verdict.withheld)
  return verdict.delivered
}

export async function startRemoteExternalRun(request: RemoteRunRequest): Promise<RemoteRunStart> {
  // Synchronously reserve `runId` before any await so concurrent submissions
  // cannot pass admission together and clobber each other's run/lease.
  if (runs.has(request.runId) || startingRuns.has(request.runId)) {
    throw new Error(`external agent run ${request.runId} is already active`)
  }
  const startingEntry: StartingRunEntry = {
    chatSessionId: request.chatSessionId,
    agentId: request.stamp.configId,
    ...(request.callerDeviceId ? { deviceId: request.callerDeviceId } : {}),
    cancelled: false,
  }
  startingRuns.set(request.runId, startingEntry)
  // ADR-0269 §4: a person waiting on this turn holds its agent, mounted under
  // the configuration's id, so the sandbox the mount or a respawn starts
  // queues as theirs. Released when the run settles, or below if it never
  // starts.
  const releasePersonHold =
    request.origin === "person" ? holdPersonSpawn(request.stamp.configId) : undefined
  let admittedLease = false
  let leaseOwnedByRun = false
  let manager: ExternalRunManager
  let record: ExternalAgentConfigRecord
  let agentId: string
  let controller: AbortController
  let run: ActiveRun
  try {
    const admission = await deps.admit(request.runId, request.stamp)
    if (!admission.ok) return { started: false, refusal: admission.refusal }
    admittedLease = true
    if (startingEntry.cancelled) {
      const cancelledOutcome: RecordedRunOutcome = {
        runId: request.runId,
        chatSessionId: request.chatSessionId,
        agentId: admission.run.record.configId,
        ...(request.callerDeviceId ? { deviceId: request.callerDeviceId } : {}),
        state: "cancelled",
        seq: 0,
        error: "Cancelled before start",
        settledAt: deps.now(),
      }
      recordSettledOutcome(cancelledOutcome)
      await deps.persistRunOutcome(cancelledOutcome).catch(() => undefined)
      return {
        started: false,
        refusal: {
          kind: "readiness",
          status: "blocked",
          reason: "Cancelled before start",
          current: admission.run.record,
        },
      }
    }

    manager = await deps.getManager()
    record = admission.run.record
    if (startingEntry.cancelled) {
      const cancelledOutcome: RecordedRunOutcome = {
        runId: request.runId,
        chatSessionId: request.chatSessionId,
        agentId: record.configId,
        ...(request.callerDeviceId ? { deviceId: request.callerDeviceId } : {}),
        state: "cancelled",
        seq: 0,
        error: "Cancelled before start",
        settledAt: deps.now(),
      }
      recordSettledOutcome(cancelledOutcome)
      await deps.persistRunOutcome(cancelledOutcome).catch(() => undefined)
      return {
        started: false,
        refusal: {
          kind: "readiness",
          status: "blocked",
          reason: "Cancelled before start",
          current: record,
        },
      }
    }
    try {
      agentId = await mountHostConfigAgent(
        manager,
        record.configId,
        record.revision,
        admission.run.config as unknown as ExternalAgentConfig
      )
    } catch (cause) {
      return {
        started: false,
        refusal: {
          kind: "readiness",
          status: "blocked",
          reason: cause instanceof Error ? cause.message : String(cause),
          current: record,
        },
      }
    }

    // A live run always wins over its durable marker. If the Host disappears
    // before the terminal write, a restart can identify this device's lost
    // process without claiming its side effects stopped or reissuing it.
    await deps
      .persistRunOutcome({
        runId: request.runId,
        chatSessionId: request.chatSessionId,
        agentId,
        ...(request.callerDeviceId ? { deviceId: request.callerDeviceId } : {}),
        state: "unknown",
        error: "external_agent_run_interrupted",
        seq: 0,
        settledAt: deps.now(),
      })
      .catch(() => undefined)

    if (startingEntry.cancelled) {
      const cancelledOutcome: RecordedRunOutcome = {
        runId: request.runId,
        chatSessionId: request.chatSessionId,
        agentId,
        ...(request.callerDeviceId ? { deviceId: request.callerDeviceId } : {}),
        state: "cancelled",
        seq: 0,
        error: "Cancelled before start",
        settledAt: deps.now(),
      }
      recordSettledOutcome(cancelledOutcome)
      await deps.persistRunOutcome(cancelledOutcome).catch(() => undefined)
      return {
        started: false,
        refusal: {
          kind: "readiness",
          status: "blocked",
          reason: "Cancelled before start",
          current: record,
        },
      }
    }

    controller = new AbortController()
    run = {
      runId: request.runId,
      chatSessionId: request.chatSessionId,
      agentId,
      revision: record.revision,
      deviceId: request.callerDeviceId,
      seq: 0,
      settled: false,
      externalSessionId: request.resetExternalSession ? undefined : request.externalSessionId,
      cogniaBound: !!request.cogniaModel,
      cancel: () => controller.abort(),
      publishing: Promise.resolve(),
      workspacePending: true,
    }
    runs.set(run.runId, run)
    leaseOwnedByRun = true
    startHeartbeat(run)
  } finally {
    startingRuns.delete(request.runId)
    if (!leaseOwnedByRun) releasePersonHold?.()
    // Release the admitted lease if getManager(), mount, or any pre-start step
    // threw or returned before `runs.set` handed ownership to `settle()`.
    if (admittedLease && !leaseOwnedByRun) {
      await deps.release(request.runId).catch(() => undefined)
    }
  }

  // Not awaited: the RPC answers "accepted" and the turn streams.
  //
  // Every floating promise below carries its own `.catch`. This runs on hosts
  // where an unhandled rejection is fatal (Node's default is to throw), so a
  // bus that rejects one frame mid-turn would take the whole brain down
  // instead of costing that frame.
  const staged = request.attachments ?? []
  run.execution = (async () => {
    let personalRun: Awaited<ReturnType<typeof beginRemotePersonalRun>> | undefined
    try {
      personalRun = await deps.beginPersonalRun(request.chatSessionId)
      if (
        !request.resetExternalSession &&
        request.externalSessionId &&
        !isGatewayTaskSessionId(request.externalSessionId)
      ) {
        const owner = await assertSessionOwnerAsync(
          agentId,
          request.externalSessionId,
          request.chatSessionId,
          request.callerDeviceId,
          manager
        )
        // Refresh persisted revision when a rightful owner resumes after a Host
        // configuration edit so subsequent `executeRemoteSessionOperation` calls
        // do not fail with stale revision drift.
        if (owner.revision !== request.stamp.revision) {
          owner.revision = request.stamp.revision
          void deps
            .persistSessionOwner({
              agentId,
              sessionId: request.externalSessionId,
              chatSessionId: request.chatSessionId,
              ...(owner.deviceId ? { deviceId: owner.deviceId } : {}),
              revision: request.stamp.revision,
            })
            .catch(() => undefined)
        }
      }
      // Placed before anything starts: a refused environment fails the turn
      // here instead of starting the agent where it must not run.
      const placed = await deps.placeRun({ agentId, chatSessionId: request.chatSessionId, manager })
      controller.signal.throwIfAborted()
      if (placed.workingDirectory && !placed.captureUnavailable) {
        run.workspace =
          (await deps.openWorkspace({
            runId: request.runId,
            chatSessionId: request.chatSessionId,
            agentId,
            workingDirectory: placed.workingDirectory,
            ...(placed.observeInPlace ? { observeInPlace: true } : {}),
            ...(placed.base ? { base: placed.base } : {}),
            ...(placed.projectId ? { projectId: placed.projectId } : {}),
            ...(placed.environmentKind ? { environmentKind: placed.environmentKind } : {}),
            ...(placed.worktreeName ? { worktreeName: placed.worktreeName } : {}),
          })) ?? undefined
      }
      run.workspacePending = false
      if (!run.workspace) run.workspaceUnavailable = placed.captureUnavailable ?? "no-workspace"
      controller.signal.throwIfAborted()
      // Always run `prepareExecution` — even when `!projectId && !workingDirectory`
      // on a paired desktop Host — so a reused connected `agentId` spawned in a
      // prior project's container/remote sandbox clears placement and respawns.
      const prepared = await deps.prepareExecution({
        agentId,
        chatSessionId: request.chatSessionId,
        manager,
        workingDirectory: run.workspace?.workingDirectory ?? placed.workingDirectory,
        projectPath: placed.workingDirectory,
        executionRunId: personalRun.executionRunId,
        ownerTurn: request.ownerTurn === true,
        signal: controller.signal,
      })
      if (!prepared.captureAvailable) {
        // Abort and detach any already-opened local lease so remote-filesystem
        // execution never settles a misleading local capture into the Host ledger.
        run.workspaceUnavailable = "remote-filesystem"
        if (run.workspace) {
          const staleWorkspace = run.workspace
          run.workspace = undefined
          if (staleWorkspace.abort) {
            await staleWorkspace.abort().catch(() => undefined)
          } else {
            await staleWorkspace.settle("cancelled").catch(() => undefined)
          }
        }
      }
      controller.signal.throwIfAborted()
      if (request.resetExternalSession === true) {
        // The caller has already retired its links. Resolve the Host's own
        // mapping rather than relying on a client-supplied native id.
        for (const kind of ["native", "gateway"] as const) {
          const previous = manager.resolveConversationSessionId(agentId, request.chatSessionId, {
            kind,
            originDeviceId: request.callerDeviceId ?? null,
          })
          if (!previous) continue
          const owner = sessionOwners.get(`${agentId}:${previous}`)
          if (owner)
            await assertSessionOwnerAsync(
              agentId,
              previous,
              request.chatSessionId,
              request.callerDeviceId,
              manager
            )
          await manager.closeSession(agentId, previous)
          sessionOwners.delete(`${agentId}:${previous}`)
          await deps
            .forgetPersistedSessionOwner(agentId, previous, request.chatSessionId)
            .catch(() => undefined)
        }
      }
      controller.signal.throwIfAborted()
      const images =
        staged.length > 0 ? await deliverableRunImages(run, manager, request, staged) : []
      let hostToolLease: {
        mcpServers: AcpMcpServerConfig[]
        sandboxToolHostLeaseId?: string
        close: () => Promise<void>
      } | null = null
      if (deps.startHostToolHost) {
        const askPermission = (
          permissionEvent: import("@cognia/agent-config-types").PermissionRequestEvent,
          permSignal: AbortSignal
        ): Promise<import("@/lib/ai/agent/execution/capture-types").CapturePermissionDecision> =>
          new Promise((resolve) => {
            if (permSignal.aborted || run.settled) {
              resolve({ decision: "deny", message: "Turn cancelled" })
              return
            }
            const reqId = permissionEvent.requestId
            const extEvent: ExternalAgentEvent = {
              type: "permission_request",
              sessionId: run.externalSessionId ?? run.chatSessionId,
              timestamp: new Date(deps.now()),
              request: {
                id: reqId,
                requestId: reqId,
                sessionId: run.externalSessionId ?? run.chatSessionId,
                toolCallId: permissionEvent.toolUseID ?? reqId,
                title: permissionEvent.toolName,
                toolInfo: {
                  id: permissionEvent.toolUseID ?? reqId,
                  name: permissionEvent.toolName,
                },
                rawInput: (permissionEvent.input ?? {}) as Record<string, unknown>,
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "reject_once", name: "Deny", kind: "reject_once" },
                ],
              },
            }
            registerDecision(run, extEvent)
            const decId = remoteDecisionId(run.runId, reqId)
            const entry = decisions.get(decId)
            if (!entry) {
              resolve({ decision: "deny", message: "Approval registration unavailable" })
              return
            }
            const onAbort = () => {
              const dropped = forget(decId)
              if (dropped) resolve({ decision: "deny", message: "Tool call aborted" })
            }
            permSignal.addEventListener("abort", onAbort, { once: true })
            entry.reply = (response) => {
              permSignal.removeEventListener("abort", onAbort)
              resolve(
                response.granted
                  ? { decision: "allow" }
                  : { decision: "deny", message: response.reason ?? "Permission denied" }
              )
            }
            void emit(run, extEvent).catch(() => {
              void expireDecision(decId)
            })
          })
        hostToolLease = await deps
          .startHostToolHost({
            run,
            agentId,
            config: record.config as unknown as ExternalAgentConfig,
            workingDirectory: run.workspace?.workingDirectory ?? placed.workingDirectory,
            signal: controller.signal,
            askPermission,
          })
          .catch(() => null)
      }
      // R2-P1 #3: initialize `executorStop` only right before dispatching the
      // executor so pre-dispatch throws/aborts do not stall or mark StopUnproven.
      let confirmExecutorStop!: () => void
      run.executorStop = new Promise<void>((resolve) => {
        confirmExecutorStop = resolve
      })
      run.confirmExecutorStop = confirmExecutorStop
      let result: ExternalAgentResult
      try {
        result = await manager.execute(
          agentId,
          request.prompt,
          bindPersonalEgressOptions(
            {
              sessionId: request.resetExternalSession ? undefined : request.externalSessionId,
              ...(request.resetExternalSession === true ? { resetExternalSession: true } : {}),
              ...((run.workspace?.workingDirectory ?? placed.workingDirectory)
                ? { workingDirectory: run.workspace?.workingDirectory ?? placed.workingDirectory }
                : {}),
              ...(images.length > 0 ? { attachments: images } : {}),
              ...(request.model ? { model: request.model } : {}),
              ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
              ...(request.systemPrompt !== undefined ? { systemPrompt: request.systemPrompt } : {}),
              ...(request.allowedTools !== undefined ? { allowedTools: request.allowedTools } : {}),
              ...(request.cogniaModel !== undefined ? { cogniaModel: request.cogniaModel } : {}),
              context: {
                custom: {
                  chatSessionId: request.chatSessionId,
                  deliveryOriginRunRef: request.runId,
                  ...(request.callerDeviceId ? { callerDeviceId: request.callerDeviceId } : {}),
                  ...(hostToolLease?.mcpServers.length
                    ? { mcpServers: hostToolLease.mcpServers }
                    : {}),
                  ...(hostToolLease?.sandboxToolHostLeaseId
                    ? { sandboxToolHostLeaseIds: [hostToolLease.sandboxToolHostLeaseId] }
                    : {}),
                },
              },
              signal: controller.signal,
              onEvent: (event) => {
                if (run.settled) return
                if (event.sessionId) {
                  run.externalSessionId = event.sessionId
                  bindSessionOwner(manager, agentId, event.sessionId, {
                    chatSessionId: request.chatSessionId,
                    deviceId: request.callerDeviceId,
                    revision: request.stamp.revision,
                  })
                }
                if (
                  event.type === "permission_request" ||
                  event.type === "elicitation_request" ||
                  (event.type === "async_questions" && Boolean(event.requestId))
                ) {
                  registerDecision(run, event)
                } else if (event.type === "permission_response" && event.response?.requestId) {
                  forget(remoteDecisionId(run.runId, event.response.requestId))
                } else if (event.type === "elicitation_complete" && event.elicitationId) {
                  forget(remoteDecisionId(run.runId, event.elicitationId))
                }
                let chunk: string | undefined
                if (event.type === "message_delta" && event.delta.type === "text") {
                  chunk = event.delta.text
                } else if (
                  (event.type === "content_block_start" || event.type === "content_block_delta") &&
                  event.role !== "user" &&
                  event.channel !== "thought" &&
                  event.block.type === "text"
                ) {
                  chunk = event.block.text
                }
                if (chunk) {
                  const previous = run.finalResponse ?? ""
                  const remaining = SESSION_RESPONSE_CHARS - previous.length
                  if (chunk.length > remaining) run.finalResponseTruncated = true
                  if (remaining > 0) run.finalResponse = previous + chunk.slice(0, remaining)
                }
                void emit(run, event).catch(() => undefined)
              },
            },
            personalRun.context
          ),
          () => run.confirmExecutorStop?.()
        )
      } finally {
        await hostToolLease?.close().catch(() => undefined)
      }
      const completedSessionId = result?.sessionId
      if (completedSessionId) {
        run.externalSessionId = completedSessionId
        bindSessionOwner(manager, agentId, completedSessionId, {
          chatSessionId: request.chatSessionId,
          deviceId: request.callerDeviceId,
          revision: request.stamp.revision,
        })
      }
      // The manager's settled figure rides the terminal frame, so a client that
      // lost a usage frame still books what the turn cost.
      const settledUsage = result?.tokenUsage
      if (settledUsage) run.tokenUsage = settledUsage
      const settledFinalResponse = result?.finalResponse
      if (typeof settledFinalResponse === "string" && settledFinalResponse.length > 0) {
        run.finalResponse = settledFinalResponse.slice(0, SESSION_RESPONSE_CHARS)
        if (settledFinalResponse.length > SESSION_RESPONSE_CHARS) run.finalResponseTruncated = true
        else delete run.finalResponseTruncated
      }
      await reportSessionModels(run, manager)
      // The manager reports a turn the agent could not run (not connected,
      // refused, crashed mid-turn) as a result, not a throw. Settling that as
      // completed handed the client an empty reply and no error at all.
      if (controller.signal.aborted) {
        await settle(run, "cancelled")
        return
      }
      run.confirmExecutorStop?.()
      if (result?.success === false) {
        await settle(
          run,
          "failed",
          result.error?.trim() || result.errorCode || "The agent could not run this turn."
        )
        return
      }
      await settle(run, "completed")
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      // A refused model fails the turn after the session opened, and is the
      // moment the client most needs the list the agent actually has.
      if (!controller.signal.aborted) await reportSessionModels(run, manager)
      await settle(run, controller.signal.aborted ? "cancelled" : "failed", message)
    } finally {
      releasePersonHold?.()
      // Spent whether the turn ran, failed or was refused: the bytes were
      // staged for this run alone, and a resend stages its own.
      if (staged.length > 0) {
        await deps.consumeAttachments(staged.map((attachment) => attachment.ref)).catch(() => {})
      }
      // Record the exact terminal outcome (including capture failure) on the
      // Host executionRuns row instead of unconditionally completing it.
      await personalRun?.finish(
        run.finalOutcome ?? (controller.signal.aborted ? "cancelled" : "failed")
      )
    }
  })().catch(() => {
    // `settle` itself can reject through the terminal publish. It has already
    // released the lease by then (its `finally`), so there is nothing left to
    // undo — and rethrowing here is the crash this catch exists to prevent.
  })

  return { started: true, runId: run.runId, agentId }
}

/**
 * Stop a run.
 *
 * Answers `true` only when a run was actually stopped, so a client can tell
 * "I cancelled it" from "it had already finished" — which matters because the
 * second means a terminal frame is already on its way and the first means the
 * cancel produced one.
 */
export async function cancelRemoteExternalRun(
  runId: string,
  callerDeviceId?: string
): Promise<boolean> {
  const run = runs.get(runId)
  if (!run) {
    // Honour cancellation while `startRemoteExternalRun` is still in
    // admission/mount so an early Stop cannot be silently dropped.
    const starting = startingRuns.get(runId)
    if (!starting) return false
    if (starting.deviceId && callerDeviceId !== starting.deviceId) return false
    starting.cancelled = true
    return true
  }
  if (run.deviceId && callerDeviceId !== run.deviceId) return false
  run.cancel?.()
  if (run.workspace || run.workspacePending) await run.execution
  else await settle(run, "cancelled")
  return true
}

/** Runs currently streaming, for status surfaces and tests. */
export function activeRemoteExternalRuns(): Array<{
  runId: string
  chatSessionId: string
  agentId: string
  seq: number
}> {
  return [...runs.values()].map(({ runId, chatSessionId, agentId, seq }) => ({
    runId,
    chatSessionId,
    agentId,
    seq,
  }))
}

/** Count of paired external runs streaming or still in admission/mount. */
export function countActiveRemoteExternalRuns(): number {
  return runs.size + startingRuns.size
}

/** True while `runId` holds a live Host run, admission reservation, or session watch (A7, R-10, Supp-2). */
export function isRemoteExternalRunActive(runId: string): boolean {
  return runs.has(runId) || startingRuns.has(runId) || sessionWatches.has(runId)
}

/** All run/watch IDs currently holding config-revision leases in this Host process. */
export function listActiveExternalAgentLeaseRunIds(): string[] {
  return [...new Set([...runs.keys(), ...startingRuns.keys(), ...sessionWatches.keys()])]
}

/**
 * Authoritative Host-side view of active/recent runs and still-open pending
 * decisions for a conversation, scoped strictly to `callerDeviceId`.
 */
export function inspectRemoteExternalRuns(input: {
  chatSessionId: string
  runId?: string
  callerDeviceId?: string
}): RemoteExternalRunInspection {
  // Strict caller-device equality: a Host-local run (`deviceId === undefined`)
  // must never be disclosed to a paired device caller (`callerDeviceId` set).
  const belongsToCaller = (ownerDeviceId?: string) => ownerDeviceId === input.callerDeviceId
  const activeRuns = [...runs.values()]
    .filter((run) => run.chatSessionId === input.chatSessionId && belongsToCaller(run.deviceId))
    .map((run) => ({
      runId: run.runId,
      chatSessionId: run.chatSessionId,
      agentId: run.agentId,
      ...(run.externalSessionId ? { externalSessionId: run.externalSessionId } : {}),
      seq: run.seq,
    }))

  const pendingDecisions: RemoteExternalPendingDecisionSnapshot[] = []
  for (const [decisionId, decision] of decisions) {
    if (decision.chatSessionId !== input.chatSessionId) continue
    if (!belongsToCaller(decision.deviceId)) continue
    if (input.runId && decision.runId !== input.runId) continue
    pendingDecisions.push({
      decisionId,
      runId: decision.runId,
      kind: decision.kind,
      agentId: decision.agentId,
      externalSessionId: decision.externalSessionId,
      responseRequestId: decision.responseRequestId,
      createdAt: decision.createdAt,
      expiresAt: decision.expiresAt,
      event: decision.event,
    })
  }

  let runSnapshot: RemoteExternalRunOutcomeSnapshot | undefined
  if (input.runId) {
    const active = runs.get(input.runId)
    if (
      active &&
      active.chatSessionId === input.chatSessionId &&
      belongsToCaller(active.deviceId)
    ) {
      runSnapshot = {
        runId: active.runId,
        chatSessionId: active.chatSessionId,
        agentId: active.agentId,
        ...(active.externalSessionId ? { externalSessionId: active.externalSessionId } : {}),
        state: "running",
        seq: active.seq,
        ...(active.finalResponseTruncated ? { finalResponseTruncated: true as const } : {}),
        ...(active.finalResponse !== undefined ? { finalResponse: active.finalResponse } : {}),
      }
    } else {
      const settled = recentRunOutcomes.get(input.runId)
      if (
        settled &&
        settled.chatSessionId === input.chatSessionId &&
        belongsToCaller(settled.deviceId)
      ) {
        runSnapshot = {
          runId: settled.runId,
          chatSessionId: settled.chatSessionId,
          agentId: settled.agentId,
          ...(settled.externalSessionId ? { externalSessionId: settled.externalSessionId } : {}),
          state: settled.state,
          seq: settled.seq,
          ...(settled.error ? { error: settled.error } : {}),
          ...(settled.finalResponseTruncated ? { finalResponseTruncated: true as const } : {}),
          ...(settled.finalResponse !== undefined ? { finalResponse: settled.finalResponse } : {}),
          ...(settled.tokenUsage ? { tokenUsage: settled.tokenUsage } : {}),
          settledAt: settled.settledAt,
          ...(settled.workspaceUnavailable
            ? { workspaceUnavailable: settled.workspaceUnavailable }
            : {}),
        }
      } else {
        runSnapshot = {
          runId: input.runId,
          chatSessionId: input.chatSessionId,
          agentId: "",
          state: "unknown",
          seq: 0,
        }
      }
    }
  }

  return {
    ...(runSnapshot ? { run: runSnapshot } : {}),
    activeRuns,
    pendingDecisions,
  }
}

// Session operations reuse the run admission and decision channels. Native IDs
// alone never confer authority over another paired device's conversation.
interface SessionOwner {
  chatSessionId: string
  deviceId?: string
  revision: string
  pending?: ExternalAgentEvent[]
  unsubscribe?: () => void
  timer?: ReturnType<typeof setTimeout>
}
const sessionOwners = new Map<string, SessionOwner>()
function bindSessionOwner(
  manager: ExternalRunManager,
  agentId: string,
  sessionId: string,
  identity: SessionOwner
) {
  const key = `${agentId}:${sessionId}`
  const existing = sessionOwners.get(key)
  if (existing) return
  const owner: SessionOwner = {
    chatSessionId: identity.chatSessionId,
    deviceId: identity.deviceId,
    revision: identity.revision,
    pending: [],
  }
  sessionOwners.set(key, owner)
  void deps
    .persistSessionOwner({
      agentId,
      sessionId,
      chatSessionId: identity.chatSessionId,
      ...(identity.deviceId ? { deviceId: identity.deviceId } : {}),
      revision: identity.revision,
    })
    .catch(() => undefined)
  // Bridge the brief native-session creation -> browser watch admission gap.
  // Once attached, the existing companion event bus owns replay and ordering.
  owner.unsubscribe = manager.addEventListener?.(agentId, (event) => {
    if (event.sessionId !== sessionId || event.delivery !== "out_of_band") return
    if (
      [...sessionWatches.values()].some(
        (watch) =>
          watch.run.agentId === agentId &&
          watch.run.externalSessionId === sessionId &&
          watch.purpose === "transcript"
      )
    )
      return
    if (owner.pending!.length >= 256) {
      owner.pending = [
        {
          type: "error",
          timestamp: new Date(deps.now()),
          sessionId,
          delivery: "out_of_band",
          error: "Remote session events exceeded the handoff buffer",
          code: "REMOTE_SESSION_GAP",
          recoverable: true,
        } as ExternalAgentEvent,
      ]
      void manager.cancel?.(agentId, sessionId).catch(() => undefined)
      return
    }
    owner.pending!.push(event)
  })
  owner.timer = setTimeout(() => {
    owner.unsubscribe?.()
    owner.unsubscribe = undefined
    owner.pending = []
  }, SESSION_WATCH_TTL_MS)
  ;(owner.timer as { unref?: () => void }).unref?.()
}
const sessionWatches = new Map<
  string,
  {
    run: ActiveRun
    unsubscribe: () => void
    timer: ReturnType<typeof setTimeout>
    stopShell?: () => Promise<void>
    purpose: "transcript" | "presentation" | "shell"
  }
>()
const SESSION_WATCH_TTL_MS = 180_000
const forkTargetSchema = z
  .object({
    kind: z.enum(["entry", "turn"]),
    id: z.string().min(1),
    boundary: z.enum(["before", "through"]),
  })
  .strict()
const sessionOperationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("gooseInspect"), childId: z.string().min(1).max(256) }).strict(),
  z.object({ operation: z.literal("gooseRecovery"), childId: z.string().min(1).max(256) }).strict(),
  z
    .object({
      operation: z.literal("nativeSubagentModel"),
      change: z
        .object({
          operationId: z.string().min(1).max(128),
          nativeChildThreadId: z.string().min(1).max(256),
          expectedProcessGeneration: z.number().int().nonnegative(),
          expectedPlanFingerprint: z.string().max(256).optional(),
          scope: z.enum(["current-turn", "future-turns"]),
          expectedTurnId: z.string().min(1).max(256).optional(),
          modelId: z.string().min(1).max(256),
          reasoningEffort: z.string().min(1).max(32).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("runStatus"),
      runId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("watch"),
      watchId: z.string().min(1),
      purpose: z.enum(["transcript", "presentation", "shell"]).optional(),
    })
    .strict(),
  z.object({ operation: z.literal("unwatch"), watchId: z.string().min(1) }).strict(),
  z.object({ operation: z.literal("rename"), name: z.string().trim().min(1) }).strict(),
  z.object({ operation: z.literal("steer"), text: z.string().min(1) }).strict(),
  z.object({ operation: z.literal("commandExecution"), command: z.string().min(1) }).strict(),
  z
    .object({
      operation: z.enum([
        "capabilities",
        "snapshot",
        "commands",
        "runtimeState",
        "nativeSubagents",
        "gooseChildren",
        "entries",
        "tree",
        "exportHtml",
        "clearQueue",
        "abortRetry",
        "archive",
        "unarchive",
        "abortShell",
        "cancel",
      ]),
    })
    .strict(),
  z
    .object({
      operation: z.literal("inputQueue"),
      input: z
        .object({
          text: z.string(),
          images: z
            .array(
              z
                .object({
                  data: z.string().max(14_000_000),
                  mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
                })
                .strict()
            )
            .max(20)
            .optional(),
        })
        .strict(),
      mode: z.enum(["steer", "follow_up"]),
    })
    .strict(),
  z
    .object({
      operation: z.literal("queuePolicy"),
      policy: z
        .object({
          steering: z.enum(["all", "one-at-a-time"]).optional(),
          followUp: z.enum(["all", "one-at-a-time"]).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("runtimeControls"),
      controls: z
        .object({ autoCompaction: z.boolean().optional(), autoRetry: z.boolean().optional() })
        .strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("fork"),
      forkAt: forkTargetSchema.optional(),
      forkAtEntryId: z.string().min(1).optional(),
    })
    .strict(),
  z.object({ operation: z.literal("clone") }).strict(),
  z
    .object({
      operation: z.literal("shell"),
      command: z.string().min(1),
      excludeFromContext: z.boolean().optional(),
      watchId: z.string().min(1),
    })
    .strict(),
])
export type RemoteSessionOperation = z.infer<typeof sessionOperationSchema>
export interface RemoteSessionTarget {
  stamp: ExternalAgentConfigStamp
  chatSessionId: string
  externalSessionId: string
}
export interface RemoteSessionRequest extends RemoteSessionTarget {
  requestId: string
  action: RemoteSessionOperation
  callerDeviceId?: string
}
export const REMOTE_SESSION_READS = new Set<RemoteSessionOperation["operation"]>([
  "runStatus",
  "gooseChildren",
  "gooseInspect",
  "nativeSubagents",
  "capabilities",
  "snapshot",
  "commands",
  "runtimeState",
  "entries",
  "tree",
  "watch",
  "unwatch",
])

async function assertSessionOwnerAsync(
  agentId: string,
  sessionId: string,
  chatSessionId: string,
  callerDeviceId?: string,
  manager?: ExternalRunManager
): Promise<SessionOwner> {
  const key = `${agentId}:${sessionId}`
  let owner = sessionOwners.get(key)
  if (!owner) {
    const persisted = await deps
      .loadSessionOwner(agentId, sessionId, chatSessionId)
      .catch(() => null)
    if (
      persisted &&
      persisted.chatSessionId === chatSessionId &&
      persisted.deviceId === callerDeviceId
    ) {
      owner = {
        chatSessionId: persisted.chatSessionId,
        deviceId: persisted.deviceId,
        revision: persisted.revision,
        pending: [],
      }
      if (manager) bindSessionOwner(manager, agentId, sessionId, owner)
      else sessionOwners.set(key, owner)
    }
  }
  if (!owner || owner.chatSessionId !== chatSessionId || owner.deviceId !== callerDeviceId)
    throw new Error("External session does not belong to this caller and conversation")
  return owner
}

async function closeSessionWatch(id: string) {
  const watch = sessionWatches.get(id)
  if (!watch) return
  sessionWatches.delete(id)
  clearTimeout(watch.timer)
  watch.unsubscribe()
  await watch.stopShell?.().catch(() => undefined)
  for (const [decisionId, decision] of decisions)
    if (decision.runId === id) await expireDecision(decisionId)
  watch.run.settled = true
  await deps.release(id)
}

export async function executeRemoteSessionOperation(
  request: RemoteSessionRequest,
  readOnly: boolean
): Promise<{ value: unknown }> {
  const action = sessionOperationSchema.parse(request.action)
  if (readOnly && !REMOTE_SESSION_READS.has(action.operation))
    throw new Error("Session mutation requires interactive authorization")
  // Authoritative run-status / pending-decisions query: works
  // even before `session_start`, after settle, or after a Host restart when no
  // live adapter session exists. Scoped strictly to `callerDeviceId` +
  // `chatSessionId`.
  if (action.operation === "runStatus") {
    const inspection = inspectRemoteExternalRuns({
      chatSessionId: request.chatSessionId,
      ...(action.runId ? { runId: action.runId } : {}),
      callerDeviceId: request.callerDeviceId,
    })
    // Fall back to durable session-persisted outcomes when the in-memory map
    // missed (for example after a Host restart, F2).
    if (action.runId && inspection.run?.state === "unknown" && !startingRuns.has(action.runId)) {
      const persisted = await deps
        .loadPersistedRunOutcome(request.chatSessionId, action.runId)
        .catch(() => null)
      if (
        persisted &&
        persisted.chatSessionId === request.chatSessionId &&
        persisted.deviceId === request.callerDeviceId
      ) {
        inspection.run = {
          runId: persisted.runId,
          chatSessionId: persisted.chatSessionId,
          agentId: persisted.agentId,
          ...(persisted.externalSessionId
            ? { externalSessionId: persisted.externalSessionId }
            : {}),
          state: persisted.state,
          seq: persisted.seq,
          ...(persisted.error ? { error: persisted.error } : {}),
          ...(persisted.finalResponseTruncated ? { finalResponseTruncated: true as const } : {}),
          ...(persisted.finalResponse !== undefined
            ? { finalResponse: persisted.finalResponse }
            : {}),
          ...(persisted.tokenUsage ? { tokenUsage: persisted.tokenUsage } : {}),
          ...(persisted.state !== "unknown" ? { settledAt: persisted.settledAt } : {}),
          ...(persisted.workspaceUnavailable
            ? { workspaceUnavailable: persisted.workspaceUnavailable }
            : {}),
        }
      }
    }
    return { value: inspection }
  }
  const owner = await assertSessionOwnerAsync(
    request.stamp.configId,
    request.externalSessionId,
    request.chatSessionId,
    request.callerDeviceId
  )
  if (owner.revision !== request.stamp.revision)
    throw new Error("External session belongs to a different configuration revision")
  if (
    (action.operation === "commandExecution" && !hasNoLeakingPiiDeep(action.command)) ||
    (action.operation === "inputQueue" && !hasNoLeakingPiiDeep(action.input)) ||
    (action.operation === "steer" && !hasNoLeakingPiiDeep(action.text))
  )
    throw new Error("External input rejected by the PII gate")
  if (action.operation === "unwatch") {
    const watch = sessionWatches.get(action.watchId)
    if (
      watch &&
      (watch.run.deviceId !== request.callerDeviceId ||
        watch.run.externalSessionId !== request.externalSessionId ||
        watch.run.agentId !== request.stamp.configId)
    )
      throw new Error("Session watch does not belong to this caller")
    await closeSessionWatch(action.watchId)
    return { value: null }
  }
  const admission = await deps.admit(request.requestId, request.stamp)
  if (!admission.ok) throw new Error("External agent configuration is not currently admitted")
  let retainLease = false
  try {
    const manager = await deps.getManager()
    const id = request.stamp.configId
    const sid = request.externalSessionId
    if (!manager.getSession?.(id, sid)) throw new Error("External session is no longer available")
    const call = async (name: keyof ExternalRunManager, ...args: unknown[]) => {
      const method = manager[name]
      if (typeof method !== "function")
        throw new Error(`Host does not support session operation ${action.operation}`)
      return (method as (...values: unknown[]) => Promise<unknown>).apply(manager, [
        id,
        sid,
        ...args,
      ])
    }
    let value: unknown
    switch (action.operation) {
      case "gooseChildren":
        value = manager.listGooseChildren ? await call("listGooseChildren") : undefined
        break
      case "gooseInspect":
        value = await call("inspectGooseChild", action.childId)
        break
      case "gooseRecovery":
        value = await call("prepareGooseRecovery", action.childId)
        break
      case "nativeSubagents":
        value = manager.getNativeSubagents ? await call("getNativeSubagents") : undefined
        break
      case "nativeSubagentModel":
        value = await call("changeNativeSubagentModel", action.change)
        break
      case "capabilities":
        value = await call("getSessionOperationCapabilities")
        break
      case "snapshot":
        value = manager.getSession(id, sid)
        break
      case "commands":
        value = await call("refreshSessionCommands")
        break
      case "runtimeState":
        value = await call("getSessionRuntimeState")
        break
      case "entries":
        value = await call("getSessionEntries")
        break
      case "tree":
        value = await call("getSessionTree")
        break
      case "clearQueue":
        value = await call("clearSessionInputQueue")
        break
      case "abortRetry":
        value = await call("abortSessionRetry")
        break
      case "rename":
        value = await call("renameSession", action.name)
        break
      case "archive":
        value = await call("archiveSession")
        break
      case "unarchive":
        value = await call("unarchiveSession")
        break
      case "exportHtml":
        value = await call("exportSessionHtml")
        break
      case "abortShell":
        value = await call("abortSessionShell")
        break
      case "cancel":
        value = await call("cancel")
        break
      case "steer":
        value = await call("steerSession", action.text)
        break
      case "commandExecution":
        value = await call("executeSessionCommand", action.command)
        break
      case "inputQueue":
        value = await call("enqueueSessionInput", action.input, action.mode)
        break
      case "queuePolicy":
        value = await call("setSessionQueuePolicy", action.policy)
        break
      case "runtimeControls":
        value = await call("setSessionRuntimeControls", action.controls)
        break
      case "fork":
      case "clone": {
        value = await call(
          action.operation === "fork" ? "forkSession" : "cloneSession",
          action.operation === "fork"
            ? { forkAt: action.forkAt, forkAtEntryId: action.forkAtEntryId }
            : undefined
        )
        const newId = (value as { id?: string })?.id
        if (newId) bindSessionOwner(manager, id, newId, owner)
        break
      }
      case "watch": {
        const previous = sessionWatches.get(action.watchId)
        if (previous) {
          if (
            previous.run.deviceId !== request.callerDeviceId ||
            previous.run.externalSessionId !== sid ||
            previous.run.agentId !== id
          )
            throw new Error("Session watch does not belong to this caller")
          clearTimeout(previous.timer)
          previous.timer = setTimeout(() => {
            void closeSessionWatch(action.watchId).catch(() => undefined)
          }, SESSION_WATCH_TTL_MS)
          ;(previous.timer as { unref?: () => void }).unref?.()
        } else {
          if (!manager.addEventListener)
            throw new Error("Host does not support session event subscriptions")
          if (action.watchId !== request.requestId || runs.has(action.watchId))
            throw new Error("Invalid session watch identity")
          const run: ActiveRun = {
            runId: action.watchId,
            chatSessionId: request.chatSessionId,
            agentId: id,
            revision: request.stamp.revision,
            deviceId: request.callerDeviceId,
            seq: 0,
            settled: false,
            externalSessionId: sid,
            cogniaBound: false,
            publishing: Promise.resolve(),
          }
          const purpose = action.purpose ?? "transcript"
          const unsubscribe = manager.addEventListener(id, (event) => {
            if (purpose === "shell") return
            if (
              purpose === "presentation" &&
              ![
                "commands_update",
                "session_info_update",
                "extension_ui_update",
                "plan_update",
                "config_options_update",
              ].includes(event.type)
            )
              return
            if (event.sessionId !== sid || run.settled) return
            if (
              event.delivery !== "out_of_band" &&
              !["session_info_update", "input_queue_cleared", "commands_update"].includes(
                event.type
              )
            )
              return
            if (
              event.type === "permission_request" ||
              event.type === "elicitation_request" ||
              (event.type === "async_questions" && Boolean(event.requestId))
            )
              registerDecision(run, event)
            else if (event.type === "permission_response" && event.response?.requestId)
              forget(remoteDecisionId(run.runId, event.response.requestId))
            else if (event.type === "elicitation_complete" && event.elicitationId)
              forget(remoteDecisionId(run.runId, event.elicitationId))
            void emit(run, event).catch(() => undefined)
          })
          const timer = setTimeout(() => {
            void closeSessionWatch(action.watchId).catch(() => undefined)
          }, SESSION_WATCH_TTL_MS)
          ;(timer as { unref?: () => void }).unref?.()
          sessionWatches.set(action.watchId, { run, unsubscribe, timer, purpose })
          retainLease = true
          for (const event of purpose === "transcript" ? (owner.pending?.splice(0) ?? []) : []) {
            if (
              event.type === "permission_request" ||
              event.type === "elicitation_request" ||
              (event.type === "async_questions" && Boolean(event.requestId))
            )
              registerDecision(run, event)
            else if (event.type === "permission_response" && event.response?.requestId)
              forget(remoteDecisionId(run.runId, event.response.requestId))
            else if (event.type === "elicitation_complete" && event.elicitationId)
              forget(remoteDecisionId(run.runId, event.elicitationId))
            await emit(run, event)
          }
        }
        value = { watchId: action.watchId, session: manager.getSession(id, sid) }
        break
      }
      case "shell": {
        const watch = sessionWatches.get(action.watchId)
        if (
          !watch ||
          watch.run.deviceId !== request.callerDeviceId ||
          watch.run.externalSessionId !== sid ||
          watch.run.agentId !== id ||
          watch.purpose !== "shell"
        )
          throw new Error("A live session watch is required for native shell approval")
        const execution = call("executeSessionShell", action.command, {
          excludeFromContext: action.excludeFromContext,
          onPermissionRequest: (
            permission: import("@cognia/plugin-contract/types/agent/external-agent").AcpPermissionRequest
          ) =>
            new Promise<AcpPermissionResponse>((resolve) => {
              const event: ExternalAgentEvent = {
                type: "permission_request",
                request: permission,
                sessionId: sid,
                timestamp: new Date(deps.now()),
                delivery: "out_of_band",
              }
              registerDecision(watch.run, event)
              const decision = decisions.get(
                remoteDecisionId(watch.run.runId, permission.requestId ?? permission.id)
              )
              if (!decision) {
                resolve({ requestId: permission.requestId ?? permission.id, granted: false })
                return
              }
              decision.reply = resolve
              void emit(watch.run, event).catch(() => {
                void expireDecision(
                  remoteDecisionId(watch.run.runId, permission.requestId ?? permission.id)
                )
              })
            }),
        })
        retainLease = true
        watch.stopShell = async () => {
          await call("abortSessionShell")
        }
        void execution
          .then(
            (result) =>
              emit(
                watch.run,
                {
                  type: "progress",
                  timestamp: new Date(deps.now()),
                  sessionId: sid,
                  message: "",
                  progress: 100,
                },
                undefined,
                undefined,
                { requestId: request.requestId, value: result }
              ),
            (error) =>
              emit(
                watch.run,
                {
                  type: "progress",
                  timestamp: new Date(deps.now()),
                  sessionId: sid,
                  message: "",
                  progress: 100,
                },
                undefined,
                undefined,
                {
                  requestId: request.requestId,
                  error: error instanceof Error ? error.message : String(error),
                }
              )
          )
          .catch(() => undefined)
          .finally(async () => {
            watch.stopShell = undefined
            await deps.release(request.requestId)
          })
          .catch(() => undefined)
        value = { started: true }

        break
      }
    }
    return { value: value ?? null }
  } finally {
    if (!retainLease) await deps.release(request.requestId)
  }
}
