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
import { sha256Hex } from "@cognia/agent-contracts/session-operations"
import {
  TURN_DELIVERY_UNCERTAIN_ERROR_CODE,
  createTurnAccumulator,
  isDeliveryUncertain,
  type TurnAccumulator,
} from "@cognia/agent-runtime-kit/turn-accumulator"
import { stableJson } from "@/lib/utils/stable-json"
import type { ExternalAgentManager } from "../../manager"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { publishHostEventStrict } from "@/lib/companion/host-event-publisher"
import { isHeadlessHost } from "@/lib/platform/detect"
import type {
  AcpConfigOption,
  AcpContentBlock,
  AcpElicitationResponse,
  AcpMcpServerConfig,
  AcpPermissionOption,
  AcpPermissionRequest,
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
import type { ApprovalDecision, PermissionRequestEvent } from "@cognia/agent-config-types"
import {
  ASK_USER_TOOL_NAME,
  askUserAnswerFromInput,
  askUserInputQuestion,
  type AskUserAnswer,
  type AskUserRequest,
} from "@/lib/ai/agent/execution/ask-user-tool"
import type { CapturePermissionDecision } from "@/lib/ai/agent/execution/capture-types"
import type { ResourceChange } from "@/lib/task-workspace/types"
import type { SessionWorkspaceBaseSpec } from "@cognia/plugin-contract/types/execution-context"
import { externalAgentWorkspaceCaptureSupport } from "@/lib/task-workspace/capture-support"

import { mountHostConfigAgent, resetHostConfigMountsForTests } from "../../config/host-config-mount"
import type { RunEnvironmentRefusedError } from "@/lib/sandbox/run-environment"
import { holdPersonSpawn } from "@/lib/sandbox/spawn-placement-registry"
import { loggers } from "@cognia/logging"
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
import type { ConversationTools } from "./conversation-tools"
import type { RunRecord } from "./run-record"
import type {
  openAgentTurnKeeper,
  openRunTranscript,
  promptWithHistory,
  RunTranscript,
  RunTranscriptFailure,
} from "./run-transcript"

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
 * Waits between attempts while the bus refuses a run's frames. One ladder per
 * outage, not per frame: once it is spent, the frame is given up and becomes a
 * gap the client can see, and every frame behind it gets a single attempt until
 * one arrives. Otherwise each lost delta would add the whole ladder to the wait
 * of the decision or the terminal frame queued behind it.
 */
export const FRAME_PUBLISH_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 4_000]

/**
 * How many frames may wait behind a stalled bus before the queue folds text
 * deltas into the last waiting one, as it does whenever an attempt has failed.
 */
const COALESCE_BACKLOG_FRAMES = 64

/**
 * Most frames one run queues. Past it the oldest waiting frame that is not a
 * question, an answer to a request or the end of the run is dropped; its `seq`
 * stays unused, which is how the client learns that something is missing.
 */
export const MAX_QUEUED_FRAMES = 512

/**
 * Longest answer the terminal frame repeats. A longer one stays on the Host,
 * whose `runStatus` returns it in full.
 */
export const TERMINAL_RESPONSE_CHARS = 65_536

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
  /**
   * Lets this Host keep the turn in its own copy of the conversation. The
   * `prompt` of such a turn is only what the person sends now: this Host tells
   * the agent what it has not seen, once it knows which session answers.
   */
  record?: RunRecord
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
   * Beside `error`, the failure's stable code when it has one. A client must
   * not send a `turn_incomplete` or `turn_delivery_uncertain` turn again.
   */
  errorCode?: string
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
  /**
   * On the terminal frame: the assistant's answer as the Host settled it, also
   * for an agent that reports it only as its result. Absent when there was none.
   */
  finalResponse?: string
  /** The answer is longer than a frame repeats; `runStatus` has it. */
  finalResponseOmitted?: true
  /**
   * Set on the one frame that says this turn runs without Cognia's own tools
   * because the Host could not offer them. Its `event` is only a carrier.
   */
  toolsUnavailable?: true
  /** Bounded ledger identities only. File metadata and bodies remain on the owning Host. */
  workspace?: RemoteRunWorkspace
  workspaceUnavailable?:
    "no-workspace" | "capture-failed" | "remote-filesystem" | "unsupported-runtime"
  /** On a `failed` terminal frame: the run was refused its place, so no agent started. */
  refusedPlace?: RefusedRunPlace
}

/** The code is worded by the client that shows it; `error` is in this Host's language. */
export type RefusedRunPlace = Pick<RunEnvironmentRefusedError, "code" | "detail">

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

/**
 * What a stop request achieved.
 *
 * - `requested`: the run was live and was told to stop. How it ended is on its
 *   terminal frame, not in this answer.
 * - `finished`: the run had already ended; its terminal frame stands.
 * - `unconfirmed`: this Host cannot speak for the run. It does not know it, a
 *   restart lost it, or it belongs to another device.
 */
export type RemoteRunCancelOutcome = "requested" | "finished" | "unconfirmed"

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
  errorCode?: string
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
  errorCode?: string
  finalResponse?: string
  finalResponseTruncated?: true
  tokenUsage?: ExternalAgentTokenUsage
  settledAt: number
  workspaceUnavailable?: RemoteRunFrame["workspaceUnavailable"]
  /** What the run was asked to do ({@link requestDigest}), so a resend is told from a reuse. */
  requestDigest?: string
}

const MAX_PERSISTED_OUTCOMES_PER_SESSION = 20
// Keep the old per-session budget, sharing it across responses so a long
// answer can be recovered in full when the other recent turns are small.
const SESSION_RESPONSE_CHARS = 65_536 * MAX_PERSISTED_OUTCOMES_PER_SESSION

interface RecentRun {
  outcome: RecordedRunOutcome
  /** What the start request was answered with, for an identical resend. */
  receipt: RemoteRunStart
  /** Published again for an identical resend, whose sender may have lost it. */
  terminalFrame?: RemoteRunFrame
}

const recentRunOutcomes = new Map<string, RecentRun>()

function recordSettledOutcome(entry: RecentRun): void {
  const { runId, settledAt } = entry.outcome
  const cutoff = settledAt - RECENT_OUTCOME_TTL_MS
  for (const [id, existing] of recentRunOutcomes) {
    if (existing.outcome.settledAt < cutoff) recentRunOutcomes.delete(id)
  }
  recentRunOutcomes.delete(runId)
  recentRunOutcomes.set(runId, entry)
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
  /**
   * When a turn last ran on this session. A background wake continues the
   * session with the newest one, so only a turn sets it: owning a session, or
   * forking one, is not using it.
   */
  usedAt?: number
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
  delivery: RunDelivery
  /** Liveness for the client until the terminal frame is on its way. */
  heartbeat?: ReturnType<typeof setInterval>
  /** {@link RecordedRunOutcome.requestDigest}; absent on a session watch. */
  requestDigest?: string
  /** The usage the manager settled the turn with, for the terminal frame. */
  tokenUsage?: ExternalAgentTokenUsage
  /** Set by whichever path ends the run first; the fence for the rest. */
  settled: boolean
  externalSessionId?: string
  /** The turn was asked to run on a Cognia model (a gateway task). */
  cogniaBound: boolean
  cancel?: () => void
  /** The executor has returned, so a stop request can no longer reach it. */
  executorReturned?: boolean
  workspace?: RemoteRunWorkspaceLease
  workspaceUnavailable?: RemoteRunFrame["workspaceUnavailable"]
  /** What the turn's events said: its answer and usage when no result settles them. */
  reply: TurnAccumulator
  /** The manager's own final answer, which wins over the streamed text. */
  settledResponse?: string
  refusedPlace?: RefusedRunPlace
  finalOutcome?: "completed" | "failed" | "cancelled"
  executorStop?: Promise<void>
  confirmExecutorStop?: () => void
  /** This Host's own copy of the turn; absent when the caller asked for none. */
  transcript?: RunTranscript
  /** The run that carries this turn's personal sources, once it has begun. */
  executionRunId?: string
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
  requestDigest: string
  /** Shared by an identical resend that arrives before the run is accepted. */
  receipt: Promise<RemoteRunStart>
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
    /**
     * The Host execution run issued for this turn. Its authority, history
     * readers and tool journal are keyed by it; `run.runId` is only the
     * client's correlation id and names no run on this Host.
     */
    executionRunId: string
    agentId: string
    config: ExternalAgentConfig
    workingDirectory?: string
    signal: AbortSignal
    askPermission: (
      request: PermissionRequestEvent,
      signal: AbortSignal
    ) => Promise<CapturePermissionDecision>
    /** Puts a tool's question to the device the turn came from. */
    askUser: (question: AskUserRequest, signal?: AbortSignal) => Promise<AskUserAnswer>
  }) => Promise<{
    mcpServers: AcpMcpServerConfig[]
    sandboxToolHostLeaseId?: string
    /** The agent's session was not started with these tools. */
    changed?: boolean
    release: () => Promise<void>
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
  openTranscript: typeof openRunTranscript
  promptWithHistory: typeof promptWithHistory
  openAgentTurnKeeper: (
    input: Parameters<typeof openAgentTurnKeeper>[0]
  ) => Promise<ReturnType<typeof openAgentTurnKeeper>>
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
      completePrompt?: (prompt: string, session: { continued: boolean }) => Promise<string>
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
  respondToElicitation(
    agentId: string,
    response: AcpElicitationResponse,
    sessionId?: string
  ): Promise<void>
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

export async function defaultStartHostToolHost(input: {
  run: ActiveRun
  executionRunId: string
  agentId: string
  config: ExternalAgentConfig
  workingDirectory?: string
  signal: AbortSignal
  askPermission: (
    request: PermissionRequestEvent,
    signal: AbortSignal
  ) => Promise<CapturePermissionDecision>
  askUser: (question: AskUserRequest, signal?: AbortSignal) => Promise<AskUserAnswer>
}): Promise<ConversationTools | null> {
  const { isTauri } = await import("@/lib/tauri")
  if (!isHeadlessHost() && !isTauri()) return null
  const [
    { buildDeclaredCapabilityProfile },
    { deduplicateExternalBridgeBuiltins },
    { startConversationTools },
    { getSession },
    { getSettings },
    { resolveSendOptions },
    { bindToolCallRun },
  ] = await Promise.all([
    import("../../capability/capability-profile"),
    import("../../capability/bridge-dedup"),
    import("./conversation-tools"),
    import("@/lib/db/sessions"),
    import("@/lib/db/settings"),
    import("@/lib/claude/build-options"),
    import("@/lib/execution/acting-authority"),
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
      executionRunId: input.executionRunId,
      externalEngine: true,
    },
    ...(input.workingDirectory ? { cwdOverride: input.workingDirectory } : {}),
  })
  // A call of these tools belongs to this turn's run: the guards that ask what
  // the run may do and which private content it holds refuse a call of no run.
  const turnId = input.executionRunId
  bindToolCallRun(
    input.run.chatSessionId,
    turnId,
    input.executionRunId,
    resolved.execution?.identity?.attemptId
  )
  const bridgedSendOptions = {
    ...resolved,
    turnId,
    ...(input.workingDirectory ? { cwd: input.workingDirectory } : {}),
    builtinTools: deduplicateExternalBridgeBuiltins(
      resolved.builtinTools,
      profile,
      appSettings?.externalAgentBridgeFullBuiltins === true
    ),
  }
  return startConversationTools(input.run.chatSessionId, {
    agentId: input.agentId,
    deferSandbox: true,
    sendOptions: bridgedSendOptions,
    signal: input.signal,
    onPermissionRequest: input.askPermission,
    askUser: input.askUser,
  })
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
  openTranscript: async (input) => (await import("./run-transcript")).openRunTranscript(input),
  promptWithHistory: async (prompt, input) =>
    (await import("./run-transcript")).promptWithHistory(prompt, input),
  openAgentTurnKeeper: async (input) =>
    (await import("./run-transcript")).openAgentTurnKeeper(input),
}

const transcriptLogger = loggers.agent.child("remote-run-transcript")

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
          updatedAt: record.usedAt ?? current[key]?.updatedAt ?? 0,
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
  const choice = context?.environment

  // The Host sets up its own environment before the agent starts, as for a
  // turn typed on it.
  if (session && context) {
    const setUp =
      overrides?.setUpEnvironment ??
      (await import("@/lib/project-environment/host-turn-setup")).setUpHostTurnEnvironment
    const setupRoot = workingDirectory ?? projectPath
    const setup = await setUp({
      session,
      ...(setupRoot ? { executionRoot: setupRoot } : {}),
      ...(executionRunId ? { executionRunId } : {}),
      owner: ownerTurn === true,
      ...(signal ? { signal } : {}),
    })
    signal?.throwIfAborted()
    if (!setup.ok) throw Object.assign(new Error(setup.message), { code: setup.code })
  }

  if ((overrides?.isHeadless ?? isHeadlessHost)()) {
    const { ensureHostAgentPlacement } = await import("@/lib/sandbox/host-agent-placement")
    const placement = await ensureHostAgentPlacement(
      {
        agentId,
        ...(projectId ? { projectId } : {}),
        ...(choice ? { environment: choice } : {}),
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

  // Paired desktop Host: apply the project's configured runtime environment
  // (off-path is a cheap no-op when the project has no runtime selection).
  // A run without a project goes on the host, whatever an earlier run of the
  // same `agentId` resolved, and reconnects an agent that is in a sandbox.
  const [
    { getDb },
    { agentNeedsRespawn, placeAgentRun, recordHostRun, RunEnvironmentRefusedError },
  ] = await Promise.all([import("@/lib/db/schema"), import("@/lib/sandbox/run-environment")])
  const executionRoot = workingDirectory ?? projectPath
  if (!projectId) {
    recordHostRun(agentId, executionRoot)
    const agent = manager.getAgent(agentId) as { connectionStatus?: string } | undefined
    if (
      agent?.connectionStatus === "connected" &&
      (overrides?.agentNeedsRespawn ?? agentNeedsRespawn)(agentId, { kind: "off" }, executionRoot)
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
    ...(choice ? { environment: choice } : {}),
    project: project ?? null,
    executionRoot: executionRoot ?? null,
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
    (overrides?.agentNeedsRespawn ?? agentNeedsRespawn)(agentId, outcome, executionRoot)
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
  for (const keeper of agentTurnKeepers.values()) keeper.stop()
  agentTurnKeepers.clear()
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
 * Queue one frame for the bus, in `seq` order.
 *
 * Frames go out one at a time: the bus is reached over a transport that does
 * not promise to deliver two concurrent sends in the order they were made, and
 * the client drops a frame whose `seq` it has already passed.
 *
 * The bus only replays what reached it, so a refused publish is retried
 * ({@link FRAME_PUBLISH_RETRY_DELAYS_MS}). While it is refusing, text deltas
 * join the last waiting frame instead of queueing behind it.
 *
 * Returns the promise for THIS frame; it rejects when the frame was given up,
 * and may be ignored by a caller that has nothing to do about that.
 */
function emit(
  run: ActiveRun,
  event: ExternalAgentEvent,
  extra: Pick<RemoteRunFrame, "operationResult" | "attachmentsWithheld" | "toolsUnavailable"> = {}
): Promise<void> {
  const { queue, failures } = run.delivery
  const last = queue.at(-1)
  if (
    last &&
    !last.attempted &&
    (failures > 0 || queue.length > COALESCE_BACKLOG_FRAMES) &&
    Object.keys(extra).length === 0 &&
    isPlainFrame(last.frame)
  ) {
    const merged = mergeDeltas(last.frame.event, event)
    if (merged) {
      last.frame = { ...last.frame, event: merged }
      return last.delivered
    }
  }
  run.seq += 1
  return enqueueFrame(run, {
    runId: run.runId,
    chatSessionId: run.chatSessionId,
    seq: run.seq,
    event,
    ...extra,
  })
}

/** The event of a frame whose meaning is in its other fields. */
function carrierEvent(): Extract<ExternalAgentEvent, { type: "progress" }> {
  return { type: "progress", timestamp: new Date(deps.now()), message: "", progress: 0 }
}

interface QueuedFrame {
  frame: RemoteRunFrame
  /** Sent at least once. It may have arrived, so its content is fixed. */
  attempted: boolean
  delivered: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

interface RunDelivery {
  queue: QueuedFrame[]
  pumping: boolean
  /** Refused attempts since the bus last took something, whichever frame they were for. */
  failures: number
  /** Questions whose frame was given up, asked again once the bus answers. */
  lostDecisions: Set<string>
}

function newRunDelivery(): RunDelivery {
  return { queue: [], pumping: false, failures: 0, lostDecisions: new Set() }
}

/** A frame that is only its event, so another event of the same text may join it. */
function isPlainFrame(frame: RemoteRunFrame): boolean {
  return !(
    frame.terminal ||
    frame.operationResult ||
    frame.attachmentsWithheld ||
    frame.toolsUnavailable
  )
}

/** A text block that says nothing beside its text, such as annotations. */
function isBareText(block: AcpContentBlock): block is Extract<AcpContentBlock, { type: "text" }> {
  return (
    block.type === "text" && Object.keys(block).every((key) => key === "type" || key === "text")
  )
}

/** Two successive pieces of one text as a single event, or `null` when they are not that. */
function mergeDeltas(
  held: ExternalAgentEvent,
  next: ExternalAgentEvent
): ExternalAgentEvent | null {
  if (held.sessionId !== next.sessionId || held.delivery !== next.delivery) return null
  const timestamp = next.timestamp
  if (held.type === "message_delta" && next.type === "message_delta") {
    return held.delta.type === next.delta.type &&
      held.messageId === next.messageId &&
      held.role === next.role &&
      !held.content &&
      !next.content
      ? { ...held, timestamp, delta: { ...held.delta, text: held.delta.text + next.delta.text } }
      : null
  }
  if (held.type === "thinking" && next.type === "thinking") {
    return held.messageId === next.messageId && !held.content && !next.content
      ? { ...held, timestamp, thinking: held.thinking + next.thinking }
      : null
  }
  if (held.type === "commentary_delta" && next.type === "commentary_delta") {
    return held.messageId === next.messageId && held.source === next.source && !held.done
      ? { ...held, ...next, text: held.text + next.text }
      : null
  }
  if (held.type === "content_block_delta" && next.type === "content_block_delta") {
    return held.messageId === next.messageId &&
      held.role === next.role &&
      held.channel === next.channel &&
      isBareText(held.block) &&
      isBareText(next.block)
      ? { ...held, timestamp, block: { type: "text", text: held.block.text + next.block.text } }
      : null
  }
  if (held.type === "tool_use_delta" && next.type === "tool_use_delta") {
    return held.toolUseId === next.toolUseId
      ? { ...held, timestamp, delta: held.delta + next.delta }
      : null
  }
  return null
}

/** The question a frame asks, for a frame that asks one. */
function decisionIdOf(runId: string, event: ExternalAgentEvent): string | undefined {
  if (!asksForDecision(event)) return undefined
  const requestId = decisionRequestId(event)
  return requestId ? remoteDecisionId(runId, requestId) : undefined
}

function enqueueFrame(run: ActiveRun, frame: RemoteRunFrame): Promise<void> {
  const { queue } = run.delivery
  if (queue.length >= MAX_QUEUED_FRAMES) {
    const oldest = queue.findIndex(
      (entry) =>
        !entry.attempted && isPlainFrame(entry.frame) && !decisionIdOf(run.runId, entry.frame.event)
    )
    if (oldest >= 0) {
      const [dropped] = queue.splice(oldest, 1)
      dropped.reject(new Error("The frame was dropped because the event bus is not taking frames"))
    }
  }
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const delivered = new Promise<void>((yes, no) => {
    resolve = yes
    reject = no
  })
  // An unhandled rejection ends a headless Host.
  void delivered.catch(() => undefined)
  queue.push({ frame, attempted: false, delivered, resolve, reject })
  if (!run.delivery.pumping) void pumpFrames(run)
  return delivered
}

async function pumpFrames(run: ActiveRun): Promise<void> {
  const { delivery } = run
  delivery.pumping = true
  try {
    for (let head = delivery.queue[0]; head; head = delivery.queue[0]) {
      head.attempted = true
      let refused: unknown
      let arrived = false
      try {
        await deps.publish(EXTERNAL_RUN_EVENT_TOPIC, head.frame)
        arrived = true
      } catch (error) {
        refused = error
      }
      if (!arrived) {
        const delay = FRAME_PUBLISH_RETRY_DELAYS_MS[delivery.failures]
        delivery.failures += 1
        if (delay !== undefined) {
          await deps.sleep(delay)
          continue
        }
      }
      delivery.queue.shift()
      run.sentSeq = Math.max(run.sentSeq ?? 0, head.frame.seq)
      if (arrived) {
        delivery.failures = 0
        head.resolve()
        askLostDecisionsAgain(run)
      } else {
        const lost = decisionIdOf(run.runId, head.frame.event)
        if (lost) delivery.lostDecisions.add(lost)
        head.reject(refused)
      }
    }
  } finally {
    delivery.pumping = false
  }
}

/**
 * Ask the questions whose frames never reached the bus again, under a new
 * `seq`: the agent is waiting on them, and by now the client may have passed
 * the old one. One that was answered or expired meanwhile is not asked.
 */
function askLostDecisionsAgain(run: ActiveRun): void {
  const lost = [...run.delivery.lostDecisions]
  run.delivery.lostDecisions.clear()
  for (const id of lost) {
    const decision = decisions.get(id)
    if (decision) void emit(run, decision.event)
  }
}

/**
 * Tell the client, every {@link REMOTE_RUN_HEARTBEAT_MS}, that this run is
 * still active and how far its frames have gone. Outside the frame queue on
 * purpose: a heartbeat is about the publish path being alive, and one stuck
 * behind a retrying frame would say nothing new. One in flight at a time.
 *
 * It goes on while the workspace of a finished turn is being captured, which
 * can take longer than the silence a client reads as a lost Host.
 */
function startHeartbeat(run: ActiveRun): void {
  let inFlight = false
  const timer = setInterval(() => {
    if (inFlight) return
    inFlight = true
    const frame: RemoteRunFrame = {
      runId: run.runId,
      chatSessionId: run.chatSessionId,
      seq: 0,
      heartbeat: { seq: run.sentSeq ?? 0 },
      event: carrierEvent(),
    }
    void deps
      .publish(EXTERNAL_RUN_EVENT_TOPIC, frame)
      .then(
        () => {
          // An agent blocked on a lost question sends nothing else, so this is
          // where the Host learns that the bus takes frames again.
          if (run.delivery.pumping) return
          run.delivery.failures = 0
          askLostDecisionsAgain(run)
        },
        () => undefined
      )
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
    // Not awaited: the queue keeps it ahead of the terminal frame, and the end
    // of the turn does not wait for a bus that is down.
    void emit(run, {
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
 * the run is already out of `runs`, so a throw would leave the revision leased
 * by a run nobody can reach, and `collectExternalAgentConfigRevisions` never
 * collects a leased revision. The terminal frame is queued after it, so a bus
 * that takes nothing holds up neither the lease nor the end of the run.
 */
async function settle(
  run: ActiveRun,
  terminal: Exclude<RemoteRunFrame["terminal"], undefined>,
  error?: string,
  errorCode?: string,
  cause?: unknown
): Promise<"completed" | "failed" | "cancelled"> {
  if (run.settled) return run.finalOutcome ?? terminal
  run.settled = true
  releaseDecisionsForRun(run.runId)
  // Keep `run` in `runs` while `workspace.settle(...)` runs so `runStatus`
  // queries never observe a transient `"unknown"` window that unlocks blind Retry.
  // `run.settled = true` already fences duplicate settles and late frames.
  let finalTerminal: "completed" | "failed" | "cancelled" = terminal
  let frame: RemoteRunFrame | undefined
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
    run.seq += 1
    const tokenUsage = run.tokenUsage ?? run.reply.usage()
    // Ahead of the terminal frame: a client that sees the turn end reads the
    // conversation from here next.
    await keepReply(run, finalTerminal, finalError, tokenUsage, cause)
    const outcome: RecordedRunOutcome = {
      runId: run.runId,
      chatSessionId: run.chatSessionId,
      agentId: run.agentId,
      ...(run.deviceId ? { deviceId: run.deviceId } : {}),
      ...(run.externalSessionId ? { externalSessionId: run.externalSessionId } : {}),
      state: finalTerminal,
      seq: run.seq,
      ...(finalError ? { error: finalError } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...boundedResponse(run),
      ...(tokenUsage ? { tokenUsage } : {}),
      settledAt: deps.now(),
      ...(run.workspaceUnavailable ? { workspaceUnavailable: run.workspaceUnavailable } : {}),
      ...(run.requestDigest ? { requestDigest: run.requestDigest } : {}),
    }
    frame = {
      ...terminalFrameOf(outcome, finalTerminal),
      ...(run.workspace && !run.workspaceUnavailable
        ? {
            workspace: {
              ...(run.workspace.bundleTurnId ? { bundleTurnId: run.workspace.bundleTurnId } : {}),
              runs: run.workspace.runs,
            },
          }
        : {}),
      ...(finalTerminal === "failed" && run.refusedPlace ? { refusedPlace: run.refusedPlace } : {}),
    }
    recordSettledOutcome({
      outcome,
      receipt: { started: true, runId: run.runId, agentId: run.agentId },
      terminalFrame: frame,
    })
    if (runs.get(run.runId) === run) {
      runs.delete(run.runId)
    }
    await deps.persistRunOutcome(outcome).catch(() => undefined)
  } finally {
    if (run.heartbeat) clearInterval(run.heartbeat)
    if (runs.get(run.runId) === run) {
      runs.delete(run.runId)
    }
    await deps.release(run.runId)
    emitHostExternalTurnEnded(run.chatSessionId)
  }
  const terminalFrame = frame
  // After the first attempt has finished, so a copy never overtakes the frames
  // queued ahead of the original.
  void enqueueFrame(run, terminalFrame)
    .catch(() => undefined)
    .finally(() => retransmitTerminal(terminalFrame))
  return finalTerminal
}

/** One listener per conversation this Host keeps, on the agent session it is on now. */
const agentTurnKeepers = new Map<string, { agentId: string; sessionId: string; stop(): void }>()

/**
 * Keep the turns the agent starts by itself after this one, too. A page that
 * reads the conversation from this Host would not find them otherwise.
 */
function keepAgentTurns(manager: ExternalRunManager, run: ActiveRun): void {
  const { agentId, chatSessionId, externalSessionId: sessionId } = run
  if (!run.transcript || !sessionId) return
  const kept = agentTurnKeepers.get(chatSessionId)
  if (kept?.agentId === agentId && kept.sessionId === sessionId) return
  kept?.stop()
  const keeper = deps.openAgentTurnKeeper({ chatSessionId, agentId, now: deps.now })
  let written: Promise<void> = Promise.resolve()
  const stop = manager.addEventListener?.(agentId, (event) => {
    if (event.sessionId !== sessionId || event.delivery !== "out_of_band") return
    written = written
      .then(async () => (await keeper)(event))
      .catch((error) => {
        transcriptLogger.warn("a turn of the agent's own is not kept on this Host", {
          chatSessionId,
          error,
        })
      })
  })
  if (stop) agentTurnKeepers.set(chatSessionId, { agentId, sessionId, stop })
}

/** Keep a message the running turn took in, where this Host keeps that turn. */
async function keepFollowUp(
  chatSessionId: string,
  externalSessionId: string,
  message: unknown
): Promise<void> {
  const run = [...runs.values()].find(
    (candidate) =>
      candidate.chatSessionId === chatSessionId && candidate.externalSessionId === externalSessionId
  )
  if (!run?.transcript || message === undefined) return
  try {
    const { runRecordMessageSchema } = await import("./run-transcript")
    await run.transcript.follow(runRecordMessageSchema.parse(message))
  } catch (error) {
    // The agent has the message already, so the caller must not send it again.
    transcriptLogger.warn("a follow-up is not kept on this Host", { runId: run.runId, error })
  }
}

/** Write the reply, or why there is none, into this Host's copy of the conversation. */
async function keepReply(
  run: ActiveRun,
  terminal: "completed" | "failed" | "cancelled",
  error: string | undefined,
  tokenUsage: ExternalAgentTokenUsage | undefined,
  cause: unknown
): Promise<void> {
  if (!run.transcript) return
  const finalResponse = run.settledResponse ?? run.reply.text
  try {
    await run.transcript.settle({
      outcome: terminal === "failed" ? await failureOf(run, error, cause) : terminal,
      ...(finalResponse ? { finalResponse } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
      ...(run.externalSessionId ? { externalSessionId: run.externalSessionId } : {}),
      ...(run.executionRunId ? { executionRunId: run.executionRunId } : {}),
    })
  } catch (failure) {
    transcriptLogger.warn("the reply is not kept on this Host", {
      runId: run.runId,
      error: failure,
    })
  }
}

async function failureOf(
  run: ActiveRun,
  error: string | undefined,
  cause: unknown
): Promise<RunTranscriptFailure> {
  const [{ agentFailure }, { classifyExternalTurnFailure }] = await Promise.all([
    import("./run-transcript"),
    import("../../turn-failure"),
  ])
  const told = agentFailure(error ?? "The agent could not run this turn.")
  const code = run.refusedPlace ? "runPlaceRefused" : classifyExternalTurnFailure(cause)
  return code ? { ...told, code } : told
}

/** What the run answered so far, within what one session keeps for its runs. */
function boundedResponse(
  run: ActiveRun
): Pick<RecordedRunOutcome, "finalResponse" | "finalResponseTruncated"> {
  const text = run.settledResponse ?? run.reply.text
  if (!text) return {}
  return text.length > SESSION_RESPONSE_CHARS
    ? { finalResponse: text.slice(0, SESSION_RESPONSE_CHARS), finalResponseTruncated: true }
    : { finalResponse: text }
}

/**
 * The frame that ends a run, from the record its outcome is kept in.
 *
 * Its `session_end` is synthesized rather than whatever the adapter last said.
 * The adapter emits one only on the paths it knows about, and a thrown execute,
 * an abort and a dropped connection all end the turn without it.
 */
function terminalFrameOf(
  outcome: RecordedRunOutcome,
  terminal: NonNullable<RemoteRunFrame["terminal"]>
): RemoteRunFrame {
  const answer = outcome.finalResponse
  const repeats = answer !== undefined && answer.length <= TERMINAL_RESPONSE_CHARS
  return {
    runId: outcome.runId,
    chatSessionId: outcome.chatSessionId,
    seq: Math.max(outcome.seq, 1),
    event: {
      type: "session_end",
      sessionId: outcome.externalSessionId,
      timestamp: new Date(outcome.settledAt),
      reason: TERMINAL_REASON[terminal],
      ...(outcome.error ? { error: outcome.error } : {}),
    },
    terminal,
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
    ...(outcome.tokenUsage ? { tokenUsage: outcome.tokenUsage } : {}),
    ...(outcome.workspaceUnavailable ? { workspaceUnavailable: outcome.workspaceUnavailable } : {}),
    ...(repeats ? { finalResponse: answer } : {}),
    ...(answer !== undefined && !repeats ? { finalResponseOmitted: true as const } : {}),
  }
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

/** The chat-side id for one question. Unique per run so two runs cannot collide. */
export function remoteDecisionId(runId: string, responseRequestId: string): string {
  return `${runId}:${responseRequestId}`
}

/** Whether the event asks something the client has to answer. */
function asksForDecision(event: ExternalAgentEvent): boolean {
  return (
    event.type === "permission_request" ||
    event.type === "elicitation_request" ||
    (event.type === "async_questions" && Boolean(event.requestId))
  )
}

/** The id the adapter waits on for a question {@link asksForDecision} names. */
function decisionRequestId(event: ExternalAgentEvent): string {
  if (event.type === "async_questions") return event.requestId ?? ""
  const request = (event as { request?: { requestId?: string; id?: string } }).request
  return (event.type === "permission_request" && request?.requestId) || request?.id || ""
}

/** Hold a question the event asks, or drop the one it says was answered. */
function trackDecision(run: ActiveRun, event: ExternalAgentEvent): void {
  if (asksForDecision(event)) registerDecision(run, event)
  else if (event.type === "permission_response" && event.response?.requestId)
    forget(remoteDecisionId(run.runId, event.response.requestId))
  else if (event.type === "elicitation_complete" && event.elicitationId)
    forget(remoteDecisionId(run.runId, event.elicitationId))
}

function registerDecision(run: ActiveRun, event: ExternalAgentEvent): void {
  const kind: PendingDecision["kind"] =
    event.type === "permission_request"
      ? "permission"
      : event.type === "async_questions"
        ? "question"
        : "elicitation"
  const request = (event as { request?: Record<string, unknown> }).request
  const responseRequestId = decisionRequestId(event)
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

function releaseDecisionsForRun(runId: string): void {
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
      await manager.respondToElicitation(
        decision.agentId,
        { requestId: decision.responseRequestId, action: "cancel" },
        decision.externalSessionId || undefined
      )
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
    await manager.respondToElicitation(
      held.agentId,
      { ...(input.elicitation ?? { action: "cancel" }), requestId: held.responseRequestId },
      held.externalSessionId || undefined
    )
  }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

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
  const withheld = (attachmentsWithheld: RemoteAttachmentsWithheldFrame) =>
    void emit(run, carrierEvent(), { attachmentsWithheld })
  const images = await deps.loadAttachments(request.runId, staged, request.callerDeviceId)
  if (!images) {
    withheld({ reason: "upload", count: staged.length })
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
  if (verdict.withheld) withheld(verdict.withheld)
  return verdict.delivered
}

/**
 * Everything a start request asks for, except the id it is asked under and the
 * messages it brings along, which do not change what runs.
 */
function requestDigest(request: RemoteRunRequest): string {
  const { runId: _runId, record: _record, ...asked } = request
  return sha256Hex(stableJson(asked))
}

/**
 * Admit, mount and start a turn. Resolves as soon as the run is *accepted* —
 * the turn itself streams over the event topic, because a client that had to
 * hold an RPC open for the whole turn would lose it to any reconnect.
 *
 * One `runId` executes at most once. The same request sent again, by a client
 * that lost the answer, gets the receipt of the run it already started, and
 * the terminal frame once more if that run has ended. The id with any other
 * request is refused: both runs would share it, so the first to settle would
 * release the lease the other executes under, and a late frame of the one
 * would end the other. A new attempt needs a new id.
 */
export async function startRemoteExternalRun(request: RemoteRunRequest): Promise<RemoteRunStart> {
  const { runId } = request
  const digest = requestDigest(request)
  const live = runs.get(runId) ?? startingRuns.get(runId)
  if (live) {
    if (live.requestDigest !== digest) {
      throw new Error(`external agent run ${runId} is already active with a different request`)
    }
    return "receipt" in live ? live.receipt : { started: true, runId, agentId: live.agentId }
  }
  const ended = recentRunOutcomes.get(runId)
  if (ended) return answerResend(ended, digest)
  const starting = {
    chatSessionId: request.chatSessionId,
    agentId: request.stamp.configId,
    ...(request.callerDeviceId ? { deviceId: request.callerDeviceId } : {}),
    cancelled: false,
    requestDigest: digest,
  }
  const receipt = acceptRemoteExternalRun(request, starting)
  // Reserved in the same tick as the call above, which awaits before it does
  // anything, so two submissions cannot both pass admission.
  startingRuns.set(runId, Object.assign(starting, { receipt }))
  return receipt
}

/** Answer a request whose run has ended, or refuse one that only reuses its id. */
function answerResend(ended: RecentRun, digest: string): RemoteRunStart {
  if (ended.outcome.requestDigest !== digest) {
    throw new Error(
      `external agent run ${ended.outcome.runId} already ran with a different request`
    )
  }
  if (ended.terminalFrame) {
    void deps.publish(EXTERNAL_RUN_EVENT_TOPIC, ended.terminalFrame).catch(() => undefined)
  }
  return ended.receipt
}

/**
 * A run this process did not start but the chat session remembers. One a
 * restart cut off has no ending to repeat, so its resend gets the receipt
 * alone and the client asks for the run's status.
 */
function recentRunFrom(outcome: RecordedRunOutcome): RecentRun {
  return {
    outcome,
    receipt: { started: true, runId: outcome.runId, agentId: outcome.agentId },
    ...(outcome.state === "unknown"
      ? {}
      : { terminalFrame: terminalFrameOf(outcome, outcome.state) }),
  }
}

async function acceptRemoteExternalRun(
  request: RemoteRunRequest,
  startingEntry: Omit<StartingRunEntry, "receipt">
): Promise<RemoteRunStart> {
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
  const outcomeBase = {
    runId: request.runId,
    chatSessionId: request.chatSessionId,
    agentId: request.stamp.configId,
    ...(request.callerDeviceId ? { deviceId: request.callerDeviceId } : {}),
    seq: 0,
    requestDigest: startingEntry.requestDigest,
  }
  const blocked = (reason: string, current: ExternalAgentConfigRecord): RemoteRunStart => ({
    started: false,
    refusal: { kind: "readiness", status: "blocked", reason, current },
  })
  const cancelledBeforeStart = async (
    current: ExternalAgentConfigRecord
  ): Promise<RemoteRunStart> => {
    const outcome: RecordedRunOutcome = {
      ...outcomeBase,
      state: "cancelled",
      error: "Cancelled before start",
      settledAt: deps.now(),
    }
    const receipt = blocked("Cancelled before start", current)
    recordSettledOutcome({ outcome, receipt })
    await deps.persistRunOutcome(outcome).catch(() => undefined)
    return receipt
  }
  try {
    const remembered = await deps
      .loadPersistedRunOutcome(request.chatSessionId, request.runId)
      .catch(() => null)
    if (remembered) return answerResend(recentRunFrom(remembered), startingEntry.requestDigest)
    const admission = await deps.admit(request.runId, request.stamp)
    if (!admission.ok) return { started: false, refusal: admission.refusal }
    admittedLease = true
    record = admission.run.record
    if (startingEntry.cancelled) return await cancelledBeforeStart(record)

    manager = await deps.getManager()
    if (startingEntry.cancelled) return await cancelledBeforeStart(record)
    try {
      agentId = await mountHostConfigAgent(
        manager,
        record.configId,
        record.revision,
        admission.run.config as unknown as ExternalAgentConfig
      )
    } catch (cause) {
      return blocked(cause instanceof Error ? cause.message : String(cause), record)
    }

    // A live run always wins over its durable marker. If the Host disappears
    // before the terminal write, a restart can identify this device's lost
    // process without claiming its side effects stopped or reissuing it.
    await deps
      .persistRunOutcome({
        ...outcomeBase,
        agentId,
        state: "unknown",
        error: "external_agent_run_interrupted",
        settledAt: deps.now(),
      })
      .catch(() => undefined)

    if (startingEntry.cancelled) return await cancelledBeforeStart(record)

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
      delivery: newRunDelivery(),
      reply: createTurnAccumulator(),
      requestDigest: startingEntry.requestDigest,
    }
    runs.set(run.runId, run)
    leaseOwnedByRun = true
    startHeartbeat(run)
    // Before the answer, so a caller that was told the turn runs can read the
    // question back from this Host.
    if (request.record) {
      const { record: turn } = request
      run.transcript = await deps
        .openTranscript({
          runId: run.runId,
          chatSessionId: run.chatSessionId,
          agentId,
          ...(request.cogniaModel !== undefined ? { cogniaModel: request.cogniaModel } : {}),
          record: turn,
          now: deps.now,
          decisionId: (requestId) => remoteDecisionId(request.runId, requestId),
        })
        .then((transcript) => transcript ?? undefined)
        .catch((error: unknown) => {
          // The person waits for the turn, not for its copy.
          transcriptLogger.warn("the turn is not kept on this Host", { runId: run.runId, error })
          return undefined
        })
    }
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
  const staged = request.attachments ?? []
  void (async () => {
    let personalRun: Awaited<ReturnType<typeof beginRemotePersonalRun>> | undefined
    try {
      personalRun = await deps.beginPersonalRun(request.chatSessionId)
      run.executionRunId = personalRun.executionRunId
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
        // The rightful owner resumes under the configuration as it is now, so
        // that is the revision its later session operations are checked against.
        if (owner.revision !== request.stamp.revision) {
          bindSessionOwner(manager, agentId, request.externalSessionId, {
            ...owner,
            revision: request.stamp.revision,
          })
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
      let hostToolLease: Awaited<ReturnType<NonNullable<typeof deps.startHostToolHost>>> = null
      if (deps.startHostToolHost) {
        const sessionId = run.externalSessionId ?? run.chatSessionId
        /** Put a tool's question to the device the turn came from. */
        const askDevice = (
          request: AcpPermissionRequest,
          signal: AbortSignal | undefined
        ): Promise<AcpPermissionResponse> =>
          new Promise((resolve) => {
            const refuse = (reason: string) =>
              resolve({ requestId: request.id, granted: false, reason })
            if (signal?.aborted || run.settled) return refuse("Turn cancelled")
            const event: ExternalAgentEvent = {
              type: "permission_request",
              sessionId,
              timestamp: new Date(deps.now()),
              request,
            }
            registerDecision(run, event)
            const decisionId = remoteDecisionId(run.runId, request.id)
            const held = decisions.get(decisionId)
            if (!held) return refuse("Approval registration unavailable")
            const onAbort = () => {
              if (forget(decisionId)) refuse("Tool call aborted")
            }
            signal?.addEventListener("abort", onAbort, { once: true })
            held.reply = (response) => {
              signal?.removeEventListener("abort", onAbort)
              resolve(response)
            }
            void emit(run, event)
          })
        const askPermission = async (
          { requestId, toolUseID, toolName, input }: PermissionRequestEvent,
          signal: AbortSignal
        ): Promise<CapturePermissionDecision> => {
          const toolCallId = toolUseID ?? requestId
          const answer = await askDevice(
            {
              id: requestId,
              requestId,
              sessionId,
              toolCallId,
              title: toolName,
              toolInfo: { id: toolCallId, name: toolName },
              rawInput: (input ?? {}) as Record<string, unknown>,
              options: [
                { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                { optionId: "reject_once", name: "Deny", kind: "reject_once" },
              ],
            },
            signal
          )
          return answer.granted
            ? { decision: "allow" }
            : { decision: "deny", message: answer.reason ?? "Permission denied" }
        }
        const askUser = async (
          question: AskUserRequest,
          signal?: AbortSignal
        ): Promise<AskUserAnswer> => {
          const id = `ask-user:${crypto.randomUUID()}`
          const answer = await askDevice(
            {
              id,
              requestId: id,
              sessionId,
              title: question.header ?? question.question,
              kind: "other",
              toolInfo: { id, name: ASK_USER_TOOL_NAME, category: "other" },
              options: [],
              metadata: {
                codexUserInput: { requestId: id, questions: [askUserInputQuestion(question)] },
              },
            },
            signal
          )
          return askUserAnswerFromInput(question, answer.answers)
        }
        try {
          hostToolLease = await deps.startHostToolHost({
            run,
            executionRunId: personalRun.executionRunId,
            agentId,
            config: record.config as unknown as ExternalAgentConfig,
            workingDirectory: run.workspace?.workingDirectory ?? placed.workingDirectory,
            signal: controller.signal,
            askPermission,
            askUser,
          })
        } catch (error) {
          controller.signal.throwIfAborted()
          // The agent can still answer with its own tools, so the turn goes on
          // and the client is told what it runs without.
          loggers.agent.warn("external run: Cognia's tools did not start", {
            runId: run.runId,
            agentId,
            error: String(error),
          })
          void emit(run, carrierEvent(), { toolsUnavailable: true })
        }
      }
      if (hostToolLease?.changed) {
        // An agent takes the address of its tools with its session. One that
        // was started with another address would call tools that are gone.
        try {
          const native =
            request.externalSessionId && !isGatewayTaskSessionId(request.externalSessionId)
              ? request.externalSessionId
              : manager.resolveConversationSessionId(agentId, request.chatSessionId)
          if (native && manager.getSession?.(agentId, native)) {
            await manager.closeSession(agentId, native)
          }
        } catch (error) {
          await hostToolLease.release().catch(() => undefined)
          throw error
        }
      }
      // R2-P1 #3: initialize `executorStop` only right before dispatching the
      // executor so pre-dispatch throws/aborts do not stall or mark StopUnproven.
      let confirmExecutorStop!: () => void
      run.executorStop = new Promise<void>((resolve) => {
        confirmExecutorStop = resolve
      })
      const usedSessions = new Set<string>()
      const adoptSession = (sessionId: string) => {
        usedSessions.add(sessionId)
        bindSessionOwner(
          manager,
          agentId,
          sessionId,
          {
            chatSessionId: request.chatSessionId,
            deviceId: request.callerDeviceId,
            revision: request.stamp.revision,
          },
          deps.now()
        )
      }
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
              ...(request.record
                ? {
                    completePrompt: (prompt, { continued }) =>
                      deps.promptWithHistory(prompt, {
                        chatSessionId: request.chatSessionId,
                        agentId,
                        record: request.record!,
                        continued,
                        ...(request.cogniaModel !== undefined
                          ? { cogniaModel: request.cogniaModel }
                          : {}),
                        ...(request.externalSessionId
                          ? { externalSessionId: request.externalSessionId }
                          : {}),
                        executionRunId: run.executionRunId!,
                        signal: controller.signal,
                      }),
                  }
                : {}),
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
                if (event.sessionId && event.sessionId !== run.externalSessionId) {
                  run.externalSessionId = event.sessionId
                  keepAgentTurns(manager, run)
                }
                if (event.sessionId && !usedSessions.has(event.sessionId)) {
                  adoptSession(event.sessionId)
                }
                run.reply.observe(event)
                run.transcript?.observe(event)
                // Nobody is asked anything about a turn that was told to stop.
                if (controller.signal.aborted && asksForDecision(event)) return
                trackDecision(run, event)
                void emit(run, event)
              },
            },
            personalRun.context
          ),
          confirmExecutorStop
        )
      } finally {
        run.executorReturned = true
        await hostToolLease?.release().catch(() => undefined)
      }
      const completedSessionId = result?.sessionId
      if (completedSessionId) {
        run.externalSessionId = completedSessionId
        // Again, so the turn's own session is newer than any child session
        // whose events it carried.
        adoptSession(completedSessionId)
        keepAgentTurns(manager, run)
      }
      // The manager's settled figure rides the terminal frame, so a client that
      // lost a usage frame still books what the turn cost.
      const settledUsage = result?.tokenUsage
      if (settledUsage) run.tokenUsage = settledUsage
      const settledFinalResponse = result?.finalResponse
      if (typeof settledFinalResponse === "string" && settledFinalResponse.length > 0) {
        run.settledResponse = settledFinalResponse
      }
      await reportSessionModels(run, manager)
      // A turn that finished before the stop request reached it did finish.
      if (controller.signal.aborted && !(result?.success && result.stopReason !== "cancelled")) {
        await settle(run, "cancelled")
        return
      }
      // The manager reports a turn the agent could not run (not connected,
      // refused, crashed mid-turn) as a result, not a throw. Settling that as
      // completed handed the client an empty reply and no error at all.
      if (result?.success === false) {
        await settle(
          run,
          "failed",
          result.error?.trim() || result.errorCode || "The agent could not run this turn.",
          result.errorCode
        )
        return
      }
      await settle(run, "completed")
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      // A refused model fails the turn after the session opened, and is the
      // moment the client most needs the list the agent actually has.
      if (!controller.signal.aborted) await reportSessionModels(run, manager)
      const { RunEnvironmentRefusedError } = await import("@/lib/sandbox/run-environment")
      if (cause instanceof RunEnvironmentRefusedError) {
        run.refusedPlace = { code: cause.code, ...(cause.detail ? { detail: cause.detail } : {}) }
      }
      const code = (cause as { errorCode?: unknown; code?: unknown } | null) ?? {}
      const errorCode = code.errorCode ?? code.code
      await settle(
        run,
        controller.signal.aborted ? "cancelled" : "failed",
        message,
        typeof errorCode === "string"
          ? errorCode
          : isDeliveryUncertain(cause)
            ? TURN_DELIVERY_UNCERTAIN_ERROR_CODE
            : undefined,
        cause
      )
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
    // `settle` itself can reject when the lease release or the durable outcome
    // fails. Its `finally` has run by then, so there is nothing left to undo —
    // and rethrowing here is the crash this catch exists to prevent.
  })

  return { started: true, runId: run.runId, agentId }
}

/**
 * Ask a run to stop, on behalf of the device that asked for it.
 *
 * Answers what was done about the request, not how the run ended: the executor
 * may take a while to stop, and until it has returned the run keeps its lease,
 * its workspace and its place in `runs`. The usage it reports on the way out is
 * the turn's, and only the terminal frame says how it ended.
 */
export async function cancelRemoteExternalRun(
  runId: string,
  callerDeviceId?: string
): Promise<RemoteRunCancelOutcome> {
  const known = runs.get(runId) ?? startingRuns.get(runId) ?? recentRunOutcomes.get(runId)?.outcome
  if (!known || (known.deviceId && callerDeviceId !== known.deviceId)) return "unconfirmed"
  return stopRun(runId)
}

/** Stop a run this process knows, whoever started it. */
function stopRun(runId: string): Exclude<RemoteRunCancelOutcome, "unconfirmed"> {
  const starting = startingRuns.get(runId)
  if (starting) {
    // Read between the steps of `acceptRemoteExternalRun`, so an early Stop is
    // not silently dropped.
    starting.cancelled = true
    return "requested"
  }
  const run = runs.get(runId)
  if (!run || run.settled || run.executorReturned) return "finished"
  run.cancel?.()
  releaseDecisionsForRun(runId)
  return "requested"
}

/**
 * Stop everything that runs on one configuration, on the Host owner's
 * authority: the configuration is being deleted or lost its approval, and that
 * holds for the turns every device started on it, for turns still being
 * accepted and for session watches. Each keeps its lease until it has ended.
 */
export async function cancelRemoteExternalRunsOfConfig(configId: string): Promise<void> {
  for (const [runId, held] of [...runs, ...startingRuns]) {
    if (held.agentId === configId) stopRun(runId)
  }
  await Promise.all(
    [...sessionWatches]
      .filter(([, watch]) => watch.run.agentId === configId)
      .map(([watchId]) => closeSessionWatch(watchId))
  )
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

/** What a client is told about a run that is no longer active. */
function outcomeSnapshot(outcome: RecordedRunOutcome): RemoteExternalRunOutcomeSnapshot {
  const { deviceId: _deviceId, requestDigest: _requestDigest, settledAt, ...snapshot } = outcome
  return { ...snapshot, ...(outcome.state === "unknown" ? {} : { settledAt }) }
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
        ...boundedResponse(active),
      }
    } else {
      const settled = recentRunOutcomes.get(input.runId)?.outcome
      if (
        settled &&
        settled.chatSessionId === input.chatSessionId &&
        belongsToCaller(settled.deviceId)
      ) {
        runSnapshot = outcomeSnapshot(settled)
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

/**
 * Give a native session to a conversation, in this process and on its row.
 *
 * The one writer of both, so they cannot disagree about the revision. A session
 * that already belongs to another conversation or device keeps its owner.
 * `usedAt` marks a turn on it; see {@link PersistedSessionOwnerRecord.usedAt}.
 */
function bindSessionOwner(
  manager: ExternalRunManager,
  agentId: string,
  sessionId: string,
  identity: Pick<SessionOwner, "chatSessionId" | "deviceId" | "revision">,
  usedAt?: number
): void {
  const owner = holdSessionOwner(manager, agentId, sessionId, identity)
  if (owner.chatSessionId !== identity.chatSessionId || owner.deviceId !== identity.deviceId) return
  owner.revision = identity.revision
  void deps
    .persistSessionOwner({
      agentId,
      sessionId,
      chatSessionId: owner.chatSessionId,
      ...(owner.deviceId ? { deviceId: owner.deviceId } : {}),
      revision: owner.revision,
      ...(usedAt === undefined ? {} : { usedAt }),
    })
    .catch(() => undefined)
}

/** The owner this process holds for a session, holding `identity` when it has none. */
function holdSessionOwner(
  manager: ExternalRunManager | undefined,
  agentId: string,
  sessionId: string,
  identity: Pick<SessionOwner, "chatSessionId" | "deviceId" | "revision">
): SessionOwner {
  const key = `${agentId}:${sessionId}`
  const existing = sessionOwners.get(key)
  if (existing) return existing
  const owner: SessionOwner = {
    chatSessionId: identity.chatSessionId,
    deviceId: identity.deviceId,
    revision: identity.revision,
    pending: [],
  }
  sessionOwners.set(key, owner)
  if (!manager) return owner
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
  return owner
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
  z
    .object({
      operation: z.literal("steer"),
      text: z.string().min(1),
      /** The message as the caller shows it, for this Host's copy of the running turn. */
      message: z.unknown().optional(),
    })
    .strict(),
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
  let owner = sessionOwners.get(`${agentId}:${sessionId}`)
  if (!owner) {
    const persisted = await deps
      .loadSessionOwner(agentId, sessionId, chatSessionId)
      .catch(() => null)
    if (
      persisted &&
      persisted.chatSessionId === chatSessionId &&
      persisted.deviceId === callerDeviceId
    ) {
      owner = holdSessionOwner(manager, agentId, sessionId, persisted)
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
        inspection.run = outcomeSnapshot(persisted)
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
        await keepFollowUp(request.chatSessionId, sid, action.message)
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
            delivery: newRunDelivery(),
            reply: createTurnAccumulator(),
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
            trackDecision(run, event)
            void emit(run, event)
          })
          const timer = setTimeout(() => {
            void closeSessionWatch(action.watchId).catch(() => undefined)
          }, SESSION_WATCH_TTL_MS)
          ;(timer as { unref?: () => void }).unref?.()
          sessionWatches.set(action.watchId, { run, unsubscribe, timer, purpose })
          retainLease = true
          for (const event of purpose === "transcript" ? (owner.pending?.splice(0) ?? []) : []) {
            trackDecision(run, event)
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
            (value) => ({ value }),
            (error) => ({ error: error instanceof Error ? error.message : String(error) })
          )
          .then((outcome) =>
            emit(
              watch.run,
              { ...carrierEvent(), sessionId: sid, progress: 100 },
              { operationResult: { requestId: request.requestId, ...outcome } }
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
