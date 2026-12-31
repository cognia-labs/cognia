/**
 * External Agent Manager
 *
 * Centralized manager for all external agent connections and interactions.
 * Handles agent lifecycle, routing, and coordination.
 */

import {
  compileSafePattern,
  REGEX_INPUT_CAP,
  safePatternTest,
  validateSafePattern,
} from "@/lib/utils/safe-pattern"
import { externalAuthorityStepGuard } from "./policy/run-authority"
import { bindPersonalOperationSources } from "@/lib/execution/personal-operation"
import {
  personalEgressOptionsSource,
  bindPersonalEgressOptions,
  assertPersonalEgress,
  type PersonalEgressContext,
} from "@/lib/execution/personal-egress"
import { agentContext } from "./policy/agent-context"
import { assertExternalAgentContentSafety } from "./policy/outbound-prompt-pii"
import type {
  AcpMcpServerConfig,
  AcpMcpServerHttp,
  ExternalAgentConfig,
  ExternalAgentSession,
  ExternalAgentTaskReading,
  ExternalAgentMessage,
  ExternalAgentImageContent,
  ExternalAgentPromptAttachmentResolution,
  ExternalAgentEvent,
  ExternalAgentHookFireEvent,
  ExternalAgentResult,
  ExternalAgentExecutionOptions,
  ExternalAgentInstance,
  ExternalAgentDelegationRule,
  ExternalAgentDelegationResult,
  ExternalAgentConnectionStatus,
  ExternalAgentStatus,
  ExternalAgentBranchReasonCode,
  ExternalAgentBranchOutcome,
  ExternalAgentLastRunSnapshot,
  ExternalAgentCorrelationMetadata,
  ExternalAgentExecutionEligibility,
  ExternalAgentLifecycleCompletenessStage,
  ExternalAgentProtocol,
  ExternalAgentSessionExtensionSupport,
  ExternalAgentSupportState,
  ExternalAgentValiditySnapshot,
  AcpCapabilities,
  AcpToolInfo,
  AcpPermissionMode,
  AcpPermissionResponse,
  AcpElicitationResponse,
  AcpAuthMethod,
  AcpTerminalAuthState,
  AcpListProvidersResponse,
  AcpSetProviderRequest,
  AcpSetProviderResponse,
  AcpDisableProviderRequest,
  AcpDisableProviderResponse,
  AcpStartNesRequest,
  AcpStartNesResponse,
  AcpSuggestNesRequest,
  AcpSuggestNesResponse,
  AcpCloseNesRequest,
  AcpCloseNesResponse,
  AcpDidOpenDocumentNotification,
  AcpDidChangeDocumentNotification,
  AcpDidCloseDocumentNotification,
  AcpDidSaveDocumentNotification,
  AcpDidFocusDocumentNotification,
  AcpDynamicMcpConnectionState,
  AcpSessionModelState,
  AcpConfigOption,
  ExternalAgentTokenUsage,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { AgentTool } from "@/lib/ai/agent"
import {
  enforceExternalPermissionCeiling,
  appliesPermissionModeAtPrompt,
  type PermissionBoundExternalExecutionOptions,
} from "./policy/permission-ceiling"
export type { PermissionBoundExternalExecutionOptions } from "./policy/permission-ceiling"
import {
  buildGatewayTaskConfig,
  cogniaGatewaySupport,
  GATEWAY_RUNTIME_TRAITS,
  gatewaySessionId,
  normalizeCogniaModelBinding,
  nativeSubagentModelBindings,
  parseGatewaySessionId,
} from "./config/gateway-task"
import { normalizeAgentModelRoleOverrides } from "@cognia/agent-contracts/external-agent"
import { compileTaskModelPlan, configModelRolesApply } from "./config/model-plan"
import { resolveGatewayModelFacts } from "./config/gateway-model-facts"
import { gatewayModelSlots } from "./config/model-slots"
import { loggers } from "@cognia/logging"
import {
  executionSemanticsOf,
  requiresReconnectAfterCancel,
} from "@cognia/agent-contracts/semantics"
import {
  engineLaunchProfileEnv,
  isIsolatedLaunch,
  readEngineLaunchProfile,
  type EngineLaunchProfile,
} from "@cognia/agent-contracts/engine-launch-profile"
import { supportsModelCatalog } from "@cognia/agent-contracts/adapter"
import type { AdapterExtension } from "@cognia/agent-contracts/adapter-extension"
import {
  type ProtocolAdapter,
  protocolAdapterRegistry,
  type SessionCreateOptions,
  type SessionListOptions,
} from "./protocol-adapter"
import { isHeadlessHost } from "@/lib/platform/detect"
import { registerGatewayTaskAttribution } from "@/lib/gateway/task-attribution"
import { clampThinkingLevel } from "@cognia/agent-runtime-kit/thinking-levels"
import {
  createTurnAccumulator,
  createTurnUsageTracker,
  isDeliveryUncertain,
  provesPromptAccepted,
} from "@cognia/agent-runtime-kit/turn-accumulator"
import { AgentConnectionCoordinator } from "@cognia/agent-runtime-kit/connection-coordinator"
import { acquireProcessWriteScope } from "./host/process-write-authority"
import { trackTurnProcesses, type TurnProcesses } from "./host/turn-processes"
import {
  registerBuiltinProtocolAdapters,
  createConfiguredProtocolAdapter,
  prepareExternalAgentConnection,
  prepareExternalAgentTaskConfig,
  threadSystemPromptFor,
} from "./integrations/register"
export {
  registerBuiltinProtocolAdapters,
  createConfiguredProtocolAdapter,
} from "./integrations/register"
import {
  EMPTY_THINKING_SURFACE,
  findModelConfigOption,
  resolveExternalAgentModels,
  resolveExternalAgentThinking,
  type ExternalAgentModelSurface,
} from "./session/session-models"
import {
  AGENT_MODEL_CATALOG,
  cachedAgentModelSurface,
  forgetAgentModelSurface,
  lastKnownNativeSurface,
  loadAgentModelSurface,
  type ExternalAgentSessionSurface,
} from "./capability/model-surface-cache"
import { agentModelVision, decidePromptImages } from "./session/prompt-attachments"
import {
  assertRunEnvironmentPlaced,
  RunEnvironmentRefusedError,
} from "@/lib/sandbox/run-environment"
import { acpToolsToAgentTools } from "./session/translators"
import { detectInstalledRuntimes } from "./config/installed-runtimes"
import { externalAgentProcessPlane, PROCESS_PLANE_COMMANDS } from "./capability/process-plane"
import { findRuntimeForConfig } from "./config/install-catalog"
import { createExternalAgentTraceBridge } from "./session/agent-trace-bridge"
import {
  ExternalPromptBlockedError,
  admitExternalAgentPrompt,
  endExternalAgentSession,
  liveExternalAgentHookSessions,
  managedHookEvents,
  nativeClaudeSettingsMode,
  observeExternalAgentEvent,
  gateExternalAgentPermission,
  startExternalAgentSession,
  type AgentHookContext,
  type EmitHookNotice,
  type ExternalSessionStartSource,
} from "./agent-hooks"
import {
  HOOK_EFFECT_REASON_KEYS,
  managedHookEnforcement,
  type HookEffectReasonKey,
  type ManagedHookEnforcement,
} from "@cognia/agent-contracts/hook-effects"
import { externalHookEffects } from "./capability/capability-manifest"
import {
  getExternalAgentExecutionBlock,
  getExternalAgentEcosystemReadiness,
  getUnsupportedProtocolReason,
  probeExternalAgentEcosystemReadiness,
  projectExternalAgentReadinessMetadata,
} from "./config/config-normalizer"
import { positiveInteger } from "@cognia/agent-runtime-kit/lifecycle/config-update"
import { adaptPermissionMode } from "./policy/permission-modes"
import { ExternalAgentLifecycleError } from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"
import { configuredApprovalPolicy } from "./policy/tool-preapproval"
import {
  createExternalAgentUnsupportedSessionExtensionError,
  isExternalAgentMethodNotFoundError,
  isExternalAgentSessionExtensionUnsupportedForMethod,
} from "@cognia/agent-runtime-kit/session-extension-errors"
import {
  createUnknownSessionExtensionSupport,
  normalizeExternalAgentValiditySnapshot,
} from "./canonical-contract"
import {
  checkExternalAgentCommandExists,
  onExternalAgentExit,
  onExternalAgentSandboxEvent,
} from "@/lib/native/external-agent"
import { startSandboxReceiptRecorder } from "@/lib/sandbox/run-receipt-recorder"
import { isTauri } from "@/lib/tauri"
import { hostPlatformId } from "@/lib/tauri/os"
import {
  negotiateCapabilityProfile,
  withRegisteredPluginDeclaration,
} from "./capability/capability-profile"
import { liveCapabilityFacts } from "./capability/capability-live-facts"
import { externalAgentPresetIdOf } from "./config/preset-identity"
import { externalAgentSandboxSupportsPlatform } from "./policy/security-policy"
import type {
  ExternalAgentCapabilityProfileV1,
  ExternalAgentHostCeilings,
  ExternalAgentHostFacts,
} from "@cognia/agent-contracts/external-agent-capability"
import { resolveSessionOperationCapabilities } from "@cognia/agent-contracts/session-operations"
import type {
  ExternalAgentCompactionCapability,
  ExternalAgentCompactionOptions,
  ExternalAgentSessionOperationCapabilities,
  ExternalAgentSessionInput,
  ExternalAgentSessionInputMode,
  ExternalAgentSessionInputAcceptance,
  ExternalAgentSessionInputQueue,
  ExternalAgentSessionQueuePolicy,
  ExternalAgentSessionRuntimeControls,
  ExternalAgentSessionRuntimeState,
  ExternalAgentSessionEntry,
  ExternalAgentSessionTree,
  ExternalAgentSessionHtmlExport,
  ExternalAgentSessionShellOptions,
  ExternalAgentSessionShellResult,
  ExternalAgentProviderUndoCapability,
} from "@cognia/agent-contracts/session-operations"
import type { AcpAvailableCommand } from "@cognia/plugin-contract/types/agent/external-agent"
import {
  canonicalEventFromExternalEvent,
  createEnvelopeSequencer,
  redactAgentEventEnvelope,
} from "@/lib/ai/agent/execution/event-envelope"
import { createCanonicalEnvelopeWriter } from "@/lib/ai/agent/recovery/canonical-writer"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"

const externalAgentManagerLogger = loggers.agent.child("external-manager")

/**
 * Whether a process-exit event should downgrade the manager's instance to
 * `disconnected`. Only an *established* `connected` instance whose adapter now
 * confirms it is gone is reconciled — in-flight connects/reconnects
 * (`connecting`/`reconnecting`) and adapters that self-healed
 * (`adapter.isConnected()` still true) are left alone. Pure so the
 * reconcile decision is unit-tested without constructing the manager.
 */
export function shouldReconcileExitToDisconnected(
  connectionStatus: ExternalAgentConnectionStatus,
  adapterConnected: boolean
): boolean {
  return connectionStatus === "connected" && !adapterConnected
}

// ============================================================================
// Capability Result Type
// ============================================================================

/**
 * Typed result for agent capability queries.
 * Distinguishes between "unsupported", "ok with data", and "error".
 */
export type AgentCapabilityResult<T> =
  { status: "ok"; data: T } | { status: "unsupported" } | { status: "error"; error: Error }

// ============================================================================
// External Agent Manager
// ============================================================================

/**
 * Manager configuration
 */
export interface ExternalAgentManagerConfig {
  /** Maximum concurrent connections */
  maxConnections?: number
  /** Health check interval (ms) */
  healthCheckInterval?: number
  /** Enable automatic reconnection */
  autoReconnect?: boolean
  /** Enable connection pooling */
  connectionPooling?: boolean
}

/**
 * Default manager configuration
 */
const DEFAULT_MANAGER_CONFIG: Required<ExternalAgentManagerConfig> = {
  maxConnections: 10,
  healthCheckInterval: 30000,
  autoReconnect: true,
  connectionPooling: true,
}

const DEFAULT_RETRY_MAX_RETRIES = 3
const DEFAULT_RETRY_DELAY_MS = 1000
const DEFAULT_RETRY_MAX_DELAY_MS = 30000
const DEFAULT_EXECUTION_TIMEOUT_MS = 300000
/** How long a turn waits for a cancel that is still on its way to the agent. */
const CANCEL_GRACE_MS = 5000
const MAX_CONCURRENT_HEALTH_PROBES = 4

/** One turn on an agent, from its admission until it is settled exactly once. */
interface ExternalAgentRun {
  readonly agentId: string
  readonly instance: ExternalAgentInstance
  readonly startedAt: number
}

/**
 * What the caller of `execute` learns about its executor. It is separate from
 * the turn's result: a turn can be over for the caller while the agent still
 * works, and only this says the agent has stopped.
 */
interface ExecutorStopReport {
  /** Somebody waits for the proof, so it is worth looking for. */
  wanted: boolean
  /** An adapter was handed the prompt, so only evidence can confirm from here. */
  dispatched: boolean
  confirm: () => void
}

/**
 * Events that only grow what is already on screen. Every other one can be acted
 * on (a tool call, a permission request, the end of the turn), so it is durable
 * before anyone sees it.
 */
const GROWTH_EVENTS: ReadonlySet<ExternalAgentEvent["type"]> = new Set([
  "message_start",
  "message_delta",
  "thinking",
  "commentary_delta",
  "content_block_start",
  "content_block_delta",
  "content_block_end",
  "progress",
  "tool_use_delta",
  "tool_call_update",
  "usage_update",
])

const endedAs = (
  event: ExternalAgentEvent,
  reason: Extract<ExternalAgentEvent, { type: "session_end" }>["reason"]
) => event.type === "session_end" && event.reason === reason

interface RetryRuntimeConfig {
  maxRetries: number
  retryDelay: number
  exponentialBackoff: boolean
  maxRetryDelay: number
  retryOnErrors: string[]
}

function createBaseValiditySnapshot(
  source: ExternalAgentValiditySnapshot["source"] = "config",
  protocol: ExternalAgentProtocol = "acp"
): ExternalAgentValiditySnapshot {
  return normalizeExternalAgentValiditySnapshot(
    {
      executable: false,
      checkedAt: new Date(),
      source,
      healthStatus: "unknown",
      sessionExtensions: createUnknownSessionExtensionSupport(),
      negotiation: {
        protocol,
      },
    },
    {
      fallbackProtocol: protocol,
      fallbackSource: source,
    }
  )
}

function buildCorrelationMetadata(
  updates?: Partial<ExternalAgentCorrelationMetadata>
): ExternalAgentCorrelationMetadata {
  return {
    source: updates?.source ?? "manager",
    sessionId: updates?.sessionId,
    turnId: updates?.turnId,
    traceId: updates?.traceId,
    observedAt: updates?.observedAt ?? new Date(),
  }
}

function inferBranchOutcomeFromReason(
  reasonCode: ExternalAgentBranchReasonCode | undefined,
  eligibility: ExternalAgentExecutionEligibility
): ExternalAgentBranchOutcome {
  if (reasonCode === "strict_failure") {
    return "strict_failure"
  }
  if (reasonCode === "fallback_to_builtin") {
    return "fallback"
  }
  if (reasonCode === "agent_not_found" || reasonCode === "configuration_missing") {
    return "builtin"
  }
  return eligibility === "blocked" ? "blocked" : "external"
}

/**
 * The turn-ending error for a model the agent would not switch to.
 *
 * Phrased for the person who picked it: which model, what the agent said, and
 * the one action that resolves it. The agent's own words are kept because they
 * are the diagnosis (`Model not found` reads very differently from a transport
 * timeout), and the raw error is chained so nothing above loses the cause.
 */
/**
 * A turn's user message: its images ahead of its text, the order the built-in
 * lane sends attachments in. `attachments` already holds only what the agent
 * can read (`resolvePromptAttachments`).
 */
function promptMessageContent(
  prompt: string,
  options?: Pick<ExternalAgentExecutionOptions, "attachments">
): ExternalAgentMessage["content"] {
  return [...(options?.attachments ?? []), { type: "text", text: prompt }]
}

const MANAGED_HOOK_GAP_TEXT: Readonly<Record<HookEffectReasonKey, string>> = {
  [HOOK_EFFECT_REASON_KEYS.noSeam]: "the event never happens on this agent",
  [HOOK_EFFECT_REASON_KEYS.noToolEvents]: "the agent reports no tool calls",
  [HOOK_EFFECT_REASON_KEYS.noApprovalChannel]: "no tool call reaches Cognia before it runs",
  [HOOK_EFFECT_REASON_KEYS.approvalRequestsOnly]:
    "calls the agent runs without asking never reach Cognia first",
  [HOOK_EFFECT_REASON_KEYS.observeOnly]: "Cognia only learns of it afterwards",
}

/** Why `agentName` was not started, naming each guard and its gap. */
function managedHookRefusal(
  agentName: string,
  gaps: readonly { event: string; reasonKey: HookEffectReasonKey }[]
): string {
  const detail = gaps
    .map((gap) => `${gap.event} (${MANAGED_HOOK_GAP_TEXT[gap.reasonKey]})`)
    .join("; ")
  return `${agentName} was not started: this machine's managed settings set hooks it cannot enforce: ${detail}.`
}

function modelRefusedError(model: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Error(
    `The agent refused the model "${model}" (${detail}). Pick another model, or run the turn on the agent's current one.`,
    { cause }
  )
}

export interface ExternalAgentLifecycleEvent {
  agentId: string
  connectionStatus: ExternalAgentConnectionStatus
  status: ExternalAgentStatus
  lastError?: string
  validity?: ExternalAgentValiditySnapshot
  branchReasonCode?: ExternalAgentBranchReasonCode
  branchReason?: string
  branchOutcome?: ExternalAgentBranchOutcome
  lastRunSnapshot?: ExternalAgentLastRunSnapshot
  lifecycleStage?: ExternalAgentLifecycleCompletenessStage
  blockedStage?: ExternalAgentLifecycleCompletenessStage
  executionEligibility?: ExternalAgentExecutionEligibility
  contractVersion?: number
  correlation?: ExternalAgentCorrelationMetadata
  timestamp: Date
}

/**
 * External Agent Manager
 *
 * Singleton manager for all external agent connections.
 * Provides a unified interface for connecting to, managing, and executing on external agents.
 */
/**
 * Register every protocol adapter the app ships with.
 *
 * Lives outside the manager so the set can be checked without building one.
 * The manager owns a health-check timer and a process plane, so a test that had
 * to instantiate it to see which protocols exist would be testing the wrong
 * thing, and the invariant that matters here is a set: every protocol
 * `SUPPORTED_EXTERNAL_AGENT_PROTOCOLS` advertises must have an adapter behind
 * it. A protocol listed as supported with nothing registered is accepted when
 * the user adds the agent and then throws `Unsupported protocol` at connect
 * time, which is the worst place to find out.
 */

function placementWithToolHostLeases(
  placement:
    import("@cognia/plugin-contract/types/sandbox/environment-spec").SandboxPlacement | undefined,
  leaseIds: unknown
) {
  if (leaseIds === undefined) return placement
  if (
    !placement ||
    !Array.isArray(leaseIds) ||
    leaseIds.length === 0 ||
    leaseIds.length > 8 ||
    new Set(leaseIds).size !== leaseIds.length ||
    leaseIds.some(
      (id) =>
        typeof id !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)
    )
  )
    throw new Error("Sandbox plugin leases require a valid task runtime environment")
  if (
    placement.hostedToolHostLeaseIds?.length === leaseIds.length &&
    placement.hostedToolHostLeaseIds.every((id, index) => id === leaseIds[index])
  )
    return placement
  return { ...placement, hostedToolHostLeaseIds: [...leaseIds] as string[] }
}

/** The most recently active session; later entries win a tie. */
/**
 * What an external execution proved for its ADR-0243 hold: a successful turn,
 * and on the gateway lane that its ticket was revoked.
 */
interface ExternalBudgetEvidence {
  completed: boolean
  gateway: boolean
  revoked: boolean
}

/**
 * The Cognia model a task runs on through the Host gateway: the caller's
 * explicit binding (`null` opts out), otherwise the configuration's, otherwise
 * the one a resumed gateway session carries. None means the native lane.
 */
function gatewayBindingFor(
  config: ExternalAgentConfig,
  options: PermissionBoundExternalExecutionOptions | undefined
) {
  return normalizeCogniaModelBinding(
    options?.cogniaModel === undefined
      ? (config.cogniaModel ?? parseGatewaySessionId(options?.sessionId)?.binding)
      : options.cogniaModel
  )
}

function latestSession<T extends Pick<ExternalAgentSession, "lastActivityAt">>(
  sessions: readonly T[]
): T | undefined {
  let latest: T | undefined
  let latestTime = -Infinity
  for (const session of sessions) {
    const time = session.lastActivityAt ? new Date(session.lastActivityAt).getTime() : NaN
    const value = Number.isFinite(time) ? time : -Infinity
    if (!latest || value >= latestTime) {
      latest = session
      latestTime = value
    }
  }
  return latest
}

/**
 * Where the live manager is recorded across a re-evaluation of this module.
 *
 * A dev-mode hot update that touches this module (or anything it imports, an
 * agent package included) evaluates it again, and the new class starts with an
 * empty `_instance`. The old manager kept its connected adapters and their
 * processes, the store kept saying "connected", and every reader reached the
 * new, empty manager: the model picker answered "no models" for an agent that
 * was plainly connected. The slot lets the new class find the old instance and
 * retire it, and `ExternalAgentInitializer` rehydrates the agents into the new
 * one. A production bundle evaluates this module once, so the slot only ever
 * holds the one instance there.
 */
const LIVE_MANAGER_SLOT = Symbol.for("cognia.externalAgentManager.live")
type LiveManagerSlot = { [LIVE_MANAGER_SLOT]?: ExternalAgentManager }

export class ExternalAgentManager {
  private static _instance: ExternalAgentManager | null = null

  private config: Required<ExternalAgentManagerConfig>
  private instances: Map<string, ExternalAgentInstance> = new Map()
  private sessionContentPolicies = new WeakMap<
    ProtocolAdapter,
    Map<
      string,
      { enabled: boolean; chatSessionId?: string; personalSource?: PersonalEgressContext }
    >
  >()
  private adapters: Map<string, ProtocolAdapter> = new Map()
  private pendingRegistrations = new Map<string, { cancelled: boolean }>()
  /** Agents that asked for a connection and have no connection status to show for it yet. */
  private openingConnections = new Set<string>()
  private disposed = false
  private nesSessions = new Map<string, Set<string>>()
  private sessionCatalogs = new Map<
    string,
    import("@cognia/agent-contracts/runtime-policy").AgentSessionCatalog
  >()
  private delegationRules: ExternalAgentDelegationRule[] = []
  private healthCheckTimer?: ReturnType<typeof setInterval>
  private sessionCancellations = new Map<string, Promise<void>>()
  /** The turns in progress on each instance: what makes it `executing`. */
  private activeRuns = new WeakMap<ExternalAgentInstance, Set<ExternalAgentRun>>()
  /** How many answers `averageResponseTime` is the mean of. */
  private timedAnswers = new WeakMap<ExternalAgentInstance, number>()
  /** Instances whose health is being asked for right now. */
  private healthProbes = new WeakSet<ExternalAgentInstance>()
  private sessionEventSubscriptions = new Map<string, Map<string, () => void>>()
  private sessionShellApprovals = new Set<string>()
  /**
   * Agents launched with `hookChecks`: only their `hookCheck` asks are
   * answered by the host. Any other agent's flag is dropped on arrival, so an
   * agent cannot have an ask approved — or skip `PermissionRequest` — by
   * setting it on the wire.
   */
  private hookCheckedAgents = new Set<string>()
  private managedEventsByAgent = new Map<string, readonly string[]>()
  private eventListeners: Map<string, Set<(event: ExternalAgentEvent) => void>> = new Map()
  private lifecycleListeners: Set<(event: ExternalAgentLifecycleEvent) => void> = new Set()
  private processExitUnlisten?: Promise<() => void>
  private sandboxReceiptsUnlisten?: Promise<() => void>
  private intentionalProcessStops = new Set<string>()
  private connectionCoordinator = new AgentConnectionCoordinator()
  private gatewayTasks = new Map<
    string,
    {
      parentId: string
      taskId: string
      /** True when the task's ticket was revoked. */
      release: () => Promise<boolean>
      allowedModels?: string[]
      planFingerprint?: string
    }
  >()
  private gatewayPreparing = new Set<string>()
  /**
   * ADR-0243 3C: transient instances that run a configured agent under an
   * isolated launch profile, `<agentId>:iso:<key>`. A conversation keeps one
   * per configured agent: another requester set's key retires it, and a
   * retired instance is removed, with its private state, once no execution
   * still runs on it. A run without a conversation gets one for that run.
   */
  private isolatedInstances = new Map<
    string,
    { parentId: string; chatSessionId?: string; executions: number; retired: boolean }
  >()
  private isolatedPreparing = new Map<string, Promise<void>>()
  /** Sessions a turn opened in which the agent has not taken a prompt yet. */
  private readonly untoldSessions = new WeakMap<ExternalAgentInstance, Set<string>>()
  /**
   * Pooled per-`(agentId, workspaceRoot, placementDigest)` instances
   * (`<agentId>:pool:<hash>`, fixing F04 / EXT01). Single-process runtimes
   * (ACP, Codex App Server, OpenCode V1) freeze `--cwd` / `--writable` in their
   * OS sandbox at spawn time; pooling by workspace root and placement digest
   * isolates concurrent projects/worktrees so they never trigger cross-project
   * `EPERM` or kill sibling sessions via `reconnect(agentId)`.
   */
  private workspacePoolInstances = new Map<
    string,
    {
      parentId: string
      cwd: string
      placementDigest: string | null
      executions: number
      lastUsedAt: number
    }
  >()
  private workspacePoolPreparing = new Map<string, Promise<void>>()
  private static readonly MAX_WORKSPACE_POOL_PER_AGENT = 6
  /**
   * Every config goes through this before an adapter sees it: the config's own
   * keyring secrets and its private state root (ADR-0216). One preparer for
   * every route into `addAgent`, which is what made startup rehydration and the
   * Connect button stop launching without the config's credentials.
   */
  private launchPreparer: (config: ExternalAgentConfig) => Promise<ExternalAgentConfig> = (
    config
  ) =>
    import("./lifecycle/launch-preparation").then(({ prepareExternalAgentLaunchWithDefaults }) =>
      prepareExternalAgentLaunchWithDefaults(config)
    )

  /** Replace the launch preparer. Tests and hosts with their own keyring. */
  setLaunchPreparer(preparer: (config: ExternalAgentConfig) => Promise<ExternalAgentConfig>): void {
    this.launchPreparer = preparer
  }

  /**
   * Whether this execution carries personal content and so must launch
   * `personal` (ADR-0243 3C): the owner's turn, or on an isolated instance a
   * delegated requester's turn carrying only their own content (phase 4), as
   * a Cognia gateway task whose only network is the Host's own services.
   * Anyone else's marked turn is refused, as is one on an agent with no
   * Cognia model.
   */
  private async personalLaunch(
    agentId: string,
    personalContext: PersonalEgressContext,
    options: PermissionBoundExternalExecutionOptions | undefined
  ): Promise<boolean> {
    const { personalEgressFenced, PersonalEgressDeniedError } =
      await import("@/lib/execution/personal-egress")
    if (!(await personalEgressFenced(personalContext))) return false
    const config = this.instances.get(agentId)?.config
    const profile = readEngineLaunchProfile(config?.process?.env)
    // The marked turn's own gateway task.
    if (profile.kind === "personal") return true
    if (!config || !gatewayBindingFor(config, options)) throw new PersonalEgressDeniedError()
    if (profile.kind === "isolated") {
      const { delegatedOwnPersonalTurn } = await import("./policy/launch-profile")
      if (!(await delegatedOwnPersonalTurn(personalEgressOptionsSource(options), personalContext)))
        throw new PersonalEgressDeniedError()
    }
    return true
  }

  /**
   * Route an execution whose run is not the owner's own to the isolated
   * instance its launch profile names (ADR-0243 3C), re-derived on every
   * execute because a run's requesters only grow. `undefined` runs it here:
   * the owner's run, an agent that spawns no local process, and an instance
   * that already carries its launch (a Bot run, an isolated instance, a
   * gateway task).
   */
  private async isolatedExecution(
    agentId: string,
    options: PermissionBoundExternalExecutionOptions | undefined,
    runSource: PersonalEgressContext | undefined
  ): Promise<
    | {
        agentId: string
        options: PermissionBoundExternalExecutionOptions | undefined
        release: () => Promise<void>
      }
    | undefined
  > {
    const source = this.instances.get(agentId)
    if (
      !source?.config.process?.command ||
      this.gatewayTasks.has(agentId) ||
      isIsolatedLaunch(source.config.process.env)
    )
      return undefined
    const custom = options?.context?.custom
    const chatSessionId =
      typeof custom?.chatSessionId === "string" ? custom.chatSessionId : undefined
    const { engineLaunchProfile } = await import("./policy/launch-profile")
    const profile = await engineLaunchProfile({
      context: runSource,
      ...(chatSessionId ? { chatSessionId } : {}),
    })
    if (profile.kind === "owner") return undefined
    const childId = `${agentId}:iso:${profile.key}`
    // The key's own state holds every session it may resume; a session id
    // from another requester set's instance, or the owner's, starts fresh.
    // Asked first: an instance that moves restarts and holds none in memory.
    const requested =
      options?.sessionId ?? (typeof custom?.sessionId === "string" ? custom.sessionId : undefined)
    const resumable = requested !== undefined && this.holdsSession(childId, requested)
    const child = await this.ensureIsolatedInstance(
      source.config,
      childId,
      profile,
      chatSessionId,
      this.buildSessionOptions(source, options).cwd
    )
    child.executions += 1
    let routed = options
    if (options && requested !== undefined && !resumable) {
      routed = {
        ...options,
        sessionId: undefined,
        ...(options.context && custom
          ? { context: { ...options.context, custom: { ...custom, sessionId: undefined } } }
          : {}),
      }
      const bound = personalEgressOptionsSource(options)
      if (bound) bindPersonalEgressOptions(routed, bound)
    }
    let released = false
    return {
      agentId: childId,
      options: routed,
      release: async () => {
        if (released) return
        released = true
        child.executions -= 1
        if (
          child.executions === 0 &&
          (child.retired || !child.chatSessionId) &&
          this.isolatedInstances.get(childId) === child
        )
          // Teardown never replaces the turn's own outcome.
          await this.removeAgent(childId).catch((error: unknown) =>
            externalAgentManagerLogger.warn("Isolated instance teardown failed", {
              agentId: childId,
              error: this.normalizeErrorMessage(error),
            })
          )
      },
    }
  }

  /** The isolated instance `childId`, made the conversation's current one. */
  private async ensureIsolatedInstance(
    config: ExternalAgentConfig,
    childId: string,
    profile: Extract<EngineLaunchProfile, { kind: "isolated" }>,
    chatSessionId: string | undefined,
    cwd: string | undefined
  ) {
    // A conversation keeps one isolated instance per configured agent.
    if (chatSessionId)
      for (const [id, other] of [...this.isolatedInstances])
        if (
          other.parentId === config.id &&
          other.chatSessionId === chatSessionId &&
          id !== childId
        ) {
          other.retired = true
          if (other.executions === 0) await this.removeAgent(id)
        }
    const {
      placementIdentity,
      recordSpawnPlacementDecision,
      spawnedPlacementDigest,
      spawnPlacementFor,
    } = await import("@/lib/sandbox/spawn-placement-registry")
    const placement = spawnPlacementFor(config.id, cwd) ?? null
    if (!this.isolatedInstances.has(childId) && !this.isolatedPreparing.has(childId)) {
      const entry = {
        parentId: config.id,
        ...(chatSessionId ? { chatSessionId } : {}),
        executions: 0,
        retired: false,
      }
      this.isolatedInstances.set(childId, entry)
      this.isolatedPreparing.set(
        childId,
        (async () => {
          recordSpawnPlacementDecision(childId, cwd, placement)
          try {
            await this.addAgent(
              {
                ...config,
                id: childId,
                process: {
                  ...config.process!,
                  env: { ...config.process!.env, ...engineLaunchProfileEnv(profile) },
                },
              },
              { connect: false }
            )
            if (this.disposed || this.isolatedInstances.get(childId) !== entry) {
              await this.removeAgent(childId).catch(() => undefined)
            }
          } catch (error) {
            await this.removeAgent(childId)
            throw error
          }
        })().finally(() => this.isolatedPreparing.delete(childId))
      )
    }
    await this.isolatedPreparing.get(childId)
    const child = this.isolatedInstances.get(childId)
    if (!child) throw new Error("External agent was removed during isolated launch preparation")
    // The instance outlives a turn, and the conversation's project may run
    // somewhere else by the next one. Its private state is kept under its key, so it
    // moves instead of getting a sibling.
    const moved =
      this.instances.get(childId)?.connectionStatus === "connected" &&
      (spawnedPlacementDigest(childId) ?? null) !==
        (placement ? placementIdentity(placement) : null)
    if (moved && child.executions > 0)
      throw new Error("The agent is still working where this conversation ran before")
    recordSpawnPlacementDecision(childId, cwd, placement)
    if (moved) await this.reconnect(childId)
    child.retired = false
    return child
  }

  /**
   * Route a stdio external-agent execution to a pooled `(agentId, cwd,
   * placementDigest)` child instance whenever `workingDirectory` differs from
   * the base instance's spawn `cwd` or carries a workspace-scoped placement
   * (F04 / EXT01).
   */
  private async workspacePooledExecution(
    agentId: string,
    options: PermissionBoundExternalExecutionOptions | undefined
  ): Promise<
    | {
        agentId: string
        options: PermissionBoundExternalExecutionOptions | undefined
        release: () => void
      }
    | undefined
  > {
    const source = this.instances.get(agentId)
    if (
      !source?.config.process?.command ||
      this.gatewayTasks.has(agentId) ||
      this.isolatedInstances.has(agentId) ||
      this.workspacePoolInstances.has(agentId) ||
      isIsolatedLaunch(source.config.process.env)
    ) {
      return undefined
    }
    const custom = options?.context?.custom as Record<string, unknown> | undefined
    const requestedCwd =
      options?.workingDirectory?.trim() ||
      (typeof custom?.workingDirectory === "string" ? custom.workingDirectory.trim() : undefined) ||
      (typeof custom?.cwd === "string" ? custom.cwd.trim() : undefined)
    if (!requestedCwd) return undefined

    const {
      placementIdentity,
      pooledSpawnAgentId,
      recordSpawnPlacementDecision,
      spawnPlacementFor,
    } = await import("@/lib/sandbox/spawn-placement-registry")
    const scopedPlacement = spawnPlacementFor(agentId, requestedCwd)
    const placementDigest = scopedPlacement ? placementIdentity(scopedPlacement) : null
    const rawLayeredEnv = custom?.layeredEnv
    const layeredEnv: Record<string, string> | undefined =
      rawLayeredEnv && typeof rawLayeredEnv === "object"
        ? await (async () => {
            const { isBlockedAgentEnvName, isValidAgentEnvName } =
              await import("@/lib/agent/agent-profile-policy")
            const out: Record<string, string> = {}
            for (const [k, v] of Object.entries(rawLayeredEnv as Record<string, unknown>)) {
              if (typeof v === "string" && isValidAgentEnvName(k) && !isBlockedAgentEnvName(k)) {
                out[k] = v
              }
            }
            return Object.keys(out).length > 0 ? out : undefined
          })()
        : undefined
    const envDigest = layeredEnv
      ? Object.entries(layeredEnv)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`)
          .join("\0")
      : null
    const rawSandboxOverride = custom?.sandboxPolicyOverride as
      ExternalAgentConfig["sandboxPolicy"] | undefined
    const effectiveSandboxPolicy: ExternalAgentConfig["sandboxPolicy"] | undefined =
      rawSandboxOverride
        ? (() => {
            const base = source.config.sandboxPolicy
            const netRank = (n: string | undefined) => (n === "off" ? 0 : n === "allowlist" ? 1 : 2)
            const baseNet = base?.network ?? "full"
            const overNet = rawSandboxOverride.network ?? "full"
            const network =
              netRank(overNet) < netRank(baseNet) ? rawSandboxOverride.network : base?.network
            const readableScope =
              base?.readableScope === "workspace" ||
              rawSandboxOverride.readableScope === "workspace"
                ? ("workspace" as const)
                : (rawSandboxOverride.readableScope ?? base?.readableScope)
            const baseAllow = base?.allowedHosts
            const overAllow = rawSandboxOverride.allowedHosts
            const allowedHosts =
              baseAllow && overAllow
                ? baseAllow.filter((d: string) => overAllow.includes(d))
                : (overAllow ?? baseAllow)
            return {
              ...base,
              ...rawSandboxOverride,
              ...(network ? { network } : {}),
              ...(readableScope ? { readableScope } : {}),
              ...(allowedHosts ? { allowedHosts } : {}),
            }
          })()
        : undefined
    const sandboxDigest = effectiveSandboxPolicy ? JSON.stringify(effectiveSandboxPolicy) : null
    const baseCwd = source.config.process.cwd?.trim()
    const normalize = (p: string | undefined) =>
      (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "") || ""
    const cwdDiffers = normalize(requestedCwd) !== normalize(baseCwd)
    const hasScopedPlacement = scopedPlacement !== undefined

    // Pool when workspace cwd differs from the base instance, a scoped runtime
    // placement exists, layered session/character/project env vars must be
    // injected, OR an inherited sandboxPolicy override tightens confinement
    // (F04/EXT01/F13/F14/F17).
    if (!cwdDiffers && !hasScopedPlacement && !layeredEnv && !effectiveSandboxPolicy)
      return undefined

    const keyParts = [placementDigest ?? "host"]
    if (envDigest) keyParts.push(`env:${envDigest}`)
    if (sandboxDigest) keyParts.push(`sbx:${sandboxDigest}`)
    const poolPlacementKey = keyParts.length > 1 ? keyParts.join("|") : placementDigest
    const poolId = pooledSpawnAgentId(agentId, requestedCwd, poolPlacementKey)
    const entry = await this.ensureWorkspacePoolInstance(
      source.config,
      poolId,
      requestedCwd,
      poolPlacementKey,
      scopedPlacement,
      layeredEnv,
      effectiveSandboxPolicy,
      recordSpawnPlacementDecision
    )
    entry.executions += 1
    entry.lastUsedAt = Date.now()
    const requestedSession =
      options?.sessionId ?? (typeof custom?.sessionId === "string" ? custom.sessionId : undefined)
    // A cold pool has no in-memory session yet. Let resolveExecutionSession
    // check resume support and cwd unless a sibling already owns this id.
    const owner = requestedSession ? this.sessionOwner(agentId, requestedSession) : agentId
    let routed = options
    if (options && owner !== agentId && owner !== poolId) {
      routed = {
        ...options,
        sessionId: undefined,
        ...(options.context && custom
          ? { context: { ...options.context, custom: { ...custom, sessionId: undefined } } }
          : {}),
      }
      const bound = personalEgressOptionsSource(options)
      if (bound) bindPersonalEgressOptions(routed, bound)
    }
    let released = false
    return {
      agentId: poolId,
      options: routed,
      release: () => {
        if (released) return
        released = true
        entry.executions = Math.max(0, entry.executions - 1)
        entry.lastUsedAt = Date.now()
      },
    }
  }

  private async ensureWorkspacePoolInstance(
    config: ExternalAgentConfig,
    poolId: string,
    cwd: string,
    placementDigest: string | null,
    scopedPlacement:
      import("@cognia/plugin-contract/types/sandbox/environment-spec").SandboxPlacement | undefined,
    layeredEnv: Record<string, string> | undefined,
    sandboxPolicyOverride: ExternalAgentConfig["sandboxPolicy"] | undefined,
    recordSpawnPlacementDecision: typeof import("@/lib/sandbox/spawn-placement-registry").recordSpawnPlacementDecision
  ) {
    if (!this.workspacePoolInstances.has(poolId) && !this.workspacePoolPreparing.has(poolId)) {
      const siblings = [...this.workspacePoolInstances.entries()]
        .filter(([, meta]) => meta.parentId === config.id && meta.executions === 0)
        .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)
      while (
        siblings.length > 0 &&
        [...this.workspacePoolInstances.values()].filter((m) => m.parentId === config.id).length >=
          ExternalAgentManager.MAX_WORKSPACE_POOL_PER_AGENT
      ) {
        const [evictId] = siblings.shift()!
        await this.removeAgent(evictId).catch(() => undefined)
      }

      const entry = {
        parentId: config.id,
        cwd,
        placementDigest,
        executions: 0,
        lastUsedAt: Date.now(),
      }
      this.workspacePoolInstances.set(poolId, entry)
      this.workspacePoolPreparing.set(
        poolId,
        (async () => {
          if (this.disposed || this.workspacePoolInstances.get(poolId) !== entry) return
          // `null` too: the pool's session processes must not look past it to
          // the configured agent's latest placement.
          recordSpawnPlacementDecision(poolId, undefined, scopedPlacement ?? null)
          try {
            const mergedEnv = layeredEnv
              ? { ...(config.process?.env ?? {}), ...layeredEnv }
              : config.process?.env
            await this.addAgent(
              {
                ...config,
                id: poolId,
                ...(sandboxPolicyOverride ? { sandboxPolicy: sandboxPolicyOverride } : {}),
                process: {
                  ...config.process!,
                  cwd,
                  ...(mergedEnv ? { env: mergedEnv } : {}),
                },
              },
              { connect: false }
            )
            if (this.disposed || this.workspacePoolInstances.get(poolId) !== entry) {
              await this.removeAgent(poolId).catch(() => undefined)
            }
          } catch (error) {
            await this.removeAgent(poolId).catch(() => undefined)
            throw error
          }
        })().finally(() => this.workspacePoolPreparing.delete(poolId))
      )
    }
    await this.workspacePoolPreparing.get(poolId)
    const entry = this.workspacePoolInstances.get(poolId)
    if (!entry) throw new Error("External agent was removed during workspace pool preparation")
    return entry
  }

  private async bindSandboxToolHostLeases(
    agentId: string,
    options?: ExternalAgentExecutionOptions
  ): Promise<() => void> {
    const leaseIds = options?.context?.custom?.sandboxToolHostLeaseIds
    if (leaseIds === undefined) return () => {}
    const { spawnPlacementFor, acquireSpawnToolHostLeases } =
      await import("@/lib/sandbox/spawn-placement-registry")
    const placement = placementWithToolHostLeases(spawnPlacementFor(agentId), leaseIds)
    return acquireSpawnToolHostLeases(agentId, placement!.hostedToolHostLeaseIds!)
  }

  /**
   * The instance that runs a session addressed through its configured agent:
   * a gateway task by its public id, or an isolated instance that holds it.
   */
  private sessionTarget(
    agentId: string,
    sessionId: string
  ): { agentId: string; sessionId: string } {
    const parsed = parseGatewaySessionId(sessionId)
    if (!parsed) return { agentId: this.sessionOwner(agentId, sessionId), sessionId }
    const childId = `gateway-task-${parsed.taskId}`
    if (this.gatewayTasks.get(childId)?.parentId !== agentId)
      throw new Error("Gateway task is not active")
    return { agentId: childId, sessionId: parsed.nativeSessionId }
  }

  /** The isolated or workspace-pooled instance of `agentId` that holds a native session, else `agentId`. */
  private sessionOwner(agentId: string, sessionId: string): string {
    for (const [childId, child] of this.isolatedInstances)
      if (child.parentId === agentId && this.holdsSession(childId, sessionId)) return childId
    for (const [poolId, entry] of this.workspacePoolInstances)
      if (entry.parentId === agentId && this.holdsSession(poolId, sessionId)) return poolId
    return agentId
  }

  private holdsSession(agentId: string, sessionId: string): boolean {
    return Boolean(
      this.adapters.get(agentId)?.getSession(sessionId) ??
      this.instances.get(agentId)?.sessions.get(sessionId)
    )
  }

  private async prepareGatewayExecution(
    agentId: string,
    options?: PermissionBoundExternalExecutionOptions,
    prompt?: string,
    personal = false
  ) {
    const source = this.instances.get(agentId)
    if (!source) throw new Error(`Agent not found: ${agentId}`)
    let binding = gatewayBindingFor(source.config, options)
    if (!binding) {
      if (options?.resetExternalSession !== true && parseGatewaySessionId(options?.sessionId))
        throw new Error("A gateway task must resume with its Cognia model binding")
      return undefined
    }
    const support = cogniaGatewaySupport(source.config)
    if (!support.supported)
      throw new Error("This external agent does not support isolated Cognia gateway tasks")
    const traits = GATEWAY_RUNTIME_TRAITS[support.runtime]
    const plane = externalAgentProcessPlane(PROCESS_PLANE_COMMANDS.spawn)
    if (!plane.ok) throw new Error("Cognia gateway tasks require an available process host")
    const { spawnPlacementFor, registerSpawnPlacement, clearSpawnPlacement } =
      await import("@/lib/sandbox/spawn-placement-registry")
    const taskCwd = this.buildSessionOptions(source, options).cwd
    const placement = spawnPlacementFor(agentId, taskCwd)
    if (options?.signal?.aborted) throw new Error("External agent execution was aborted")
    const custom = options?.context?.custom
    const childPlacement = placementWithToolHostLeases(placement, custom?.sandboxToolHostLeaseIds)
    // A Host-run turn names the paired device it runs for; the task's native
    // history belongs to that device alone.
    const originDeviceId =
      typeof custom?.callerDeviceId === "string" && custom.callerDeviceId
        ? custom.callerDeviceId
        : null
    const reset = options?.resetExternalSession === true
    // Only an id the caller names is a demand to continue that session. A
    // reset discards every hint, including one the caller also supplied.
    const explicitId = reset
      ? undefined
      : (options?.sessionId ??
        (typeof custom?.sessionId === "string" ? custom.sessionId : undefined))
    if (explicitId && !parseGatewaySessionId(explicitId))
      throw new Error(
        "Start a new task to switch an existing external session to the Cognia gateway"
      )
    // The conversation's own earlier task is a hint, never a native session:
    // a native id cannot continue on a Cognia model, so it starts a new task.
    const previousId =
      explicitId ??
      (!reset && typeof custom?.chatSessionId === "string"
        ? (this.resolveConversationSessionId(agentId, custom.chatSessionId, {
            kind: "gateway",
            originDeviceId,
          }) ?? undefined)
        : undefined)
    let previous = parseGatewaySessionId(previousId)
    const previousMetadata = previousId ? source.sessions.get(previousId)?.metadata : undefined
    const recordedDevice = previousMetadata?.cogniaGatewayOriginDeviceId
    if (previous && recordedDevice !== undefined && recordedDevice !== originDeviceId)
      throw new Error("This task belongs to another device; start a new task")
    let rebind = false
    if (previous?.binding) {
      const unchanged =
        binding.providerId === previous.binding.providerId &&
        binding.modelId === previous.binding.modelId &&
        (binding.accountId === undefined || binding.accountId === previous.binding.accountId)
      if (unchanged) binding = previous.binding
      else if (options?.rebind === true) {
        // In-task rebind: same owner, device and runtime, new Cognia model.
        // The native host enforces the same rule on the retained binding.
        const recordedRuntime = previousMetadata?.cogniaGatewayRuntime
        if (recordedRuntime !== undefined && recordedRuntime !== support.runtime)
          throw new Error("This task belongs to another agent runtime; start a new task")
        rebind = true
      } else if (!explicitId) previous = undefined
      else throw new Error("This task is bound to a different model or account; start a new task")
    }
    const taskConfig = await prepareExternalAgentTaskConfig({
      ...source.config,
      process: {
        ...source.config.process!,
        cwd: taskCwd,
      },
    })
    const callRoles = normalizeAgentModelRoleOverrides(options?.modelRoles) ?? undefined
    const configRoles = configModelRolesApply(
      normalizeCogniaModelBinding(source.config.cogniaModel),
      options?.cogniaModel === undefined
        ? undefined
        : normalizeCogniaModelBinding(options.cogniaModel)
    )
      ? (normalizeAgentModelRoleOverrides(source.config.modelRoles) ?? undefined)
      : undefined
    // The same model facts the editors and the Host validate sub-task models against.
    const facts =
      callRoles || configRoles ? await resolveGatewayModelFacts(binding!.providerId) : undefined
    // After the lease, the account it resolved has its own model metadata,
    // which the task's launch files are built from; judge reasoning by it.
    const compilePlan = (leased?: Record<string, { supportsReasoning?: boolean }>) => {
      const supportsReasoning = facts?.modelSupportsReasoning
      const result = compileTaskModelPlan({
        primary: binding!,
        explicitModels: nativeSubagentModelBindings(taskConfig, binding!),
        slots: gatewayModelSlots(taskConfig),
        layers: [
          { source: "call", overrides: callRoles },
          { source: "config", overrides: configRoles },
        ],
        ...(supportsReasoning
          ? {
              modelSupportsReasoning: (modelId: string) =>
                leased?.[modelId]
                  ? leased[modelId].supportsReasoning === true
                  : supportsReasoning(modelId),
            }
          : {}),
        ...(facts?.modelEffortValues ? { modelEffortValues: facts.modelEffortValues } : {}),
      })
      if (!result.ok)
        throw new Error(
          `Task model plan refused: ${result.reason}${result.slot ? ` (${result.slot})` : ""}`
        )
      return Object.keys(result.plan.slots).length || result.plan.allowedSpawnModels !== undefined
        ? result.plan
        : undefined
    }
    let modelPlan = compilePlan()
    // A rebind re-points the task at a new primary, which the plan derives from;
    // the reminted lease carries the new plan. Otherwise a changed plan is a new task.
    // Only a task this process recorded can be compared: session metadata is
    // not persisted, so after a restart the task resumes on the current plan,
    // as the device and runtime checks above also accept an unknown record.
    if (
      previous &&
      previousMetadata !== undefined &&
      !rebind &&
      previousMetadata.cogniaModelPlanFingerprint !== modelPlan?.fingerprint
    )
      throw new Error("This task runs on different sub-task models; start a new task")
    const transcript = traits.continuity === "transcript"
    const suppliedHistory = custom?.conversationHistory
    const storedHistory = previous ? previousMetadata?.cogniaGatewayHistory : undefined
    const continuationHistory =
      typeof suppliedHistory === "string" && suppliedHistory.trim()
        ? suppliedHistory
        : typeof storedHistory === "string"
          ? storedHistory
          : ""
    if (transcript && prompt !== undefined && options?.completePrompt) {
      // Asked here and not with the session: this task opens one per turn, and
      // its stored history has to hold what the prompt carries.
      prompt = await options.completePrompt(prompt, {
        continued: Boolean(previous && continuationHistory.trim()),
      })
    } else if (transcript && previous && !continuationHistory.trim()) {
      throw new Error(
        "Continuing this Cognia task requires the preserved Cognia conversation transcript"
      )
    }
    let turnResponse = ""
    let hasTurnResponse = false
    const taskId = previous?.taskId ?? crypto.randomUUID()
    const childId = `gateway-task-${taskId}`
    const reservationKey =
      typeof custom?.chatSessionId === "string"
        ? `${agentId}:chat:${custom.chatSessionId}`
        : childId
    if (this.gatewayTasks.has(childId) || this.gatewayPreparing.has(reservationKey))
      throw new Error("This gateway task already has an active run")
    this.gatewayPreparing.add(reservationKey)
    let lease: Awaited<
      ReturnType<
        typeof import("@/lib/gateway/mint-session-ticket").prepareExternalAgentGatewayRoute
      >
    >
    let gatewayRevokeRouteTicket: typeof import("@/lib/tauri/gateway").gatewayRevokeRouteTicket
    try {
      const { prepareExternalAgentGatewayRoute } = await import("@/lib/gateway/mint-session-ticket")
      ;({ gatewayRevokeRouteTicket } = await import("@/lib/tauri/gateway"))
      const ceiling = options?.gatewayTicketBudget
      lease = await prepareExternalAgentGatewayRoute({
        ...binding,
        ...(modelPlan
          ? {
              modelPlan: {
                additionalModels: modelPlan.models.filter(
                  (model) => model !== modelPlan!.primaryModelId
                ),
                modelBindings: modelPlan.bindings
                  ? Object.fromEntries(
                      Object.entries(modelPlan.bindings).map(([selector, selected]) => [
                        selector,
                        selected.modelId,
                      ])
                    )
                  : {},
                ...(modelPlan.bindings ? { bindings: modelPlan.bindings } : {}),
              },
            }
          : {}),
        sessionId: taskId,
        ingressProtocol: traits.ingress,
        originDeviceId,
        ...(ceiling && (ceiling.maxTokens !== undefined || ceiling.maxRequests !== undefined)
          ? {
              budget: {
                ...(ceiling.maxTokens !== undefined ? { maxTokens: ceiling.maxTokens } : {}),
                ...(ceiling.maxRequests !== undefined ? { maxRequests: ceiling.maxRequests } : {}),
              },
            }
          : {}),
        signal: options?.signal,
      })
    } catch (error) {
      this.gatewayPreparing.delete(reservationKey)
      throw error
    }
    binding = lease.binding
    const ownerAccountId = lease.ownerAccountId ?? null
    // Recorded on every public session so a later resume or rebind can be
    // checked against the task's owner, device and runtime before any spend.
    const publishSession = (
      session: ExternalAgentSession,
      extra?: Record<string, unknown>
    ): string => {
      const publicId = gatewaySessionId(taskId, session.id, binding ?? undefined)
      // The conversation that owns the task survives a resume whose native
      // session came back without Cognia's metadata.
      let conversation = source.sessions.get(publicId)?.metadata?.cogniaSessionId
      // A rebind re-encodes the same native session under its new binding;
      // the id naming the old binding must not stay resolvable beside it.
      for (const [id, existing] of source.sessions) {
        if (id === publicId || !id.startsWith("cognia-gateway:")) continue
        let parsed: ReturnType<typeof parseGatewaySessionId>
        try {
          parsed = parseGatewaySessionId(id)
        } catch {
          continue
        }
        if (parsed?.taskId !== taskId || parsed.nativeSessionId !== session.id) continue
        conversation ??= existing.metadata?.cogniaSessionId
        source.sessions.delete(id)
      }
      source.sessions.set(publicId, {
        ...session,
        id: publicId,
        metadata: {
          ...(conversation !== undefined ? { cogniaSessionId: conversation } : {}),
          ...session.metadata,
          cogniaModel: binding,
          cogniaModelPlanFingerprint: modelPlan?.fingerprint,
          cogniaGatewayTask: taskId,
          cogniaGatewayRuntime: support.runtime,
          cogniaGatewayOwnerAccountId: ownerAccountId,
          cogniaGatewayOriginDeviceId: originDeviceId,
          ...extra,
        },
      })
      return publicId
    }
    let releasePromise: Promise<boolean> | undefined
    let childAdapter: ProtocolAdapter | undefined
    // The gateway books each of this task's requests; this is how those rows
    // find the conversation's workspace.
    const releaseAttribution =
      typeof custom?.chatSessionId === "string" && custom.chatSessionId
        ? registerGatewayTaskAttribution(taskId, { chatSessionId: custom.chatSessionId })
        : undefined
    // Resolves true once the ticket is revoked: nothing can spend on it after.
    const release = (): Promise<boolean> =>
      (releasePromise ??= (async () => {
        // Revoke first, so even a stuck child cannot keep spending while teardown runs.
        const revoked = await (
          lease.revoke ? lease.revoke() : gatewayRevokeRouteTicket(lease.ticketId)
        ).then(
          () => true,
          (error) => {
            externalAgentManagerLogger.warn("Gateway task ticket revocation failed", {
              ticketId: lease.ticketId,
              error: this.normalizeErrorMessage(error),
            })
            return false
          }
        )
        releaseAttribution?.()
        const child = this.instances.get(childId)
        for (const session of child?.sessions.values() ?? []) {
          publishSession(
            session,
            transcript
              ? {
                  cogniaGatewayHistory:
                    hasTurnResponse && prompt !== undefined
                      ? [continuationHistory, `User: ${prompt}`, `Assistant: ${turnResponse}`]
                          .filter(Boolean)
                          .join("\n\n")
                      : continuationHistory,
                }
              : undefined
          )
        }
        if (child && this.instances.get(agentId) === source) {
          if (child.lastRunSnapshot) {
            source.lastRunSnapshot = { ...child.lastRunSnapshot }
          }
          if (child.validity?.negotiation) {
            source.validity = {
              ...(source.validity ?? {
                executable: true,
                source: "execution" as const,
                checkedAt: new Date(),
                sessionExtensions: child.validity.sessionExtensions,
              }),
              negotiation: child.validity.negotiation,
            }
          }
          if (child.lastRunSnapshot || child.validity?.negotiation) {
            this.emitLifecycleEvent(agentId, source)
          }
        }
        await this.removeAgent(childId)
        if (childPlacement && spawnPlacementFor(childId) === childPlacement)
          clearSpawnPlacement(childId)
        this.gatewayTasks.delete(childId)
        this.gatewayPreparing.delete(reservationKey)
        return revoked
      })().catch((error) => {
        // Retain ownership and allow a later stop/delete to retry failed teardown.
        releasePromise = undefined
        throw error
      }))
    this.gatewayTasks.set(childId, { parentId: agentId, taskId, release })
    try {
      if (this.instances.get(agentId) !== source)
        throw new Error("External agent was removed during task preparation")
      const { useSettingsStore } = await import("@/stores/settings")
      // The headless Node backend has no renderer settings; its lease carries the
      // model facts the launch needs, so the settings are only a fallback for
      // metadata the lease does not have.
      const settings =
        useSettingsStore.getState().settings ??
        (isHeadlessHost() ? { providerSettings: {}, customProviders: [] } : null)
      if (!settings) throw new Error("Settings are not loaded")
      lease.assertCurrent?.()
      if (rebind) {
        const recordedOwner = previousMetadata?.cogniaGatewayOwnerAccountId
        if (recordedOwner !== undefined && recordedOwner !== ownerAccountId)
          throw new Error("This task is bound to a different model or account; start a new task")
      }
      modelPlan = compilePlan(lease.modelMetadataById)
      const liveTask = this.gatewayTasks.get(childId)
      if (liveTask) {
        liveTask.allowedModels = modelPlan?.models ?? [binding.modelId]
        liveTask.planFingerprint = modelPlan?.fingerprint
      }
      const prepared = buildGatewayTaskConfig({
        config: taskConfig,
        taskId,
        ...lease,
        modelPlan,
        settings,
        originDeviceId,
        rebind,
      })
      if (childPlacement?.workspace && typeof custom?.chatSessionId === "string") {
        // Admission captures these owner-declared origin references exactly once.
        // The Host mints independent source/run authority before spawning.
        const { recordDeliverySourceHost } = await import("@/lib/sandbox/delivery-source-hosts")
        const assertSourceHost = await recordDeliverySourceHost(custom.chatSessionId)
        lease.assertCurrent?.()
        assertSourceHost()
        prepared.config.process!.env = {
          ...prepared.config.process!.env,
          COGNIA_DELIVERY_SOURCE: JSON.stringify({
            conversationId: custom.chatSessionId,
            originRunRef:
              typeof custom.deliveryOriginRunRef === "string"
                ? custom.deliveryOriginRunRef
                : crypto.randomUUID(),
          }),
        }
      }
      if (taskCwd) prepared.config.process!.cwd = taskCwd
      // A marked turn's task reaches only the Host's own services: its
      // gateway and the tool host servers it is handed.
      let toolHostServers: AcpMcpServerHttp[] | undefined
      if (personal) {
        const { isToolHostMcpServer } = await import("./session/renderer-tool-host")
        toolHostServers = (
          Array.isArray(custom?.mcpServers) ? (custom.mcpServers as AcpMcpServerConfig[]) : []
        ).filter(isToolHostMcpServer)
        prepared.config.process!.env = {
          ...prepared.config.process!.env,
          ...engineLaunchProfileEnv({
            kind: "personal",
            key: `task-${taskId}`,
            loopbackPorts: [
              ...new Set(
                [lease.endpoint, ...toolHostServers.map((server) => server.url)].map((url) =>
                  Number(new URL(url).port)
                )
              ),
            ],
          }),
        }
      }
      if (spawnPlacementFor(agentId, taskCwd) !== placement)
        throw new Error("Agent runtime environment changed during task preparation")
      if (childPlacement) registerSpawnPlacement(childId, childPlacement)
      await this.addAgent(prepared.config, { connect: false })
      childAdapter = this.adapters.get(childId)
      const mapEvent = (event: ExternalAgentEvent): ExternalAgentEvent => {
        if (transcript && event.type === "message_delta" && event.delta.type === "text") {
          turnResponse += event.delta.text
          hasTurnResponse = true
        }
        let mapped = event.sessionId
          ? { ...event, sessionId: gatewaySessionId(taskId, event.sessionId, binding ?? undefined) }
          : event
        if (mapped.type === "elicitation_request") {
          mapped = {
            ...mapped,
            request: {
              ...mapped.request,
              id: gatewaySessionId(taskId, String(mapped.request.id)),
              ...(mapped.request.sessionId
                ? {
                    sessionId: gatewaySessionId(
                      taskId,
                      mapped.request.sessionId,
                      binding ?? undefined
                    ),
                  }
                : {}),
            },
          }
        } else if (mapped.type === "permission_request" && mapped.request.sessionId) {
          mapped = {
            ...mapped,
            request: {
              ...mapped.request,
              sessionId: gatewaySessionId(taskId, mapped.request.sessionId, binding ?? undefined),
            },
          }
        }
        if (event.sessionId) {
          const session = childAdapter?.getSession?.(event.sessionId)
          if (session) publishSession(session)
        }
        this.emitEvent(agentId, mapped)
        return mapped
      }
      const abort = () => {
        void release().catch((error) =>
          externalAgentManagerLogger.warn("Gateway task abort cleanup failed", {
            error: this.normalizeErrorMessage(error),
          })
        )
      }
      options?.signal?.addEventListener("abort", abort, { once: true })
      lease.signal?.addEventListener("abort", abort, { once: true })
      if (options?.signal?.aborted || lease.signal?.aborted) {
        await release()
        throw new Error("External agent execution was aborted")
      }
      return {
        agentId: childId,
        taskId,
        binding,
        mapEvent,
        /** What the task's own turn is asked. */
        prompt,
        recordResult: (response: string) => {
          turnResponse = response
          hasTurnResponse = true
        },
        options: {
          ...options,
          signal: lease.signal
            ? options?.signal
              ? AbortSignal.any([options.signal, lease.signal])
              : lease.signal
            : options?.signal,
          cogniaModel: null,
          resetExternalSession: undefined,
          rebind: undefined,
          ...(transcript ? { completePrompt: undefined } : {}),
          sessionId: transcript ? undefined : previous?.nativeSessionId,
          // `undefined` also drops a native model the caller named: the task
          // route alone selects the model.
          model: prepared.model,
          context: {
            ...options?.context,
            custom: {
              ...custom,
              ...(toolHostServers ? { mcpServers: toolHostServers } : {}),
              sessionId: transcript ? undefined : previous?.nativeSessionId,
              ...(transcript && continuationHistory
                ? { conversationHistory: continuationHistory }
                : {}),
            },
          },
          onEvent: options?.onEvent
            ? (event: ExternalAgentEvent) => options.onEvent?.(mapEvent(event))
            : undefined,
        } as PermissionBoundExternalExecutionOptions,
        /** True when the task's ticket was revoked. */
        release: async () => {
          options?.signal?.removeEventListener("abort", abort)
          lease.signal?.removeEventListener("abort", abort)
          const revoked = await release()
          // A connection that was already pending when abort removed the child
          // may complete afterwards. Close that captured adapter as well.
          if (childAdapter?.isConnected()) await childAdapter.disconnect()
          return revoked
        },
      }
    } catch (error) {
      await release()
      throw error
    }
  }

  private constructor(config: ExternalAgentManagerConfig = {}) {
    this.config = { ...DEFAULT_MANAGER_CONFIG, ...config }

    // Register default protocol adapters
    this.registerDefaultAdapters()

    // Start health check if interval is set
    if (this.config.healthCheckInterval > 0) {
      this.startHealthCheck()
    }

    // Reconcile a dead process back to the instance state proactively, instead
    // of waiting for the next health-check tick (which left the panel showing a
    // dead agent as "connected"). See `shouldReconcileExitToDisconnected`.
    this.subscribeToProcessExits()
    this.recordSandboxReceipts()
  }

  /**
   * File every sandboxed run's receipt (ADR-0269 C8) from the moment the
   * manager exists, whether or not anything showing receipts is open. Desktop
   * only, as the exit subscription is.
   */
  private recordSandboxReceipts(): void {
    if (!isTauri()) return
    this.sandboxReceiptsUnlisten = startSandboxReceiptRecorder({
      placements: (handler) => onExternalAgentSandboxEvent("external-agent://placement", handler),
      receipts: (handler) =>
        onExternalAgentSandboxEvent("external-agent://sandbox-receipt", handler),
    })
    this.sandboxReceiptsUnlisten.catch((error: unknown) => {
      externalAgentManagerLogger.warn("Sandbox receipts are not being recorded", { error })
    })
  }

  /**
   * Subscribe once to the native `external-agent://exit` channel so a process
   * death is mirrored into `instance.connectionStatus`. No-op off desktop.
   */
  private subscribeToProcessExits(): void {
    if (!isTauri()) return
    this.processExitUnlisten = onExternalAgentExit((event) => {
      // Adapter listeners receive the same event and synchronously move their
      // transport to disconnected/reconnecting. Reconcile in the next
      // microtask so listener registration order cannot produce a false
      // "still connected" decision.
      queueMicrotask(() => {
        void this.handleProcessExit(event.agentId)
      })
    })
  }

  /**
   * A spawned external-agent process exited. Reconcile an established link to
   * `disconnected`, then reconnect through the manager's existing retry path.
   * Guards skip intentional stops, in-flight adapter reconnects, and adapters
   * that already self-healed.
   */
  private async handleProcessExit(agentId: string): Promise<void> {
    const gatewayTask = this.gatewayTasks.get(agentId)
    if (gatewayTask) {
      await gatewayTask.release()
      return
    }
    const instance = this.instances.get(agentId)
    const adapter = this.adapters.get(agentId)
    if (!instance || !adapter) {
      for (const [parentId, candidate] of this.adapters) {
        const handler = protocolAdapterRegistry.runtimePolicy(
          this.instances.get(parentId)?.config.protocol
        ).handleProcessExit
        const retired = await handler?.(candidate, agentId)
        if (!retired) continue
        const parent = this.instances.get(parentId)
        for (const sessionId of retired) parent?.sessions.delete(sessionId)
        return
      }
      return
    }
    if (this.intentionalProcessStops.has(agentId)) return
    if (adapter.connectionStatus === "connecting" || adapter.connectionStatus === "reconnecting") {
      return
    }
    if (!shouldReconcileExitToDisconnected(instance.connectionStatus, adapter.isConnected())) {
      return
    }
    this.updateInstanceState(agentId, instance, {
      connectionStatus: "disconnected",
      status: "idle",
    })
    this.detachSessionEvents(agentId)
    this.endSessionHooks(agentId, liveExternalAgentHookSessions(agentId), "process_exit")
    instance.sessions.clear()
    // The adapter keeps its own copy, and `disconnect()` is not on this path,
    // so without this the reconnect leaves ids from the dead process visible
    // to `liveSessions` and reuses one instead of opening a session. Adapters
    // without a session registry (plugin adapters predating ADR-0217) keep
    // nothing the manager reads after `instance.sessions` is cleared.
    adapter.forgetSessions?.()

    if (!this.config.autoReconnect || !instance.config.enabled) {
      return
    }

    externalAgentManagerLogger.warn("External agent process exited, reconnecting", { agentId })
    try {
      await this.connect(agentId)
    } catch (error) {
      // `connect()` already records the terminal error/validity state after
      // exhausting the configured retry policy; this log preserves context.
      externalAgentManagerLogger.error("External agent process reconnect failed", error, {
        agentId,
      })
    }
  }

  // ==========================================================================
  // ACP-specific helpers (optional)
  // ==========================================================================

  async respondToPermission(
    agentId: string,
    sessionId: string,
    response: AcpPermissionResponse
  ): Promise<void> {
    ;({ agentId, sessionId } = this.sessionTarget(agentId, sessionId))
    const adapter = this.adapters.get(agentId)
    if (!adapter) {
      throw new Error(`Agent not found: ${agentId}`)
    }
    await adapter.respondToPermission(sessionId, response)
  }

  async setSessionMode(
    agentId: string,
    sessionId: string,
    modeId: AcpPermissionMode
  ): Promise<void> {
    ;({ agentId, sessionId } = this.sessionTarget(agentId, sessionId))
    const adapter = this.adapters.get(agentId)
    if (!adapter?.setSessionMode) {
      throw new Error("Agent does not support session mode changes")
    }
    await adapter.setSessionMode(sessionId, modeId)
  }

  private sessionOperationTarget(agentId: string, sessionId: string) {
    const target = this.sessionTarget(agentId, sessionId)
    const adapter = this.adapters.get(target.agentId)
    const instance = this.instances.get(target.agentId)
    if (!adapter || !instance) throw new Error(`Agent not found: ${agentId}`)
    if (!adapter.getSession(target.sessionId)) throw new Error(`Session not found: ${sessionId}`)
    return { ...target, adapter, instance }
  }

  async getNativeSubagents(agentId: string, sessionId: string) {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.getNativeSubagents) return undefined
    const snapshot = await target.adapter.getNativeSubagents(target.sessionId)
    const task = this.gatewayTasks.get(target.agentId)
    return task
      ? {
          ...snapshot,
          planFingerprint: task.planFingerprint,
          models: snapshot.models.filter((model) => task.allowedModels?.includes(model.id)),
        }
      : snapshot
  }

  private gooseSessionTarget(agentId: string, sessionId: string) {
    const target = this.sessionOperationTarget(agentId, sessionId)
    return { ...target, controls: protocolAdapterRegistry.nativeChildControls(target.adapter) }
  }

  async listGooseChildren(agentId: string, sessionId: string): Promise<string[] | undefined> {
    const target = this.gooseSessionTarget(agentId, sessionId)
    return target.controls?.listChildren(target.sessionId)
  }

  async inspectGooseChild(agentId: string, sessionId: string, childId: string) {
    const target = this.gooseSessionTarget(agentId, sessionId)
    if (!target.controls) throw new Error("Goose child inspection unsupported")
    return target.controls.inspect(target.sessionId, childId)
  }

  async prepareGooseRecovery(agentId: string, sessionId: string, childId: string) {
    const target = this.gooseSessionTarget(agentId, sessionId)
    if (!target.controls) throw new Error("Goose child recovery unsupported")
    return target.controls.recoveryPrompt(target.sessionId, childId)
  }

  async changeNativeSubagentModel(
    agentId: string,
    sessionId: string,
    request: import("@cognia/agent-contracts/session-operations").ExternalAgentNativeSubagentModelChange
  ) {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.changeNativeSubagentModel)
      throw new Error("Native subagent control unsupported")
    const task = this.gatewayTasks.get(target.agentId)
    if (task) {
      if (!task.allowedModels?.includes(request.modelId)) throw new Error("model-not-allowed")
      if (task.planFingerprint !== request.expectedPlanFingerprint)
        throw new Error("stale-model-plan")
    }
    return target.adapter.changeNativeSubagentModel(target.sessionId, request)
  }

  async getSessionOperationCapabilities(
    agentId: string,
    sessionId: string
  ): Promise<ExternalAgentSessionOperationCapabilities> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    const advertised = await target.adapter.getSessionOperationCapabilities?.(target.sessionId)
    return resolveSessionOperationCapabilities(target.adapter, advertised)
  }

  async refreshSessionCommands(agentId: string, sessionId: string): Promise<AcpAvailableCommand[]> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.refreshSessionCommands)
      throw new Error("Agent does not support command discovery")
    const commands = await target.adapter.refreshSessionCommands(target.sessionId)
    const session = target.adapter.getSession(target.sessionId)
    if (session) {
      session.metadata = { ...session.metadata, availableCommands: commands }
      target.instance.sessions.set(session.id, session)
    }
    // Subscribing adapters publish the same update themselves, including during
    // extension-driven refreshes. Synthesize it only for request-only adapters.
    if (!target.adapter.subscribeSessionEvents)
      this.emitEvent(target.agentId, {
        type: "commands_update",
        sessionId: target.sessionId,
        commands,
        timestamp: new Date(),
      })
    return commands
  }

  async executeSessionCommand(
    agentId: string,
    sessionId: string,
    command: string
  ): Promise<ExternalAgentSessionInputAcceptance> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.executeSessionCommand)
      throw new Error("Agent does not support live commands")
    await this.enforceSessionContentPolicy(target.adapter, target.sessionId, command)
    return target.adapter.executeSessionCommand(target.sessionId, command)
  }

  async enqueueSessionInput(
    agentId: string,
    sessionId: string,
    input: ExternalAgentSessionInput,
    mode: ExternalAgentSessionInputMode
  ): Promise<ExternalAgentSessionInputAcceptance> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.enqueueSessionInput) throw new Error("Agent does not support queued input")
    await this.enforceSessionContentPolicy(target.adapter, target.sessionId, input)
    return target.adapter.enqueueSessionInput(target.sessionId, input, mode)
  }

  async clearSessionInputQueue(
    agentId: string,
    sessionId: string
  ): Promise<ExternalAgentSessionInputQueue> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.clearSessionInputQueue)
      throw new Error("Agent does not support clearing input queues")
    return target.adapter.clearSessionInputQueue(target.sessionId)
  }

  async setSessionQueuePolicy(
    agentId: string,
    sessionId: string,
    policy: ExternalAgentSessionQueuePolicy
  ): Promise<void> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.setSessionQueuePolicy)
      throw new Error("Agent does not support queue policy changes")
    await target.adapter.setSessionQueuePolicy(target.sessionId, policy)
  }

  async setSessionRuntimeControls(
    agentId: string,
    sessionId: string,
    controls: ExternalAgentSessionRuntimeControls
  ): Promise<void> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.setSessionRuntimeControls)
      throw new Error("Agent does not support runtime controls")
    await target.adapter.setSessionRuntimeControls(target.sessionId, controls)
  }

  async getSessionRuntimeState(
    agentId: string,
    sessionId: string
  ): Promise<ExternalAgentSessionRuntimeState> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.getSessionRuntimeState)
      throw new Error("Agent does not support runtime state")
    return target.adapter.getSessionRuntimeState(target.sessionId)
  }

  async abortSessionRetry(agentId: string, sessionId: string): Promise<void> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.abortSessionRetry)
      throw new Error("Agent does not support stopping retries")
    await target.adapter.abortSessionRetry(target.sessionId)
  }

  async getSessionEntries(
    agentId: string,
    sessionId: string,
    since?: string
  ): Promise<ExternalAgentSessionEntry[]> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.getSessionEntries) throw new Error("Agent does not support session entries")
    return target.adapter.getSessionEntries(target.sessionId, since)
  }

  async getSessionTree(agentId: string, sessionId: string): Promise<ExternalAgentSessionTree> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.getSessionTree) throw new Error("Agent does not support session trees")
    return target.adapter.getSessionTree(target.sessionId)
  }

  async cloneSession(
    agentId: string,
    sessionId: string,
    options?: SessionCreateOptions
  ): Promise<ExternalAgentSession> {
    // Gateway sessions require their own ticket/lease lifecycle, not a native clone.
    if (parseGatewaySessionId(sessionId))
      throw new Error("Gateway sessions cannot be cloned natively")
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.cloneSession) throw new Error("Agent does not support session cloning")
    const releaseCapacity = await this.ensureSessionCapacity(target.agentId)
    try {
      const cloned = await target.adapter.cloneSession(target.sessionId, options)
      target.instance.sessions.set(cloned.id, cloned)
      this.attachSessionEvents(target.agentId, cloned.id)
      return cloned
    } finally {
      releaseCapacity()
    }
  }

  async renameSession(agentId: string, sessionId: string, name: string): Promise<void> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.renameSession) throw new Error("Agent does not support session renaming")
    await target.adapter.renameSession(target.sessionId, name)
    const session = target.adapter.getSession(target.sessionId)
    if (session) target.instance.sessions.set(session.id, session)
  }

  async archiveSession(agentId: string, sessionId: string): Promise<void> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.archiveSession) throw new Error("Agent does not support archiving sessions")
    await target.adapter.archiveSession(target.sessionId)
    const session = target.adapter.getSession(target.sessionId)
    if (session) target.instance.sessions.set(session.id, session)
    else target.instance.sessions.delete(target.sessionId)
    this.detachSessionEvents(target.agentId, target.sessionId)
  }

  async unarchiveSession(agentId: string, sessionId: string): Promise<void> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.unarchiveSession)
      throw new Error("Agent does not support unarchiving sessions")
    await target.adapter.unarchiveSession(target.sessionId)
    const session = target.adapter.getSession(target.sessionId)
    if (session) target.instance.sessions.set(session.id, session)
    this.attachSessionEvents(target.agentId, target.sessionId)
  }

  async exportSessionHtml(
    agentId: string,
    sessionId: string
  ): Promise<ExternalAgentSessionHtmlExport> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.exportSessionHtml) throw new Error("Agent does not support HTML export")
    return target.adapter.exportSessionHtml(target.sessionId)
  }

  async executeSessionShell(
    agentId: string,
    sessionId: string,
    command: string,
    options: ExternalAgentSessionShellOptions
  ): Promise<ExternalAgentSessionShellResult> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.executeSessionShell)
      throw new Error("Agent does not support native shell execution")
    await this.enforceSessionContentPolicy(target.adapter, target.sessionId, command)
    const sessionCwd = target.adapter.getSession(target.sessionId)?.metadata?.cwd
    let deniedReason = "Native shell execution was blocked by policy"
    const gate = await gateExternalAgentPermission(
      {
        agentId: target.agentId,
        sessionId: target.sessionId,
        agentKind: "external",
        agentRef: target.agentId,
        managedEvents: this.managedEventsByAgent.get(target.agentId),
        nativeClaudeSettings: this.nativeClaudeSettingsForConfig(target.instance.config),
        cwd: typeof sessionCwd === "string" ? sessionCwd : target.instance.config.process?.cwd,
      },
      {
        type: "permission_request",
        sessionId: target.sessionId,
        timestamp: new Date(),
        request: {
          id: `native-shell:${target.sessionId}`,
          // The person ran it: no one is asked, so only PreToolUse decides.
          hookCheck: true,
          kind: "execute",
          rawInput: { command },
          toolInfo: {
            id: "bash",
            name: "bash",
            description: "Run shell",
            parameters: { type: "object" },
          },
        },
      },
      async (_requestId, reason) => {
        deniedReason = reason
      },
      (notice) =>
        this.emitEvent(target.agentId, {
          type: "hook_fire",
          sessionId: target.sessionId,
          timestamp: new Date(),
          ...notice,
        })
    )
    // A preflight: no native request exists yet, so the deny is this throw.
    if (gate !== "allowed") throw new Error(deniedReason)
    await this.enforceSessionContentPolicy(target.adapter, target.sessionId, command)
    const ownerKey = JSON.stringify([target.agentId, target.sessionId])
    this.sessionShellApprovals.add(ownerKey)
    try {
      return await target.adapter.executeSessionShell(target.sessionId, command, options)
    } finally {
      this.sessionShellApprovals.delete(ownerKey)
    }
  }

  async abortSessionShell(agentId: string, sessionId: string): Promise<void> {
    const target = this.sessionOperationTarget(agentId, sessionId)
    if (!target.adapter.abortSessionShell)
      throw new Error("Agent does not support stopping native shell execution")
    const result = await target.adapter.abortSessionShell(target.sessionId)
    if (result?.resumeRequired) await this.resumeSession(target.agentId, target.sessionId)
  }

  private attachSessionEvents(agentId: string, sessionId: string): void {
    const adapter = this.adapters.get(agentId)
    if (!adapter?.subscribeSessionEvents || !adapter.getSession(sessionId)) return
    const subscriptions =
      this.sessionEventSubscriptions.get(agentId) ?? new Map<string, () => void>()
    // Adapters may reclaim idle processes themselves. Release channels that no
    // longer have a session owner before attaching the next one.
    for (const [id, unsubscribe] of subscriptions) {
      if (!adapter.getSession(id)) {
        unsubscribe()
        subscriptions.delete(id)
      }
    }
    if (subscriptions.has(sessionId)) return
    let active = true
    const unsubscribe = adapter.subscribeSessionEvents(sessionId, (event) => {
      const current = adapter.getSession(sessionId)
      if (!active || !current || this.adapters.get(agentId) !== adapter) return
      this.instances.get(agentId)?.sessions.set(sessionId, current)
      const hookContext = {
        credentialContext: this.sessionContentPolicies.get(adapter)?.get(sessionId)?.personalSource,
        agentId,
        sessionId,
        agentKind: "external" as const,
        agentRef: agentId,
        managedEvents: this.managedEventsByAgent.get(agentId),
        nativeClaudeSettings: this.nativeClaudeSettingsForConfig(
          this.instances.get(agentId)?.config
        ),
        cwd:
          typeof current.metadata?.cwd === "string"
            ? current.metadata.cwd
            : this.instances.get(agentId)?.config.process?.cwd,
      }
      const emitHookNotice: EmitHookNotice = (notice) =>
        this.emitEvent(agentId, {
          type: "hook_fire",
          sessionId,
          timestamp: new Date(),
          delivery: "out_of_band",
          ...notice,
        })
      if (event.type === "permission_request") {
        this.dropUnlaunchedHookCheck(agentId, event)
        // A direct shell has already passed the common preflight hook and
        // owns its dialog through executeSessionShell's existing callback.
        if (this.sessionShellApprovals.has(JSON.stringify([agentId, sessionId]))) return
        void (async () => {
          const gate = await gateExternalAgentPermission(
            hookContext,
            event,
            (requestId, reason) =>
              this.respondToPermission(agentId, sessionId, {
                requestId,
                granted: false,
                reason: `hook denied: ${reason}`,
              }),
            emitHookNotice,
            () => this.stopTurnForUndeliveredDeny(agentId, sessionId)
          )
          if (gate !== "allowed" || !active || this.adapters.get(agentId) !== adapter) return
          const approval = this.automaticApproval(agentId, event)
          if (approval) {
            await this.respondToPermission(agentId, sessionId, approval).catch(() =>
              this.cancelSessionQuietly(agentId, sessionId, "permission response failed")
            )
            return
          }
          if (active) this.emitEvent(agentId, { ...event, delivery: "out_of_band" })
        })().catch(() => {
          // A failed policy evaluation must never expose an approval that can
          // accidentally allow the waiting native operation.
          if (active)
            void this.respondToPermission(agentId, sessionId, {
              requestId: event.request.requestId ?? event.request.id,
              granted: false,
              reason: "Permission policy evaluation failed",
            }).catch(() => undefined)
        })
        return
      }
      void observeExternalAgentEvent(hookContext, event, emitHookNotice)
      this.emitEvent(agentId, { ...event, delivery: "out_of_band" })
    })
    subscriptions.set(sessionId, () => {
      active = false
      unsubscribe()
    })
    this.sessionEventSubscriptions.set(agentId, subscriptions)
  }

  /**
   * One session's hook identity and notice sink, for the lifecycle events the
   * Host raises itself (ADR-0040, F07). Read before the session leaves
   * `instance.sessions`, which holds its folder.
   */
  private sessionHookTarget(
    agentId: string,
    sessionId: string
  ): { ctx: AgentHookContext; emit: EmitHookNotice } {
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)
    const cwd = instance?.sessions.get(sessionId)?.metadata?.cwd
    const ctx: AgentHookContext = {
      credentialContext: adapter
        ? this.sessionContentPolicies.get(adapter)?.get(sessionId)?.personalSource
        : undefined,
      agentId,
      sessionId,
      agentKind: "external",
      agentRef: agentId,
      managedEvents: this.managedEventsByAgent.get(agentId),
      nativeClaudeSettings: this.nativeClaudeSettingsForConfig(instance?.config),
      cwd: typeof cwd === "string" ? cwd : instance?.config.process?.cwd,
    }
    const emit: EmitHookNotice = (notice) =>
      this.emitEvent(agentId, {
        type: "hook_fire",
        sessionId,
        timestamp: new Date(),
        delivery: "out_of_band",
        ...notice,
      })
    return { ctx, emit }
  }

  /**
   * `SessionStart` for a session the Host just opened, unless the agent reports
   * its own (`startExternalAgentSession` fires once per session).
   */
  private startSessionHooks(
    agentId: string,
    sessionId: string,
    source: ExternalSessionStartSource
  ): void {
    const { ctx, emit } = this.sessionHookTarget(agentId, sessionId)
    void startExternalAgentSession(ctx, source, "synthesized", emit)
  }

  /**
   * `SessionEnd` for sessions the Host closed, deleted or lost, unless the
   * agent already reported their end. Call while they are still in
   * `instance.sessions`.
   */
  private endSessionHooks(agentId: string, sessionIds: readonly string[], reason: string): void {
    for (const sessionId of sessionIds) {
      const { ctx, emit } = this.sessionHookTarget(agentId, sessionId)
      void endExternalAgentSession(ctx, reason, "synthesized", emit)
    }
  }

  private detachSessionEvents(agentId: string, sessionId?: string): void {
    const subscriptions = this.sessionEventSubscriptions.get(agentId)
    if (!subscriptions) return
    if (sessionId !== undefined) {
      subscriptions.get(sessionId)?.()
      subscriptions.delete(sessionId)
    } else {
      for (const unsubscribe of subscriptions.values()) unsubscribe()
      subscriptions.clear()
    }
    if (subscriptions.size === 0) this.sessionEventSubscriptions.delete(agentId)
  }

  /**
   * Append user input to a session's in-flight turn without interrupting it
   * (Codex `turn/steer`). Throws when the adapter lacks the capability or no
   * turn is active — callers fall back to their queue-and-replay path.
   */
  async steerSession(agentId: string, sessionId: string | undefined, text: string): Promise<void> {
    if (sessionId) ({ agentId, sessionId } = this.sessionTarget(agentId, sessionId))
    const adapter = this.adapters.get(agentId)
    if (!adapter?.steerTurn) {
      throw new Error("Agent does not support steering an active turn")
    }
    if (!sessionId) throw new Error("A native session id is required for steering")
    const session =
      this.instances.get(agentId)?.sessions.get(sessionId) ?? adapter.getSession(sessionId)
    if (!session) throw new Error("Session not found for this agent")
    await this.enforceSessionContentPolicy(adapter, sessionId, text)
    await adapter.steerTurn(sessionId, text)
  }

  private gateExecutionContent(
    adapter: ProtocolAdapter,
    sessionId: string,
    message: ExternalAgentMessage,
    options?: ExternalAgentExecutionOptions
  ): void {
    assertExternalAgentContentSafety(message.content, options)
    let policies = this.sessionContentPolicies.get(adapter)
    if (!policies) {
      policies = new Map()
      this.sessionContentPolicies.set(adapter, policies)
    }
    policies.set(sessionId, {
      personalSource:
        personalEgressOptionsSource(options) ?? policies.get(sessionId)?.personalSource,
      enabled: options?.contentSafety?.injectionProtection === true,
      ...(typeof options?.context?.custom?.chatSessionId === "string"
        ? { chatSessionId: options.context.custom.chatSessionId }
        : {}),
    })
  }

  private async enforceSessionContentPolicy(
    adapter: ProtocolAdapter,
    sessionId: string,
    input: unknown
  ): Promise<void> {
    const policy = this.sessionContentPolicies.get(adapter)?.get(sessionId)
    await assertPersonalEgress(policy?.personalSource ?? {})
    const current = policy?.chatSessionId
      ? await (
          await import("@/lib/chat/conversation-channel")
        ).sessionInjectionProtection(policy.chatSessionId)
      : undefined
    if (current !== undefined && current !== policy?.enabled)
      throw new Error("runtime_content_safety_changed")
    assertExternalAgentContentSafety(input, {
      contentSafety: { injectionProtection: current ?? policy?.enabled ?? false },
    })
  }

  /** Whether the agent's adapter can steer an in-flight turn. */
  supportsSteering(agentId: string): boolean {
    return typeof this.adapters.get(agentId)?.steerTurn === "function"
  }

  async getCompactionCapability(
    agentId: string,
    sessionId: string
  ): Promise<ExternalAgentCompactionCapability> {
    ;({ agentId, sessionId } = this.sessionTarget(agentId, sessionId))
    const adapter = this.adapters.get(agentId)
    if (!adapter?.getCompactionCapability) {
      return { status: "unsupported", routes: [], reason: "adapter_unsupported" }
    }
    return adapter.getCompactionCapability(sessionId)
  }

  async compactSession(
    agentId: string,
    sessionId: string,
    options?: ExternalAgentCompactionOptions
  ): Promise<void> {
    ;({ agentId, sessionId } = this.sessionTarget(agentId, sessionId))
    const adapter = this.adapters.get(agentId)
    if (!adapter?.compactSession) {
      throw new Error("Agent does not support context compaction")
    }
    await this.enforceSessionContentPolicy(adapter, sessionId, options?.focus)
    await adapter.compactSession(sessionId, options)
  }

  async getProviderUndoCapability(
    agentId: string,
    sessionId: string
  ): Promise<ExternalAgentProviderUndoCapability> {
    ;({ agentId, sessionId } = this.sessionTarget(agentId, sessionId))
    const adapter = this.adapters.get(agentId)
    if (!adapter?.getProviderUndoCapability) {
      return { status: "unsupported", reason: "adapter_unsupported" }
    }
    return adapter.getProviderUndoCapability(sessionId)
  }

  async undoLastProviderChange(agentId: string, sessionId: string): Promise<void> {
    ;({ agentId, sessionId } = this.sessionTarget(agentId, sessionId))
    const adapter = this.adapters.get(agentId)
    if (!adapter?.undoLastProviderChange) {
      throw new Error("Agent does not support provider undo")
    }
    await adapter.undoLastProviderChange(sessionId)
  }

  /**
   * Resolve a typed vendor extension (ADR-0217) on an agent's live adapter, or
   * null when the agent has no adapter or its adapter does not answer it. The
   * integration package defines what the extension is (for example
   * `codexAppServerExtension` for Codex's MCP / skills / account status,
   * `openCodeServerExtension`, `openCodeV2Extension`, `piRpcExtension`), so
   * the manager never imports a vendor class to reach vendor controls.
   */
  getAdapterExtension<T>(agentId: string, extension: AdapterExtension<T>): T | null {
    const adapter = this.adapters.get(agentId)
    return adapter ? (extension.resolve(adapter) ?? null) : null
  }

  async setSessionModel(agentId: string, sessionId: string, modelId: string): Promise<void> {
    if (parseGatewaySessionId(sessionId))
      throw new Error("A gateway task's model binding is immutable; start a new task")
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    if (!adapter?.setSessionModel) {
      throw new Error("Agent does not support model selection")
    }
    await adapter.setSessionModel(sessionId, modelId)
  }

  getSessionModels(
    agentId: string,
    sessionId: string
  ): AgentCapabilityResult<AcpSessionModelState> {
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    if (!adapter?.getSessionModels) {
      return { status: "unsupported" }
    }
    try {
      const data = adapter.getSessionModels(sessionId)
      // An adapter whose implementation is async (Pi-RPC, which has to ask the
      // process) cannot satisfy this synchronous capability. Report it
      // unsupported — the alternative was returning the pending promise as if
      // it were the model state, which every caller then rendered as one.
      if (data instanceof Promise) return { status: "unsupported" }
      return data ? { status: "ok", data } : { status: "unsupported" }
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error : new Error(String(error)) }
    }
  }

  /**
   * Ask the agent what models it has, awaiting an adapter that has to go and
   * find out.
   *
   * The synchronous {@link getSessionModels} and {@link getConfigOptions}
   * above both report a promise-returning adapter as `unsupported`, which is
   * correct for them and is also why nothing ever learned Pi's models: Pi asks
   * its process (`get_available_models`), so it can only answer a promise.
   * This is the async twin those two needed, and the answer is cached onto the
   * session so the panel, the composer and a later read all see one list
   * without three round trips to the agent.
   *
   * Best-effort by construction: an agent with no model concept answers
   * `unsupported`, which is a fact about the agent, not a failure to report.
   */
  async fetchSessionModelSurface(
    agentId: string,
    sessionId: string
  ): Promise<AgentCapabilityResult<ExternalAgentSessionSurface>> {
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    if (!adapter) return { status: "unsupported" }
    if (!adapter.getConfigOptions && !adapter.getSessionModels) return { status: "unsupported" }
    try {
      const [configOptions, sessionModels] = await Promise.all([
        adapter.getConfigOptions?.(sessionId),
        adapter.getSessionModels?.(sessionId),
      ])
      // Cache both raw shapes, not the resolved surface: the session panel
      // renders every config option, not only the model one, and it is the
      // same fetch that would otherwise have to happen twice.
      const session = this.instances.get(agentId)?.sessions.get(sessionId)
      if (session && configOptions) {
        session.metadata = { ...(session.metadata ?? {}), configOptions }
      }
      if (session && sessionModels) {
        session.metadata = { ...(session.metadata ?? {}), models: sessionModels }
      }
      return {
        status: "ok",
        data: {
          models: resolveExternalAgentModels({
            configOptions,
            sessionModels: sessionModels ?? null,
          }),
          // The SAME reply carries the agent's thinking ladder under the ACP
          // `thought_level` category. Resolving it here rather than in a second
          // call is what lets the composer's effort chip offer Pi's `max`
          // without a round trip of its own.
          thinking: resolveExternalAgentThinking({ configOptions }),
        },
      }
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error : new Error(String(error)) }
    }
  }

  /**
   * Put a chosen model on the session, through whichever control the agent
   * declared.
   *
   * Same precedence as {@link applyModelToSession}: a `model` config option is
   * the agent's own control and wins, `session/set_model` is the fallback, and
   * an agent offering neither is told nothing rather than being sent a write
   * it would reject.
   */
  async selectSessionModel(
    agentId: string,
    sessionId: string,
    surface: ExternalAgentModelSurface,
    modelId: string
  ): Promise<void> {
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    if (!adapter) throw new Error("Agent is not connected")
    if (surface.write.kind === "config-option") {
      if (!adapter.setConfigOption) throw new Error("Agent does not support config options")
      try {
        const updated = await adapter.setConfigOption(sessionId, surface.write.optionId, modelId)
        this.assertModelLanded(updated, modelId)
        const tracked = this.instances.get(agentId)?.sessions.get(sessionId)
        if (tracked) {
          tracked.metadata = { ...(tracked.metadata ?? {}), selectedModel: modelId }
        }
      } catch (error) {
        throw modelRefusedError(modelId, error)
      }
      return
    }
    if (surface.write.kind === "session-model") {
      if (!adapter.setSessionModel) throw new Error("Agent does not support model selection")
      try {
        await adapter.setSessionModel(sessionId, modelId)
        const tracked = this.instances.get(agentId)?.sessions.get(sessionId)
        if (tracked) {
          tracked.metadata = { ...(tracked.metadata ?? {}), selectedModel: modelId }
        }
      } catch (error) {
        throw modelRefusedError(modelId, error)
      }
      return
    }
    // No session yet: the caller records the choice on the conversation and
    // `applyModelToSession` replays it when one opens. Nothing to send.
    if (surface.write.kind === "session-seed") return
    throw new Error("Agent does not expose a way to change its model")
  }

  /** Read models before the first turn; discovery never submits a prompt. */
  async fetchAgentModelCatalog(
    agentId: string
  ): Promise<AgentCapabilityResult<ExternalAgentSessionSurface>> {
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)
    if (!adapter || !instance || !adapter.isConnected()) return { status: "unsupported" }
    try {
      const discovery = await protocolAdapterRegistry
        .runtimePolicy(instance.config.protocol)
        .discoverModels?.(adapter)
      if (discovery) {
        const models =
          discovery.kind === "session-models"
            ? resolveExternalAgentModels({ sessionModels: discovery.models })
            : {
                choices: discovery.models.map((model) => ({
                  modelId: model.id,
                  name: model.name ?? model.id,
                })),
                currentModelId: null,
                write: { kind: "session-seed" as const },
              }
        return {
          status: "ok",
          data: {
            models: {
              ...models,
              currentModelId: null,
              write: models.choices.length ? { kind: "session-seed" } : { kind: "none" },
            },
            thinking: EMPTY_THINKING_SURFACE,
          },
        }
      }
      if (supportsModelCatalog(adapter)) {
        // A runtime-owned catalog (Codex `model/list`): no discovery session,
        // so opening the picker never starts a thread or its MCP servers.
        const models = await adapter.listCatalogModels()
        return {
          status: "ok",
          data: {
            models: {
              choices: models.map((model) => ({
                modelId: model.id,
                name: model.name ?? model.id,
                ...(model.capabilities ? { capabilities: model.capabilities } : {}),
              })),
              currentModelId: null,
              write: { kind: "session-seed" },
            },
            thinking: EMPTY_THINKING_SURFACE,
          },
        }
      }
      if (!adapter.getConfigOptions && !adapter.getSessionModels) return { status: "unsupported" }
      // ACP exposes models in session/new. Use a short-lived discovery session,
      // preserving configured permissions, and release it even when reading fails.
      // It is never bound to a conversation or reused for an actual turn.
      const session = await adapter.createSession(this.buildSessionOptions(instance))
      try {
        const result = await this.fetchSessionModelSurface(agentId, session.id)
        if (result.status !== "ok") return result
        return {
          status: "ok",
          data: {
            models: {
              ...result.data.models,
              currentModelId: null,
              write: result.data.models.choices.length
                ? { kind: "session-seed" }
                : { kind: "none" },
            },
            thinking: EMPTY_THINKING_SURFACE,
          },
        }
      } finally {
        await adapter.closeSession(session.id)
      }
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error : new Error(String(error)) }
    }
  }

  /**
   * Set a session config option
   * @see https://agentclientprotocol.com/protocol/session-config-options
   */
  async setConfigOption(
    agentId: string,
    sessionId: string,
    configId: string,
    value: string | boolean
  ): Promise<AcpConfigOption[]> {
    const managed = parseGatewaySessionId(sessionId)
    ;({ agentId, sessionId } = this.sessionTarget(agentId, sessionId))
    const adapter = this.adapters.get(agentId)
    if (!adapter?.setConfigOption) {
      throw new Error("Agent does not support config options")
    }
    if (managed) {
      const option = (await adapter.getConfigOptions?.(sessionId))?.find(
        (entry) => entry.id === configId
      )
      if (!option || option.category === "model")
        throw new Error("A gateway task's model binding is immutable; start a new task")
    }
    const updated = await adapter.setConfigOption(sessionId, configId, value)
    // Both writes land here or in `selectSessionModel`, and both change what a
    // model surface would report, so both invalidate it. Without this the
    // settings panel could change the model while the composer's chip, reading
    // a cached surface, kept naming the previous one until it remounted.
    forgetAgentModelSurface(agentId)
    return updated
  }

  /** `sessionId` names the session that asked, which may run in a process of its own. */
  async respondToElicitation(
    agentId: string,
    response: AcpElicitationResponse,
    sessionId?: string
  ): Promise<void> {
    if (parseGatewaySessionId(response.requestId)) {
      const target = this.sessionTarget(agentId, response.requestId)
      agentId = target.agentId
      response = { ...response, requestId: target.sessionId }
    } else if (sessionId) {
      agentId = this.sessionTarget(agentId, sessionId).agentId
    }
    const adapter = this.adapters.get(agentId)
    if (!adapter?.respondToElicitation) {
      throw new Error("Agent does not support elicitation")
    }
    await adapter.respondToElicitation(response)
  }

  async cancelRequest(agentId: string, requestId: number | string): Promise<void> {
    const adapter = this.adapters.get(agentId)
    if (!adapter?.cancelRequest) {
      throw new Error("Agent does not support request cancellation")
    }
    await adapter.cancelRequest(requestId)
  }

  /**
   * Get session config options
   * @see https://agentclientprotocol.com/protocol/session-config-options
   */
  getConfigOptions(agentId: string, sessionId: string): AgentCapabilityResult<AcpConfigOption[]> {
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    if (!adapter?.getConfigOptions) {
      return { status: "unsupported" }
    }
    try {
      const data = adapter.getConfigOptions(sessionId)
      // See `getSessionModels` above: an async adapter cannot satisfy this
      // synchronous capability, and a pending promise is not a config list.
      if (data instanceof Promise) return { status: "unsupported" }
      return data ? { status: "ok", data } : { status: "unsupported" }
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error : new Error(String(error)) }
    }
  }

  async listSessions(
    agentId: string,
    options?: SessionListOptions
  ): Promise<
    Array<{
      sessionId: string
      cwd?: string
      additionalDirectories?: string[]
      title?: string
      createdAt?: string
      updatedAt?: string
      archived?: boolean
    }>
  > {
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)
    if (!adapter || !instance) {
      throw new Error(`Agent not found: ${agentId}`)
    }

    const support = this.getSessionExtensionSupport(adapter, instance)["session/list"]
    // A persisted `unsupported` is only trusted while the adapter still has no
    // `listSessions`. The verdict is hydrated from the stored validity
    // snapshot, so an adapter that gained the method (Pi did) would otherwise
    // stay blocked on every restart by a verdict about code that no longer
    // runs. An adapter that owns its own support view is not second-guessed.
    const persistedVerdictIsStale =
      !adapter.getSessionExtensionSupport && typeof adapter.listSessions === "function"
    if (support.state === "unsupported" && !persistedVerdictIsStale) {
      this.updateInstanceState(agentId, instance, {
        validity: {
          source: "execution",
          lifecycleStage: "session_extensions",
        },
        branchReasonCode: support.reasonCode ?? "extension_unsupported",
        branchReason: support.reason ?? "Agent does not support session listing",
        branchOutcome: "blocked",
        correlation: buildCorrelationMetadata(),
      })
      throw createExternalAgentUnsupportedSessionExtensionError("session/list")
    }
    if (!adapter.listSessions) {
      this.setSessionExtensionSupport(
        agentId,
        instance,
        "session/list",
        "unsupported",
        "extension_unsupported",
        "Agent does not support session listing"
      )
      throw createExternalAgentUnsupportedSessionExtensionError("session/list")
    }

    try {
      const sessions = options ? await adapter.listSessions(options) : await adapter.listSessions()
      this.setSessionExtensionSupport(agentId, instance, "session/list", "supported", "ok")
      return this.sessionCatalogs.get(agentId)?.listed(sessions, options) ?? sessions
    } catch (error) {
      if (
        isExternalAgentMethodNotFoundError(error) ||
        isExternalAgentSessionExtensionUnsupportedForMethod(error, "session/list")
      ) {
        this.setSessionExtensionSupport(
          agentId,
          instance,
          "session/list",
          "unsupported",
          "extension_unsupported",
          "Agent does not support session listing"
        )
        throw createExternalAgentUnsupportedSessionExtensionError("session/list")
      } else {
        this.setSessionExtensionSupport(
          agentId,
          instance,
          "session/list",
          "unknown",
          "extension_unknown",
          this.normalizeErrorMessage(error)
        )
      }
      throw error
    }
  }

  async forkSession(
    agentId: string,
    sessionId: string,
    options?: SessionCreateOptions
  ): Promise<ExternalAgentSession> {
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)
    if (!adapter?.forkSession || !instance) {
      if (instance) {
        this.setSessionExtensionSupport(
          agentId,
          instance,
          "session/fork",
          "unsupported",
          "extension_unsupported",
          "Agent does not support session forking"
        )
      }
      throw createExternalAgentUnsupportedSessionExtensionError("session/fork")
    }

    if (parseGatewaySessionId(sessionId))
      throw new Error("Gateway sessions cannot be forked natively")
    if (options?.forkAtEntryId || options?.forkAt) {
      const capabilities = await this.getSessionOperationCapabilities(agentId, sessionId)
      if (capabilities.forkAtEntry !== "supported") {
        throw new Error("Agent does not support forking at a session entry")
      }
    }

    const support = this.getSessionExtensionSupport(adapter, instance)["session/fork"]
    if (support.state === "unsupported") {
      this.updateInstanceState(agentId, instance, {
        validity: {
          source: "execution",
          lifecycleStage: "session_extensions",
        },
        branchReasonCode: support.reasonCode ?? "extension_unsupported",
        branchReason: support.reason ?? "Agent does not support session forking",
        branchOutcome: "blocked",
        correlation: buildCorrelationMetadata(),
      })
      throw createExternalAgentUnsupportedSessionExtensionError("session/fork")
    }

    try {
      const releaseCapacity = await this.ensureSessionCapacity(agentId)
      let forked: ExternalAgentSession
      try {
        forked = await adapter.forkSession(sessionId, options)
        instance.sessions.set(forked.id, forked)
      } finally {
        releaseCapacity()
      }
      this.attachSessionEvents(agentId, forked.id)
      this.startSessionHooks(agentId, forked.id, "startup")
      this.setSessionExtensionSupport(agentId, instance, "session/fork", "supported", "ok")
      return forked
    } catch (error) {
      if (
        isExternalAgentMethodNotFoundError(error) ||
        isExternalAgentSessionExtensionUnsupportedForMethod(error, "session/fork")
      ) {
        this.setSessionExtensionSupport(
          agentId,
          instance,
          "session/fork",
          "unsupported",
          "extension_unsupported",
          "Agent does not support session forking"
        )
        throw createExternalAgentUnsupportedSessionExtensionError("session/fork")
      } else {
        this.setSessionExtensionSupport(
          agentId,
          instance,
          "session/fork",
          "unknown",
          "extension_unknown",
          this.normalizeErrorMessage(error)
        )
      }
      throw error
    }
  }

  /**
   * Whether a turn naming `sessionId` would continue that session rather than
   * start a new one. A caller that can hand the conversation over as text
   * instead asks first. False when the agent cannot resume at all; an adapter
   * that keeps nothing per session (no `canResumeSession`) is taken at its
   * word; one that answers from a store says whether the session is still
   * there.
   */
  async canResumeSession(agentId: string, sessionId: string): Promise<boolean> {
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)
    if (!adapter || !instance) return false
    if (instance.sessions.has(sessionId) || adapter.getSession(sessionId)) return true
    if (!adapter.resumeSession) return false
    if (
      this.getSessionExtensionSupport(adapter, instance)["session/resume"].state === "unsupported"
    )
      return false
    return this.adapterCanResume(adapter, sessionId)
  }

  private async adapterCanResume(adapter: ProtocolAdapter, sessionId: string): Promise<boolean> {
    if (!adapter.canResumeSession) return true
    try {
      return await adapter.canResumeSession(sessionId)
    } catch {
      return false
    }
  }

  async resumeSession(
    agentId: string,
    sessionId: string,
    options?: SessionCreateOptions
  ): Promise<ExternalAgentSession> {
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)
    if (!adapter?.resumeSession || !instance) {
      if (instance) {
        this.setSessionExtensionSupport(
          agentId,
          instance,
          "session/resume",
          "unsupported",
          "extension_unsupported",
          "Agent does not support session resume"
        )
      }
      throw createExternalAgentUnsupportedSessionExtensionError("session/resume")
    }

    const support = this.getSessionExtensionSupport(adapter, instance)["session/resume"]
    if (support.state === "unsupported") {
      this.updateInstanceState(agentId, instance, {
        validity: {
          source: "execution",
          lifecycleStage: "session_extensions",
        },
        branchReasonCode: support.reasonCode ?? "extension_unsupported",
        branchReason: support.reason ?? "Agent does not support session resume",
        branchOutcome: "blocked",
        correlation: buildCorrelationMetadata(),
      })
      throw createExternalAgentUnsupportedSessionExtensionError("session/resume")
    }

    const releaseCapacity = await this.ensureSessionCapacity(agentId, sessionId)
    try {
      const resumed = await adapter.resumeSession(sessionId, options)
      this.detachSessionEvents(agentId, sessionId)
      instance.sessions.set(resumed.id, resumed)
      this.attachSessionEvents(agentId, resumed.id)
      this.startSessionHooks(agentId, resumed.id, "resume")
      this.emitEvent(agentId, {
        type: "session_info_update",
        sessionId: resumed.id,
        timestamp: new Date(),
        extensionUi: (resumed.metadata?.extensionUi as
          | import("@cognia/plugin-contract/types/agent/external-agent").ExternalAgentUiState
          | undefined) ?? {
          statuses: {},
          widgets: {},
          notifications: [],
        },
      })
      this.setSessionExtensionSupport(agentId, instance, "session/resume", "supported", "ok")
      return resumed
    } catch (error) {
      if (
        isExternalAgentMethodNotFoundError(error) ||
        isExternalAgentSessionExtensionUnsupportedForMethod(error, "session/resume")
      ) {
        this.setSessionExtensionSupport(
          agentId,
          instance,
          "session/resume",
          "unsupported",
          "extension_unsupported",
          "Agent does not support session resume"
        )
        throw createExternalAgentUnsupportedSessionExtensionError("session/resume")
      } else {
        this.setSessionExtensionSupport(
          agentId,
          instance,
          "session/resume",
          "unknown",
          "extension_unknown",
          this.normalizeErrorMessage(error)
        )
      }
      throw error
    } finally {
      releaseCapacity()
    }
  }

  getAuthMethods(agentId: string): AgentCapabilityResult<AcpAuthMethod[]> {
    const adapter = this.adapters.get(agentId)
    if (!adapter?.getAuthMethods) {
      return { status: "unsupported" }
    }
    try {
      const data = adapter.getAuthMethods()
      return { status: "ok", data }
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error : new Error(String(error)) }
    }
  }

  isAuthenticationRequired(agentId: string): boolean {
    const adapter = this.adapters.get(agentId)
    return adapter?.isAuthenticationRequired ? adapter.isAuthenticationRequired() : false
  }

  async authenticate(
    agentId: string,
    methodId: string,
    credentials?: Record<string, unknown>
  ): Promise<void> {
    const adapter = this.adapters.get(agentId)
    if (!adapter?.authenticate) {
      throw new Error("Agent does not support authentication")
    }
    await adapter.authenticate(methodId, credentials)
  }

  getTerminalAuthState(agentId: string): AcpTerminalAuthState | undefined {
    return this.adapters.get(agentId)?.getTerminalAuthState?.()
  }

  async cancelTerminalAuthentication(agentId: string): Promise<void> {
    await this.adapters.get(agentId)?.cancelTerminalAuthentication?.()
  }

  getDynamicMcpConnections(agentId: string): AcpDynamicMcpConnectionState[] {
    return this.adapters.get(agentId)?.getDynamicMcpConnections?.() ?? []
  }

  async listProviders(agentId: string): Promise<AcpListProvidersResponse> {
    const adapter = this.adapters.get(agentId)
    if (!adapter?.listProviders)
      throw new Error("Agent does not support ACP provider configuration")
    return adapter.listProviders()
  }

  async setProvider(
    agentId: string,
    request: AcpSetProviderRequest,
    options: { confirmedCredentialTransmission?: boolean } = {}
  ): Promise<AcpSetProviderResponse> {
    if (
      request.headers &&
      Object.keys(request.headers).length > 0 &&
      options.confirmedCredentialTransmission !== true
    ) {
      throw new Error("Explicit confirmation is required before transmitting provider credentials")
    }
    const adapter = this.adapters.get(agentId)
    if (!adapter?.setProvider) throw new Error("Agent does not support ACP provider configuration")
    return adapter.setProvider(request, options)
  }

  async disableProvider(
    agentId: string,
    request: AcpDisableProviderRequest
  ): Promise<AcpDisableProviderResponse> {
    const adapter = this.adapters.get(agentId)
    if (!adapter?.disableProvider)
      throw new Error("Agent does not support ACP provider configuration")
    return adapter.disableProvider(request)
  }

  async startNes(agentId: string, request: AcpStartNesRequest): Promise<AcpStartNesResponse> {
    const adapter = this.adapters.get(agentId)
    if (!adapter?.startNes) throw new Error("Agent does not support ACP NES")
    const response = await adapter.startNes(request)
    const sessions = this.nesSessions.get(agentId) ?? new Set<string>()
    sessions.add(response.sessionId)
    this.nesSessions.set(agentId, sessions)
    return response
  }

  async suggestNes(agentId: string, request: AcpSuggestNesRequest): Promise<AcpSuggestNesResponse> {
    const adapter = this.adapters.get(agentId)
    if (!adapter?.suggestNes) throw new Error("Agent does not support ACP NES")
    return adapter.suggestNes(request)
  }

  async closeNes(agentId: string, request: AcpCloseNesRequest): Promise<AcpCloseNesResponse> {
    const adapter = this.adapters.get(agentId)
    if (!adapter?.closeNes) throw new Error("Agent does not support ACP NES")
    const response = await adapter.closeNes(request)
    const sessions = this.nesSessions.get(agentId)
    sessions?.delete(request.sessionId)
    if (sessions?.size === 0) this.nesSessions.delete(agentId)
    return response
  }

  private publishNesDocumentNotification(
    publish: (adapter: ProtocolAdapter, sessionId: string) => void
  ): void {
    for (const [agentId, sessions] of this.nesSessions) {
      const adapter = this.adapters.get(agentId)
      if (!adapter) continue
      for (const sessionId of sessions) publish(adapter, sessionId)
    }
  }

  publishDidOpenDocument(notification: Omit<AcpDidOpenDocumentNotification, "sessionId">): void {
    this.publishNesDocumentNotification((adapter, sessionId) =>
      adapter.didOpenDocument?.({ ...notification, sessionId })
    )
  }

  publishDidChangeDocument(
    notification: Omit<AcpDidChangeDocumentNotification, "sessionId">
  ): void {
    this.publishNesDocumentNotification((adapter, sessionId) =>
      adapter.didChangeDocument?.({ ...notification, sessionId })
    )
  }

  publishDidCloseDocument(notification: Omit<AcpDidCloseDocumentNotification, "sessionId">): void {
    this.publishNesDocumentNotification((adapter, sessionId) =>
      adapter.didCloseDocument?.({ ...notification, sessionId })
    )
  }

  publishDidSaveDocument(notification: Omit<AcpDidSaveDocumentNotification, "sessionId">): void {
    this.publishNesDocumentNotification((adapter, sessionId) =>
      adapter.didSaveDocument?.({ ...notification, sessionId })
    )
  }

  publishDidFocusDocument(notification: Omit<AcpDidFocusDocumentNotification, "sessionId">): void {
    this.publishNesDocumentNotification((adapter, sessionId) =>
      adapter.didFocusDocument?.({ ...notification, sessionId })
    )
  }

  didOpenDocument(agentId: string, notification: AcpDidOpenDocumentNotification): void {
    this.adapters.get(agentId)?.didOpenDocument?.(notification)
  }

  didChangeDocument(agentId: string, notification: AcpDidChangeDocumentNotification): void {
    this.adapters.get(agentId)?.didChangeDocument?.(notification)
  }

  didCloseDocument(agentId: string, notification: AcpDidCloseDocumentNotification): void {
    this.adapters.get(agentId)?.didCloseDocument?.(notification)
  }

  didSaveDocument(agentId: string, notification: AcpDidSaveDocumentNotification): void {
    this.adapters.get(agentId)?.didSaveDocument?.(notification)
  }

  didFocusDocument(agentId: string, notification: AcpDidFocusDocumentNotification): void {
    this.adapters.get(agentId)?.didFocusDocument?.(notification)
  }

  /**
   * Log out of an agent's authenticated session (ACP v1 `logout`). The inverse
   * of {@link authenticate}; no-ops on adapters that don't support it.
   */
  async logout(agentId: string): Promise<void> {
    const adapter = this.adapters.get(agentId)
    await adapter?.logout?.()
  }

  /**
   * Delete a session from the agent's listings (ACP v1 `session/delete`).
   * An adapter with `deleteSession` owns the decision: the ACP adapter throws
   * when the agent does not advertise native deletion and keeps the session
   * registered, so callers must gate on `sessionCapabilities.delete`. Only an
   * adapter without `deleteSession` falls back to a local close.
   */
  async deleteSession(agentId: string, sessionId: string): Promise<void> {
    const gateway = parseGatewaySessionId(sessionId)
    if (gateway) {
      const active = this.gatewayTasks.get(`gateway-task-${gateway.taskId}`)
      if (active && active.parentId !== agentId)
        throw new Error("Gateway task belongs to another agent")
      await active?.release()
      const { agentInvoke } = await import("./agent-transport")
      await agentInvoke("external_agent_delete_gateway_task", { taskId: gateway.taskId })
      this.instances.get(agentId)?.sessions.delete(sessionId)
      return
    }
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    if (adapter?.deleteSession) {
      await adapter.deleteSession(sessionId)
      const cwd = this.instances.get(agentId)?.sessions.get(sessionId)?.metadata?.cwd
      this.sessionCatalogs
        .get(agentId)
        ?.deleted(sessionId, typeof cwd === "string" ? cwd : undefined)
    } else {
      await adapter?.closeSession(sessionId)
    }
    this.endSessionHooks(agentId, [sessionId], "deleted")
    this.instances.get(agentId)?.sessions.delete(sessionId)
    const sessions = this.nesSessions.get(agentId)
    sessions?.delete(sessionId)
    if (sessions?.size === 0) this.nesSessions.delete(agentId)
  }

  /**
   * Get singleton instance
   */
  static getInstance(config?: ExternalAgentManagerConfig): ExternalAgentManager {
    if (!ExternalAgentManager._instance) {
      const slot = globalThis as LiveManagerSlot
      const previous = slot[LIVE_MANAGER_SLOT]
      // An instance of a PREVIOUS evaluation of this module (see
      // `LIVE_MANAGER_SLOT`): disconnect its agents so their processes do not
      // outlive it, then let the initializer rehydrate them into this one.
      if (previous) {
        void previous.dispose().catch((error: unknown) => {
          externalAgentManagerLogger.warn("Failed to retire the previous external agent manager", {
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }
      ExternalAgentManager._instance = new ExternalAgentManager(config)
      slot[LIVE_MANAGER_SLOT] = ExternalAgentManager._instance
    }
    return ExternalAgentManager._instance
  }

  /**
   * Reset singleton instance (for testing)
   */
  static resetInstance(): void {
    if (ExternalAgentManager._instance) {
      ExternalAgentManager._instance.dispose()
      ExternalAgentManager._instance = null
    }
    delete (globalThis as LiveManagerSlot)[LIVE_MANAGER_SLOT]
  }

  /**
   * Return the live singleton WITHOUT creating it. Lifecycle code (e.g. the
   * plugin-disable path) uses this to tear down agents only when a manager
   * actually exists, instead of instantiating the heavy manager (and its
   * health-check timer) as a side effect of disabling an unrelated plugin.
   */
  static peekInstance(): ExternalAgentManager | null {
    return ExternalAgentManager._instance
  }

  /**
   * Register default protocol adapters
   */
  private registerDefaultAdapters(): void {
    registerBuiltinProtocolAdapters(protocolAdapterRegistry)
  }

  private normalizeErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message
    }
    return String(error)
  }

  private isAbortError(error: unknown): boolean {
    const message = this.normalizeErrorMessage(error).toLowerCase()
    return (
      message.includes("aborted") || message.includes("cancelled") || message.includes("canceled")
    )
  }

  private resolveRetryConfig(instance: ExternalAgentInstance): RetryRuntimeConfig {
    const retryConfig = instance.config.retryConfig
    return {
      maxRetries: Math.max(0, retryConfig?.maxRetries ?? DEFAULT_RETRY_MAX_RETRIES),
      retryDelay: Math.max(0, retryConfig?.retryDelay ?? DEFAULT_RETRY_DELAY_MS),
      exponentialBackoff: retryConfig?.exponentialBackoff ?? true,
      maxRetryDelay: Math.max(0, retryConfig?.maxRetryDelay ?? DEFAULT_RETRY_MAX_DELAY_MS),
      retryOnErrors: (retryConfig?.retryOnErrors ?? [])
        .map((pattern) => pattern.trim().toLowerCase())
        .filter((pattern) => pattern.length > 0),
    }
  }

  private computeRetryDelayMs(config: RetryRuntimeConfig, retryAttempt: number): number {
    if (config.retryDelay <= 0) {
      return 0
    }
    if (!config.exponentialBackoff) {
      return Math.min(config.retryDelay, config.maxRetryDelay)
    }
    return Math.min(
      config.retryDelay * Math.pow(2, Math.max(0, retryAttempt - 1)),
      config.maxRetryDelay
    )
  }

  private isRetryableError(error: unknown, retryOnErrors: string[]): boolean {
    if (this.isAbortError(error)) {
      return false
    }

    // ADR-0182. An environment refusal is a decision about what this project
    // asked for, not a transient failure: retrying would spend every attempt
    // re-deriving the same answer and bury the reason under "connection
    // failed". The user has to change the selection, approve the declaration,
    // or enable the pool.
    if (error instanceof RunEnvironmentRefusedError) {
      return false
    }

    // Delivery uncertainty (e.g. a prompt ACK timeout after the frame may
    // already have reached the agent process) must NEVER auto-replay, even if
    // the message mentions "timed out" or a custom retry pattern matches it.
    if (this.isNonRetryableDeliveryFailure(error)) {
      return false
    }

    const message = this.normalizeErrorMessage(error).toLowerCase()
    if (!message) {
      return false
    }

    // Account refusals need user action or provider-managed backoff. Never
    // replay a whole external turn just because its message also says network
    // or a user-configured retry pattern matches it.
    const details =
      error && typeof error === "object"
        ? (error as { code?: unknown; status?: unknown; statusCode?: unknown })
        : {}
    const failure = [message, details.code, details.status, details.statusCode]
      .filter((value) => typeof value === "string" || typeof value === "number")
      .join(" ")
    if (
      /\b(?:401|402|403|429)\b|unauthori[sz]ed|forbidden|authentication[ _-]?(?:error|failed|required)|invalid[ _-]?(?:api[ _-]?)?key|too many requests|rate[ _-]?limit|usage[ _-]?limit|quota|insufficient[ _-]?(?:credits|balance)|credit[ _-]?balance/i.test(
        failure
      )
    ) {
      return false
    }

    if (retryOnErrors.some((pattern) => message.includes(pattern))) {
      return true
    }

    const nonRetryablePatterns = [
      "unsupported protocol",
      "agent not found",
      "does not support",
      "only available in the desktop",
      "agent is disabled",
      "configuration not found",
      "maximum connections reached",
    ]
    if (nonRetryablePatterns.some((pattern) => message.includes(pattern))) {
      return false
    }

    const retryablePatterns = [
      "timeout",
      "timed out",
      "temporary",
      "temporarily",
      "connection",
      "network",
      "socket",
      "broken pipe",
      "econn",
      "enet",
      "ehost",
      "503",
      "502",
      "504",
      "unavailable",
      "reset by peer",
      "closed",
      "process exited",
    ]
    return retryablePatterns.some((pattern) => message.includes(pattern))
  }

  private isNonRetryableDeliveryFailure(error: unknown): boolean {
    return (
      isDeliveryUncertain(typeof error === "string" ? { message: error } : error) ||
      (typeof error === "object" &&
        error !== null &&
        (error as { retryable?: unknown }).retryable === false)
    )
  }

  private isTimeoutErrorMessage(message: string): boolean {
    const normalized = message.toLowerCase()
    return normalized.includes("timeout") || normalized.includes("timed out")
  }

  private async sleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return
    }
    await new Promise<void>((resolve) => setTimeout(resolve, ms))
  }

  private resolveExecutionTimeoutMs(
    instance: ExternalAgentInstance,
    options?: ExternalAgentExecutionOptions
  ): number {
    const timeout = options?.timeout ?? instance.config.timeout
    if (typeof timeout === "number" && timeout > 0) {
      return timeout
    }
    return DEFAULT_EXECUTION_TIMEOUT_MS
  }

  private resolveStreamIdleTimeoutMs(
    instance: ExternalAgentInstance,
    options?: ExternalAgentExecutionOptions
  ): number {
    const timeoutCandidate =
      options?.timeout ?? instance.config.sessionIdleTimeout ?? instance.config.timeout
    if (typeof timeoutCandidate === "number" && timeoutCandidate > 0) {
      return timeoutCandidate
    }
    return DEFAULT_EXECUTION_TIMEOUT_MS
  }

  private async withTimeout<T>(
    operation: Promise<T>,
    timeoutMs: number,
    timeoutMessage: string,
    onTimeout?: () => Promise<void> | void
  ): Promise<T> {
    if (timeoutMs <= 0) {
      return operation
    }

    return new Promise<T>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        // The deadline is final. What it sets off (cancelling the turn) runs on
        // its own: it may hang, and an answer that arrives meanwhile is late.
        try {
          void Promise.resolve(onTimeout?.()).catch(() => undefined)
        } finally {
          reject(new Error(timeoutMessage))
        }
      }, timeoutMs)

      operation
        .then((value) => {
          clearTimeout(timeoutId)
          resolve(value)
        })
        .catch((error) => {
          clearTimeout(timeoutId)
          reject(error)
        })
    })
  }

  /** Wait for `work`, but no longer than `ms`. Says whether it finished. */
  private async finishedWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        work.then(
          () => true,
          () => true
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), ms)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  private assertNotAborted(options: ExternalAgentExecutionOptions | undefined): void {
    if (options?.signal?.aborted) throw new Error("External agent execution was aborted")
  }

  private getSessionExtensionSupport(
    adapter: ProtocolAdapter,
    instance: ExternalAgentInstance
  ): ExternalAgentSessionExtensionSupport {
    return (
      adapter.getSessionExtensionSupport?.() ||
      instance.validity?.sessionExtensions ||
      createUnknownSessionExtensionSupport()
    )
  }

  private mapConnectionErrorToReasonCode(
    message: string,
    error?: unknown
  ): ExternalAgentBranchReasonCode {
    // The message is already localized, so no substring rule below can read
    // it. The error's own type is what says what happened.
    if (error instanceof RunEnvironmentRefusedError) {
      return "sandbox_unavailable"
    }
    const normalized = message.toLowerCase()
    if (normalized.includes("protocol") && normalized.includes("unsupported")) {
      return "protocol_unsupported"
    }
    if (normalized.includes("desktop") || normalized.includes("tauri")) {
      return "transport_blocked"
    }
    if (normalized.includes("health") && normalized.includes("failed")) {
      return "health_check_failed"
    }
    if (normalized.includes("timeout") || normalized.includes("timed out")) {
      return "external_unavailable"
    }
    return "initialization_failed"
  }

  private setSessionExtensionSupport(
    agentId: string,
    instance: ExternalAgentInstance,
    method: keyof ExternalAgentSessionExtensionSupport,
    state: ExternalAgentSupportState,
    reasonCode?: ExternalAgentBranchReasonCode,
    reason?: string
  ): void {
    const current = instance.validity?.sessionExtensions || createUnknownSessionExtensionSupport()
    const now = new Date()
    const next: ExternalAgentSessionExtensionSupport = {
      ...current,
      [method]: {
        state,
        reasonCode,
        reason,
        lastCheckedAt: now,
      },
    }

    this.updateInstanceState(agentId, instance, {
      validity: {
        source: "execution",
        checkedAt: now,
        sessionExtensions: next,
        lifecycleStage: "session_extensions",
      },
      branchReasonCode: reasonCode,
      branchReason: reason,
      branchOutcome:
        state === "unsupported"
          ? "blocked"
          : inferBranchOutcomeFromReason(
              reasonCode,
              instance.validity?.executionEligibility ?? "eligible"
            ),
      correlation: buildCorrelationMetadata({
        source: "manager",
        observedAt: now,
      }),
    })
  }

  /**
   * Capture the outcome of an execution turn as the agent's "last run" snapshot.
   * The settings/diagnostics surfaces read it through the lifecycle bridge
   * (`addLifecycleListener` → store). Set the field before the terminal
   * `updateInstanceState` call so the emitted event carries the fresh snapshot.
   */
  private recordLastRun(
    instance: ExternalAgentInstance,
    snapshot: {
      terminalOutcome: "ok" | "error"
      branchReasonCode: ExternalAgentBranchReasonCode
      branchOutcome: ExternalAgentBranchOutcome
      sessionId?: string
      traceId?: string
      diagnosticText?: string
      billedTokensObserved?: boolean
      cancelled?: boolean
    }
  ): void {
    const next: ExternalAgentLastRunSnapshot = {
      terminalOutcome: snapshot.terminalOutcome,
      branchReasonCode: snapshot.branchReasonCode,
      branchOutcome: snapshot.branchOutcome,
      timestamp: new Date(),
      linkedSessionId: snapshot.sessionId,
      linkedTraceId: snapshot.traceId,
      diagnosticText: snapshot.diagnosticText,
      ...(snapshot.billedTokensObserved !== undefined
        ? { billedTokensObserved: snapshot.billedTokensObserved }
        : {}),
      ...(snapshot.cancelled ? { cancelled: true } : {}),
    }
    instance.lastRunSnapshot = next
  }

  private emitLifecycleEvent(agentId: string, instance: ExternalAgentInstance): void {
    if (this.lifecycleListeners.size === 0) {
      return
    }

    const payload: ExternalAgentLifecycleEvent = {
      agentId,
      connectionStatus: instance.connectionStatus,
      status: instance.status,
      lastError: instance.lastError,
      validity: instance.validity,
      branchReasonCode: instance.validity?.lastBranchReasonCode,
      branchReason: instance.validity?.lastBranchReason,
      branchOutcome: instance.validity?.branchOutcome,
      lastRunSnapshot: instance.lastRunSnapshot,
      lifecycleStage: instance.validity?.lifecycleStage,
      blockedStage: instance.validity?.blockedStage,
      executionEligibility: instance.validity?.executionEligibility,
      contractVersion: instance.validity?.contractVersion,
      correlation: instance.validity?.correlation,
      timestamp: new Date(),
    }

    for (const listener of this.lifecycleListeners) {
      try {
        listener(payload)
      } catch (error) {
        externalAgentManagerLogger.error("External agent lifecycle listener error", error, {
          agentId,
        })
      }
    }
  }

  private updateInstanceState(
    agentId: string,
    instance: ExternalAgentInstance,
    updates: {
      connectionStatus?: ExternalAgentConnectionStatus
      status?: ExternalAgentStatus
      lastError?: string
      validity?: Partial<ExternalAgentValiditySnapshot>
      branchReasonCode?: ExternalAgentBranchReasonCode
      branchReason?: string
      branchOutcome?: ExternalAgentBranchOutcome
      correlation?: Partial<ExternalAgentCorrelationMetadata>
    }
  ): void {
    let changed = false

    if (
      updates.connectionStatus !== undefined &&
      updates.connectionStatus !== instance.connectionStatus
    ) {
      instance.connectionStatus = updates.connectionStatus
      changed = true
    }

    // A connected agent is busy for as long as any turn runs on it, whatever
    // just ended beside that turn.
    const status =
      updates.status !== undefined &&
      instance.connectionStatus === "connected" &&
      this.activeRuns.get(instance)?.size
        ? "executing"
        : updates.status
    if (status !== undefined && status !== instance.status) {
      instance.status = status
      changed = true
    }

    if (Object.prototype.hasOwnProperty.call(updates, "lastError")) {
      if (updates.lastError !== instance.lastError) {
        instance.lastError = updates.lastError
        changed = true
      }
    }

    const hasValidityUpdate = Boolean(updates.validity)
    const hasBranchReasonCodeUpdate = Object.prototype.hasOwnProperty.call(
      updates,
      "branchReasonCode"
    )
    const hasBranchReasonUpdate = Object.prototype.hasOwnProperty.call(updates, "branchReason")
    const hasBranchOutcomeUpdate = Object.prototype.hasOwnProperty.call(updates, "branchOutcome")
    const hasCorrelationUpdate = Boolean(updates.correlation)

    if (
      hasValidityUpdate ||
      hasBranchReasonCodeUpdate ||
      hasBranchReasonUpdate ||
      hasBranchOutcomeUpdate ||
      hasCorrelationUpdate
    ) {
      const base =
        instance.validity ??
        createBaseValiditySnapshot(updates.validity?.source ?? "config", instance.config.protocol)
      const merged: ExternalAgentValiditySnapshot = {
        ...base,
        ...updates.validity,
        checkedAt: updates.validity?.checkedAt ?? new Date(),
        sessionExtensions:
          updates.validity?.sessionExtensions ??
          base.sessionExtensions ??
          createUnknownSessionExtensionSupport(),
      }

      if (hasBranchReasonCodeUpdate) {
        merged.lastBranchReasonCode = updates.branchReasonCode
      }
      if (hasBranchReasonUpdate) {
        merged.lastBranchReason = updates.branchReason
      }
      if (hasBranchReasonCodeUpdate || hasBranchReasonUpdate) {
        merged.lastBranchAt = new Date()
      }
      if (hasBranchOutcomeUpdate) {
        merged.branchOutcome = updates.branchOutcome
      }
      if (hasCorrelationUpdate) {
        merged.correlation = buildCorrelationMetadata({
          ...(base.correlation ?? {}),
          ...updates.correlation,
        })
      }
      if (!hasBranchOutcomeUpdate) {
        merged.branchOutcome = undefined
      }
      if (!updates.validity?.lifecycleStage) {
        merged.lifecycleStage = undefined
      }
      if (!updates.validity?.blockedStage) {
        merged.blockedStage = undefined
      }
      if (!updates.validity?.recoveryHints) {
        merged.recoveryHints = undefined
      }
      merged.canonicalReasonCode = undefined
      merged.canonicalReason = undefined

      const normalized = normalizeExternalAgentValiditySnapshot(merged, {
        fallbackProtocol: instance.config.protocol,
        fallbackSource: updates.validity?.source ?? base.source,
      })
      instance.validity = normalized
      instance.config.validitySnapshot = normalized
      changed = true
    }

    if (changed) {
      this.emitLifecycleEvent(agentId, instance)
    }
  }

  // ============================================================================
  // Agent Lifecycle
  // ============================================================================

  private async enrichConfigWithDynamicReadiness(
    config: ExternalAgentConfig
  ): Promise<ExternalAgentConfig> {
    const spawnPlane = externalAgentProcessPlane(PROCESS_PLANE_COMMANDS.spawn)
    let checkCommandExists: ((command: string) => Promise<boolean>) | undefined

    if (spawnPlane.ok && spawnPlane.via === "local") {
      checkCommandExists = checkExternalAgentCommandExists
    } else if (spawnPlane.ok && externalAgentProcessPlane(PROCESS_PLANE_COMMANDS.detect).ok) {
      const runtime = findRuntimeForConfig(config)
      if (runtime) {
        checkCommandExists = async () => {
          const installed = (await detectInstalledRuntimes()).find(
            (candidate) => candidate.runtimeId === runtime.runtimeId
          )
          return installed?.resolution === "installed" || installed?.resolution === "package-runner"
        }
      }
    }

    const probedReadiness = await probeExternalAgentEcosystemReadiness(config, {
      checkCommandExists,
    })

    if (!probedReadiness) {
      return config
    }

    return {
      ...config,
      metadata: projectExternalAgentReadinessMetadata(config.metadata ?? {}, probedReadiness),
    }
  }

  /**
   * Add an external agent and connect it when enabled unless the caller is
   * restoring runtime state without permission to start external processes.
   */
  async addAgent(
    config: ExternalAgentConfig,
    options: { connect?: boolean } = {}
  ): Promise<ExternalAgentInstance> {
    if (this.disposed) {
      throw new Error(`Agent registration cancelled: ${config.id}`)
    }
    if (this.instances.has(config.id) || this.pendingRegistrations.has(config.id)) {
      throw new Error(`Agent already exists: ${config.id}`)
    }

    const connects = config.enabled && options.connect !== false
    if (connects) this.assertConnectionSlot(config.id)

    const reservation = { cancelled: false }
    this.pendingRegistrations.set(config.id, reservation)
    if (connects) this.openingConnections.add(config.id)

    let hydratedConfig: ExternalAgentConfig
    let instance: ExternalAgentInstance
    try {
      hydratedConfig = await this.enrichConfigWithDynamicReadiness(
        await this.launchPreparer(config)
      )

      if (
        this.disposed ||
        reservation.cancelled ||
        this.pendingRegistrations.get(config.id) !== reservation
      ) {
        throw new Error(`Agent registration cancelled: ${config.id}`)
      }

      if (
        hydratedConfig.id !== config.id &&
        (this.instances.has(hydratedConfig.id) || this.pendingRegistrations.has(hydratedConfig.id))
      ) {
        throw new Error(`Agent already exists: ${hydratedConfig.id}`)
      }

      // Create adapter for the protocol
      const adapter = createConfiguredProtocolAdapter(hydratedConfig)
      if (!adapter) {
        const isPluginProtocol =
          typeof hydratedConfig.protocol === "string" && hydratedConfig.protocol.includes(":")
        throw new Error(
          isPluginProtocol
            ? `No protocol adapter registered for "${hydratedConfig.protocol}". This protocol is contributed by a plugin (external-agent-adapter) — enable the plugin that provides it, then reconnect.`
            : `Unsupported protocol: ${hydratedConfig.protocol}`
        )
      }

      // Create instance
      const blockAssessment = getExternalAgentExecutionBlock(hydratedConfig)
      const initialCheckedAt = new Date()
      const initialValidity = normalizeExternalAgentValiditySnapshot(
        {
          ...hydratedConfig.validitySnapshot,
          executable: !blockAssessment,
          checkedAt: hydratedConfig.validitySnapshot?.checkedAt ?? initialCheckedAt,
          source: "config",
          blockingReasonCode:
            blockAssessment?.code ?? hydratedConfig.validitySnapshot?.blockingReasonCode,
          blockingReason:
            blockAssessment?.reason ?? hydratedConfig.validitySnapshot?.blockingReason,
          healthStatus: hydratedConfig.validitySnapshot?.healthStatus ?? "unknown",
          sessionExtensions:
            hydratedConfig.validitySnapshot?.sessionExtensions ??
            createUnknownSessionExtensionSupport(),
          negotiation: hydratedConfig.validitySnapshot?.negotiation ?? {
            protocol: hydratedConfig.protocol,
          },
          ecosystem:
            hydratedConfig.validitySnapshot?.ecosystem ??
            getExternalAgentEcosystemReadiness(hydratedConfig),
          lastBranchReasonCode:
            blockAssessment?.code ?? hydratedConfig.validitySnapshot?.lastBranchReasonCode,
          lastBranchReason:
            blockAssessment?.reason ?? hydratedConfig.validitySnapshot?.lastBranchReason,
          lastBranchAt:
            blockAssessment?.code || hydratedConfig.validitySnapshot?.lastBranchAt
              ? (hydratedConfig.validitySnapshot?.lastBranchAt ?? initialCheckedAt)
              : undefined,
          canonicalReasonCode: undefined,
          canonicalReason: undefined,
        },
        {
          fallbackProtocol: hydratedConfig.protocol,
          fallbackSource: "config",
        }
      )
      instance = {
        config: hydratedConfig,
        connectionStatus: "disconnected",
        status: "idle",
        sessions: new Map(),
        validity: initialValidity,
        connectionAttempts: 0,
        stats: {
          totalExecutions: 0,
          successfulExecutions: 0,
          failedExecutions: 0,
          totalTokensUsed: 0,
          averageResponseTime: 0,
        },
      }

      this.instances.set(hydratedConfig.id, instance)
      this.adapters.set(hydratedConfig.id, adapter)
      const sessionCatalog = protocolAdapterRegistry
        .runtimePolicy(hydratedConfig.protocol)
        .createSessionCatalog?.(hydratedConfig)
      if (sessionCatalog) this.sessionCatalogs.set(hydratedConfig.id, sessionCatalog)
      this.pendingRegistrations.delete(config.id)
      this.emitLifecycleEvent(hydratedConfig.id, instance)
    } catch (error) {
      this.openingConnections.delete(config.id)
      throw error
    } finally {
      if (this.pendingRegistrations.get(config.id) === reservation) {
        this.pendingRegistrations.delete(config.id)
      }
    }

    // Connect if enabled unless the caller explicitly requested registration only.
    if (hydratedConfig.enabled && options.connect !== false) {
      try {
        await this.connect(hydratedConfig.id)
      } finally {
        this.openingConnections.delete(config.id)
      }
    }

    externalAgentManagerLogger.info("Added external agent", {
      agentId: hydratedConfig.id,
      agentName: hydratedConfig.name,
    })
    return instance
  }

  /**
   * Refuse a connection past the configured limit.
   *
   * Only agents that hold or are opening a connection count. A registered agent
   * that is switched off or idle has no process and no socket, so any number of
   * them may be configured.
   */
  private assertConnectionSlot(agentId: string): void {
    const holders = new Set(this.openingConnections)
    for (const [id, instance] of this.instances) {
      if (["connecting", "connected", "reconnecting"].includes(instance.connectionStatus)) {
        holders.add(id)
      }
    }
    holders.delete(agentId)
    if (holders.size >= this.config.maxConnections) {
      throw new Error(`Maximum connections reached: ${this.config.maxConnections}`)
    }
  }

  /** Is a turn running on this agent, or on an instance made for one of its turns? */
  isAgentBusy(agentId: string): boolean {
    const instance = this.instances.get(agentId)
    if (!instance) return false
    if (this.activeRuns.get(instance)?.size) return true
    const adapter = this.adapters.get(agentId)
    for (const id of instance.sessions.keys()) {
      if (adapter?.getSession?.(id)?.status === "executing") return true
    }
    const children = [...this.isolatedInstances.values(), ...this.workspacePoolInstances.values()]
    return (
      children.some((child) => child.parentId === agentId && child.executions > 0) ||
      [...this.gatewayTasks.values()].some((task) => task.parentId === agentId)
    )
  }

  /**
   * Rename a registered agent in place. What it runs is unchanged, so its
   * connection and its sessions stay as they are.
   */
  updateAgentLabels(
    agentId: string,
    labels: Pick<ExternalAgentConfig, "name" | "description" | "tags">
  ): void {
    const instance = this.instances.get(agentId)
    if (!instance) return
    instance.config = { ...instance.config, ...labels }
    this.emitLifecycleEvent(agentId, instance)
  }

  /**
   * Remove an external agent
   */
  async removeAgent(agentId: string): Promise<void> {
    const pending = this.pendingRegistrations.get(agentId)
    if (pending) {
      pending.cancelled = true
      this.pendingRegistrations.delete(agentId)
    }
    this.openingConnections.delete(agentId)
    const profile = readEngineLaunchProfile(this.instances.get(agentId)?.config.process?.env)
    for (const task of [...this.gatewayTasks.values()]) {
      if (task.parentId === agentId) await task.release()
    }
    for (const [childId, child] of [...this.isolatedInstances])
      if (child.parentId === agentId) await this.removeAgent(childId)
    for (const [poolId, entry] of [...this.workspacePoolInstances])
      if (entry.parentId === agentId) await this.removeAgent(poolId)
    const adapter = this.adapters.get(agentId)
    if (adapter) {
      this.intentionalProcessStops.add(agentId)
      try {
        if (
          protocolAdapterRegistry.runtimePolicy(this.instances.get(agentId)?.config.protocol)
            .serializeConnections
        ) {
          await this.disconnect(agentId)
        } else {
          await adapter.disconnect()
        }
      } finally {
        this.intentionalProcessStops.delete(agentId)
      }
      this.adapters.delete(agentId)
    }

    this.connectionCoordinator.writeScopes.delete(agentId)
    this.sessionHostFacts.delete(agentId)
    this.instances.delete(agentId)
    this.eventListeners.delete(agentId)
    this.nesSessions.delete(agentId)
    this.sessionCatalogs.get(agentId)?.clear()
    this.sessionCatalogs.delete(agentId)
    this.capabilityCommandSignatures.delete(agentId)
    if (this.isolatedInstances.delete(agentId) || this.workspacePoolInstances.delete(agentId))
      (await import("@/lib/sandbox/spawn-placement-registry")).clearSpawnPlacement(agentId)
    // A transient private instance owns its private state root.
    if (profile.kind !== "owner") {
      const { removeIsolatedStateRoot } = await import("./lifecycle/state-root")
      await removeIsolatedStateRoot(profile.key)
    }

    externalAgentManagerLogger.info("Removed external agent", { agentId })
  }

  /**
   * Tear down every connected agent whose protocol is in `protocols`: disconnect
   * (which kills the spawned process through the adapter) and drop the in-memory
   * adapter so a disabled plugin leaves no resident protocol logic or leaked
   * child process behind. The agent instance is KEPT but marked non-executable
   * so the UI can explain why and {@link restoreAgentsForProtocols} can revive it
   * when the providing plugin is re-enabled. Returns the affected agent ids.
   *
   * Called when an `external-agent-adapter` plugin is disabled/uninstalled: its
   * `${pluginId}:${id}` protocols leave the registry, but a live agent already
   * created against one would otherwise keep its spawned process running.
   */
  async teardownAgentsByProtocols(protocols: Iterable<string>): Promise<string[]> {
    const target = new Set(protocols)
    if (target.size === 0) {
      return []
    }

    const affected: string[] = []
    for (const [agentId, instance] of this.instances) {
      if (target.has(instance.config.protocol)) {
        affected.push(agentId)
      }
    }

    for (const agentId of affected) {
      try {
        await this.disconnect(agentId)
      } catch (error) {
        externalAgentManagerLogger.warn("Error disconnecting agent during protocol teardown", {
          agentId,
          error: this.normalizeErrorMessage(error),
        })
      }
      // Drop the adapter so no resident protocol logic outlives the plugin that
      // contributed it. The config/instance stays for restore + UI explanation.
      this.adapters.delete(agentId)
      this.sessionCatalogs.get(agentId)?.clear()
      this.sessionCatalogs.delete(agentId)
      this.connectionCoordinator.writeScopes.delete(agentId)
      this.capabilityCommandSignatures.delete(agentId)
      const instance = this.instances.get(agentId)
      if (instance) {
        // The profile described what the now-unloaded adapter could do. Keeping
        // it would let a surface answer "this agent supports steering" about an
        // agent that has no adapter at all — the same stale-answer failure the
        // profile exists to remove, one level up.
        instance.capabilityProfile = undefined
        this.updateInstanceState(agentId, instance, {
          connectionStatus: "disconnected",
          status: "idle",
          validity: {
            executable: false,
            source: "config",
            checkedAt: new Date(),
            healthStatus: "unknown",
            blockingReasonCode: "protocol_unsupported",
            blockingReason: getUnsupportedProtocolReason(instance.config.protocol),
          },
          branchReasonCode: "protocol_unsupported",
          branchReason: getUnsupportedProtocolReason(instance.config.protocol),
        })
      }
    }

    if (affected.length > 0) {
      externalAgentManagerLogger.info("Tore down external agents for removed protocols", {
        protocols: Array.from(target),
        agentIds: affected,
      })
    }
    return affected
  }

  /**
   * Re-create adapter instances for agents whose protocol just became available
   * again (the providing plugin was re-enabled) but whose adapter was dropped by
   * {@link teardownAgentsByProtocols}. Re-derives executability and leaves the
   * agent DISCONNECTED so the user (or auto-connect) decides when to reconnect.
   * Synchronous — pure re-instantiation, no I/O. Returns the restored agent ids.
   */
  restoreAgentsForProtocols(protocols: Iterable<string>): string[] {
    const target = new Set(protocols)
    if (target.size === 0) {
      return []
    }

    const restored: string[] = []
    for (const [agentId, instance] of this.instances) {
      if (!target.has(instance.config.protocol) || this.adapters.has(agentId)) {
        continue
      }
      const adapter = createConfiguredProtocolAdapter(instance.config)
      if (!adapter) {
        continue
      }
      this.adapters.set(agentId, adapter)
      const catalog = protocolAdapterRegistry
        .runtimePolicy(instance.config.protocol)
        .createSessionCatalog?.(instance.config)
      if (catalog) this.sessionCatalogs.set(agentId, catalog)
      const blockAssessment = getExternalAgentExecutionBlock(instance.config)
      this.updateInstanceState(agentId, instance, {
        connectionStatus: "disconnected",
        status: "idle",
        validity: {
          executable: !blockAssessment,
          source: "config",
          checkedAt: new Date(),
          healthStatus: "unknown",
          blockingReasonCode: blockAssessment?.code,
          blockingReason: blockAssessment?.reason,
        },
        branchReasonCode: blockAssessment?.code,
        branchReason: blockAssessment?.reason,
      })
      restored.push(agentId)
    }

    if (restored.length > 0) {
      externalAgentManagerLogger.info("Restored external agents for re-registered protocols", {
        protocols: Array.from(target),
        agentIds: restored,
      })
    }
    return restored
  }

  /**
   * Connect to an external agent
   */
  async connect(agentId: string): Promise<void> {
    // Provider credentials are task-scoped. Settings/preflight may register this
    // agent, but only execution can mint a lease and launch its isolated child.
    if (this.instances.get(agentId)?.config.cogniaModel) return
    return this.connectionCoordinator.connect(
      agentId,
      () => this.connectAdapter(agentId),
      Boolean(
        protocolAdapterRegistry.runtimePolicy(this.instances.get(agentId)?.config.protocol)
          .serializeConnections
      )
    )
  }

  private async connectAdapter(agentId: string): Promise<void> {
    const instance = this.instances.get(agentId)
    const adapter = this.adapters.get(agentId)

    if (!instance || !adapter) {
      throw new Error(`Agent not found: ${agentId}`)
    }
    // The agent can be removed while this waits, and the same id registered
    // again. Every wait below is followed by this check, so a connect that lost
    // its instance neither starts a process nor reports on the new one.
    const assertRegistered = () => {
      if (this.disposed || this.instances.get(agentId) !== instance) {
        throw new Error(`Agent registration cancelled: ${agentId}`)
      }
    }

    const enriched = await this.enrichConfigWithDynamicReadiness(instance.config)
    assertRegistered()
    instance.config = enriched

    const blockAssessment = getExternalAgentExecutionBlock(instance.config)
    if (blockAssessment) {
      this.updateInstanceState(agentId, instance, {
        connectionStatus: "error",
        status: "failed",
        lastError: blockAssessment.reason,
        validity: {
          executable: false,
          source: "connect",
          blockingReasonCode: blockAssessment.code,
          blockingReason: blockAssessment.reason,
        },
        branchReasonCode: blockAssessment.code,
        branchReason: blockAssessment.reason,
      })
      throw new Error(blockAssessment.reason)
    }

    // ADR-0040, D12, D24: a managed hook guard this agent cannot enforce
    // refuses the connection; one it can enforce only by asking makes the
    // adapter ask (`hookChecks` on the launch config below).
    const managedHooks = await this.assessManagedHooks(agentId, instance.config)
    assertRegistered()
    if (managedHooks.action === "refuse") {
      const reason = managedHookRefusal(instance.config.name || agentId, managedHooks.gaps)
      this.updateInstanceState(agentId, instance, {
        connectionStatus: "error",
        status: "failed",
        lastError: reason,
        validity: {
          executable: false,
          source: "connect",
          blockingReasonCode: "managed_hook_unenforceable",
          blockingReason: reason,
        },
        branchReasonCode: "managed_hook_unenforceable",
        branchReason: reason,
      })
      throw new Error(reason)
    }
    this.managedEventsByAgent.set(agentId, managedHooks.events)
    if (managedHooks.action === "force-approvals") this.hookCheckedAgents.add(agentId)
    else this.hookCheckedAgents.delete(agentId)

    // Checked with no wait before the status below that takes the slot.
    this.assertConnectionSlot(agentId)

    adapter.clearSessionExtensionSupportCache?.()
    this.updateInstanceState(agentId, instance, {
      connectionStatus: "connecting",
      status: "initializing",
      validity: {
        source: "connect",
        executable: true,
        checkedAt: new Date(),
        blockingReasonCode: undefined,
        blockingReason: undefined,
        sessionExtensions: this.getSessionExtensionSupport(adapter, instance),
      },
      branchReasonCode: "ok",
      branchReason: "Connecting external agent",
    })

    const retryConfig = this.resolveRetryConfig(instance)
    let lastError: unknown

    for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt++) {
      if (this.connectionCoordinator.disconnections.has(agentId)) {
        throw new Error("Codex connection cancelled by disconnect")
      }
      assertRegistered()
      instance.connectionAttempts++
      instance.lastConnectionAttempt = new Date()

      if (attempt > 0) {
        this.updateInstanceState(agentId, instance, {
          connectionStatus: "reconnecting",
        })
      }

      try {
        // ADR-0182. Resolution already happened, before any process existed;
        // a refusal there means running on the ordinary path would silently
        // do less than the project asked for, so the connect stops here
        // rather than starting an unsandboxed agent.
        const pool = this.workspacePoolInstances.get(agentId)
        await assertRunEnvironmentPlaced(
          pool?.parentId ?? agentId,
          pool?.cwd ?? instance.config.process?.cwd
        )
        const runtimePolicy = protocolAdapterRegistry.runtimePolicy(instance.config.protocol)
        const scopedConfig =
          runtimePolicy.connectionConfig?.(
            instance.config,
            this.connectionCoordinator.writeScopes.get(agentId)
          ) ?? instance.config
        const preparedConfig = await prepareExternalAgentConnection(scopedConfig)
        const launchConfig = this.hookCheckedAgents.has(agentId)
          ? { ...preparedConfig, hookChecks: true }
          : preparedConfig
        const connectTimeout = this.resolveExecutionTimeoutMs(instance)
        assertRegistered()
        if (protocolAdapterRegistry.runtimePolicy(instance.config.protocol).ownsConnectionTimeout) {
          // Native connect times out its handshake and tears down the child
          // before rejecting. Racing an outer timeout would abandon that
          // owner and start a retry while its process was still initializing.
          await adapter.connect(launchConfig)
        } else {
          await this.withTimeout(
            adapter.connect(launchConfig),
            connectTimeout,
            `Connection timed out after ${connectTimeout}ms`
          )
        }
        assertRegistered()
        const deferredHealth = Boolean(
          runtimePolicy.deferredServiceStartup && !instance.config.network?.endpoint
        )
        this.updateInstanceState(agentId, instance, {
          connectionStatus: "connected",
          status: "ready",
          lastError: undefined,
          validity: {
            executable: true,
            source: "connect",
            checkedAt: new Date(),
            healthStatus: deferredHealth ? "unknown" : "healthy",
            ...(deferredHealth ? {} : { lastHealthCheckAt: new Date() }),
            blockingReasonCode: undefined,
            blockingReason: undefined,
            negotiation: {
              protocol: instance.config.protocol,
              ...adapter.getAcpInitializationMetadata?.(),
              authRequired: adapter.isAuthenticationRequired?.() ?? false,
            },
            sessionExtensions: this.getSessionExtensionSupport(adapter, instance),
          },
          branchReasonCode: "ok",
          branchReason: "External agent connected",
        })
        instance.capabilities = adapter.capabilities
        instance.tools = adapter.tools
        // ADR-0090 external SSOT: the handshake has happened, so this is the
        // first moment a capability answer may be trusted. Every surface reads
        // the profile from here; nothing re-derives capabilities from the
        // preset, the protocol or the adapter's method list on its own.
        this.refreshCapabilityProfile(agentId, instance, adapter)

        // A connect is the one moment a "this agent has no models" answer is
        // known to be out of date. Anything read BEFORE the handshake was read
        // from an adapter that could not answer yet, and the cache has no TTL
        // for a reason: the surfaces are told when it changes rather than
        // polling. Disconnect already invalidates; connect did not, so a picker
        // that mounted a moment early kept its `unsupported` for the life of
        // the tab.
        forgetAgentModelSurface(agentId)

        externalAgentManagerLogger.info("Connected to external agent", { agentId })
        return
      } catch (error) {
        if (this.disposed || this.instances.get(agentId) !== instance) {
          // The removal closed this adapter before the connect had anything to
          // close. Whatever the connect opened since then is still running.
          await adapter.disconnect().catch(() => undefined)
          throw new Error(`Agent registration cancelled: ${agentId}`)
        }
        lastError = error
        const errorMessage = this.normalizeErrorMessage(error)
        const reasonCode = this.mapConnectionErrorToReasonCode(errorMessage, error)
        this.updateInstanceState(agentId, instance, {
          lastError: errorMessage,
          validity: {
            executable: false,
            source: "connect",
            checkedAt: new Date(),
            blockingReasonCode: reasonCode,
            blockingReason: errorMessage,
            healthStatus:
              reasonCode === "health_check_failed" ? "unhealthy" : instance.validity?.healthStatus,
            sessionExtensions: this.getSessionExtensionSupport(adapter, instance),
          },
          branchReasonCode: reasonCode,
          branchReason: errorMessage,
        })

        const shouldRetry =
          attempt < retryConfig.maxRetries &&
          !this.connectionCoordinator.disconnections.has(agentId) &&
          this.isRetryableError(error, retryConfig.retryOnErrors)

        if (!shouldRetry) {
          this.updateInstanceState(agentId, instance, {
            connectionStatus: "error",
            status: "failed",
            validity: {
              executable: false,
              source: "connect",
              checkedAt: new Date(),
            },
          })
          throw error
        }

        const retryDelay = this.computeRetryDelayMs(retryConfig, attempt + 1)
        externalAgentManagerLogger.warn("Retrying external agent connection", {
          agentId,
          attempt: attempt + 1,
          retryDelay,
          error: errorMessage,
        })

        try {
          await adapter.disconnect()
        } catch (cleanupError) {
          externalAgentManagerLogger.warn("Cleanup failed during retry", {
            agentId,
            attempt: attempt + 1,
            error: this.normalizeErrorMessage(cleanupError),
          })
        }
        await this.sleep(retryDelay)
      }
    }

    this.updateInstanceState(agentId, instance, {
      connectionStatus: "error",
      status: "failed",
      validity: {
        executable: false,
        source: "connect",
        checkedAt: new Date(),
      },
      branchReasonCode: "external_unavailable",
      branchReason: "Failed to connect external agent",
    })
    throw lastError instanceof Error
      ? lastError
      : new Error(`Failed to connect external agent "${agentId}"`)
  }

  /**
   * Disconnect from an external agent
   */
  async disconnect(agentId: string): Promise<void> {
    for (const [poolId, entry] of [...this.workspacePoolInstances])
      if (entry.parentId === agentId) await this.removeAgent(poolId)
    return this.disconnectInstance(agentId)
  }

  private async disconnectInstance(agentId: string): Promise<void> {
    for (const task of [...this.gatewayTasks.values()]) {
      if (task.parentId === agentId) await task.release()
    }
    for (const [childId, child] of [...this.isolatedInstances])
      if (child.parentId === agentId) await this.removeAgent(childId)
    return this.connectionCoordinator.disconnect(
      agentId,
      () => this.disconnectAdapter(agentId),
      Boolean(
        protocolAdapterRegistry.runtimePolicy(this.instances.get(agentId)?.config.protocol)
          .serializeConnections
      )
    )
  }

  private async disconnectAdapter(agentId: string): Promise<void> {
    this.detachSessionEvents(agentId)
    this.hookCheckedAgents.delete(agentId)
    this.managedEventsByAgent.delete(agentId)
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)
    this.nesSessions.delete(agentId)
    this.endSessionHooks(agentId, liveExternalAgentHookSessions(agentId), "disconnected")

    if (adapter) {
      this.intentionalProcessStops.add(agentId)
      try {
        await adapter.disconnect()
      } finally {
        this.intentionalProcessStops.delete(agentId)
      }
    }

    if (instance) {
      this.updateInstanceState(agentId, instance, {
        connectionStatus: "disconnected",
        status: "idle",
        validity: {
          executable: false,
          source: "connect",
          checkedAt: new Date(),
          healthStatus: "unknown",
        },
        branchReasonCode: "external_unavailable",
        branchReason: "External agent disconnected",
      })
      instance.sessions.clear()
    }

    // The session metadata a cached model surface was read alongside has just
    // been cleared, and the next connect may be a different process with a
    // different list. Leaving the entry meant a reconnect answered from it
    // without fetching, so nothing rewrote `metadata.configOptions` and the
    // session panel rendered no config rows at all.
    forgetAgentModelSurface(agentId)
    if (!this.connectionCoordinator.writeScopes.get(agentId)?.users)
      this.connectionCoordinator.writeScopes.delete(agentId)

    externalAgentManagerLogger.info("Disconnected external agent", { agentId })
  }

  /**
   * Reconnect to an external agent
   */
  async reconnect(agentId: string): Promise<void> {
    const adapter = this.adapters.get(agentId)
    adapter?.clearSessionExtensionSupportCache?.()
    // A placement change restarts only this process. Independently keyed
    // workspace processes live until explicit disconnect, removal or eviction.
    await this.disconnectInstance(agentId)
    await this.connect(agentId)
  }

  // ==========================================================================
  // Session Management
  // ==========================================================================

  private buildSessionOptions(
    instance: ExternalAgentInstance,
    options?: ExternalAgentExecutionOptions
  ): SessionCreateOptions {
    const custom = options?.context?.custom as Record<string, unknown> | undefined
    const mcpServers = Array.isArray(custom?.mcpServers)
      ? (custom?.mcpServers as SessionCreateOptions["mcpServers"])
      : undefined
    const additionalDirectories = Array.isArray(custom?.additionalDirectories)
      ? custom.additionalDirectories.filter(
          (directory): directory is string => typeof directory === "string"
        )
      : undefined
    const cwdCandidate =
      options?.workingDirectory ||
      (typeof custom?.workingDirectory === "string" ? custom.workingDirectory : undefined) ||
      (typeof custom?.cwd === "string" ? custom.cwd : undefined) ||
      instance.config.process?.cwd

    const metadataPayload = {
      ...(options?.traceContext?.metadata || {}),
      instructionEnvelope: options?.instructionEnvelope,
      // Per-agent Codex defaults (sandbox mode / reasoning effort / summary)
      // ride to the adapter through metadata — same channel as selectedModel.
      codexOptions: instance.config.codexOptions,
      // Per-execution thinking level. Rides the same metadata channel as
      // `selectedModel`, and because the Codex client only applies
      // `codexOptions.defaultReasoningEffort` when this is undefined, setting it
      // here gives the composer's per-session choice precedence over the
      // per-agent default — matching how model/provider layer everywhere else.
      reasoningEffort: options?.reasoningEffort,
      // The requested model rides the same channel the interactive model picker
      // writes, which is the only one adapters read (e.g. the Codex app-server
      // client lifts it into `thread/start` params.model). Callers used to pass
      // a `model` that nothing consumed.
      selectedModel: options?.model,
      ...protocolAdapterRegistry
        .runtimePolicy(instance.config.protocol)
        .sessionMetadata?.(
          instance.config,
          options,
          this.connectionCoordinator.writeScopes.get(instance.config.id)
        ),
    } as Record<string, unknown>
    const metadata =
      Object.entries(metadataPayload).filter(([, value]) => value !== undefined).length > 0
        ? metadataPayload
        : undefined

    // A thread turn's prompt is Cognia's, which an official engine replaces
    // by its mode (ADR-0268 §2); any other run's prompt is its task.
    const systemPrompt = options?.threadTurn
      ? threadSystemPromptFor(instance.config, options.systemPrompt, options.threadTurn.engineMode)
      : options?.systemPrompt

    return {
      cwd: cwdCandidate,
      systemPrompt,
      context: agentContext(options?.context) as Record<string, unknown> | undefined,
      instructionEnvelope: options?.instructionEnvelope,
      permissionMode: this.resolveEffectivePermissionMode(instance, options?.permissionMode),
      allowedTools: options?.allowedTools,
      nativePolicy: options?.nativePolicy,
      timeout: options?.timeout,
      mcpServers,
      additionalDirectories,
      metadata,
    }
  }

  /**
   * Clamp a requested permission mode to what the agent's backend can actually
   * enforce (e.g. Codex has no `dontAsk`). An omitted execution override uses
   * the agent's configured permission default. Keeping this on the manager
   * means the mode persisted on the session — and surfaced to the UI — always
   * matches the mode the backend runs under.
   */
  private resolveEffectivePermissionMode(
    instance: ExternalAgentInstance,
    requested: AcpPermissionMode | undefined
  ): AcpPermissionMode | undefined {
    const mode = requested ?? instance.config.defaultPermissionMode
    if (!mode) return undefined
    return adaptPermissionMode(mode, instance.config.protocol).mode
  }

  /** Reserve the process-wide writable scope before a Codex turn can connect. */
  private async acquireProcessWriteScope(
    agentId: string,
    options?: PermissionBoundExternalExecutionOptions
  ) {
    const instance = this.instances.get(agentId)
    return acquireProcessWriteScope(agentId, options, {
      instance,
      adapter: this.adapters.get(agentId),
      policy: protocolAdapterRegistry.runtimePolicy(instance?.config.protocol),
      profile: this.getAgentCapabilityProfile(agentId),
      scopes: this.connectionCoordinator.writeScopes,
      connections: this.connectionCoordinator.connections,
      resolvePermissionMode: (current, mode) => this.resolveEffectivePermissionMode(current, mode),
      warn: (message, data) => externalAgentManagerLogger.warn(message, data),
      normalizeError: (error) => this.normalizeErrorMessage(error),
      liveSessions: () => this.liveSessions(agentId),
      latestSession,
      disconnect: () => this.disconnect(agentId),
    })
  }

  private async resolveExecutionSession(
    adapter: ProtocolAdapter,
    instance: ExternalAgentInstance,
    options?: ExternalAgentExecutionOptions
  ): Promise<ExternalAgentSession> {
    // A reset starts the conversation's next external session from scratch
    // (the caller hands the history over instead). A Cognia gateway task id is
    // never a native session to resume on this lane.
    const reset = options?.resetExternalSession === true
    const requestedSessionId =
      options?.sessionId ??
      (typeof options?.context?.custom?.sessionId === "string"
        ? options.context.custom.sessionId
        : undefined)
    let preferredSessionId =
      reset || requestedSessionId?.startsWith("cognia-gateway:") ? undefined : requestedSessionId
    const chatSessionId =
      typeof options?.context?.custom?.chatSessionId === "string"
        ? options.context.custom.chatSessionId
        : undefined
    const sessionOptions = this.buildSessionOptions(instance, options)

    const authoritative = protocolAdapterRegistry
      .runtimePolicy(instance.config.protocol)
      .authoritativeSessions?.(adapter)
    let session = preferredSessionId
      ? authoritative
        ? adapter.getSession(preferredSessionId)
        : (instance.sessions.get(preferredSessionId) ?? adapter.getSession?.(preferredSessionId))
      : chatSessionId && !reset
        ? latestSession(
            adapter
              .getSessions()
              .filter((candidate) => candidate.metadata?.cogniaSessionId === chatSessionId)
          )
        : undefined
    // Re-enter the existing, visibility-checked resume route to apply Codex's
    // per-thread policy. A cached native session never silently keeps its old MCP floor.
    if (
      session &&
      options?.nativePolicy &&
      ["codex-app-server", "codex-siwc-app-server"].includes(instance.config.protocol) &&
      JSON.stringify(session.metadata?.nativePolicy) !== JSON.stringify(options.nativePolicy)
    ) {
      preferredSessionId = session.id
      session = undefined
    }
    // Never silently reuse a cached session whose cwd differs from the
    // requested execution root unless the protocol honors per-turn `workingDirectory`.
    const perTurnCwdProtocols = new Set([
      "codex-app-server",
      "codex-siwc-app-server",
      "continue-cli",
      "aider-cli",
      "pi-rpc",
      "dsh-sdk",
    ])
    const normalizeDir = (value: unknown): string | undefined => {
      if (typeof value !== "string") return undefined
      const trimmed = value.trim().replace(/[\\/]+$/, "")
      return trimmed.length > 0 ? trimmed : undefined
    }
    const requestedWorkingDir = normalizeDir(options?.workingDirectory ?? sessionOptions?.cwd)
    const cachedWorkingDir = normalizeDir(session?.metadata?.cwd)
    // R2-P1 #7: for non-per-turn-cwd protocols, do not reuse a cached session
    // whose cwd is unknown or differs from the requested execution root.
    if (
      session &&
      requestedWorkingDir &&
      (!cachedWorkingDir || requestedWorkingDir !== cachedWorkingDir) &&
      !perTurnCwdProtocols.has(instance.config.protocol)
    ) {
      preferredSessionId = undefined
      session = undefined
    }
    const prepare = protocolAdapterRegistry.runtimePolicy(
      instance.config.protocol
    ).prepareCachedSession
    if (session && prepare) {
      try {
        session = (await prepare(adapter, session, sessionOptions)) ?? session
      } catch (error) {
        if (!adapter.getSession(session.id)) instance.sessions.delete(session.id)
        throw error
      }
    }
    // A cached session was created earlier, with an earlier `selectedModel`;
    // unlike createSession/resumeSession it never sees `sessionOptions`, so a
    // model requested now has to be applied to it explicitly (below).
    if (!session && preferredSessionId) {
      const resumeSupport = this.getSessionExtensionSupport(adapter, instance)["session/resume"]
      const unsupportedByContract = resumeSupport.state === "unsupported"
      const resumeSession = adapter.resumeSession
      const missingResumeMethod = !resumeSession

      if (
        !missingResumeMethod &&
        !unsupportedByContract &&
        !(await this.adapterCanResume(adapter, preferredSessionId))
      ) {
        // Nothing left to resume it from (A2A keeps a context id per session
        // for a limited time): a new session, reported below as unavailable.
      } else if (missingResumeMethod || unsupportedByContract) {
        if (missingResumeMethod) {
          this.setSessionExtensionSupport(
            instance.config.id,
            instance,
            "session/resume",
            "unsupported",
            "extension_unsupported",
            "Agent does not support session resume"
          )
        }
        this.updateInstanceState(instance.config.id, instance, {
          validity: {
            source: "execution",
            lifecycleStage: "session_extensions",
          },
          branchReasonCode: resumeSupport.reasonCode ?? "extension_unsupported",
          branchReason:
            resumeSupport.reason ??
            "Preferred external session cannot be resumed because session/resume is unsupported.",
          branchOutcome: "blocked",
          correlation: buildCorrelationMetadata({
            sessionId: preferredSessionId,
            source: "manager",
          }),
        })
      } else {
        try {
          const releaseCapacity = await this.ensureSessionCapacity(
            instance.config.id,
            preferredSessionId
          )
          try {
            session = await resumeSession.call(adapter, preferredSessionId, sessionOptions)
          } finally {
            releaseCapacity()
          }
          this.detachSessionEvents(instance.config.id, preferredSessionId)
          // R2B-5: verify the resumed session's cwd matches `requestedWorkingDir`
          // on non-per-turn-cwd protocols; otherwise fall through to createSession.
          if (
            session &&
            requestedWorkingDir &&
            !perTurnCwdProtocols.has(instance.config.protocol)
          ) {
            const resumedCwd = normalizeDir(session.metadata?.cwd)
            if (resumedCwd && resumedCwd !== requestedWorkingDir) {
              session = undefined
            }
          }
        } catch (error) {
          if (
            isExternalAgentMethodNotFoundError(error) ||
            isExternalAgentSessionExtensionUnsupportedForMethod(error, "session/resume")
          ) {
            this.setSessionExtensionSupport(
              instance.config.id,
              instance,
              "session/resume",
              "unsupported",
              "extension_unsupported",
              "Agent does not support session resume"
            )
            this.updateInstanceState(instance.config.id, instance, {
              validity: {
                source: "execution",
                lifecycleStage: "session_extensions",
              },
              branchReasonCode: "extension_unsupported",
              branchReason:
                "Preferred external session cannot be resumed because session/resume is unsupported.",
              branchOutcome: "blocked",
              correlation: buildCorrelationMetadata({
                sessionId: preferredSessionId,
                source: "manager",
              }),
            })
          } else {
            this.updateInstanceState(instance.config.id, instance, {
              branchReasonCode: "session_resolution_failed",
              branchReason: this.normalizeErrorMessage(error),
              branchOutcome: "blocked",
              correlation: buildCorrelationMetadata({
                sessionId: preferredSessionId,
                source: "manager",
              }),
            })
            throw error
          }
          session = undefined
        }
      }
    }

    if (!session) {
      if (preferredSessionId && instance.config.metadata?.cogniaGatewayTask) {
        throw new Error(
          "The isolated gateway task could not resume its saved session; no new session was created"
        )
      }
      const releaseCapacity = await this.ensureSessionCapacity(instance.config.id)
      try {
        session = await adapter.createSession(sessionOptions)
        instance.sessions.set(session.id, session)
        const untold = this.untoldSessions.get(instance) ?? new Set()
        this.untoldSessions.set(instance, untold.add(session.id))
      } finally {
        releaseCapacity()
      }
      if (preferredSessionId) {
        const latestReasonCode = instance.validity?.lastBranchReasonCode
        const latestReason = instance.validity?.lastBranchReason
        const reasonCode =
          latestReasonCode === "extension_unsupported"
            ? latestReasonCode
            : "session_resolution_failed"
        const reason =
          latestReasonCode === "extension_unsupported"
            ? (latestReason ??
              "Preferred external session cannot be resumed because session/resume is unsupported.")
            : `Preferred external session "${preferredSessionId}" unavailable; created a new session.`
        this.updateInstanceState(instance.config.id, instance, {
          branchReasonCode: reasonCode,
          branchReason: reason,
          branchOutcome: reasonCode === "extension_unsupported" ? "blocked" : "external",
          correlation: buildCorrelationMetadata({
            sessionId: preferredSessionId,
            source: "manager",
          }),
        })
      }
    }

    if (chatSessionId || requestedWorkingDir) {
      session.metadata = {
        ...(session.metadata ?? {}),
        ...(chatSessionId ? { cogniaSessionId: chatSessionId } : {}),
        ...(requestedWorkingDir && !session.metadata?.cwd ? { cwd: requestedWorkingDir } : {}),
      }
    }

    if (options?.model) {
      await this.applyModelToSession(adapter, session, options.model)
    }

    // Strictly after the model, never in parallel with it. The ladder an agent
    // honours is a property of the model it is currently on — Pi reports seven
    // levels for one model and three for another, and clamps anything outside
    // the list to `off` while answering `success: true`. Resolving the ladder
    // before the model switch lands would fold the level against the OUTGOING
    // model's list, which is how "max" quietly becomes "off".
    if (options?.reasoningEffort) {
      await this.applyThinkingLevelToSession(
        adapter,
        session,
        options.reasoningEffort,
        instance.config.id,
        Boolean(options.model)
      )
    }

    instance.sessions.set(session.id, session)
    this.attachSessionEvents(instance.config.id, session.id)
    return session
  }

  /**
   * Switch an already-created session onto a newly requested model.
   *
   * An adapter with no model axis at all has nothing to switch, and that stays
   * a silent no-op: the configured model is simply not a thing that agent has.
   *
   * A REFUSAL is different, and used to be logged and swallowed. The turn then
   * ran on whatever model the agent happened to be on while every surface named
   * the one the user picked. Pi makes this concrete: a Cognia session runs
   * `--no-extensions`, so an extension-contributed model answers
   * `set_model: Model not found`, and the turn quietly went to Pi's default
   * provider. What came back was that other model's answer, or that other
   * provider's billing error, under the chosen model's name.
   *
   * So a refusal now fails the turn and says which model was refused and why.
   * The user can pick another; nobody is charged for an answer they did not
   * ask for.
   */
  private async applyModelToSession(
    adapter: ProtocolAdapter,
    session: ExternalAgentSession,
    model: string
  ): Promise<void> {
    // Awaited: unlike the public `getConfigOptions` capability, this call site
    // is already async and can wait for an adapter that has to ask its process.
    const configOptions = await adapter.getConfigOptions?.(session.id)
    const modelOption = configOptions?.find(
      (option): option is Extract<AcpConfigOption, { type: "select" }> =>
        option.category === "model" && option.type === "select"
    )
    if (modelOption && adapter.setConfigOption) {
      if (modelOption.currentValue === model) {
        session.metadata = { ...(session.metadata ?? {}), selectedModel: model }
        return
      }
      try {
        const updated = await adapter.setConfigOption(session.id, modelOption.id, model)
        this.assertModelLanded(updated, model)
        session.metadata = { ...(session.metadata ?? {}), selectedModel: model }
      } catch (error) {
        externalAgentManagerLogger.warn("setConfigOption failed for model", {
          sessionId: session.id,
          model,
          error: error instanceof Error ? error.message : String(error),
        })
        throw modelRefusedError(model, error)
      }
      return
    }

    const current = (session.metadata as Record<string, unknown> | undefined)?.selectedModel
    if (current === model) return
    if (!adapter.setSessionModel) return
    try {
      await adapter.setSessionModel(session.id, model)
      session.metadata = { ...(session.metadata ?? {}), selectedModel: model }
    } catch (error) {
      externalAgentManagerLogger.warn("setSessionModel failed for a reused session", {
        sessionId: session.id,
        model,
        error: error instanceof Error ? error.message : String(error),
      })
      throw modelRefusedError(model, error)
    }
  }

  /**
   * Refuse a write the agent accepted and did not perform.
   *
   * An adapter's `setConfigOption` answers with the option list as it stands
   * AFTER the write, which makes the write checkable rather than merely
   * attempted. That distinction is not theoretical on this rail: Pi accepts an
   * unsupported thinking level, answers success and silently clamps to `off`,
   * and an agent that did the same on its model axis would run the whole turn
   * on a model nobody chose while every surface named the one they did.
   *
   * Only a positively contradictory read fails. An adapter that answers with
   * no model option, or with no current value, has told us nothing, and
   * refusing a turn over an unreadable answer would ground agents that are
   * working fine.
   */
  private assertModelLanded(updated: AcpConfigOption[] | undefined, model: string): void {
    const option = updated?.find(
      (candidate): candidate is Extract<AcpConfigOption, { type: "select" }> =>
        candidate.category === "model" && candidate.type === "select"
    )
    const landed = option?.currentValue
    if (!landed || landed === model) return
    throw new Error(
      `the agent accepted the change and stayed on "${landed}", so it may not exist in this session's catalog`
    )
  }

  /**
   * Switch an already-created session onto the requested thinking depth.
   *
   * The composer's depth chip reaches Codex through `metadata.reasoningEffort`,
   * which the Codex app-server client reads. Every other adapter ignores that
   * channel entirely and takes its depth the way it takes its model: as a
   * `thought_level` config option written with `setConfigOption`. On Pi — the
   * one agent that publishes a per-model ladder worth picking from — the chip
   * was therefore inert, and a conversation ran at whatever depth the agent
   * happened to boot with.
   *
   * Folds rather than forwards. Pi accepts an unsupported level, answers
   * `success: true`, and silently clamps to `off` (verified against 0.84.1), so
   * an unvalidated write turns "think hard" into "don't think" with no error
   * anywhere. {@link clampThinkingLevel} steps DOWN to the nearest published
   * level, because overspending a reasoning budget is worse than underspending
   * one.
   *
   * Best-effort, like {@link applyModelToSession}: an agent with no depth
   * concept has nothing to set, and a refused level should not kill a turn that
   * still runs fine at the session's current depth.
   */
  private async applyThinkingLevelToSession(
    adapter: ProtocolAdapter,
    session: ExternalAgentSession,
    level: string,
    agentId: string,
    modelJustChanged: boolean
  ): Promise<void> {
    if (!adapter.setConfigOption) return
    // Through the shared cache, not an RPC of its own. The composer's model and
    // effort chips already ask for this exact reply once per (agent, session)
    // and hold it, so re-reading it here bought a second `session/config_options`
    // round trip on EVERY turn, including the many where nothing needs writing.
    //
    // A model write is the one thing that invalidates it, because the ladder an
    // agent honours is a property of the model it is currently on. That case
    // refreshes, which also re-primes the cache the chips read.
    const cached = modelJustChanged ? null : cachedAgentModelSurface(agentId, session.id)
    const surface =
      cached?.status === "ready"
        ? cached.thinking
        : (await loadAgentModelSurface(agentId, session.id, { refresh: modelJustChanged })).thinking
    if (surface.write.kind !== "config-option") return
    const resolved = clampThinkingLevel(level, surface.levels)
    // Nothing publishable matched. Leaving the session alone is the honest
    // outcome: writing the app's own vocabulary at an agent that did not list it
    // is the silent-clamp bug this method exists to prevent. Said out loud
    // rather than swallowed, because the composer's chip still reads the level
    // the user picked and nothing else will mention the difference.
    if (!resolved) {
      externalAgentManagerLogger.warn("thinking level dropped: agent published no match", {
        sessionId: session.id,
        requested: level,
        published: surface.levels,
      })
      return
    }
    if (resolved !== level) {
      externalAgentManagerLogger.info("thinking level folded onto the agent's ladder", {
        sessionId: session.id,
        requested: level,
        resolved,
        published: surface.levels,
      })
    }
    if (surface.currentLevel === resolved) {
      session.metadata = { ...(session.metadata ?? {}), thinkingLevel: resolved }
      return
    }
    try {
      // Through the public write path, not the bare adapter: it owns the
      // gateway remap and, just as importantly, forgetAgentModelSurface — a
      // Devin thinking write lands as a model-variant switch, and a stale
      // surface would keep naming the pre-write variant on every chip.
      const updated = await this.setConfigOption(
        agentId,
        session.id,
        surface.write.optionId,
        resolved
      )
      const landedModel = findModelConfigOption(updated)?.currentValue
      session.metadata = {
        ...(session.metadata ?? {}),
        thinkingLevel: resolved,
        ...(landedModel ? { selectedModel: landedModel } : {}),
      }
    } catch (error) {
      externalAgentManagerLogger.warn("setConfigOption failed for thinking level", {
        sessionId: session.id,
        requested: level,
        resolved,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private resolveTraceSessionId(
    options: ExternalAgentExecutionOptions | undefined,
    acpSessionId: string
  ): string {
    const traceSessionId = options?.traceContext?.sessionId
    if (typeof traceSessionId === "string" && traceSessionId.trim().length > 0) {
      return traceSessionId
    }

    if (typeof options?.sessionId === "string" && options.sessionId.trim().length > 0) {
      return options.sessionId
    }

    const legacySessionId = options?.context?.custom?.sessionId
    if (typeof legacySessionId === "string" && legacySessionId.trim().length > 0) {
      return legacySessionId
    }

    return acpSessionId
  }

  private createTraceBridge(
    agentId: string,
    instance: ExternalAgentInstance,
    session: ExternalAgentSession,
    options?: ExternalAgentExecutionOptions
  ) {
    const traceSessionId = this.resolveTraceSessionId(options, session.id)
    const traceMetadata = options?.traceContext?.metadata
    const modelIdFromMetadata =
      traceMetadata && typeof traceMetadata.modelId === "string" ? traceMetadata.modelId : undefined

    return createExternalAgentTraceBridge({
      sessionId: traceSessionId,
      turnId: options?.traceContext?.turnId ?? traceSessionId,
      traceId: options?.traceContext?.traceId,
      spanId: options?.traceContext?.spanId,
      parentSpanId: options?.traceContext?.parentSpanId,
      tracestate: options?.traceContext?.tracestate,
      modelId: modelIdFromMetadata,
      agentId,
      agentName: instance.config.name,
      protocol: instance.config.protocol,
      transport: instance.config.transport,
      acpSessionId: session.id,
      tags: ["external-agent", ...(options?.traceContext?.tags ?? [])],
      metadata: {
        ...traceMetadata,
      },
    })
  }

  /**
   * Create a session with an external agent
   */
  async createSession(
    agentId: string,
    options?: SessionCreateOptions
  ): Promise<ExternalAgentSession> {
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)

    if (!adapter || !instance) {
      throw new Error(`Agent not found: ${agentId}`)
    }

    if (!adapter.isConnected()) {
      throw new Error(`Agent not connected: ${agentId}`)
    }

    const releaseCapacity = await this.ensureSessionCapacity(agentId)
    try {
      const session = await adapter.createSession(options)
      instance.sessions.set(session.id, session)
      this.attachSessionEvents(agentId, session.id)
      this.startSessionHooks(agentId, session.id, "startup")
      return session
    } finally {
      releaseCapacity()
    }
  }

  /**
   * What this machine's managed hooks require of `config`'s agent before it
   * starts (ADR-0040, D12, D24), from the capability table's hook row for its
   * protocol and preset. A shell that cannot read managed settings (web,
   * mobile) starts no agent process, so it has nothing to enforce.
   */
  private async assessManagedHooks(
    agentId: string,
    config: ExternalAgentConfig
  ): Promise<ManagedHookEnforcement & { events: readonly string[] }> {
    let events: string[] | null
    try {
      events = await managedHookEvents({
        agentId,
        sessionId: `connect:${agentId}`,
        agentKind: "external",
        agentRef: agentId,
        cwd: config.process?.cwd,
      })
    } catch (error) {
      // Managed hooks fail closed: an unanswered check is not proof there are none.
      throw new Error(
        `Could not check this machine's managed hooks before starting ${config.name || agentId}: ${this.normalizeErrorMessage(error)}`,
        { cause: error }
      )
    }
    if (!events) return { action: "run", events: [] }
    const presetId = externalAgentPresetIdOf(config)
    return {
      ...managedHookEnforcement(externalHookEffects(config.protocol, presetId), events),
      events,
    }
  }

  /**
   * Native Claude settings deduplication mode for `config` (when external
   * Claude Code already runs its own `.claude/settings(.local).json` / OS
   * managed files natively).
   */
  private nativeClaudeSettingsForConfig(config: ExternalAgentConfig | undefined) {
    if (!config) return undefined
    const presetId = externalAgentPresetIdOf(config)
    const effects = externalHookEffects(config.protocol, presetId)
    const stateIsolated =
      config.stateIsolation === "isolated" ||
      Boolean(config.metadata?.cogniaGatewayTask) ||
      isIsolatedLaunch(config.process?.env)
    return nativeClaudeSettingsMode({
      nativeManagedSettings: effects.nativeManagedSettings,
      stateIsolated,
    })
  }

  /**
   * Run the `UserPromptSubmit` hooks on `prompt` before the agent receives it
   * (`admitExternalAgentPrompt`); a consequential fire shows as a hook row.
   * A block throws `ExternalPromptBlockedError` and the turn never starts.
   */
  private admitPrompt(
    agentId: string,
    sessionId: string,
    hookCtx: AgentHookContext,
    prompt: string,
    options: ExternalAgentExecutionOptions | undefined
  ): Promise<string> {
    return admitExternalAgentPrompt(hookCtx, prompt, (notice) => {
      const hookEvent: ExternalAgentHookFireEvent = {
        type: "hook_fire",
        timestamp: new Date(),
        sessionId,
        ...notice,
      }
      this.emitEvent(agentId, hookEvent)
      options?.onEvent?.(hookEvent)
    })
  }

  /** Drop a `hookCheck` flag the agent was not launched to send. */
  private dropUnlaunchedHookCheck(
    agentId: string,
    event: Extract<ExternalAgentEvent, { type: "permission_request" }>
  ): void {
    if (event.request.hookCheck && !this.hookCheckedAgents.has(agentId)) {
      delete event.request.hookCheck
    }
  }

  /**
   * A hook-check ask would run without asking. A configured automatic
   * approval also needs no dialog. Keep deciding separate from delivery so a
   * failed send never falls back to sending a second decision.
   */
  private automaticApproval(
    agentId: string,
    event: Extract<ExternalAgentEvent, { type: "permission_request" }>
  ): AcpPermissionResponse | undefined {
    const config = this.instances.get(agentId)?.config
    if (!event.request.hookCheck && configuredApprovalPolicy(config, event.request) !== "approve")
      return undefined
    return {
      requestId: event.request.requestId ?? event.request.id,
      granted: true,
      reason: event.request.hookCheck
        ? "no hook objected; the agent runs this call without asking"
        : "approved by this agent's auto-approval list",
    }
  }

  /**
   * Make room for one more native session under the configuration's
   * `maxConcurrentSessions`.
   *
   * A connected agent keeps one native session per conversation for as long as
   * it stays connected, so a hard refusal at the limit would break the next
   * conversation for good. Instead the least recently active IDLE sessions are
   * closed; a conversation whose session was closed continues through
   * `session/resume` where the agent supports it and in a new session where it
   * does not, exactly as after a reconnect. Only when every open session is
   * mid-turn is the new one refused. No limit configured means no limit.
   *
   * Gateway task sessions are not native sessions of this process and do not
   * count.
   */
  private pendingSessions = new Map<string, Set<string | symbol>>()
  private sessionCapacityLocks = new Map<string, Promise<void>>()

  /** `resuming` names the session a resume opens: it takes one place, not two. */
  private async ensureSessionCapacity(agentId: string, resuming?: string): Promise<() => void> {
    const previous = this.sessionCapacityLocks.get(agentId) ?? Promise.resolve()
    let releaseLock!: () => void
    const currentLock = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    this.sessionCapacityLocks.set(agentId, currentLock)
    await previous
    try {
      const instance = this.instances.get(agentId)
      const limit = positiveInteger(instance?.config.maxConcurrentSessions)
      if (!instance || limit === undefined) return () => {}

      const pending = this.pendingSessions.get(agentId) ?? new Set<string | symbol>()
      const open = this.liveSessions(agentId).filter(
        (session) => !session.id.startsWith("cognia-gateway:")
      )
      const isOpen = (id: string | symbol) => open.some((session) => session.id === id)
      const held = resuming ?? Symbol(agentId)
      if (isOpen(held) || pending.has(held)) return () => {}
      const taken = open.length + [...pending].filter((id) => !isOpen(id)).length
      const excess = taken - limit + 1
      if (excess > 0) {
        const activity = (session: ExternalAgentSession): number => {
          const time = session.lastActivityAt ? new Date(session.lastActivityAt).getTime() : NaN
          return Number.isFinite(time) ? time : -Infinity
        }
        const idle = open
          .filter((session) => session.status !== "executing")
          .sort((left, right) => activity(left) - activity(right))
        if (idle.length < excess) {
          throw new ExternalAgentLifecycleError(
            "session_limit_reached",
            `agent ${agentId} already has ${taken} sessions open (limit ${limit}) and none is idle`,
            { agentId, limit }
          )
        }
        for (const session of idle.slice(0, excess)) {
          await this.closeSession(agentId, session.id)
        }
      }

      pending.add(held)
      this.pendingSessions.set(agentId, pending)
      return () => {
        pending.delete(held)
        if (pending.size === 0 && this.pendingSessions.get(agentId) === pending) {
          this.pendingSessions.delete(agentId)
        }
      }
    } finally {
      if (this.sessionCapacityLocks.get(agentId) === currentLock) {
        this.sessionCapacityLocks.delete(agentId)
      }
      releaseLock()
    }
  }

  /**
   * Close a session
   */
  async closeSession(agentId: string, sessionId: string): Promise<void> {
    const gateway = parseGatewaySessionId(sessionId)
    if (gateway) {
      const active = this.gatewayTasks.get(`gateway-task-${gateway.taskId}`)
      if (active?.parentId === agentId) await active.release()
      this.instances.get(agentId)?.sessions.delete(sessionId)
      return
    }
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)

    if (adapter) {
      await adapter.closeSession(sessionId)
      this.detachSessionEvents(agentId, sessionId)
      this.endSessionHooks(agentId, [sessionId], "closed")
    }

    if (instance) {
      instance.sessions.delete(sessionId)
    }
  }

  /**
   * The sessions this agent has open right now.
   *
   * Read from the adapter rather than from `instance.sessions` so a session an
   * adapter created on its own (a resume, a fork) is included. Callers that
   * need "the one the user is looking at" should prefer an executing session
   * and fall back to the most recent, which is what
   * {@link resolveLiveSessionId} does.
   */
  liveSessions(agentId: string): ExternalAgentSession[] {
    const gateway = [...(this.instances.get(agentId)?.sessions.values() ?? [])].filter((session) =>
      session.id.startsWith("cognia-gateway:")
    )
    return [...(this.adapters.get(agentId)?.getSessions() ?? []), ...gateway]
  }

  /**
   * The session a surface should describe: the executing one, else the last.
   *
   * `null` when the agent is connected but has never opened a session, which
   * is an ordinary state right after connecting and not an error.
   */
  resolveLiveSessionId(agentId: string): string | null {
    const sessions = this.liveSessions(agentId)
    if (sessions.length === 0) return null
    const executing = sessions.find((session) => session.status === "executing")
    return (executing ?? sessions[sessions.length - 1]).id
  }

  /**
   * The external session owned by one Cognia conversation.
   *
   * Reads {@link liveSessions} for the same reason that does: the adapter is
   * the one store that includes a session it created itself. Reading
   * `instance.sessions` here disagreed with the reuse lookup in `execute`,
   * which already read the adapter, so one of them could find the session
   * while the other reported the agent had nothing open.
   *
   * `kind` separates the two lanes a conversation can use: a native caller
   * (the agent's own model picker, a native resume) must never be handed a
   * Cognia gateway task id, and the gateway lane must never continue a native
   * session. A gateway lookup with `originDeviceId` only answers with tasks
   * that device owns (`null` is the Host's own, unpaired turns). Several
   * sessions can share one conversation after a reset; the most recently
   * active one is the conversation's current session.
   */
  resolveConversationSessionId(
    agentId: string,
    chatSessionId: string,
    filter: { kind: "native" | "gateway"; originDeviceId?: string | null } = { kind: "native" }
  ): string | null {
    const gateway = filter.kind === "gateway"
    return (
      latestSession(
        this.liveSessions(agentId).filter(
          (session) =>
            session.metadata?.cogniaSessionId === chatSessionId &&
            session.id.startsWith("cognia-gateway:") === gateway &&
            (!gateway ||
              filter.originDeviceId === undefined ||
              (session.metadata?.cogniaGatewayOriginDeviceId ?? null) === filter.originDeviceId)
        )
      )?.id ?? null
    )
  }

  /**
   * Hand one live native session to a Cognia conversation.
   *
   * Stamps the same `cogniaSessionId` marker `resolveExecutionSession` writes
   * after a turn, so {@link resolveConversationSessionId} and the reuse lookup
   * in `execute` both answer with this session for that conversation's next
   * native turn instead of opening a fresh one. `false` when the session is
   * not live on this agent (resume it first) or is a gateway task, which a
   * native conversation must never continue.
   */
  bindSessionToConversation(agentId: string, sessionId: string, chatSessionId: string): boolean {
    if (sessionId.startsWith("cognia-gateway:")) return false
    const session = this.liveSessions(agentId).find((candidate) => candidate.id === sessionId)
    if (!session) return false
    session.metadata = { ...(session.metadata ?? {}), cogniaSessionId: chatSessionId }
    const cached = this.instances.get(agentId)?.sessions.get(sessionId)
    if (cached && cached !== session) {
      cached.metadata = { ...(cached.metadata ?? {}), cogniaSessionId: chatSessionId }
    }
    return true
  }

  /**
   * Get a session by ID
   */
  getSession(agentId: string, sessionId: string): ExternalAgentSession | undefined {
    if (parseGatewaySessionId(sessionId))
      return this.instances.get(agentId)?.sessions.get(sessionId)
    return this.adapters.get(this.sessionOwner(agentId, sessionId))?.getSession(sessionId)
  }

  // ============================================================================
  // Execution
  // ============================================================================

  /**
   * Execute a prompt on an external agent (streaming)
   */
  private executionPersonalSource(
    agentId: string,
    options?: ExternalAgentExecutionOptions
  ): PersonalEgressContext {
    const adapter = this.adapters.get(agentId)
    const chatSessionId = options?.context?.custom?.chatSessionId
    const sessionId =
      options?.sessionId ??
      (options?.resetExternalSession !== true && typeof chatSessionId === "string"
        ? this.resolveConversationSessionId(agentId, chatSessionId)
        : undefined)
    const retained =
      adapter && sessionId
        ? this.sessionContentPolicies.get(adapter)?.get(sessionId)?.personalSource
        : undefined
    const supplied = personalEgressOptionsSource(options)
    return retained && supplied
      ? bindPersonalOperationSources({}, [retained, supplied])
      : (supplied ?? retained ?? {})
  }

  /**
   * Whether the agent's runtime reports what a turn spent, so a run budget
   * can charge and stop it on its native login (ADR-0243 3B-2).
   */
  reportsTurnUsage(agentId: string): boolean {
    const adapter = this.adapters.get(agentId)
    return adapter !== undefined && executionSemanticsOf(adapter).usageReport === "turn"
  }

  /**
   * ADR-0243 ledger hold for one external execution. A task on a Cognia model
   * runs through the Host gateway with what the hold buys as its ticket's
   * ceiling; a native login is charged its running usage as the engine
   * reports it and stopped once that reaches the hold. The hold settles on
   * the turn's usage after a successful turn (on the gateway lane, also after
   * its ticket is revoked); anything else is charged in full. Under a finite
   * token or dollar hold, a native engine that reports no usage is refused.
   */
  private async beginExternalBudget(
    agentId: string,
    options: PermissionBoundExternalExecutionOptions | undefined
  ) {
    const [
      { externalRunAuthorityId, externalMeteredUsage },
      { beginRailBudget },
      { bindPersonalEgressOptions },
      { RunBudgetError },
    ] = await Promise.all([
      import("./policy/run-authority"),
      import("@/lib/execution/run-budget-rail"),
      import("@/lib/execution/personal-egress"),
      import("@/lib/execution/run-ledger"),
    ])
    const source = personalEgressOptionsSource(options)
    const instance = this.instances.get(agentId)
    const binding = instance ? gatewayBindingFor(instance.config, options) : undefined
    const budget = await beginRailBudget(
      externalRunAuthorityId(source),
      { providerId: binding?.providerId, modelId: binding?.modelId ?? options?.model ?? "" },
      {
        ...(options?.maxBudgetUsd !== undefined ? { caps: { costUsd: options.maxBudgetUsd } } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      }
    )
    if (!budget) return undefined
    const { tokens } = budget
    if (!binding && tokens !== undefined && !this.reportsTurnUsage(agentId)) {
      // Its spend could be neither counted nor stopped. Nothing has left yet.
      await budget.finish({ inputTokens: 0, outputTokens: 0 }, true)
      throw new RunBudgetError("unmetered")
    }
    const usage = createTurnUsageTracker()
    const evidence: ExternalBudgetEvidence = { completed: false, gateway: false, revoked: false }
    // The copy carries the hold's signal and keeps the Host-bound source. On
    // the gateway lane what the hold buys becomes the task ticket's ceiling,
    // so one call cannot overrun it. Both lanes hand every event to onEvent.
    const bounded: PermissionBoundExternalExecutionOptions = {
      ...options,
      signal: budget.signal,
      ...(tokens !== undefined
        ? {
            gatewayTicketBudget: {
              maxTokens: Math.max(
                1,
                Math.floor(Math.min(options?.gatewayTicketBudget?.maxTokens ?? Infinity, tokens))
              ),
            },
          }
        : {}),
      onEvent: (event) => {
        if (usage.observe(event)) {
          const running = externalMeteredUsage(usage.current())
          if (running) void budget.observe(running).catch(() => undefined)
        }
        if (
          (event.type === "done" && event.success) ||
          (event.type === "session_end" && event.reason === "completed")
        )
          evidence.completed = true
        options?.onEvent?.(event)
      },
    }
    if (source) bindPersonalEgressOptions(bounded, source)
    return {
      options: bounded,
      evidence,
      /** `result` is what a non-streaming execution returned, when it did. */
      finish(result?: Pick<ExternalAgentResult, "success" | "tokenUsage">) {
        if (result?.success) evidence.completed = true
        return budget.finish(
          externalMeteredUsage(result?.tokenUsage ?? usage.current()),
          evidence.completed && (!evidence.gateway || evidence.revoked)
        )
      },
    }
  }

  async *executeStreaming(
    agentId: string,
    prompt: string,
    options?: PermissionBoundExternalExecutionOptions
  ): AsyncIterable<ExternalAgentEvent> {
    const held = await this.beginExternalBudget(agentId, options)
    if (!held) return yield* this.executeStreamingUnbudgeted(agentId, prompt, options)
    try {
      yield* this.executeStreamingUnbudgeted(agentId, prompt, held.options, held.evidence)
    } finally {
      await held.finish()
    }
  }

  private async *executeStreamingUnbudgeted(
    agentId: string,
    prompt: string,
    options?: PermissionBoundExternalExecutionOptions,
    evidence?: ExternalBudgetEvidence
  ): AsyncIterable<ExternalAgentEvent> {
    assertExternalAgentContentSafety(prompt, options)
    const { bindPersonalEgressSession, bindPersonalEgressOptions } =
      await import("@/lib/execution/personal-egress")
    // Canonical run producers bind options at their Host dispatch boundary.
    // Resumes retain the sources already consumed by that native session;
    // new content callers add their exact Host run at the dispatch boundary.
    const personalContext = this.executionPersonalSource(agentId, options)
    const { enforceExternalRunAuthority } = await import("./policy/run-authority")
    const runSource = personalEgressOptionsSource(options)
    const authorityOptions = await enforceExternalRunAuthority(
      runSource,
      options,
      this.instances.get(agentId)?.config
    )
    if (authorityOptions && authorityOptions !== options) {
      options = bindPersonalEgressOptions(authorityOptions, personalContext)
    }
    const isolated = await this.isolatedExecution(agentId, options, runSource)
    if (isolated) {
      try {
        yield* this.executeStreamingUnbudgeted(isolated.agentId, prompt, isolated.options, evidence)
      } finally {
        await isolated.release()
      }
      return
    }
    const pooled = await this.workspacePooledExecution(agentId, options)
    if (pooled) {
      try {
        yield* this.executeStreamingUnbudgeted(pooled.agentId, prompt, pooled.options, evidence)
      } finally {
        pooled.release()
      }
      return
    }
    let releasePersonal = () => {}
    try {
      const personal = await this.personalLaunch(agentId, personalContext, options)
      // A personal launch reaches only the Host's own services, so it can
      // acknowledge another mark; any other session refuses one.
      releasePersonal = bindPersonalEgressSession(
        personalContext,
        personal ? async () => {} : undefined
      )
      options = bindPersonalEgressOptions({ ...options }, personalContext)
      const gateway = await this.prepareGatewayExecution(agentId, options, prompt, personal)
      if (gateway) {
        try {
          // The inner manager path retains tool approvals, PII gating, hooks,
          // timeout handling and the protocol's normal tool-call loop.
          // The outer call's hold already covers the gateway's inner agent.
          for await (const event of this.executeStreamingUnbudgeted(
            gateway.agentId,
            gateway.prompt ?? prompt,
            bindPersonalEgressOptions(
              {
                ...gateway.options,
                onEvent: undefined,
              },
              personalContext
            )
          )) {
            const mapped = gateway.mapEvent(event)
            options?.onEvent?.(mapped)
            yield mapped
          }
        } finally {
          const revoked = await gateway.release()
          if (evidence) Object.assign(evidence, { gateway: true, revoked })
        }
        return
      }
      const releaseToolHosts = await this.bindSandboxToolHostLeases(agentId, options)
      let releaseScope = () => {}
      try {
        const scoped = await this.acquireProcessWriteScope(agentId, options)
        releaseScope = scoped.release
        yield* this.executePreparedStreaming(
          agentId,
          prompt,
          bindPersonalEgressOptions(scoped.options ?? {}, personalContext)
        )
      } finally {
        releaseScope()
        releaseToolHosts()
      }
    } finally {
      releasePersonal()
    }
  }

  /**
   * Connect the agent and give one turn its session, for both entry points: a
   * turn that dies here (a refused model, an abort while connecting) is settled
   * the same way whichever way it was asked for.
   */
  private async openTurn(
    agentId: string,
    requested: PermissionBoundExternalExecutionOptions | undefined
  ) {
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)

    if (!adapter || !instance) {
      throw new Error(`Agent not found: ${agentId}`)
    }

    if (!adapter.isConnected()) {
      if (requested?.cogniaModel === null && instance.config.cogniaModel)
        await this.connectAdapter(agentId)
      else await this.connect(agentId)
    }

    const retainedSource = requested?.sessionId
      ? this.sessionContentPolicies.get(adapter)?.get(requested.sessionId)?.personalSource
      : undefined
    const suppliedSource = personalEgressOptionsSource(requested)
    const personalSource =
      retainedSource && suppliedSource
        ? bindPersonalOperationSources({}, [retainedSource, suppliedSource])
        : (suppliedSource ?? retainedSource)
    const options = enforceExternalPermissionCeiling(
      requested,
      instance.config.protocol,
      instance.capabilities,
      instance.config.defaultPermissionMode,
      this.getAgentCapabilityProfile(agentId)
    )
    if (personalSource && options) bindPersonalEgressOptions(options, personalSource)

    const run = this.beginRun(agentId, instance)
    try {
      this.assertNotAborted(options)
      const session = await this.resolveExecutionSession(adapter, instance, options)
      const stopping = this.sessionCancellations.get(JSON.stringify([agentId, session.id]))
      if (stopping && !(await this.finishedWithin(stopping, CANCEL_GRACE_MS))) {
        throw new Error("The external agent is still stopping this conversation's last turn")
      }
      const permissionMode = this.resolveEffectivePermissionMode(instance, options?.permissionMode)
      if (permissionMode && session.permissionMode !== permissionMode) {
        if (adapter.setSessionMode) {
          await adapter.setSessionMode(session.id, permissionMode)
        } else if (
          options?.permissionCeiling &&
          !appliesPermissionModeAtPrompt(instance.config.protocol)
        ) {
          throw new Error("External agent cannot apply the permission ceiling to this session")
        }
      }
      const promptOptions = {
        ...options,
        ...(options?.context ? { context: agentContext(options.context) } : {}),
        ...(protocolAdapterRegistry.runtimePolicy(instance.config.protocol)
          .passEffectivePermissionMode
          ? { permissionMode }
          : {}),
      }
      if (personalSource) bindPersonalEgressOptions(promptOptions, personalSource)
      return { adapter, instance, options, promptOptions, personalSource, run, session }
    } catch (error) {
      this.recordExecutionFailure(run, error)
      throw error
    }
  }

  /**
   * Run the `UserPromptSubmit` hooks and start the turn's trace. A hook that
   * blocks ends the turn here; the context one adds is part of what is sent.
   */
  private async admitTurn(
    agentId: string,
    prompt: string,
    turn: Pick<
      Awaited<ReturnType<ExternalAgentManager["openTurn"]>>,
      "instance" | "options" | "personalSource" | "session"
    >
  ) {
    const { instance, options, personalSource, session } = turn
    if (options?.completePrompt) {
      prompt = await options.completePrompt(prompt, {
        continued: !this.untoldSessions.get(instance)?.has(session.id),
      })
      assertExternalAgentContentSafety(prompt, options)
    }
    const hookCtx: AgentHookContext = {
      credentialContext: personalSource,
      agentId,
      agentKind: "external",
      agentRef: agentId,
      managedEvents: this.managedEventsByAgent.get(agentId),
      nativeClaudeSettings: this.nativeClaudeSettingsForConfig(instance.config),
      sessionId: session.id,
      cwd: options?.workingDirectory || instance.config.process?.cwd || undefined,
    }
    const admittedPrompt = await this.admitPrompt(agentId, session.id, hookCtx, prompt, options)
    const traceBridge = this.createTraceBridge(agentId, instance, session, options)
    await traceBridge.onStart(admittedPrompt)
    const message: ExternalAgentMessage = {
      id: `msg_${Date.now()}`,
      role: "user",
      content: promptMessageContent(admittedPrompt, options),
      timestamp: new Date(),
    }
    return { hookCtx, traceBridge, message }
  }

  private async *executePreparedStreaming(
    agentId: string,
    prompt: string,
    requested?: PermissionBoundExternalExecutionOptions
  ): AsyncIterable<ExternalAgentEvent> {
    const opened = await this.openTurn(agentId, requested)
    const { adapter, instance, options, promptOptions, run, session } = opened

    const authoritySteps = externalAuthorityStepGuard(options, (reason) =>
      this.cancelSessionQuietly(agentId, session.id, reason)
    )
    const canonicalRunId = options?.traceContext?.traceId ?? session.id
    const canonicalEnvelope = createEnvelopeSequencer({
      sessionId: session.id,
      runId: canonicalRunId,
      attemptId: options?.traceContext?.spanId ?? `external:${run.startedAt}`,
      hostRef: "external-agent-manager",
      runtime: instance.config.protocol,
      turnId: options?.traceContext?.turnId ?? `turn:${run.startedAt}`,
    })
    const journal = createCanonicalEnvelopeWriter(canonicalRunId)
    const record = async (event: ExternalAgentEvent) => {
      await journal.push(
        redactAgentEventEnvelope(
          canonicalEnvelope(canonicalEventFromExternalEvent(event as unknown as { type: string }))
        )
      )
      if (!GROWTH_EVENTS.has(event.type)) await journal.flush()
    }

    const idleTimeoutMs = this.resolveStreamIdleTimeoutMs(instance, options)
    const turn = createTurnAccumulator()
    const abortSignal = options?.signal
    const stopAgent = () => this.cancelSessionQuietly(agentId, session.id, "abort")
    let traceBridge: ReturnType<ExternalAgentManager["createTraceBridge"]> | undefined
    let stream: AsyncIterator<ExternalAgentEvent> | undefined
    let settled = false
    const settle = async ({
      failure,
      abandoned = false,
    }: {
      failure?: string
      abandoned?: boolean
    }) => {
      settled = true
      const outcome = turn.outcome()
      const aborted = abandoned || abortSignal?.aborted === true
      const error = failure ?? outcome.error
      const success = outcome.success && failure === undefined && !aborted
      await traceBridge?.onComplete({
        success,
        finalResponse: "",
        duration: Date.now() - run.startedAt,
        error,
        branchReasonCode: success ? "ok" : "execution_failed",
        branchOutcome: success ? "external" : "fallback",
      })
      const spent = turn.usage()
      this.settleRun(run, adapter, {
        success,
        sessionId: session.id,
        error,
        stopReason: outcome.stopReason,
        tokenUsage: spent,
        aborted,
        billedTokensObserved:
          Math.max(
            spent?.totalTokens ?? 0,
            adapter.getSession?.(session.id)?.tokenUsage?.totalTokens ?? 0
          ) > 0,
      })
    }

    try {
      const { hookCtx, message, ...admitted } = await this.admitTurn(agentId, prompt, opened)
      traceBridge = admitted.traceBridge
      const trace = admitted.traceBridge
      const publish = (event: ExternalAgentEvent) => {
        this.emitEvent(agentId, event)
        options?.onEvent?.(event)
        void trace.onEvent(event)
      }
      // Settings.json (System B) + plugin (System A) hooks. A blocking
      // PreToolUse hook denies the permission and suppresses the event so the
      // user is never prompted for a tool the hook already rejected. A
      // consequential fire is forwarded as a synthetic `hook_fire` event so
      // the chat shows an inline hook-notice row.
      const emitHookNotice: EmitHookNotice = (notice) =>
        publish({ type: "hook_fire", timestamp: new Date(), sessionId: session.id, ...notice })

      this.assertNotAborted(options)
      abortSignal?.addEventListener("abort", stopAgent, { once: true })
      this.gateExecutionContent(adapter, session.id, message, options)
      stream = adapter.prompt(session.id, message, promptOptions)[Symbol.asyncIterator]()

      while (true) {
        let timedOutAfterStreamDispatch = false
        const nextResult = await this.withTimeout(
          stream.next(),
          idleTimeoutMs,
          `External agent stream idle timeout after ${idleTimeoutMs}ms`,
          () => {
            timedOutAfterStreamDispatch = true
            return this.cancelSessionQuietly(agentId, session.id, "stream idle timeout")
          }
        ).catch((streamTimeoutErr: unknown) => {
          // R-13 (Supp-1): mark post-dispatch stream idle timeouts as
          // `deliveryUncertain` so callers never blindly retry an accepted turn.
          if (timedOutAfterStreamDispatch && streamTimeoutErr instanceof Error) {
            throw Object.assign(streamTimeoutErr, { deliveryUncertain: true })
          }
          throw streamTimeoutErr
        })

        if (nextResult.done) {
          stream = undefined
          break
        }

        const event = nextResult.value
        if (provesPromptAccepted(event)) this.untoldSessions.get(instance)?.delete(session.id)
        turn.observe(event)
        await authoritySteps.observe(event)
        await record(event)
        if (event.type === "session_start" && event.tools) {
          instance.tools = event.tools
        }

        if (event.type === "permission_request") {
          this.dropUnlaunchedHookCheck(agentId, event)
          // A hook-check ask is the host's to answer, never a profile's.
          if (
            !event.request.hookCheck &&
            options?.inheritedRunAuthority?.permissionProfile &&
            options.onPermissionRequest
          ) {
            await this.respondToPermission(
              agentId,
              session.id,
              await options.onPermissionRequest(event.request)
            )
            continue
          }
          const gate = await gateExternalAgentPermission(
            hookCtx,
            event,
            (requestId, reason) =>
              this.respondToPermission(agentId, session.id, {
                requestId,
                granted: false,
                reason: `hook denied: ${reason}`,
              }),
            emitHookNotice,
            () => this.stopTurnForUndeliveredDeny(agentId, session.id)
          )
          // Denied or stopped: nobody may see — and so approve — this request.
          if (gate !== "allowed") continue
          // The configuration's own auto-approval list, for runtimes that
          // decide permissions in their own process and only send Cognia the
          // prompt (OpenCode, plugin adapters). ACP, Codex and Pi apply it
          // before a request is ever emitted.
          const approval = this.automaticApproval(agentId, event)
          if (approval) {
            await this.respondToPermission(agentId, session.id, approval)
            continue
          }
        } else {
          void observeExternalAgentEvent(hookCtx, event, emitHookNotice)
        }

        publish(event)
        yield event
      }

      // The agent is done; what it left out, the reader still has to be told.
      const { status, error, errorCode } = turn.outcome()
      const stated = { sessionId: session.id, timestamp: new Date() }
      const closing: ExternalAgentEvent[] = authoritySteps.reason
        ? [{ type: "error", ...stated, error: authoritySteps.reason, recoverable: false }]
        : status === "incomplete"
          ? [{ type: "error", ...stated, error: error!, code: errorCode, recoverable: false }]
          : []
      if (!turn.ended) closing.push({ type: "done", ...stated, success: false })
      for (const event of closing) {
        await record(event)
        publish(event)
        yield event
      }
      await journal.flush()
      await settle({ failure: authoritySteps.reason })
      const latestSession = adapter.getSession?.(session.id)
      if (latestSession) {
        instance.sessions.set(latestSession.id, latestSession)
      }
      instance.tools = adapter.tools ?? instance.tools
    } catch (error) {
      settled = true
      const { timeout } = this.recordExecutionFailure(run, error, turn.usage())
      await traceBridge?.onError(
        Object.assign(error instanceof Error ? error : new Error(String(error)), {
          branchReasonCode: timeout ? "external_unavailable" : "execution_failed",
          branchOutcome: "fallback",
        })
      )
      throw error
    } finally {
      abortSignal?.removeEventListener("abort", stopAgent)
      // The reader left. Unless the agent had already ended the turn, it goes
      // on working for nobody, so it is stopped like an aborted one.
      if (!settled) {
        if (stream && !turn.ended) {
          await this.finishedWithin(
            this.cancelSessionQuietly(agentId, session.id, "the caller stopped reading"),
            CANCEL_GRACE_MS
          )
        }
        await journal.flush().catch((error: unknown) => {
          externalAgentManagerLogger.warn("Canonical log of an abandoned turn is incomplete", {
            agentId,
            error: this.normalizeErrorMessage(error),
          })
        })
        await settle(
          turn.ended ? {} : { failure: "The caller stopped reading the turn", abandoned: true }
        )
      }
      // Not awaited: an adapter that is still waiting for its agent answers a
      // `return` only once that wait is over.
      void Promise.resolve(stream?.return?.()).catch(() => undefined)
    }
  }

  private cancelAdapterSession(
    agentId: string,
    sessionId: string,
    adapter: ProtocolAdapter
  ): Promise<void> {
    const key = JSON.stringify([agentId, sessionId])
    const current = this.sessionCancellations.get(key)
    if (current) return current
    const pending = (async () => {
      let queue
      try {
        queue = await adapter.cancel(sessionId)
      } finally {
        // A team stop must reach Host children even when the turn already
        // ended, or the protocol cancel itself failed.
        await adapter.stopSessionProcesses?.(sessionId)
      }
      // A cancel that retires the session (DeepSeek Harness has no wire
      // cancel and closes the session's process) must not leave the session
      // cached: the next turn would be routed to a runtime that no longer
      // exists. Turn-scoped cancels keep the session for the next turn.
      if (
        requiresReconnectAfterCancel(executionSemanticsOf(adapter)) &&
        !adapter.getSession(sessionId)
      ) {
        this.instances.get(agentId)?.sessions.delete(sessionId)
      }
      if (queue && (queue.steering.length > 0 || queue.followUp.length > 0)) {
        const event: Extract<ExternalAgentEvent, { type: "input_queue_cleared" }> = {
          type: "input_queue_cleared",
          sessionId,
          timestamp: new Date(),
          queue,
        }
        const session = adapter.getSession(sessionId)
        if (session) {
          session.metadata = { ...session.metadata, clearedInputQueueEvent: event }
          this.instances.get(agentId)?.sessions.set(sessionId, session)
        }
        this.emitEvent(agentId, event)
      }
    })()
    this.sessionCancellations.set(key, pending)
    const cleanup = () => {
      if (this.sessionCancellations.get(key) === pending) this.sessionCancellations.delete(key)
    }
    void pending.then(cleanup, cleanup)
    return pending
  }

  /**
   * Ask the agent to stop the current turn, never throwing.
   *
   * Both callers are already handling something else going wrong (the user
   * aborted, the turn timed out), so a cancel that itself fails must not
   * replace that outcome with a second error.
   */
  /**
   * A `PreToolUse` hook denied a permission request but the deny could not be
   * delivered: the agent still waits on a request nobody may approve, so its
   * turn is stopped. Unlike {@link cancelSessionQuietly} this throws, so the
   * hook notice can say when stopping failed too.
   */
  private async stopTurnForUndeliveredDeny(agentId: string, sessionId: string): Promise<void> {
    const adapter = this.adapters.get(agentId)
    if (!adapter) throw new Error("the agent is no longer connected")
    await this.cancelAdapterSession(agentId, sessionId, adapter)
  }

  private async cancelSessionQuietly(
    agentId: string,
    sessionId: string,
    reason: string
  ): Promise<void> {
    const adapter = this.adapters.get(agentId)
    if (!adapter) return
    try {
      await this.cancelAdapterSession(agentId, sessionId, adapter)
    } catch (error) {
      externalAgentManagerLogger.warn("Cancellation failed", {
        agentId,
        sessionId,
        reason,
        error: this.normalizeErrorMessage(error),
      })
    }
  }

  private beginRun(agentId: string, instance: ExternalAgentInstance): ExternalAgentRun {
    const run: ExternalAgentRun = { agentId, instance, startedAt: Date.now() }
    const active = this.activeRuns.get(instance) ?? new Set<ExternalAgentRun>()
    active.add(run)
    this.activeRuns.set(instance, active)
    instance.stats.totalExecutions++
    this.updateInstanceState(agentId, instance, { status: "executing" })
    return run
  }

  /**
   * End a run's place among its agent's turns. False when it already ended, or
   * when the agent was removed or replaced under it: the state now belongs to
   * someone else.
   */
  private endRun(run: ExternalAgentRun, tokenUsage?: ExternalAgentTokenUsage): boolean {
    if (!this.activeRuns.get(run.instance)?.delete(run)) return false
    run.instance.stats.totalTokensUsed += tokenUsage?.totalTokens ?? 0
    return this.instances.get(run.agentId) === run.instance
  }

  /** Book a turn that ran to an answer, whatever the answer was. */
  private settleRun(
    run: ExternalAgentRun,
    adapter: ProtocolAdapter,
    outcome: {
      success: boolean
      sessionId: string
      error?: string
      stopReason?: string
      tokenUsage?: ExternalAgentTokenUsage
      aborted: boolean
      billedTokensObserved: boolean
    }
  ): void {
    const { agentId, instance } = run
    const { stats } = instance
    const current = this.endRun(run, outcome.tokenUsage)
    const cancelled =
      !outcome.success &&
      (outcome.aborted ||
        outcome.stopReason === "cancelled" ||
        outcome.stopReason === "refusal" ||
        /cancelled|canceled|aborted|refusal/i.test(outcome.error ?? ""))
    if (outcome.success) stats.successfulExecutions++
    else if (!cancelled) stats.failedExecutions++
    if (!cancelled) {
      const answers = (this.timedAnswers.get(instance) ?? 0) + 1
      this.timedAnswers.set(instance, answers)
      stats.averageResponseTime +=
        (Date.now() - run.startedAt - stats.averageResponseTime) / answers
    }
    if (!current) return

    if (outcome.success) {
      this.recordLastRun(instance, {
        terminalOutcome: "ok",
        branchReasonCode: "ok",
        branchOutcome: "external",
        sessionId: outcome.sessionId,
        billedTokensObserved: outcome.billedTokensObserved,
        cancelled: false,
      })
      this.updateInstanceState(agentId, instance, {
        status: "ready",
        lastError: undefined,
        validity: {
          executable: true,
          source: "execution",
          checkedAt: new Date(),
          healthStatus: "healthy",
          lastHealthCheckAt: new Date(),
        },
        branchReasonCode: "ok",
        branchReason: "External agent execution completed",
      })
      return
    }

    const reason = outcome.error ?? "External agent execution failed"
    this.recordLastRun(instance, {
      terminalOutcome: "error",
      branchReasonCode: "execution_failed",
      branchOutcome: "fallback",
      sessionId: outcome.sessionId,
      diagnosticText: reason,
      ...(cancelled ? { cancelled: true } : {}),
    })
    const stillConnected = adapter.isConnected()
    this.updateInstanceState(agentId, instance, {
      status: stillConnected ? "ready" : "failed",
      lastError: cancelled ? undefined : reason,
      validity: stillConnected
        ? {
            executable: true,
            source: "execution",
            checkedAt: new Date(),
            healthStatus: "healthy",
            lastHealthCheckAt: new Date(),
            blockingReasonCode: undefined,
            blockingReason: undefined,
          }
        : {
            executable: false,
            source: "execution",
            checkedAt: new Date(),
            blockingReasonCode: "execution_failed",
            blockingReason: reason,
          },
      branchReasonCode: "execution_failed",
      branchReason: reason,
    })
  }

  /** Book a turn that threw, from its preparation to its last event. */
  private recordExecutionFailure(
    run: ExternalAgentRun,
    error: unknown,
    tokenUsage?: ExternalAgentTokenUsage
  ): { errorMessage: string; timeout: boolean } {
    const { agentId, instance } = run
    // A prompt a hook refused never reached the agent: nothing about it failed.
    const aborted = this.isAbortError(error) || error instanceof ExternalPromptBlockedError
    const errorMessage = this.normalizeErrorMessage(error)
    const timeout = this.isTimeoutErrorMessage(errorMessage)
    const current = this.endRun(run, tokenUsage)
    if (!aborted) instance.stats.failedExecutions++
    if (!current) return { errorMessage, timeout }
    const adapter = this.adapters.get(agentId)
    const stillConnected = Boolean(
      adapter?.isConnected() && !(error instanceof RunEnvironmentRefusedError)
    )
    this.recordLastRun(instance, {
      terminalOutcome: "error",
      branchReasonCode: timeout ? "external_unavailable" : "execution_failed",
      branchOutcome: "fallback",
      diagnosticText: errorMessage,
      ...(aborted ? { cancelled: true } : {}),
    })
    this.updateInstanceState(agentId, instance, {
      status: aborted ? (stillConnected ? "ready" : "failed") : timeout ? "timeout" : "failed",
      lastError: aborted ? undefined : errorMessage,
      validity: stillConnected
        ? {
            executable: true,
            source: "execution",
            checkedAt: new Date(),
            healthStatus: "healthy",
            lastHealthCheckAt: new Date(),
            blockingReasonCode: undefined,
            blockingReason: undefined,
          }
        : {
            executable: false,
            source: "execution",
            checkedAt: new Date(),
            blockingReasonCode: timeout ? "external_unavailable" : "execution_failed",
            blockingReason: errorMessage,
          },
      branchReasonCode: timeout ? "external_unavailable" : "execution_failed",
      branchReason: errorMessage,
    })
    return { errorMessage, timeout }
  }

  /**
   * Execute a prompt on an external agent (non-streaming)
   */
  async execute(
    agentId: string,
    prompt: string,
    options?: PermissionBoundExternalExecutionOptions,
    /** Independent terminal evidence; execute rejection alone never calls this. */
    onExecutorStopped?: () => void
  ): Promise<ExternalAgentResult> {
    let stopped =
      onExecutorStopped ??
      (options as { onExecutorStopped?: () => void } | undefined)?.onExecutorStopped
    const executor: ExecutorStopReport = {
      wanted: stopped !== undefined,
      dispatched: false,
      confirm: () => {
        const confirm = stopped
        stopped = undefined
        confirm?.()
      },
    }
    try {
      const held = await this.beginExternalBudget(agentId, options)
      if (!held) return await this.executeUnbudgeted(agentId, prompt, options, executor)
      let result: ExternalAgentResult | undefined
      try {
        result = await this.executeUnbudgeted(
          agentId,
          prompt,
          held.options,
          executor,
          held.evidence
        )
        return result
      } finally {
        await held.finish(result)
      }
    } catch (error) {
      // Nothing was ever sent, so there is no executor to wait for.
      if (!executor.dispatched) executor.confirm()
      throw error
    }
  }

  private async executeUnbudgeted(
    agentId: string,
    prompt: string,
    options: PermissionBoundExternalExecutionOptions | undefined,
    executor: ExecutorStopReport,
    evidence?: ExternalBudgetEvidence
  ): Promise<ExternalAgentResult> {
    assertExternalAgentContentSafety(prompt, options)
    const { bindPersonalEgressSession, bindPersonalEgressOptions } =
      await import("@/lib/execution/personal-egress")
    // Canonical run producers bind options at their Host dispatch boundary.
    // Resumes retain the sources already consumed by that native session;
    // new content callers add their exact Host run at the dispatch boundary.
    const personalContext = this.executionPersonalSource(agentId, options)
    const { enforceExternalRunAuthority } = await import("./policy/run-authority")
    const runSource = personalEgressOptionsSource(options)
    const authorityOptions = await enforceExternalRunAuthority(
      runSource,
      options,
      this.instances.get(agentId)?.config
    )
    if (authorityOptions && authorityOptions !== options) {
      options = bindPersonalEgressOptions(authorityOptions, personalContext)
    }
    const isolated = await this.isolatedExecution(agentId, options, runSource)
    if (isolated) {
      try {
        return await this.executeUnbudgeted(
          isolated.agentId,
          prompt,
          isolated.options,
          executor,
          evidence
        )
      } finally {
        await isolated.release()
      }
    }
    const pooled = await this.workspacePooledExecution(agentId, options)
    if (pooled) {
      try {
        return await this.executeUnbudgeted(
          pooled.agentId,
          prompt,
          pooled.options,
          executor,
          evidence
        )
      } finally {
        pooled.release()
      }
    }
    let releasePersonal = () => {}
    try {
      const personal = await this.personalLaunch(agentId, personalContext, options)
      // A personal launch reaches only the Host's own services, so it can
      // acknowledge another mark; any other session refuses one.
      releasePersonal = bindPersonalEgressSession(
        personalContext,
        personal ? async () => {} : undefined
      )
      options = bindPersonalEgressOptions({ ...options }, personalContext)
      const gateway = await this.prepareGatewayExecution(agentId, options, prompt, personal)
      if (gateway) {
        try {
          const result = await this.executeUnbudgeted(
            gateway.agentId,
            gateway.prompt ?? prompt,
            bindPersonalEgressOptions(gateway.options ?? {}, personalContext),
            executor
          )
          if (result.success) gateway.recordResult(result.finalResponse)
          return {
            ...result,
            sessionId: gatewaySessionId(gateway.taskId, result.sessionId, gateway.binding),
          }
        } finally {
          const revoked = await gateway.release()
          if (evidence) Object.assign(evidence, { gateway: true, revoked })
        }
      }
      const releaseToolHosts = await this.bindSandboxToolHostLeases(agentId, options)
      let releaseScope = () => {}
      try {
        const scoped = await this.acquireProcessWriteScope(agentId, options)
        releaseScope = scoped.release
        return await this.executePrepared(
          agentId,
          prompt,
          bindPersonalEgressOptions(scoped.options ?? {}, personalContext),
          executor
        )
      } finally {
        releaseScope()
        releaseToolHosts()
      }
    } finally {
      releasePersonal()
    }
  }

  private async executePrepared(
    agentId: string,
    prompt: string,
    requested: PermissionBoundExternalExecutionOptions | undefined,
    executor: ExecutorStopReport
  ): Promise<ExternalAgentResult> {
    const opened = await this.openTurn(agentId, requested)
    const { adapter, instance, options, promptOptions, run, session } = opened

    let unsettledAttempts = 0
    let executionFinished = false
    let stopReported = false
    let turnProcesses: TurnProcesses | undefined
    const reportStop = async () => {
      if (!executionFinished || unsettledAttempts !== 0 || stopReported) return
      stopReported = true
      try {
        // The agent ending its turn is the completion signal (ADR-0255). An
        // adapter that can read what the turn left running (ACP terminals) has
        // the last word: a Host child outlives the turn that started it.
        if (adapter.confirmSessionProcessesStopped) {
          await adapter.stopSessionProcesses?.(session.id)
          if (!(await adapter.confirmSessionProcessesStopped(session.id))) {
            stopReported = false
            return
          }
        }
        if (turnProcesses) {
          // Not awaited: the answer is in, and what the turn left can run for days.
          void turnProcesses.ended().then((ended) => {
            if (ended) executor.confirm()
          })
          return
        }
        executor.confirm()
      } catch (error) {
        stopReported = false
        externalAgentManagerLogger.warn("External session process stop remains unconfirmed", {
          agentId,
          sessionId: session.id,
          error: this.normalizeErrorMessage(error),
        })
      }
    }
    let traceBridge: ReturnType<ExternalAgentManager["createTraceBridge"]> | undefined
    try {
      const { hookCtx, message, ...admitted } = await this.admitTurn(agentId, prompt, opened)
      traceBridge = admitted.traceBridge
      const trace = admitted.traceBridge
      const authoritySteps = externalAuthorityStepGuard(options, (reason) =>
        this.cancelSessionQuietly(agentId, session.id, reason)
      )
      const retryConfig = this.resolveRetryConfig(instance)
      const executionTimeoutMs = this.resolveExecutionTimeoutMs(instance, options)
      // Codex owns response retries inside its native turn. A timeout or failed
      // response does not prove the turn was rejected or that its tools never
      // ran, so replaying execute() could duplicate accepted work and requests.
      const maxExecutionRetries = protocolAdapterRegistry.runtimePolicy(instance.config.protocol)
        .ownsExecutionRetries
        ? 0
        : retryConfig.maxRetries
      let result: ExternalAgentResult | null = null
      let lastError: unknown

      for (let attempt = 0; attempt <= maxExecutionRetries; attempt++) {
        this.assertNotAborted(options)

        // Once the agent has the prompt, sending it again would do its work
        // twice, however the first attempt went on to fail.
        let promptAccepted = false
        // Open from the moment the adapter is handed the prompt until the
        // attempt is known to have ended at the agent.
        let attemptOpen = false
        const settleAttempt = () => {
          if (!attemptOpen) return
          attemptOpen = false
          unsettledAttempts--
          void reportStop()
        }
        try {
          if (!adapter.isConnected()) {
            await this.connect(agentId)
          }

          const emitHookNotice: EmitHookNotice = (notice) => {
            const hookEvent: ExternalAgentHookFireEvent = {
              type: "hook_fire",
              timestamp: new Date(),
              sessionId: session.id,
              ...notice,
            }
            this.emitEvent(agentId, hookEvent)
            forwardToConsumer(hookEvent)
          }
          // The agent reported the end of its own turn, successful or not.
          let agentEndedTurn = false
          // The stopped turn's session is free again, which some adapters allow
          // only once the agent said that it stopped.
          const confirmsCancelledTurn = () => {
            const status = adapter.getSession(session.id)?.status
            return (
              status !== undefined &&
              status !== "executing" &&
              protocolAdapterRegistry.runtimePolicy(instance.config.protocol)
                .confirmsCancelledTurns === true
            )
          }
          // Events in arrival order, each handed to the consumer once the one
          // before it was; a permission request holds the line until its hook
          // decided. Never rejects: every step catches its own failure.
          let deliverToConsumer: Promise<void> = Promise.resolve()
          const forwardToConsumer = (event: ExternalAgentEvent) => {
            // The caller has its result: what a timed-out agent still sends
            // belongs to no turn.
            if (executionFinished) return
            try {
              options?.onEvent?.(event)
            } catch (error) {
              externalAgentManagerLogger.warn("External agent event consumer failed", {
                agentId,
                error: this.normalizeErrorMessage(error),
              })
            }
            void trace.onEvent(event)
          }
          const wrappedOptions: ExternalAgentExecutionOptions = {
            ...promptOptions,
            // BaseProtocolAdapter otherwise answers independently of the
            // queued permission event, before its hooks have decided.
            onPermissionRequest: undefined,
            onEvent: (event) => {
              void authoritySteps.observe(event)?.catch((error) => {
                externalAgentManagerLogger.warn("Authority cancellation failed", {
                  agentId,
                  error: this.normalizeErrorMessage(error),
                })
              })
              if (!event.sessionId || event.sessionId === session.id) {
                if (event.type === "done" ? event.success : endedAs(event, "completed")) {
                  settleAttempt()
                } else if (
                  event.type === "done" ? event.stopReason !== "cancelled" : endedAs(event, "error")
                ) {
                  agentEndedTurn = true
                }
              }
              if (provesPromptAccepted(event)) {
                promptAccepted = true
                this.untoldSessions.get(instance)?.delete(session.id)
              }
              // A permission request reaches the consumer only after the
              // blocking PreToolUse hook has decided, exactly as on the
              // streaming path: shown first, it could be approved natively
              // while the hook was still on its way to a deny. Every event goes
              // to the consumer through one chain, so the ones that arrive while
              // a request is being gated still reach it in order. A
              // consequential fire is forwarded as a synthetic `hook_fire`
              // event so the chat shows an inline hook-notice row.
              if (event.type === "permission_request") {
                this.dropUnlaunchedHookCheck(agentId, event)
                deliverToConsumer = deliverToConsumer.then(async () => {
                  let response: AcpPermissionResponse
                  try {
                    const gate = await gateExternalAgentPermission(
                      hookCtx,
                      event,
                      (requestId, reason) =>
                        this.respondToPermission(agentId, session.id, {
                          requestId,
                          granted: false,
                          reason: `hook denied: ${reason}`,
                        }),
                      emitHookNotice,
                      () => this.stopTurnForUndeliveredDeny(agentId, session.id)
                    )
                    if (gate !== "allowed") return
                    if (executionFinished) {
                      throw new Error("The turn ended before this request was decided")
                    }
                    if (!event.request.hookCheck && options?.onPermissionRequest) {
                      response = await options.onPermissionRequest(event.request)
                    } else {
                      const approval = this.automaticApproval(agentId, event)
                      if (!approval) return forwardToConsumer(event)
                      response = approval
                    }
                  } catch {
                    // A failed policy evaluation must never expose an approval
                    // that could allow the waiting native operation.
                    response = {
                      requestId: event.request.requestId ?? event.request.id,
                      granted: false,
                      reason: "Permission policy evaluation failed",
                    }
                  }
                  await this.respondToPermission(agentId, session.id, response).catch(() =>
                    this.cancelSessionQuietly(agentId, session.id, "permission response failed")
                  )
                })
                return
              }
              void observeExternalAgentEvent(hookCtx, event, emitHookNotice)
              deliverToConsumer = deliverToConsumer.then(() => forwardToConsumer(event))
            },
          }

          // The caller's abort has to REACH the agent. It was read once per
          // attempt and never again, so a signal that fired mid-turn (the TUI's
          // Esc, a cancelled headless run) left the agent running: it finished
          // its turn, ran its tools and answered into a conversation the user
          // had already stopped. The timeout path below was the only thing that
          // ever cancelled the agent, and a person pressing Esc is the more
          // common case by far.
          const stopAgent = () => this.cancelSessionQuietly(agentId, session.id, "abort")
          const abortSignal = options?.signal
          if (executor.wanted && !executor.dispatched) {
            const { cwd } = this.buildSessionOptions(instance, options)
            turnProcesses = await trackTurnProcesses(agentId, cwd)
          }
          this.assertNotAborted(options)
          this.gateExecutionContent(adapter, session.id, message, wrappedOptions)
          abortSignal?.addEventListener("abort", stopAgent, { once: true })
          executor.dispatched = true
          attemptOpen = true
          unsettledAttempts++
          const attemptStartedAt = Date.now()
          const answer = adapter.execute(session.id, message, wrappedOptions)
          // Read from the answer itself, also when it comes after the deadline.
          // A failure proves the end only when the agent reported it: adapters
          // synthesize failed and cancelled endings for a lost connection.
          void answer.then(
            (late) => {
              if (
                late.success ||
                (adapter.isConnected() &&
                  !this.isNonRetryableDeliveryFailure(late) &&
                  (late.stopReason === "cancelled"
                    ? confirmsCancelledTurn()
                    : agentEndedTurn && !options?.signal?.aborted))
              ) {
                settleAttempt()
              }
            },
            () => undefined
          )
          let timedOutAfterDispatch = false
          const attemptResult = await this.withTimeout(
            answer,
            executionTimeoutMs,
            `External agent execution timed out after ${executionTimeoutMs}ms`,
            () => {
              timedOutAfterDispatch = true
              return this.cancelSessionQuietly(agentId, session.id, "execution timeout")
            }
          )
            .catch((timeoutError: unknown) => {
              if (timedOutAfterDispatch && timeoutError instanceof Error) {
                throw Object.assign(timeoutError, { deliveryUncertain: true })
              }
              throw timeoutError
            })
            .finally(() => abortSignal?.removeEventListener("abort", stopAgent))
          if (attemptResult.success) this.untoldSessions.get(instance)?.delete(session.id)
          // Hand the consumer every event of this attempt before its result.
          // The answer is in, so a consumer that hangs past the deadline loses
          // the rest of the events and not the answer.
          if (
            !(await this.finishedWithin(
              deliverToConsumer,
              Math.max(1, executionTimeoutMs - (Date.now() - attemptStartedAt))
            ))
          ) {
            externalAgentManagerLogger.warn("External agent events were not delivered in time", {
              agentId,
              sessionId: session.id,
            })
          }

          if (
            !attemptResult.success &&
            !(options?.signal?.aborted ?? false) &&
            attempt < maxExecutionRetries &&
            !authoritySteps.reason &&
            !promptAccepted &&
            !this.isNonRetryableDeliveryFailure(attemptResult) &&
            !attemptResult.toolCalls?.length &&
            !attemptResult.messages?.some((message) => message.role === "assistant") &&
            !attemptResult.finalResponse &&
            attemptResult.output == null &&
            !(attemptResult.tokenUsage?.totalTokens ?? 0) &&
            this.isRetryableError(
              [attemptResult.errorCode, attemptResult.error].filter(Boolean).join(" ") ||
                "External agent execution failed",
              retryConfig.retryOnErrors
            )
          ) {
            settleAttempt()
            const retryDelay = this.computeRetryDelayMs(retryConfig, attempt + 1)
            lastError = new Error(
              attemptResult.error || attemptResult.errorCode || "External agent execution failed"
            )
            externalAgentManagerLogger.warn(
              "Retrying external agent execution after recoverable failure",
              {
                agentId,
                attempt: attempt + 1,
                retryDelay,
              }
            )
            await this.sleep(retryDelay)
            continue
          }

          // A late adapter completion after abort must never report success.
          result = options?.signal?.aborted
            ? {
                ...attemptResult,
                success: false,
                error: attemptResult.error || "External agent execution aborted",
              }
            : authoritySteps.reason
              ? { ...attemptResult, success: false, error: authoritySteps.reason }
              : attemptResult
          break
        } catch (error) {
          lastError = error
          const shouldRetry =
            attempt < maxExecutionRetries &&
            !authoritySteps.reason &&
            !promptAccepted &&
            this.isRetryableError(error, retryConfig.retryOnErrors) &&
            !(options?.signal?.aborted ?? false)

          if (!shouldRetry) {
            throw error
          }

          // Only a prompt the agent never accepted is sent again, so this
          // attempt left nothing running.
          settleAttempt()
          const retryDelay = this.computeRetryDelayMs(retryConfig, attempt + 1)
          externalAgentManagerLogger.warn("Retrying external agent execution after error", {
            agentId,
            attempt: attempt + 1,
            retryDelay,
            error: this.normalizeErrorMessage(error),
          })

          if (!adapter.isConnected() && this.config.autoReconnect) {
            try {
              await this.connect(agentId)
            } catch {
              // Continue retry loop with original error.
            }
          }

          await this.sleep(retryDelay)
        }
      }

      if (!result) {
        throw lastError instanceof Error
          ? lastError
          : new Error(`External agent execution failed for ${agentId}`)
      }

      await trace.onComplete({
        ...result,
        branchReasonCode: result.success ? "ok" : "execution_failed",
        branchOutcome: result.success ? "external" : "fallback",
      })

      const sessionId = result.sessionId || session.id
      this.settleRun(run, adapter, {
        success: result.success,
        sessionId,
        error: result.error,
        stopReason: result.stopReason,
        tokenUsage: result.tokenUsage,
        aborted: options?.signal?.aborted === true,
        billedTokensObserved: (result.tokenUsage?.totalTokens ?? 0) > 0,
      })
      instance.tools = adapter.tools ?? instance.tools
      const latestSession = adapter.getSession?.(sessionId)
      if (latestSession) {
        instance.sessions.set(latestSession.id, latestSession)
      }
      return result
    } catch (error) {
      const { timeout } = this.recordExecutionFailure(run, error)
      await traceBridge?.onError(
        Object.assign(error instanceof Error ? error : new Error(String(error)), {
          branchReasonCode: timeout ? "external_unavailable" : "execution_failed",
          branchOutcome: "fallback",
        })
      )
      throw error
    } finally {
      executionFinished = true
      await reportStop()
    }
  }

  /**
   * Whether `cancel(agentId, sessionId)` ends the session rather than only its
   * turn: a gateway session's task is released, and a runtime whose cancel
   * reaches its process retires the session (ADR-0217 execution semantics).
   * A caller that pauses through cancel must not treat such a session as one
   * it can resume or steer afterwards.
   */
  cancelRetiresSession(agentId: string, sessionId: string): boolean {
    const parsed = parseGatewaySessionId(sessionId)
    if (parsed) return this.gatewayTasks.get(`gateway-task-${parsed.taskId}`)?.parentId === agentId
    const adapter = this.adapters.get(this.sessionOwner(agentId, sessionId))
    return adapter ? requiresReconnectAfterCancel(executionSemanticsOf(adapter)) : false
  }

  /**
   * How one remote task of a session stands, read from its agent. `undefined`
   * when the agent has no tasks apart from its turns, so there is nothing to
   * read. Throws when the agent cannot be reached.
   */
  async readSessionTask(
    agentId: string,
    sessionId: string,
    taskId: string
  ): Promise<ExternalAgentTaskReading | undefined> {
    const adapter = this.adapters.get(this.sessionOwner(agentId, sessionId))
    return adapter?.readSessionTask?.(sessionId, taskId)
  }

  /**
   * Cancel an ongoing execution
   */
  async cancel(agentId: string, sessionId: string): Promise<void> {
    const parsed = parseGatewaySessionId(sessionId)
    if (parsed) {
      const task = this.gatewayTasks.get(`gateway-task-${parsed.taskId}`)
      if (task?.parentId === agentId) await task.release()
      return
    }
    agentId = this.sessionOwner(agentId, sessionId)
    const adapter = this.adapters.get(agentId)
    if (adapter) {
      await this.cancelAdapterSession(agentId, sessionId, adapter)
    }

    const instance = this.instances.get(agentId)
    if (instance) {
      this.updateInstanceState(agentId, instance, {
        status: "ready",
        branchReasonCode: "ok",
        branchReason: "External execution cancelled by caller",
      })
    }
  }

  // ============================================================================
  // Tool Integration
  // ============================================================================

  /**
   * Get all tools from an external agent as Cognia AgentTools
   */
  getAgentTools(
    agentId: string,
    executeCallback?: (
      toolId: string,
      name: string,
      input: Record<string, unknown>
    ) => Promise<string>,
    personalSource?: PersonalEgressContext
  ): Record<string, AgentTool> {
    const instance = this.instances.get(agentId)
    if (!instance?.tools) {
      return {}
    }

    const defaultCallback = async (
      toolId: string,
      name: string,
      input: Record<string, unknown>
    ): Promise<string> => {
      // Execute tool via external agent
      const result = await this.executeToolOnAgent(agentId, toolId, name, input, personalSource)
      return typeof result === "string" ? result : JSON.stringify(result)
    }

    return acpToolsToAgentTools(instance.tools, executeCallback || defaultCallback)
  }

  /**
   * Execute a tool on an external agent
   */
  private async executeToolOnAgent(
    agentId: string,
    _toolId: string,
    toolName: string,
    input: Record<string, unknown>,
    personalSource: PersonalEgressContext | undefined
  ): Promise<string | Record<string, unknown>> {
    // Create a prompt that asks the agent to execute the tool
    const prompt = `Execute the tool "${toolName}" with the following input:\n${JSON.stringify(input, null, 2)}`
    // A tool facade retrieved outside a turn still inherits every session this
    // live external agent has already consumed; callers can add an exact run.
    const adapter = this.adapters.get(agentId)
    const retained = adapter
      ? [...(this.sessionContentPolicies.get(adapter)?.values() ?? [])].flatMap((policy) =>
          policy.personalSource ? [policy.personalSource] : []
        )
      : []
    if (retained.length)
      personalSource = bindPersonalOperationSources({}, [
        ...(personalSource ? [personalSource] : []),
        ...retained,
      ])

    const result = await this.execute(
      agentId,
      prompt,
      bindPersonalEgressOptions(
        {
          maxSteps: 1,
        },
        personalSource ?? {}
      )
    )

    return result.finalResponse || result.output || ""
  }

  /**
   * Get all tools from all connected agents
   */
  getAllAgentTools(personalSource?: PersonalEgressContext): Record<string, AgentTool> {
    const allTools: Record<string, AgentTool> = {}

    for (const [agentId, instance] of this.instances) {
      if (instance.connectionStatus === "connected" && instance.tools) {
        const agentTools = this.getAgentTools(agentId, undefined, personalSource)
        // Prefix with agent ID to avoid conflicts
        for (const [name, tool] of Object.entries(agentTools)) {
          allTools[`${agentId}:${name}`] = tool
        }
      }
    }

    return allTools
  }

  // ============================================================================
  // Delegation Rules
  // ============================================================================

  /**
   * Add a delegation rule
   */
  addDelegationRule(rule: ExternalAgentDelegationRule): void {
    this.delegationRules.push(rule)
    // Sort by priority (descending)
    this.delegationRules.sort((a, b) => b.priority - a.priority)
  }

  /**
   * Replace ALL delegation rules in one shot (priority-sorted). Used to sync
   * the persisted store's `delegationRules` into the manager before a chat
   * turn calls `checkDelegation`, so the matcher sees the user's live rules
   * without accumulating duplicates across turns.
   */
  setDelegationRules(rules: ExternalAgentDelegationRule[]): void {
    this.delegationRules = [...rules].sort((a, b) => b.priority - a.priority)
  }

  /**
   * Remove a delegation rule
   */
  removeDelegationRule(ruleId: string): void {
    const index = this.delegationRules.findIndex((r) => r.id === ruleId)
    if (index !== -1) {
      this.delegationRules.splice(index, 1)
    }
  }

  /**
   * Check if a task should be delegated to an external agent
   */
  checkDelegation(task: string, _context?: Record<string, unknown>): ExternalAgentDelegationResult {
    for (const rule of this.delegationRules) {
      if (!rule.enabled) continue

      const instance = this.instances.get(rule.targetAgentId)
      if (!instance || instance.connectionStatus !== "connected") continue

      let matched = false

      switch (rule.condition) {
        case "always":
          matched = true
          break

        case "keyword":
          matched = safePatternTest(rule.matcher, true, task)
          break

        case "task-type":
          matched = this.matchTaskType(task, rule.matcher)
          break

        case "capability":
          matched = this.matchCapability(instance, rule.matcher)
          break

        case "tool-needed":
          matched = this.matchToolNeeded(task, instance, rule.matcher)
          break

        case "custom":
          matched = this.matchCustom(task, rule.matcher)
          break
      }

      if (matched) {
        return {
          shouldDelegate: true,
          targetAgentId: rule.targetAgentId,
          matchedRule: rule,
          reason: `Matched rule: ${rule.name}`,
          reasonCode: "ok",
        }
      }
    }

    return {
      shouldDelegate: false,
      reason: "No matching delegation rule",
      reasonCode: "external_unavailable",
    }
  }

  /**
   * Evaluate a `custom` delegation matcher. The matcher string is either:
   *  - a JSON-encoded structured spec — a safe boolean combination of regex /
   *    substring tests (`{ regex, flags }`, `{ contains }`, `{ all }`,
   *    `{ any }`, `{ not }`), evaluated without any code execution; or
   *  - a plain string, treated as a case-insensitive regex (the historical
   *    behavior — preserved for backward compatibility).
   *
   * An invalid regex or malformed spec never throws: it yields `false` so a
   * broken rule simply does not match rather than crashing the turn.
   */
  private matchCustom(task: string, matcher: string): boolean {
    const trimmed = matcher.trim()
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return this.evalCustomSpec(task, JSON.parse(trimmed))
      } catch {
        return false
      }
    }
    return safePatternTest(matcher, true, task)
  }

  /** Recursively evaluate a structured custom-matcher spec against the task. */
  private evalCustomSpec(task: string, spec: unknown): boolean {
    if (typeof spec !== "object" || spec === null) return false
    const s = spec as Record<string, unknown>

    if (Array.isArray(s.all)) {
      return s.all.every((sub) => this.evalCustomSpec(task, sub))
    }
    if (Array.isArray(s.any)) {
      return s.any.some((sub) => this.evalCustomSpec(task, sub))
    }
    if ("not" in s) {
      return !this.evalCustomSpec(task, s.not)
    }
    if (typeof s.regex === "string") {
      try {
        const flags = typeof s.flags === "string" ? s.flags : "i"
        if (validateSafePattern(s.regex)) return false
        return new RegExp(s.regex, flags).test(task.slice(0, REGEX_INPUT_CAP))
      } catch {
        return false
      }
    }
    if (s.contains !== undefined) {
      const needles = Array.isArray(s.contains) ? s.contains : [s.contains]
      const haystack = task.toLowerCase()
      // Any listed substring present satisfies a `contains` node.
      return needles.some((n) => typeof n === "string" && haystack.includes(n.toLowerCase()))
    }
    return false
  }

  /**
   * Match task type
   */
  private matchTaskType(task: string, matcher: string): boolean {
    const taskTypes: Record<string, RegExp> = {
      coding: /\b(code|implement|fix|debug|refactor|write.*function|create.*class|build)\b/i,
      analysis: /\b(analyze|review|audit|check|examine|investigate)\b/i,
      documentation: /\b(document|write.*readme|add.*comments|explain)\b/i,
      testing: /\b(test|unit test|e2e|coverage|mock)\b/i,
      deployment: /\b(deploy|release|build|publish|ci|cd)\b/i,
    }

    const regex = taskTypes[matcher]
    return regex ? regex.test(task) : false
  }

  /**
   * Match capability
   */
  private matchCapability(instance: ExternalAgentInstance, capability: string): boolean {
    if (!instance.capabilities) return false

    const caps = instance.capabilities as Record<string, unknown>
    return !!caps[capability]
  }

  /**
   * Match tool needed
   */
  private matchToolNeeded(
    task: string,
    instance: ExternalAgentInstance,
    toolPattern: string
  ): boolean {
    if (!instance.tools) return false

    const regex = compileSafePattern(toolPattern, true)
    if (!regex) return false
    const hasMatchingTool = instance.tools.some((t) => regex.test(t.name.slice(0, REGEX_INPUT_CAP)))

    // Also check if task mentions the tool
    const taskMentionsTool = instance.tools.some((t) =>
      task.toLowerCase().includes(t.name.toLowerCase())
    )

    return hasMatchingTool && taskMentionsTool
  }

  // ============================================================================
  // Query Methods
  // ============================================================================

  /**
   * Get an agent instance by ID
   */
  getAgent(agentId: string): ExternalAgentInstance | undefined {
    return this.instances.get(agentId)
  }

  /**
   * Get all agent instances
   */
  getAllAgents(): ExternalAgentInstance[] {
    return Array.from(this.instances.values())
  }

  /**
   * Get agents by status
   */
  getAgentsByStatus(status: ExternalAgentConnectionStatus): ExternalAgentInstance[] {
    return Array.from(this.instances.values()).filter((i) => i.connectionStatus === status)
  }

  /**
   * Get connected agents
   */
  getConnectedAgents(): ExternalAgentInstance[] {
    return this.getAgentsByStatus("connected")
  }

  /**
   * Check if any agents are connected
   */
  hasConnectedAgents(): boolean {
    return this.getConnectedAgents().length > 0
  }

  /**
   * Get agent capabilities
   */
  getAgentCapabilities(agentId: string): AcpCapabilities | undefined {
    return this.instances.get(agentId)?.capabilities
  }

  /**
   * The merged capability profile for a connected agent (ADR-0090 external SSOT).
   *
   * `undefined` before the agent connects, and that absence is meaningful: it
   * is the difference between "we have not asked yet" and "we asked and the
   * answer is no". Callers that need a pre-connect answer build a DECLARED
   * profile themselves via `preflightExternalAgent`, which is explicitly not
   * allowed to freeze an execution decision.
   */
  getAgentCapabilityProfile(
    agentId: string,
    chatSessionId?: string
  ): ExternalAgentCapabilityProfileV1 | undefined {
    const instance = this.instances.get(agentId)
    if (!instance?.capabilityProfile) return instance?.capabilityProfile
    const adapter = this.adapters.get(agentId)
    // Recompute when the agent's advertised command set has moved. ACP has no
    // compaction method, so `/compact` being advertised is the ONLY evidence
    // for the `compaction` capability — and it arrives mid-session, after the
    // connect-time profile was built. Reading a stale profile here is how a
    // `/compact` that works reports as unavailable for the rest of the session.
    if (adapter && chatSessionId) {
      return this.refreshCapabilityProfile(
        agentId,
        instance,
        adapter,
        this.sessionHostFacts.get(agentId)?.get(chatSessionId) ?? this.resolveHostFacts()
      )
    }
    const signature = this.advertisedCommandSignature(instance)
    if (adapter && signature !== this.capabilityCommandSignatures.get(agentId)) {
      this.refreshCapabilityProfile(agentId, instance, adapter)
    }
    return instance.capabilityProfile
  }

  /**
   * Which of a turn's images this agent can read, decided before the turn is
   * sent so the caller can say what it holds back instead of an adapter
   * refusing the whole turn (`decidePromptImages`).
   *
   * Native models: connects first when the agent's image input is negotiated
   * (an ACP agent says it in `initialize`), then reads the model the turn runs
   * from the agent's own catalog. A Cognia model: the app's model metadata
   * answers, and the source agent is not started for it (the task runs in a
   * child). A connect that fails decides nothing: every image is offered and
   * the execute that follows reports the real error.
   */
  async resolvePromptAttachments(
    agentId: string,
    images: readonly ExternalAgentImageContent[],
    options?: Pick<ExternalAgentExecutionOptions, "model" | "cogniaModel" | "sessionId">
  ): Promise<ExternalAgentPromptAttachmentResolution> {
    if (images.length === 0) return { delivered: [], withheld: null }
    const instance = this.instances.get(agentId)
    if (!instance) throw new Error(`Agent not found: ${agentId}`)
    const binding = normalizeCogniaModelBinding(
      options?.cogniaModel === undefined
        ? (instance.config.cogniaModel ?? parseGatewaySessionId(options?.sessionId)?.binding)
        : options.cogniaModel
    )
    if (binding) {
      const { useSettingsStore } = await import("@/stores/settings")
      const { resolveModelMeta } = await import("@/lib/ai/model-options")
      const settings = useSettingsStore.getState().settings
      const meta = resolveModelMeta(
        binding.providerId,
        binding.modelId,
        settings?.providerSettings,
        settings?.customProviders
      )
      return decidePromptImages({
        images,
        agentImages: instance.capabilityProfile?.effective.images?.level,
        modelVision: meta.supportsVision,
        modelName: binding.modelId,
      })
    }
    const adapter = this.adapters.get(agentId)
    if (adapter && !adapter.isConnected()) {
      try {
        await this.connect(agentId)
      } catch (error) {
        externalAgentManagerLogger.warn("image input check could not connect the agent", {
          agentId,
          error: error instanceof Error ? error.message : String(error),
        })
        return { delivered: [...images], withheld: null }
      }
    }
    const surfaceFor = (sessionId: string) => {
      const cached = cachedAgentModelSurface(agentId, sessionId)
      return cached?.status === "ready" ? cached.surface : null
    }
    const model = agentModelVision({
      modelId: options?.model,
      surfaces: [
        options?.sessionId ? surfaceFor(options.sessionId) : null,
        surfaceFor(AGENT_MODEL_CATALOG),
        lastKnownNativeSurface(agentId)?.surface,
      ],
    })
    return decidePromptImages({
      images,
      agentImages: this.getAgentCapabilityProfile(agentId)?.effective.images?.level,
      modelVision: model.vision,
      ...(model.name || model.modelId ? { modelName: model.name ?? model.modelId } : {}),
    })
  }

  /**
   * Command signature the cached profile was built against.
   *
   * Kept in the manager rather than on the instance: it is cache bookkeeping,
   * and `ExternalAgentInstance` is a contract other surfaces read.
   */
  private sessionHostFacts = new Map<string, Map<string, ExternalAgentHostFacts>>()

  /** Session-owned host evidence must never widen another conversation's profile. */
  setSessionHostFacts(
    agentId: string,
    chatSessionId: string,
    facts: ExternalAgentHostFacts | null
  ): void {
    if (!this.instances.has(agentId)) throw new Error(`Agent not found: ${agentId}`)
    if (!facts) {
      const sessions = this.sessionHostFacts.get(agentId)
      sessions?.delete(chatSessionId)
      if (!sessions?.size) this.sessionHostFacts.delete(agentId)
      return
    }
    const sessions = this.sessionHostFacts.get(agentId) ?? new Map<string, ExternalAgentHostFacts>()
    sessions.set(chatSessionId, { ...facts })
    this.sessionHostFacts.set(agentId, sessions)
  }

  private capabilityCommandSignatures = new Map<string, string>()

  private advertisedCommandSignature(instance: ExternalAgentInstance): string {
    const commands = this.collectAdvertisedCommands(instance)
    return commands
      ? commands
          .map((command) => command.name)
          .sort()
          .join("\u0000")
      : ""
  }

  /**
   * Rebuild the capability profile from what is known right now.
   *
   * Called on connect, and again whenever a session's advertised command list
   * changes — `compaction` is genuinely per-session on ACP (the only route is
   * a `/compact` the agent chose to advertise), so a profile computed at
   * connect time would answer it wrong for the rest of the agent's life.
   */
  private refreshCapabilityProfile(
    agentId: string,
    instance: ExternalAgentInstance,
    adapter: ProtocolAdapter,
    hostFacts?: ExternalAgentHostFacts
  ): ExternalAgentCapabilityProfileV1 {
    const availableCommands = this.collectAdvertisedCommands(instance)
    const presetId = externalAgentPresetIdOf(instance.config)
    const profile = negotiateCapabilityProfile(
      withRegisteredPluginDeclaration({
        protocol: instance.config.protocol,
        ...(presetId ? { presetId } : {}),
        adapter: adapter as unknown as Record<string, unknown>,
        // What the user told us about THIS agent build (layer `user-declared`)
        // — the only source that can answer a question the wire protocol does
        // not, e.g. whether their Codex has web search switched on.
        ...(instance.config.declaredCapabilities
          ? { userDeclared: instance.config.declaredCapabilities }
          : {}),
        hostFacts: hostFacts ?? this.resolveHostFacts(),
        ceilings: this.resolveHostCeilings(instance.config),
        liveFacts: liveCapabilityFacts({
          negotiated: {
            ...(protocolAdapterRegistry
              .runtimePolicy(instance.config.protocol)
              .projectCapabilities?.(instance.config, adapter.capabilities) ??
              adapter.capabilities),
          },
          ...(availableCommands ? { availableCommands } : {}),
        }),
      })
    )
    if (hostFacts) return profile
    instance.capabilityProfile = profile
    this.capabilityCommandSignatures.set(agentId, this.advertisedCommandSignature(instance))
    if (profile.drift.length > 0) {
      // Drift is a maintenance signal, not a session failure: the agent in
      // front of us disagrees with a checked-in manifest row, and the row is
      // the thing that needs updating.
      externalAgentManagerLogger.warn("External agent capability drift", {
        agentId,
        protocol: instance.config.protocol,
        drift: profile.drift,
      })
    }
    return profile
  }

  /**
   * What the RENDERER host adds to an external turn.
   *
   * `hookRuntimeAvailable` is unconditionally true here because the renderer's
   * execution seams call `observeExternalAgentEvent` / `gateExternalAgentPermission`
   * on every external turn with no host gate — the plugin hook system (System
   * A) runs in-process everywhere, and the settings.json command runtime
   * (System B) additionally on desktop. The CLI's external session wraps turns
   * the same way (`dispatchUserPromptSubmit` et al. in
   * `cli/src/agent/external-agent-session.ts`), so it reports `true` as well;
   * a host that wrapped nothing would report `false`, which is exactly why
   * this is a host fact rather than a protocol row.
   *
   * Unscoped profiles remain conservative. A renderer tool host reports live
   * facts for its owning chat only, and clears them while paused or disposed.
   */
  private resolveHostFacts(): ExternalAgentHostFacts {
    return {
      toolHostRunning: false,
      subagentDispatchProjected: false,
      hookRuntimeAvailable: true,
    }
  }

  /**
   * Hard clamps for this host.
   *
   * Sandbox availability is the only one today, and it is a real refusal
   * rather than a degradation: Cognia never runs an external agent
   * unsandboxed, so a platform without Seatbelt or bubblewrap cannot run one
   * at all. Off-desktop there is no spawn path to sandbox in the first place,
   * so the clamp does not apply.
   *
   * The platform has to come from {@link hostPlatformId}, not from
   * `process.platform`: this class runs in the Tauri WebView as well as in
   * Node, and there `process.platform` is not the desktop's OS — the policy's
   * own fallback would answer `darwin`, so a Windows desktop would report
   * `sandboxAvailable: true` for an agent that can never be launched.
   */
  private resolveHostCeilings(config?: ExternalAgentConfig): ExternalAgentHostCeilings {
    // F20: remote/network agents (HTTP/A2A/WebSocket) and container/remote
    // placed agents do not rely on a local OS process sandbox, so never block
    // them based on local host OS platform (e.g. Windows desktop).
    if (
      config &&
      (config.transport !== "stdio" || ["a2a", "http", "websocket"].includes(config.protocol))
    ) {
      return { sandboxAvailable: true }
    }
    const platform = hostPlatformId()
    // A shell that cannot name its platform has no spawn path either — nothing
    // to sandbox, and nothing to refuse.
    if (!platform) return { sandboxAvailable: true }
    return { sandboxAvailable: externalAgentSandboxSupportsPlatform(platform) }
  }

  /**
   * The union of every live session's advertised commands.
   *
   * Union rather than "the newest session" because the commands are a property
   * of the AGENT; a session that has not received its `available_commands`
   * notification yet must not retract what another session already proved.
   */
  private collectAdvertisedCommands(
    instance: ExternalAgentInstance
  ): AcpAvailableCommand[] | undefined {
    const seen = new Map<string, AcpAvailableCommand>()
    let sawAny = false
    for (const session of instance.sessions.values()) {
      const commands = session.metadata?.availableCommands as AcpAvailableCommand[] | undefined
      if (!commands) continue
      sawAny = true
      for (const command of commands) seen.set(command.name, command)
    }
    return sawAny ? [...seen.values()] : undefined
  }

  /**
   * Get agent tools
   */
  getAgentToolInfo(agentId: string): AcpToolInfo[] | undefined {
    return this.instances.get(agentId)?.tools
  }

  // ============================================================================
  // Health Check
  // ============================================================================

  /**
   * Start periodic health checks
   */
  private startHealthCheck(): void {
    this.healthCheckTimer = setInterval(async () => {
      await this.performHealthCheck()
    }, this.config.healthCheckInterval)
  }

  /**
   * Stop periodic health checks
   */
  private stopHealthCheck(): void {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer)
      this.healthCheckTimer = undefined
    }
  }

  /**
   * Perform health check on all connected agents.
   *
   * An agent that is slow to answer holds up neither the others nor the next
   * round: it is asked once and left out until it has answered.
   */
  async performHealthCheck(): Promise<void> {
    await runWithConcurrency(
      [...this.adapters.keys()],
      MAX_CONCURRENT_HEALTH_PROBES,
      async (agentId) => {
        try {
          await this.probeHealth(agentId)
        } catch (error) {
          externalAgentManagerLogger.warn("External agent could not be reconnected", {
            agentId,
            error: this.normalizeErrorMessage(error),
          })
        }
      }
    )
  }

  private async probeHealth(agentId: string): Promise<void> {
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)
    if (!adapter || !instance || instance.connectionStatus !== "connected") return
    // Service/bridge is not launched until the first session; keep health
    // honestly "unknown" instead of claiming "healthy" without a live probe.
    if (this.startsOnFirstSession(adapter, instance)) return
    if (this.healthProbes.has(instance)) return
    this.healthProbes.add(instance)

    let healthy = false
    let failure: string | undefined
    try {
      healthy = await adapter.healthCheck()
    } catch (error) {
      externalAgentManagerLogger.error("External agent health check failed", error, { agentId })
      failure = this.normalizeErrorMessage(error)
    } finally {
      this.healthProbes.delete(instance)
    }
    // Disconnected, removed or replaced while it was being asked: the answer
    // is about a connection that no longer exists.
    if (
      this.instances.get(agentId) !== instance ||
      this.adapters.get(agentId) !== adapter ||
      instance.connectionStatus !== "connected"
    ) {
      return
    }

    if (
      failure === undefined &&
      protocolAdapterRegistry
        .runtimePolicy(instance.config.protocol)
        .authoritativeSessions?.(adapter)
    ) {
      for (const sessionId of instance.sessions.keys()) {
        if (!adapter.getSession(sessionId)) instance.sessions.delete(sessionId)
      }
    }
    this.recordHealth(agentId, instance, healthy, failure)
    if (!healthy && this.config.autoReconnect) {
      externalAgentManagerLogger.warn("External agent unhealthy, reconnecting", { agentId })
      await this.reconnect(agentId)
    }
  }

  private startsOnFirstSession(adapter: ProtocolAdapter, instance: ExternalAgentInstance): boolean {
    const { deferredServiceStartup } = protocolAdapterRegistry.runtimePolicy(
      instance.config.protocol
    )
    return Boolean(
      deferredServiceStartup &&
      !instance.config.network?.endpoint &&
      adapter.getSessions().length === 0
    )
  }

  private recordHealth(
    agentId: string,
    instance: ExternalAgentInstance,
    healthy: boolean,
    failure = "External agent health check failed"
  ): void {
    this.updateInstanceState(agentId, instance, {
      validity: {
        source: "health",
        checkedAt: new Date(),
        executable: healthy,
        healthStatus: healthy ? "healthy" : "unhealthy",
        lastHealthCheckAt: new Date(),
        blockingReasonCode: healthy ? undefined : "health_check_failed",
        blockingReason: healthy ? undefined : failure,
      },
      branchReasonCode: healthy ? "ok" : "health_check_failed",
      branchReason: healthy ? "External agent health check succeeded" : failure,
    })
  }

  /**
   * Manual health check for a specific agent
   */
  async checkAgentHealth(agentId: string): Promise<boolean> {
    const adapter = this.adapters.get(agentId)
    const instance = this.instances.get(agentId)
    if (!adapter) return false

    if (instance && this.startsOnFirstSession(adapter, instance)) {
      this.updateInstanceState(agentId, instance, {
        validity: {
          source: "health",
          checkedAt: new Date(),
          executable: true,
          healthStatus: "unknown",
          blockingReasonCode: undefined,
          blockingReason: undefined,
        },
        branchReasonCode: "ok",
        branchReason: "External agent service starts on first session",
      })
      return false
    }

    let healthy = false
    let failure: string | undefined
    try {
      healthy = await adapter.healthCheck()
    } catch (error) {
      failure = this.normalizeErrorMessage(error)
    }
    if (instance && this.instances.get(agentId) === instance) {
      this.recordHealth(agentId, instance, healthy, failure)
    }
    return healthy
  }

  // ============================================================================
  // Event Handling
  // ============================================================================

  /**
   * Subscribe to lifecycle/status updates across all agents.
   */
  addLifecycleListener(listener: (event: ExternalAgentLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener)
    return () => {
      this.lifecycleListeners.delete(listener)
    }
  }

  /**
   * Add event listener for an agent
   */
  addEventListener(agentId: string, listener: (event: ExternalAgentEvent) => void): () => void {
    let listeners = this.eventListeners.get(agentId)
    if (!listeners) {
      listeners = new Set()
      this.eventListeners.set(agentId, listeners)
    }
    listeners.add(listener)

    return () => {
      listeners?.delete(listener)
    }
  }

  /**
   * Emit event to listeners
   */
  private emitEvent(agentId: string, event: ExternalAgentEvent): void {
    // An isolated or workspace-pooled instance's sessions are its configured agent's to its listeners.
    const parentId =
      this.isolatedInstances.get(agentId)?.parentId ??
      this.workspacePoolInstances.get(agentId)?.parentId
    if (parentId) this.emitEvent(parentId, event)
    const listeners = this.eventListeners.get(agentId)
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener(event)
        } catch (error) {
          externalAgentManagerLogger.error("External agent event listener error", error, {
            agentId,
          })
        }
      }
    }
  }

  // ============================================================================
  // Cleanup
  // ============================================================================

  /**
   * Dispose of the manager
   */
  async dispose(): Promise<void> {
    this.disposed = true
    for (const pending of this.pendingRegistrations.values()) {
      pending.cancelled = true
    }
    this.pendingRegistrations.clear()
    for (const task of [...this.gatewayTasks.values()]) await task.release()
    for (const childId of [
      ...this.isolatedInstances.keys(),
      ...this.workspacePoolInstances.keys(),
    ]) {
      try {
        await this.removeAgent(childId)
      } catch (error) {
        externalAgentManagerLogger.error(
          "Failed to remove an isolated or pooled instance during dispose",
          error,
          {
            agentId: childId,
          }
        )
      }
    }
    this.stopHealthCheck()

    // Disconnect all agents
    for (const agentId of this.instances.keys()) {
      try {
        await this.disconnect(agentId)
      } catch (error) {
        externalAgentManagerLogger.error(
          "Failed to disconnect external agent during dispose",
          error,
          {
            agentId,
          }
        )
      }
    }

    this.instances.clear()
    this.adapters.clear()
    this.connectionCoordinator.writeScopes.clear()
    for (const catalog of this.sessionCatalogs.values()) catalog.clear()
    this.sessionCatalogs.clear()
    this.delegationRules = []
    this.eventListeners.clear()
    this.lifecycleListeners.clear()
  }
}

/**
 * Get the global external agent manager instance
 */
export function getExternalAgentManager(config?: ExternalAgentManagerConfig): ExternalAgentManager {
  return ExternalAgentManager.getInstance(config)
}

/**
 * Convenience function to check delegation for a task
 */
export function checkExternalAgentDelegation(
  task: string,
  context?: Record<string, unknown>
): ExternalAgentDelegationResult {
  return getExternalAgentManager().checkDelegation(task, context)
}

/**
 * Convenience function to execute on the best matching external agent
 */
export async function executeOnExternalAgent(
  prompt: string,
  options?: PermissionBoundExternalExecutionOptions & {
    agentId?: string
    onExecutorStopped?: () => void
  }
): Promise<ExternalAgentResult | null> {
  const manager = getExternalAgentManager()

  // If specific agent ID provided, use it
  if (options?.agentId) {
    return manager.execute(options.agentId, prompt, options, options.onExecutorStopped)
  }

  // Check delegation rules
  const delegation = manager.checkDelegation(prompt)
  if (delegation.shouldDelegate && delegation.targetAgentId) {
    return manager.execute(delegation.targetAgentId, prompt, options, options?.onExecutorStopped)
  }

  // No suitable external agent found
  return null
}
