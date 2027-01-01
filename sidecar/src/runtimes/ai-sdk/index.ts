/**
 * AI SDK turn dispatcher running against `streamText()` from the `ai` package
 * with lazy-loaded per-provider SDK clients. Built-in and renderer-proxied
 * plugin tools are wired through `ai-sdk-tools.ts` and gated by the same
 * `permission_request` approval round-trip as the Anthropic path.
 */
import { pluginToolIsOpaqueEgress } from "../../tools/plugin/proxy.ts"
import { drainPendingRoundTrips } from "../common/round-trips.ts"
import {
  createRunBudgetGuard,
  RunBudgetSpentError,
  withRunBudgetStep,
} from "../common/run-budget.ts"
import {
  personalEgressState,
  quiescePersonalEgress,
  beginPersonalEgressOperation,
  opaquePersonalTool,
  personalToolDenied,
} from "../../policy/personal-egress.ts"
import {
  createSemanticConsumers,
  SemanticInterceptionError,
} from "../../hooks/semantic-consumers.ts"
import { createOutputReviewer } from "./output-review.ts"
import type { createResultArchive } from "./tool-result-archive.ts"
import { composeToolOutputReview } from "../../shared/tool-lifecycle-hooks.ts"
import { createAiSdkSettingsHooks } from "../../hooks/ai-sdk-lifecycle.ts"
import type { HooksConfig } from "../../hooks/kernel/types.ts"
import { createWorkspaceTrustGate } from "../../policy/workspace-trust.ts"
import { createCompactor, manualCompactOutcomeEvent } from "./compaction.ts"
import {
  createAdvisorCollabController,
  createPlanExecuteController,
  HANDBACK_TOOL_NAME,
  HANDOFF_TOOL_NAME,
} from "./fusion-collab.ts"
import type { ToolSet } from "ai"
import type { SendOptions, Prompt } from "../../shared/wire/inbound.ts"
import type { HostRpcCaller } from "../../tools/state/host-background-shells.ts"
import type { AdapterCredentials, AdapterResult } from "../../providers/protocol-adapters/types.ts"
import type { ProtocolExecChannel } from "../../providers/protocol-adapters/code-adapter.ts"
import type { ConversationMessage } from "../../context/compaction.ts"
import {
  isSummaryMessage,
  shouldCompact,
  AUTO_COMPACT_FRACTION,
  getContextWindow,
  estimateTokens,
  TOOL_IMAGES_LEAD_TEXT,
} from "../../context/compaction.ts"
import { planDeliveryReady } from "../../context/progress-checkpoint.ts"
import { partitionPrompt } from "../../providers/prompt-partition.ts"
import { sanitizeToolMap } from "../../policy/tool-catalog/model-names.ts"
import {
  normalizeCacheCreation,
  normalizeServerToolUse,
  toLanguageModelUsage,
} from "../../providers/usage-normalize.ts"
import type { CallLedgerGate, CallReport } from "../common/call-ledger-gate.ts"
import { awaitApproval, type PendingApproval } from "../../policy/permission/approval.ts"
import type { PendingPluginToolCalls } from "../../tools/plugin/proxy.ts"
import type { PendingPluginHooks } from "../../hooks/kernel/types.ts"
import type { McpToolsOptions } from "../../mcp/client/types.ts"
import {
  DISCOVERY_HELPER_NAMES,
  type createAiSdkToolSearchController,
} from "../../tools/adapters/ai-sdk-tool-search.ts"
import { record } from "./messages.ts"
import { createStepSpanRecorder } from "./step-spans.ts"
import { createWorkerToolAdmission, FenceDeniedError } from "../../policy/fence/admission.ts"
export interface DispatchAiSdkOptions {
  provider: string
  sessionId: string
  firstPrompt: Prompt
  sendOptions: SendOptions
  emit(event: Record<string, unknown>): void
  log(level: string, message: string): void
  hostRpc?: HostRpcCaller
  streamText?: (args: Record<string, unknown>) => unknown
  buildMcpTools?: (
    options: McpToolsOptions & {
      workerToolAdmission?:
        import("../../policy/fence/admission.ts").WorkerToolAdmission | undefined
    }
  ) => Promise<Awaited<ReturnType<typeof import("../../mcp/client/tools.ts").buildAiSdkMcpTools>>>
  streamIdleTimeoutMs?: number
}
import { createToolSessionContext } from "../../tools/session.ts"
import {
  createVerificationBudget,
  validateVerificationBudgetStamp,
  withVerificationFeedback,
} from "../../shared/verification-budget.ts"

import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { isAbsolute } from "node:path"
import { classifyProviderError } from "@cognia/provider-routing/error-classifier"
import { createEventAdapter } from "./events.ts"
import { createToolCallRepair } from "../../tools/adapters/ai-sdk-tool-call-repair.ts"
import { makeInputStream } from "../../shared/input-stream.ts"
import { extractHttpErrorMeta, providerForbidsRetry } from "../../providers/http-error-meta.ts"
import {
  classifyCallError,
  createCallLedgerGate,
  estimatePromptTokens,
  isRetryableBeforeOutput,
  rawUsageFromAiSdk,
  refusalSessionEnded,
} from "../common/call-ledger-gate.ts"
import {
  STREAM_IDLE_TIMEOUT_MS,
  trackExecutingToolCall,
  withIdleTimeout,
} from "../../providers/stream-watchdog.ts"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { createPruneOverlay } from "../../context/projection-prune.ts"
import {
  appendRuntimeMeter,
  createRuntimeMeter,
  validateRuntimeOptions,
} from "../../shared/runtime-meter.ts"
import { isBuiltinProtocol, resolveAdapter } from "../../providers/protocol-adapters/registry.ts"
import { buildModel } from "../../providers/protocol-adapters/ai-sdk-adapter.ts"
import {
  resolveProviderProtocol,
  normalizeProtocol,
  isMisroutedToOpenAi,
  isGenuineOpenAiEndpoint,
  decideOpenAiEndpointFlavor,
} from "@cognia/provider-types/provider-protocol"
import { makeServerAlwaysLoad, resolveToolSearchMode } from "../../policy/tool-search.ts"
import { sanitizeToolMessagePairs } from "../../context/tool-message-pairing.ts"
import { buildMcpLogEvent } from "../../mcp/client/log.ts"
import {
  tighterToolLimit,
  toolDefinitionLimitFor,
  toolLimitFromError,
} from "../../policy/tool-count-limit.ts"
import { TOOL_NAMES_BY_CATEGORY } from "../../policy/tool-catalog/catalog.ts"

// Bounded retries for a transport/stream failure before any output was
// produced — the non-ledger counterpart of the reserved-attempt budget.
const MAX_TRANSPORT_RETRIES = 2

// Consecutive legs allowed to end on an unmapped finishReason ("other" /
// "unknown") while still producing fresh output. Beyond that the model is
// treated as done — a provider that always reports "other" must not spin
// the loop forever.
const MAX_UNKNOWN_FINISH_CONTINUES = 3

// Map a provider id (or explicit `protocol` field) to the AI SDK family the
// renderer uses to construct a model instance. Custom provider ids must
// supply `providerCredentials.protocol` because the id alone tells us nothing.
// The id→protocol table is the single source of truth in `provider-protocol.ts`;
// the renderer's resolver forwards `providerCredentials.protocol` for every turn,
// so this id-based path is the fallback for callers that don't (CLI, older code).
function resolveProtocol(provider: string, credentials?: AdapterCredentials, model?: string) {
  if (provider === "commandcode") return resolveProviderProtocol(provider, model)
  if (credentials?.protocol) return normalizeProtocol(credentials.protocol)
  return resolveProviderProtocol(provider)
}

// `buildModel` moved to `src/providers/protocol-adapters/ai-sdk-adapter.ts`
// (the built-in adapter behind the ProtocolAdapter seam); re-imported above so
// the `__testing__` surface stays stable.

/**
 * Drop `reasoning` parts from assistant messages before they re-enter the
 * conversation history. Reasoning models (deepseek-reasoner et al.) reject
 * requests whose history contains reasoning content (HTTP 400), and even
 * where accepted, per-turn reasoning traces poison the provider's prompt-
 * cache prefix. Assistant messages whose content becomes empty after the
 * filter are dropped entirely; non-assistant messages pass through untouched.
 */
/**
 * Best-effort human-readable message from an arbitrary thrown/streamed error
 * value. Guards `JSON.stringify` — a circular provider error object must not
 * throw inside an error-reporting path.
 */
import {
  errorToMessage,
  isContextOverflowError,
  providerErrorText,
  terminalErrorMessage,
  stripReasoningParts,
  toAiSdkUserContent,
  toolOutputHasImage,
  projectToolResultImages,
} from "./messages.ts"

/**
 * Why the turn's last leg ended abnormally, or `null` when it ended normally.
 *
 * `error` is the provider saying the reply failed. An unknown reason
 * (`other`/`unknown`) keeps the loop going while each leg still produces
 * (`MAX_UNKNOWN_FINISH_CONTINUES`); the turn is abnormal when that budget ran
 * out while it was still producing, or when its only leg produced nothing. A
 * continuation that came back empty converged: the model was done.
 *
 * Exported via `__testing__`.
 */
function abnormalFinishReason({
  finishReason,
  unknownFinishContinues,
  lastLegProducedOutput,
}: {
  finishReason: unknown
  unknownFinishContinues: number
  lastLegProducedOutput: boolean
}): string | null {
  if (finishReason === "error") return "The provider ended the reply with an error."
  if (finishReason !== "other" && finishReason !== "unknown") return null
  if (unknownFinishContinues > 0 && !lastLegProducedOutput) return null
  return `The provider ended the reply without a recognized finish reason (${finishReason}).`
}

/**
 * How many agentic steps to charge a finished leg against the turn's step
 * budget. `result.steps` is an AI-SDK getter that REJECTS on a partial-error
 * leg, so the real count isn't always available:
 *  - read OK, count > 0 → the real count (clamped to the per-leg cap)
 *  - read OK, count 0   → the per-leg cap (defensive: don't under-count a leg
 *    that ran but reported nothing)
 *  - read FAILED        → a conservative 1 (the leg ran ≥1 step), NOT the full
 *    cap — over-charging here burns the agentic budget far faster than the work
 *    actually done and trips the safety-cap notice prematurely.
 *
 * Exported via `__testing__`.
 *
 * @param {{ legStepsRead: boolean, legStepsRun: number, perLegCap: number }} p
 * @returns {number}
 */
function chargeLegSteps({
  legStepsRead,
  legStepsRun,
  perLegCap,
}: {
  legStepsRead: boolean
  legStepsRun: number
  perLegCap: number
}) {
  if (!legStepsRead) return 1
  return legStepsRun > 0 ? Math.min(legStepsRun, perLegCap) : perLegCap
}

/**
 * Resolve the per-leg agentic step cap (STEP_CHUNK). A caller-supplied
 * `aiSdkStepChunk` (≥ 1, floored) raises/lowers how many sequential tool-use
 * steps run per `streamText` leg; anything invalid falls back to the default 16.
 * Exported via `__testing__`.
 *
 * @param {unknown} aiSdkStepChunk
 * @returns {number}
 */
function resolveStepChunk(aiSdkStepChunk: unknown) {
  return typeof aiSdkStepChunk === "number" && aiSdkStepChunk >= 1 ? Math.floor(aiSdkStepChunk) : 16
}

function measuredPromptOverhead(inputTokens: number, sent: ConversationMessage[], step: unknown) {
  const messages = record(record(step).request).messages
  if (!Array.isArray(messages) || inputTokens <= 0) return undefined
  const instructions =
    partitionPrompt(sent.map((message) => ({ ...message, content: message.content })))
      .instructions ?? []
  return Math.max(
    0,
    inputTokens -
      estimateTokens([
        ...instructions.map((message) => ({ ...message })),
        ...stripReasoningParts(messages),
      ])
  )
}

/**
 * @param {{
 *   provider: string,
 *   sessionId: string,
 *   firstPrompt: any,
 *   sendOptions: Record<string, any>,
 *   emit: (msg: any) => void,
 *   log: (level: "info"|"warn"|"error", message: string) => void,
 *   streamText?: any,  // injected for tests
 *   buildMcpTools?: (params: any) => Promise<{ tools: Record<string, any>, close: () => Promise<void> }>,  // injected for tests
 * }} params
 */
/** The per-turn trace context and execution identity a send carries. */
interface TurnTelemetry {
  traceId?: string
  traceparent?: string
  runId?: string
  turnId?: string
  attemptId?: string
}

function turnTelemetryOf(options: SendOptions | undefined): TurnTelemetry {
  return {
    traceId: options?.traceId,
    traceparent: options?.traceparent,
    runId: options?.execution?.identity?.runId,
    turnId: options?.turnId,
    attemptId: options?.execution?.identity?.attemptId,
  }
}

export function dispatchAiSdk({
  provider,
  sessionId,
  firstPrompt,
  sendOptions,
  emit,
  log,
  hostRpc,
  streamText: streamTextOverride,
  buildMcpTools: buildMcpToolsOverride,
  streamIdleTimeoutMs,
}: DispatchAiSdkOptions) {
  validateRuntimeOptions(sendOptions)
  personalEgressState(sendOptions)
  // Code-level protocol adapters round-trip through the renderer; the host
  // resolves `protocol_adapter_*` against this Map (per-session, like
  // pendingPluginToolCalls).
  const pendingProtocolExecs = new Map<string, ProtocolExecChannel>()
  const protocol = resolveProtocol(provider, sendOptions.providerCredentials, sendOptions.model)

  // `@agent` single-turn routing on the ai-sdk path. The SDK-native `agent`
  // field (Anthropic path) has no equivalent here, so we synthesize the
  // subagent's IDENTITY from its `AgentDefinition`: prepend its system prompt,
  // narrow the tool allowlist to its `tools`, UNION its `disallowedTools` onto
  // the turn's deny-list, and clamp the agentic loop by its `maxTurns` — parity
  // with the Anthropic Agent SDK, which honors all of these. We deliberately do
  // NOT override the model — a subagent's model usually names a Claude id that
  // the active non-Anthropic provider can't serve; the user's chosen provider
  // model stays in force. Mirrors the `synthesizeCharacter` overlay used by the
  // team/dispatch executor.
  const agentOverlay =
    sendOptions.agent && sendOptions.agents ? sendOptions.agents[sendOptions.agent] : null
  const agentSystemPrompt =
    agentOverlay && typeof agentOverlay.prompt === "string" && agentOverlay.prompt.trim().length > 0
      ? agentOverlay.prompt
      : null
  const routedTools = agentOverlay && Array.isArray(agentOverlay.tools) ? agentOverlay.tools : null
  const parentTools = sendOptions.allowedTools
  const agentAllowedTools =
    routedTools && parentTools?.length
      ? routedTools.filter((name) => parentTools.includes(name))
      : routedTools
  const agentDisallowedTools =
    agentOverlay &&
    Array.isArray(agentOverlay.disallowedTools) &&
    agentOverlay.disallowedTools.length
      ? agentOverlay.disallowedTools
      : null
  const agentMaxTurns =
    agentOverlay && typeof agentOverlay.maxTurns === "number" && agentOverlay.maxTurns > 0
      ? agentOverlay.maxTurns
      : null
  // The turn's sendOptions narrowed to the routed agent's tool scope. Reused for
  // both built-in/plugin tool building and the MCP tool/gate path so the agent's
  // allow + deny lists apply uniformly. Identity when no agent is routed.
  const agentScopedSendOptions: SendOptions =
    agentAllowedTools || agentDisallowedTools
      ? {
          ...sendOptions,
          ...(agentAllowedTools ? { allowedTools: agentAllowedTools } : {}),
          // An empty array alone means unrestricted on the AI SDK rail.
          ...(agentAllowedTools?.length === 0 ? { toolSurface: "none" } : {}),
          ...(agentDisallowedTools
            ? {
                disallowedTools: [
                  ...new Set([...(sendOptions.disallowedTools ?? []), ...agentDisallowedTools]),
                ],
              }
            : {}),
        }
      : sendOptions

  // The Anthropic protocol carries images inside tool-result messages natively;
  // every other protocol we drive (openai / google / mistral / cohere) either
  // can't, or only can on specific endpoints/model versions — so for them we end
  // the leg right after a tool returns an image and re-project it as a user
  // message (see `projectToolResultImages`). Anthropic keeps its native path.
  const projectToolImages = protocol !== "anthropic"
  // Resolve the protocol adapter behind the seam: built-in protocols use the
  // @ai-sdk/* path; non-builtin protocol ids need a declarative spec or a
  // code adapter (plugin-contributed, forwarded via
  // sendOptions.protocolAdapterSpec).
  const resolvedAdapter = resolveAdapter(protocol, sendOptions.protocolAdapterSpec, {
    ...(hostRpc
      ? {
          nativeCall: (method: string, params: Record<string, unknown>) =>
            hostRpc.call(method, params, { timeoutMs: 70_000 }),
        }
      : {}),
    emit,
    sessionId,
    pendingProtocolExecs,
    get remoteExecutionContext() {
      return sendOptions.remoteExecutionContext
    },
    onCancel: (execId, reason, remoteExecutionContext) => {
      emit({
        type: "protocol_adapter_cancel",
        sessionId,
        execId,
        reason,
        ...(remoteExecutionContext ? { remoteExecutionContext } : {}),
      })
    },
  })
  if (!resolvedAdapter) {
    emit({
      type: "session_ended",
      sessionId,
      error: `provider "${provider}" has no resolvable AI SDK protocol — set providerCredentials.protocol explicitly`,
    })
    return null
  }

  if (sendOptions.engineMode === "minimal" && !isBuiltinProtocol(protocol)) {
    emit({
      type: "session_ended",
      sessionId,
      code: "unsupported_protocol",
      error: "Minimal mode requires a built-in tool-capable protocol.",
    })
    return null
  }
  const protocolAdapter = resolvedAdapter

  // Live-switchable. The renderer can change the model mid-session via the
  // `setModel` session control (see the `q.setModel` below, the ai-sdk parity
  // for the Anthropic SDK's `Query.setModel`). It's a `let` so every closure
  // that reads it — `maybeCompact`, the agent-loop `protocolAdapter.start`, and
  // the auto-compaction threshold — picks up the new model on the NEXT turn
  // without tearing down the multi-turn loop (which would drop the in-process
  // conversation). Validated once here with its initial value.
  let model = sendOptions.model ?? ""
  if (!model) {
    emit({
      type: "session_ended",
      sessionId,
      error: `model is required when provider is "${provider}"`,
    })
    return null
  }

  // Missing-credential guard. `resolveSendOptions` deliberately lets an
  // unconfigured non-Anthropic provider fall through here with no
  // `providerCredentials`, expecting the sidecar to emit a clean, provider-named
  // "missing credential" error (build-options.ts). Without this, an openai-
  // protocol provider with no key (e.g. switching to DeepSeek / OpenCode without
  // a configured key) reaches `@ai-sdk/openai`, which throws the misleading
  // "OpenAI API key is missing" — confusing when the user never selected OpenAI.
  // A provider with neither a key nor a base URL cannot authenticate or even
  // reach a local endpoint, so fail fast and clearly. Local engines (ollama,
  // lmstudio, …) always carry a base URL and so pass this check. A plugin's own
  // code signs its requests in, so a code adapter needs neither.
  const resolvedCreds = sendOptions.providerCredentials ?? {}
  if (
    !resolvedCreds.apiKey &&
    !resolvedCreds.baseURL &&
    sendOptions.protocolAdapterSpec?.kind !== "code"
  ) {
    emit({
      type: "session_ended",
      sessionId,
      error: `provider "${provider}" is not configured: no API key or base URL was found. Add credentials for "${provider}" (CLI: ~/.cognia/credentials.json or the matching *_API_KEY env var; desktop: Settings → Providers) and try again.`,
    })
    return null
  }

  // Credential-leak guard. A built-in openai-PROTOCOL provider that is NOT a
  // genuine OpenAI host (every aggregator — openrouter / deepseek / groq / xai /
  // … — and the local engines) MUST carry its own base URL. If it got dropped
  // upstream the openai client silently defaults to api.openai.com, which would
  // send THIS provider's key (e.g. an `sk-or-…` OpenRouter key) to OpenAI — a
  // credential leak that OpenAI rejects with a misleading "Incorrect API key"
  // error. The renderer resolver fills the base URL from the provider catalog;
  // this is the sidecar's last line of defence. Refuse with a clear, actionable
  // message instead of leaking the key. (The base-URL-less case above already
  // returned, so reaching here means a key IS present but the URL is wrong.)
  if (protocol === "openai" && isMisroutedToOpenAi(provider, resolvedCreds.baseURL)) {
    emit({
      type: "session_ended",
      sessionId,
      error: `provider "${provider}" has no base URL, so the request would go to api.openai.com with the "${provider}" API key — refused to avoid leaking the key to OpenAI. This usually means the app is running an older build: restart it (desktop: quit and relaunch; web: hard-reload) to pick up the provider fix, or set the "${provider}" base URL in Settings → Providers.`,
    })
    return null
  }

  const sdkSessionId = randomUUID()

  // Model-facing tool names that had to be renamed for the provider
  // (`ocr.extract` → `ocr_extract`), filled in once the tools map is sealed.
  // The adapter maps them back so the renderer keeps seeing cognia names.
  /** @type {Map<string, string>} */
  const toolNameAliases = new Map<string, string>()
  const adapter = createEventAdapter({
    sessionId,
    sdkSessionId,
    model,
    provider,
    startedAt: Date.now(),
    toolNameAliases,
  })

  // For multi-turn support we accumulate user messages in a queue. A new
  // `streamText` is started on every push so each turn is a fresh request.
  // The first turn fires immediately. Each queued entry pairs its prompt with
  // any per-turn volatile context (`dynamicSystemPrompt` delta / `dynamicTurnContext`)
  // so Turn 2+ updates never mutate the cached leading system prefix.
  type TurnInput = { content: Prompt; dynamicPrefix?: string; options: SendOptions }
  const inputStream = makeInputStream<TurnInput>()
  // A role carries its own model and credentials. Only the prompt that
  // explicitly selected this collaboration may inherit them.
  function withoutTurnRoles(options: SendOptions) {
    if (!options.fusionCollaboration) return options
    const { fusionCollaboration: _roles, ...rest } = options
    return rest
  }
  let nextTurnOptions: SendOptions = withoutTurnRoles(sendOptions)
  let lastDeliveredDynamicSystemPrompt =
    typeof sendOptions.dynamicSystemPrompt === "string"
      ? sendOptions.dynamicSystemPrompt.trim()
      : ""
  let pendingDynamicPrefix: string | undefined
  // Ownership starts synchronously at admission, even while the consumer is
  // waiting for an idle compaction. Only the oldest accepted turn is stopped.
  let acceptedTurns = 1
  let cancelled = false
  let pendingModel: string | undefined
  // Per-SESSION close flag: set only by `closeInput()` (explicit `close`). Once
  // true the dispatch loop stops and no further turns run.
  let closing = false
  // AbortController for the in-flight turn. `interrupt()` aborts it so the
  // provider HTTP request actually cancels (the `cancelled` flag alone only
  // stopped consuming the stream AFTER the call completed — it kept billing).
  /** @type {AbortController | null} */
  let activeAbortController: AbortController | null = null
  let workerFenceError: FenceDeniedError | undefined
  // Router + Fusion (ADR-0188): the ledger stamp for the NEXT turn. The session
  // outlives a single send, so each send hands its own stamp in (`setNextTurnLedger`
  // from `handleSend`); a turn without one is never gated.
  let nextTurnLedger = sendOptions.ledger ?? null
  // The trace context and execution identity of the NEXT turn, handed in per
  // send like the ledger stamp (`setNextTurnTelemetry`). Reading them off the
  // session's first `sendOptions` traced every later turn of a retained loop as
  // a child of the first one.
  let nextTurnTelemetry = turnTelemetryOf(sendOptions)
  // The turn the cached tools' calls belong to; they are built once per loop.
  let currentTurnIdentity: { turnId?: string; attemptId?: string } = {
    turnId: sendOptions.turnId,
    attemptId: sendOptions.execution?.identity?.attemptId,
  }
  validateVerificationBudgetStamp(sendOptions.verificationBudget)
  let nextTurnVerificationBudget = sendOptions.verificationBudget
    ? { ...sendOptions.verificationBudget }
    : undefined
  let nextTurnSemanticInterceptors = sendOptions.semanticInterceptors?.slice()
  let nextTurnApprovalTtlMs = sendOptions.approvalTtlMs
  const verificationBudget = createVerificationBudget()
  const meter = createRuntimeMeter()
  const overlay = sendOptions.contextPruneEnabled ? createPruneOverlay() : undefined
  let turnIndex = 0
  let currentDeadlineAt: number | undefined
  // The paired device's execution context of the send behind the NEXT turn, or
  // undefined for a host-started send. Per turn like the stamp: a reservation
  // is answerable only by the device whose send raised it (ADR-0188).
  let nextTurnRemoteContext: unknown = sendOptions.remoteExecutionContext
  /** @type {ReturnType<typeof createCallLedgerGate> | null} */
  let turnLedgerGate: CallLedgerGate | null = null
  // Distinct logical step ids for reserved calls outside the leg loop.
  let ledgerSideCalls = 0
  // Creds/params from the most recent turn — let a manual compaction (between
  // turns) reuse them for its one-shot summary call. A deferred manual request
  // (turn in flight) is parked here and honoured at the next turn's head.
  let lastCreds: AdapterCredentials = {}
  let lastModelParams = {}
  let manualCompactPending: { focus?: string } | null = null

  // Plugin tools round-trip through the renderer; claude-host resolves
  // `plugin_tool_response` against this Map (same contract as the Anthropic
  // path). Exposed on the returned session so the host can reach it.
  const pendingPluginToolCalls: PendingPluginToolCalls = new Map()
  // `{ type: "plugin" }` lifecycle hooks and the host's own plugin-hook seams
  // (compaction) round-trip through the renderer against this map; settled by
  // `claude-host.mjs` from the `plugin_hook_response` frame.
  const pendingPluginHookCalls: PendingPluginHooks = new Map()
  // The settings.json lifecycle hooks (ADR-0040, D12). The Agent SDK fires them
  // itself; `streamText` has no hook system, so this rail fires them at its own
  // seams through the same runner (`hooks/ai-sdk-lifecycle.ts`). Null when none
  // of the events this rail fires has a configured group. A folder revoked
  // mid-session stops its project and local groups at the next dispatch.
  const settingsHookTrust = createWorkspaceTrustGate({ hostRpc, sendOptions })
  const settingsHooks = createAiSdkSettingsHooks(sendOptions.hooks as HooksConfig | undefined, {
    sdkSessionId,
    permissionMode: () => sendOptions.permissionMode,
    sessionId,
    cwd: sendOptions.cwd,
    provider: "ai-sdk",
    workspaceSnapshot: {
      enabled:
        sendOptions.workspaceSnapshotEnabled === true &&
        sendOptions.execution?.hostRef === "desktop-sidecar" &&
        !sendOptions.remoteExecutionContext &&
        !!sendOptions.cwd &&
        isAbsolute(sendOptions.cwd) &&
        sendOptions.trustedWorkspaceRoots?.includes(sendOptions.cwd) === true,
    },
    agentKind: sendOptions.agentKind,
    agentRef: sendOptions.agentRef,
    pluginTools: sendOptions.pluginTools,
    mcpDeclaredBy: sendOptions.mcpDeclaredBy,
    ...(sendOptions.allowedHttpHookUrls !== undefined
      ? { allowedHttpHookUrls: sendOptions.allowedHttpHookUrls }
      : {}),
    emit: (frame) => emit({ ...frame }),
    emitAudit: (frame) => emit({ ...frame }),
    log,
    personalEgressFenced: () => personalEgressState(sendOptions).fenced,
    beginPersonalEgress: (unproven, toolUseId) =>
      beginPersonalEgressOperation(sendOptions, unproven, toolUseId),
    pendingPluginHookCalls,
    newId: () => randomUUID(),
    ...(settingsHookTrust
      ? { projectContentAllowed: () => settingsHookTrust.projectContentAllowed() }
      : {}),
  })
  // Tool-permission approvals round-trip the same way (`permission_request` →
  // `permission_response`), resolved by claude-host against this Map.
  const pendingApprovals = new Map<string, PendingApproval>()
  // Tool-result reviews (plugin SDK PostToolUse rewrite) round-trip via
  // `tool_result_review` → `tool_result_decision`, resolved by claude-host
  // against this Map. Engaged only when `sendOptions.toolResultReviewEnabled`.
  const pendingToolResultReviews = new Map<string, { resolve(value: unknown): void }>()
  const toolResultReviewEnabled = sendOptions.toolResultReviewEnabled === true
  // Tools are stable for the session — build once, reuse across turns.
  /** @type {Record<string, unknown> | undefined} */
  let toolsCache: ToolSet | undefined
  let toolSearchController: ReturnType<typeof createAiSdkToolSearchController> = null
  // The session's tool map before ToolSearch wraps it, so a cap learned from a
  // provider rejection can rebuild the controller over the same tools.
  let baseTools: ToolSet | undefined
  // The base map whose ordinary controller can be reused. A role controller
  // owns one turn's callbacks and may never carry over into another turn.
  let cachedOrdinaryBase: ToolSet | undefined
  // A stream keeps one immutable set of tools. Rebuild from the original names
  // at a leg boundary, including resident and inline tools, on every list change.
  const changedServers = new Map<string, ToolSet>()
  let refreshSurface: (() => Promise<void>) | undefined
  let surfaceModel = model
  // Most tools one request may carry: the protocol's documented cap, tightened
  // by any lower one an upstream reports when it rejects a request.
  let toolLimit = toolDefinitionLimitFor(protocol)
  let warnedToolLimit: number | null = null
  // The system message naming the tools a cap deferred (kept in the leading
  // system block, which compaction preserves).
  let deferredToolsMessage: ConversationMessage | null = null
  let modeMetrics: Record<string, unknown> | undefined
  const repairToolCallFn = createToolCallRepair()

  /** Tools the next request will carry. */
  const sentToolCount = () =>
    toolSearchController
      ? toolSearchController.activeToolNames().length
      : Object.keys(toolsCache ?? {}).length

  /** Replace the deferred-tools system message (or drop it when `text` is null). */
  function setDeferredToolsMessage(text: string | null) {
    const previous = deferredToolsMessage
    if (previous) {
      const at = conversation.findIndex(
        (message) =>
          message === previous ||
          (message.role === "system" && message.content === previous.content)
      )
      if (at >= 0) conversation.splice(at, 1)
    }
    deferredToolsMessage = text ? { role: "system", content: text } : null
    if (!deferredToolsMessage) return
    let at = 0
    while (at < conversation.length && conversation[at]!.role === "system") at += 1
    conversation.splice(at, 0, deferredToolsMessage)
  }

  /**
   * Decide whether this provider/model/endpoint combo supports native provider
   * `deferLoading` + server-side tool search without breaking custom relays or
   * Chat Completions endpoints.
   */
  function nativeSearchFor(modelId: string) {
    if (
      protocol === "anthropic" &&
      provider === "anthropic" &&
      (!resolvedCreds.baseURL ||
        /^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(resolvedCreds.baseURL)) &&
      /^claude-(?:sonnet|opus)-(?:4-[5-9]|[5-9])/i.test(modelId)
    )
      return "native-anthropic"
    if (
      protocol === "openai" &&
      provider === "openai" &&
      isGenuineOpenAiEndpoint(resolvedCreds.baseURL) &&
      /^gpt-(?:5\.[4-9]|[6-9])/i.test(modelId) &&
      decideOpenAiEndpointFlavor({
        providerId: provider,
        baseURL: resolvedCreds.baseURL,
        apiFlavor: resolvedCreds.apiFlavor,
      }) === "responses"
    )
      return "native-openai"
    return "static-proxy"
  }

  async function resolveNativeToolSearch(): Promise<{
    strategy: "native-anthropic" | "native-openai" | "static-proxy"
    nativeToolSearch?: import("ai").Tool
  }> {
    const nativeStrategy = nativeSearchFor(model)
    if (nativeStrategy === "native-anthropic") {
      try {
        const mod = (await import("@ai-sdk/anthropic")) as {
          anthropic?: { tools?: { toolSearchBm25_20251119?: () => import("ai").Tool } }
        }
        const factory = mod.anthropic?.tools?.toolSearchBm25_20251119
        if (typeof factory === "function") {
          return { strategy: "native-anthropic", nativeToolSearch: factory() }
        }
      } catch {
        // Fall through to static-proxy if optional SDK export is unavailable.
      }
    }
    if (nativeStrategy === "native-openai") {
      try {
        const mod = (await import("@ai-sdk/openai")) as {
          openai?: { tools?: { toolSearch?: () => import("ai").Tool } }
        }
        const factory = mod.openai?.tools?.toolSearch
        if (typeof factory === "function") {
          return { strategy: "native-openai", nativeToolSearch: factory() }
        }
      } catch {
        // Fall through to static-proxy if optional SDK export is unavailable.
      }
    }
    return { strategy: "static-proxy" }
  }

  /**
   * Build (or tighten) the ToolSearch controller so no request carries more
   * than `toolLimit` tools and large catalogs defer cleanly without busting
   * provider KV prompt caches. Deferral stays only where it makes the request
   * smaller, unless the limit, an earlier proxied call in the history or
   * minimal mode (ADR-0268 §12: whenever a tool is left to discover) needs it.
   */
  async function capToolSurface(availableTools: ToolSet, phaseControl?: string) {
    const total = Object.keys(availableTools).length
    const overLimit = toolLimit !== null && total > toolLimit
    const searchMode = resolveToolSearchMode(
      agentScopedSendOptions,
      agentScopedSendOptions.engineMode ? "auto" : "off"
    )
    const minimal = agentScopedSendOptions.engineMode === "minimal"
    const forceDeferral =
      minimal || (agentScopedSendOptions.engineMode === "enhanced" && searchMode !== "off")
    toolsCache = availableTools
    toolSearchController = null
    if (forceDeferral || searchMode === "on" || searchMode === "auto" || overLimit) {
      const {
        createAiSdkToolSearchController,
        conversationUsedToolSearch,
        deferralPaysOff,
        shouldAutoDeferTools,
        AI_SDK_TOOL_SEARCH_NAME,
        AI_SDK_CALL_DEFERRED_TOOL_NAME,
      } = await import("../../tools/adapters/ai-sdk-tool-search.ts")
      const usedBefore = conversationUsedToolSearch(conversation)
      const autoTriggered =
        !forceDeferral &&
        searchMode === "auto" &&
        (overLimit || usedBefore || (await shouldAutoDeferTools(availableTools)))
      if (forceDeferral || searchMode === "on" || autoTriggered || overLimit) {
        const nativeSelection =
          phaseControl || minimal || overLimit || usedBefore
            ? { strategy: "static-proxy" as const }
            : await resolveNativeToolSearch()
        const controller = createAiSdkToolSearchController({
          tools: availableTools,
          phaseControl,
          sendOptions: agentScopedSendOptions,
          toolNameAliases,
          force: forceDeferral || overLimit || autoTriggered,
          maxActiveTools: toolLimit,
          strategy: nativeSelection.strategy,
          nativeToolSearch: nativeSelection.nativeToolSearch,
          onWarning: (message) => {
            log("warn", message)
            emit({ type: "runtime_warning", sessionId, code: "ambiguous_tool_name", message })
          },
          residentTools:
            forceDeferral || searchMode === "on" ? [] : (TOOL_NAMES_BY_CATEGORY.coreFiles ?? []),
        })
        toolSearchController =
          controller &&
          controller.strategy === "static-proxy" &&
          !overLimit &&
          !usedBefore &&
          (minimal
            ? controller.deferredToolNames().length === 0
            : !(await deferralPaysOff(controller)))
            ? null
            : controller
        if (toolSearchController) {
          toolsCache = toolSearchController.tools
          for (const helperName of [AI_SDK_TOOL_SEARCH_NAME, AI_SDK_CALL_DEFERRED_TOOL_NAME]) {
            const helper = toolsCache[helperName]
            const execute = helper?.execute
            if (workerAdmission && helper && execute) {
              helper.execute = async (input, context) => {
                await workerAdmission.admit(helperName, context.toolCallId)
                workerAdmission.assertAllowed()
                return execute(input, context)
              }
            }
          }
        }
      }
    }
    setDeferredToolsMessage(toolSearchController?.deferredToolsPrompt() ?? null)
    const engineMode = agentScopedSendOptions.engineMode
    if (engineMode === "minimal" || engineMode === "enhanced") {
      const { definitionSize } = await import("../../tools/adapters/ai-sdk-tool-search.ts")
      const active = toolSearchController?.activeToolNames() ?? Object.keys(toolsCache)
      const sizes = await Promise.all(
        active.map((name) => definitionSize(name, toolsCache?.[name]))
      )
      const system = conversation.filter((m) => m.role === "system")
      const staticPrefixEstTokens = sizes.includes(null)
        ? null
        : estimateTokens(system) +
          Math.ceil(sizes.reduce<number>((sum, n) => sum + (n ?? 0), 0) / 4)
      // Remote tiers share tool names. Only log known labels, including for older hosts.
      const tier = ["os", "container", "microvm", "cua-desktop"].find(
        (name) => name === sendOptions.aiSdkSandboxTier
      )
      modeMetrics = {
        engineMode,
        sandboxTier:
          tier ??
          (sendOptions.builtinProcessSandbox
            ? "os"
            : active.some((name) => name.startsWith("sandbox_"))
              ? "sandbox"
              : sendOptions.workspaceRestricted
                ? "restricted"
                : "local"),
        residentToolCount: active.length,
        deferredToolCount: toolSearchController?.deferredToolNames().length ?? 0,
        staticPrefixEstTokens,
      }
    }
    if (!toolSearchController) return
    if (!overLimit || toolLimit === null) return
    if (warnedToolLimit === toolLimit) return
    warnedToolLimit = toolLimit
    const deferredCount = toolSearchController.deferredToolNames().length
    const message =
      `${provider}${sendOptions.model ? `/${sendOptions.model}` : ""} accepts at most ` +
      `${toolLimit} tool definitions per request and this session has ${total}. ` +
      `${total - deferredCount} stay loaded; the other ${deferredCount} load on demand through ToolSearch.`
    log("warn", message)
    emit({ type: "runtime_warning", sessionId, code: "tool_surface_capped", message })
  }
  // Doom-loop guards owned by this session (the tool gate's + the MCP gate's).
  // The tools map is built once, so the guards live for the whole multi-turn
  // session; reset them per turn so a legitimate identical call repeated ACROSS
  // turns (e.g. reading the same config at the start of each turn) doesn't trip
  // the threshold — the Anthropic path resets implicitly via a fresh guard per
  // `query()`.
  /** @type {Array<{ reset: () => void }>} */
  const doomGuards: { reset(): void }[] = []
  // Teardown for external MCP-server connections, set when they're opened.
  /** @type {(() => Promise<void>) | null} */
  let mcpClose: (() => Promise<void>) | null = null
  let mcpGeneration = 0
  let resultArchive: ReturnType<typeof createResultArchive>
  const toolSession = createToolSessionContext({
    sendOptions,
    log,
    hostRpc,
    sessionId,
    // An in-process shell's end, for a host with no job supervisor (the CLI).
    // A host-backed job reports through the supervisor's `jobs://exited`.
    onBackgroundJobSettled: (settlement) =>
      emit({ type: "background_job_settled", sessionId, settlement }),
  })

  // Agentic step budget for the WHOLE user turn. The turn runs a manual agent
  // loop. Limits belong to the send, including a retained session's next send.
  function turnLimits(options: SendOptions) {
    const base =
      typeof options.maxTurns === "number" && options.maxTurns > 0
        ? options.maxTurns
        : typeof options.aiSdkMaxSteps === "number" && options.aiSdkMaxSteps > 0
          ? options.aiSdkMaxSteps
          : 256
    return {
      maxStepsBudget: agentMaxTurns ? Math.min(base, agentMaxTurns) : base,
      stepChunk: resolveStepChunk(options.aiSdkStepChunk),
    }
  }

  function flushAdapter(events: unknown[]) {
    for (const e of events) {
      emit({ type: "event", sessionId, event: e })
    }
  }

  const reviewToolOutput = createOutputReviewer({
    pending: pendingToolResultReviews,
    sessionId,
    emit,
    isStopped: () => closing || cancelled,
    get remoteExecutionContext() {
      return sendOptions.remoteExecutionContext
    },
  })
  // What every tool result passes through before the model reads it: the
  // plugin review (when enabled), then the settings PostToolUse hooks and any
  // PreToolUse context held for the call.
  const toolOutputReview = composeToolOutputReview(
    toolResultReviewEnabled ? reviewToolOutput : undefined,
    settingsHooks,
    log
  )

  // Build a flat conversation from accumulated user/assistant turns.
  // `systemPrompt` and `appendSystemPrompt` CONCATENATE (matching the
  // Anthropic path, where append extends the system prompt) — previously
  // append was silently dropped whenever a base system prompt was set,
  // losing A2UI/goal/plan/brief instructions on the non-Anthropic path.
  /** @type {Array<{ role: "user"|"assistant"|"system", content: any }>} */
  const conversation: ConversationMessage[] = []
  const baseParts = [
    // `@agent` overlay (if any) leads so the subagent's identity frames the turn,
    // with the app's base + appended sections kept beneath it.
    agentSystemPrompt,
    sendOptions.systemPrompt,
  ].filter((s): s is string => typeof s === "string" && s.trim().length > 0)
  const rawAppend =
    typeof sendOptions.appendSystemPrompt === "string" &&
    sendOptions.appendSystemPrompt.trim().length > 0
      ? sendOptions.appendSystemPrompt
      : ""
  const systemParts = [...baseParts, ...(rawAppend ? [rawAppend] : [])]
  if (
    systemParts.length > 0 &&
    protocol === "anthropic" &&
    sendOptions.cacheOptimizationEnabled === true
  ) {
    const ephemeral = { anthropic: { cacheControl: { type: "ephemeral" as const } } }
    // Cache optimization + anthropic protocol: put an explicit cacheControl
    // breakpoint at the end of the stable base prefix (covering both `@agent`
    // overlay and `systemPrompt` when both are present).
    baseParts.forEach((part, index) => {
      conversation.push({
        role: "system",
        content: part,
        ...(index === baseParts.length - 1 ? { providerOptions: ephemeral } : {}),
      })
    })
    // When `appendSystemPrompt` carries a declared per-turn `dynamicSystemPrompt`
    // suffix (even when there is no base `systemPrompt`), split it off so only
    // the stable head receives a cacheControl breakpoint and the dynamic tail
    // stays uncached.
    if (rawAppend) {
      const dyn =
        typeof sendOptions.dynamicSystemPrompt === "string"
          ? sendOptions.dynamicSystemPrompt.trim()
          : ""
      const trimmedAppend = rawAppend.trim()
      if (dyn && trimmedAppend === dyn) {
        conversation.push({ role: "system", content: rawAppend })
      } else if (dyn && rawAppend.length > dyn.length && rawAppend.endsWith(dyn)) {
        const stable = rawAppend.slice(0, rawAppend.length - dyn.length).replace(/\n+$/, "")
        if (stable.trim()) {
          conversation.push({
            role: "system",
            content: stable,
            providerOptions: ephemeral,
          })
        }
        conversation.push({ role: "system", content: dyn })
      } else if (baseParts.length === 0) {
        conversation.push({
          role: "system",
          content: rawAppend,
          providerOptions: ephemeral,
        })
      } else {
        conversation.push({ role: "system", content: rawAppend })
      }
    }
  } else if (systemParts.length > 0) {
    conversation.push({ role: "system", content: systemParts.join("\n\n") })
  }

  if (Array.isArray(sendOptions.initialConversation)) {
    // Keep the freshly resolved system policy while restoring provider message
    // objects verbatim, including concurrent tool call ids and result outputs.
    conversation.push(
      ...sendOptions.initialConversation.filter((message) => message.role !== "system")
    )
  }

  // Track only real user turns. Tool images, hook feedback and summaries
  // can also have role=user and cannot serve as checkpoint boundaries.
  const turnOf = new WeakMap<ConversationMessage, string>()
  function pushUserToConversation(content: Prompt, dynamicPrefix?: string) {
    const trimmedPrefix = typeof dynamicPrefix === "string" ? dynamicPrefix.trim() : ""
    if (typeof content === "string") {
      conversation.push({
        role: "user",
        content: trimmedPrefix ? `${trimmedPrefix}\n\n${content}` : content,
      })
    } else if (Array.isArray(content)) {
      // Multimodal content blocks arrive in the Anthropic agent-SDK shape
      // (`{ type:'image', source:{ type:'base64', media_type, data } }`) because
      // the composer targets the native Anthropic path. AI SDK 7 wants a single
      // canonical `{ type:'file', mediaType, data }` part (images are just files
      // with an image media type), so the blocks MUST be converted here —
      // otherwise streamText drops every image and non-Anthropic providers
      // (OpenAI/Gemini/Mistral/…) see text only.
      const parts = toAiSdkUserContent(content)
      conversation.push({
        role: "user",
        content: trimmedPrefix ? [{ type: "text", text: trimmedPrefix }, ...parts] : parts,
      })
    }
  }

  // Real input-token count from the previous turn's usage; drives the
  // compaction trigger (same signal the Anthropic SDK auto-compacts on).
  // When restoring a conversation (`initialConversation`), seed from the
  // restored messages' estimate so pre-turn compaction/background checks and
  // ledger reservations are not blinded on turn 1 after a reload/restart.
  let lastInputTokens =
    Array.isArray(sendOptions.initialConversation) && sendOptions.initialConversation.length > 0
      ? estimateTokens(conversation)
      : 0
  let compactionPromptOverhead = 0
  // Highest frozen-summary version spliced into `conversation` this session.
  // The summaries themselves live in `conversation` (re-detected via
  // `summaryVersion`); this is a monotonic hint for the next version number.
  let frozenSummaryVersion = 0

  const maybeCompact = createCompactor({
    isObservedReadOutput: (path, output) =>
      toolSession.readTracker.isObservedOutput?.(path, output) === true,
    settingsHooks,
    state: {
      get model() {
        return model
      },
      get lastInputTokens() {
        return lastInputTokens
      },
      set lastInputTokens(value) {
        lastInputTokens = value
        // The compactor clears its usage calibration only on publication.
        if (value === 0) overlay?.reset()
      },
      get promptOverheadTokens() {
        return compactionPromptOverhead
      },
      get frozenSummaryVersion() {
        return frozenSummaryVersion
      },
      set frozenSummaryVersion(value) {
        frozenSummaryVersion = value
      },
      get ledgerSideCalls() {
        return ledgerSideCalls
      },
      set ledgerSideCalls(value) {
        ledgerSideCalls = value
      },
      get turnLedgerGate() {
        return turnLedgerGate
      },
      get activeAbortController() {
        return activeAbortController
      },
    },
    conversation,
    sendOptions,
    provider,
    sessionId,
    sdkSessionId,
    hostRpc,
    emit,
    log,
    protocolAdapter,
    pendingProtocolExecs,
    pendingPluginHookCalls,
    streamTextOverride,
    isCancelled: () => cancelled,
  })

  // Controls also cancel queued manual requests, which have not created a
  // compactor job yet and therefore cannot be stopped by its AbortController.
  let compactionGeneration = 0
  function invalidateCompaction() {
    compactionGeneration++
    manualCompactPending = null
    maybeCompact.invalidate()
  }

  let idleCompaction: Promise<void> | null = null
  const executorId = randomUUID()

  function interruptTurn(reason = "interrupted", error?: Error) {
    cancelled = acceptedTurns > 0
    invalidateCompaction()
    // Drain BEFORE the abort: an approval's abort listener takes the waiter
    // out of `pendingApprovals`, so a drain after it found nothing and every
    // card went without its `permission_interrupted` and this reason. The
    // released callers resume only after this synchronous block, by which
    // time the step is aborted.
    drainPendingRoundTrips(
      {
        pendingApprovals,
        pendingPluginToolCalls,
        pendingPluginHookCalls,
        pendingToolResultReviews,
        pendingProtocolExecs,
        ledgerGate: turnLedgerGate ?? undefined,
        pluginToolFailure: { result: undefined, error: reason },
      },
      reason,
      (requestId) => emit({ type: "permission_interrupted", sessionId, requestId, reason }),
      (toolUseId) => emit({ type: "plugin_tool_cancel", sessionId, toolUseId, reason })
    )
    activeAbortController?.abort(error)
  }

  const workerAdmission =
    sendOptions.workerToolAdmission === true
      ? createWorkerToolAdmission({
          sessionId: sendOptions.workerToolAdmissionSessionId ?? sessionId,
          hostRpc,
          onDenied(error) {
            workerFenceError = error
            // AI SDK can convert an execute rejection into a model-visible tool
            // error. Abort at the source, before it can start another model leg.
            interruptTurn(error.code, error)
          },
        })
      : undefined

  /**
   * Close a turn. A turn that ended in an error (not one the person stopped)
   * also fires the settings `StopFailure` hooks; they only observe, so they
   * never hold the turn's end.
   */
  function publishTurnEnd(frame: Record<string, unknown>) {
    emit(frame)
    if (
      settingsHooks?.has("StopFailure") &&
      typeof frame.error === "string" &&
      !frame.interrupted
    ) {
      void settingsHooks.stopFailure(frame.error)
    }
  }

  // SessionStart fires once, before the session's first admitted turn; its
  // context rides that turn's prompt (and waits for the next one when the
  // first prompt is refused).
  let sessionStartFired = false
  let pendingSessionContext: string | undefined

  /** The text of a user message, for `UserPromptSubmit`'s `prompt`. */
  function userMessageText(message: ConversationMessage): string {
    const content = (message as { content?: unknown }).content
    if (typeof content === "string") return content
    if (!Array.isArray(content)) return ""
    return content
      .map((part) =>
        part && typeof part === "object" && (part as { type?: unknown }).type === "text"
          ? String((part as { text?: unknown }).text ?? "")
          : ""
      )
      .filter((text) => text.length > 0)
      .join("\n")
  }

  /**
   * Run the settings hooks that shape a turn before the model sees it.
   * `UserPromptSubmit` can refuse the prompt — it is taken back out of the
   * conversation, so the model never reads it — or add context, which joins
   * the prompt as its own text block, the way Claude Code adds hook context.
   */
  async function admitTurnPrompt(signal: AbortSignal): Promise<{ blocked?: string }> {
    if (!settingsHooks) return {}
    const context: string[] = []
    if (!sessionStartFired) {
      sessionStartFired = true
      if (settingsHooks.has("SessionStart")) {
        const restored = conversation
          .slice(0, -1)
          .some((message) => message.role === "user" || message.role === "assistant")
        const started = await settingsHooks.sessionStart(restored ? "resume" : "startup", signal)
        pendingSessionContext = started.additionalContext
      }
    }
    const last = conversation[conversation.length - 1]
    if (!last || last.role !== "user") return {}
    if (settingsHooks.has("UserPromptSubmit")) {
      const submitted = await settingsHooks.userPromptSubmit(userMessageText(last), signal)
      if (submitted.block !== undefined) {
        conversation.pop()
        return { blocked: submitted.block }
      }
      if (submitted.additionalContext) context.push(submitted.additionalContext)
    }
    if (pendingSessionContext) {
      context.unshift(pendingSessionContext)
      pendingSessionContext = undefined
    }
    if (context.length > 0) {
      const extra = { type: "text" as const, text: context.join("\n\n") }
      const content = (last as { content?: unknown }).content
      ;(last as { content: unknown }).content =
        typeof content === "string"
          ? [{ type: "text", text: content }, extra]
          : Array.isArray(content)
            ? [...content, extra]
            : [extra]
    }
    return {}
  }

  function applyModel(next: string) {
    overlay?.reset()
    invalidateCompaction()
    model = next
    compactionPromptOverhead = 0
    sendOptions.model = next
    adapter.setModel(next)
  }

  async function runTurn({ content, dynamicPrefix, options }: TurnInput) {
    const { maxStepsBudget, stepChunk } = turnLimits(options)
    const abortController = new AbortController()
    activeAbortController = abortController
    if (cancelled || closing) {
      cancelled = true
      abortController.abort()
    }
    // Publish only after releasing ownership. A listener may immediately send again.
    let terminal: Record<string, unknown> | undefined
    const endTurn = (frame: Record<string, unknown>) => {
      terminal = frame
    }
    emit({ type: "executor_started", sessionId, executorId })
    // Cached native/MCP permission gates retain these options objects. Their
    // caller binding belongs to the current send, including an absent context
    // for a Host-originated turn, rather than the session's first generation.
    // A paired device owns one send, including every model step in that
    // send. Even an identical context on a later send starts a new archive.
    if (nextTurnRemoteContext != null) resultArchive?.clear()
    sendOptions.remoteExecutionContext = nextTurnRemoteContext
    agentScopedSendOptions.remoteExecutionContext = nextTurnRemoteContext
    // Refresh the local ToolSearch view without reconnecting transports or
    // discarding reviewed result handles on every change of provider health.
    agentScopedSendOptions.mcpCachedTools = options.mcpCachedTools
    const turnStartedAt = Date.now()
    // Model changes keep this loop. Admission and the compactor share the
    // same options object, so they must see the new deployment's window.
    if (options.compaction) sendOptions.compaction = options.compaction
    const rawMeter = options.runtimeMeter ?? sendOptions.runtimeMeter
    const meterOptions = rawMeter && {
      ...rawMeter,
      factsOnly: rawMeter.factsOnly ?? sendOptions.engineMode === "minimal",
    }
    const overflowOnly = sendOptions.compaction?.trigger === "overflow-only"
    const overflowThreshold =
      overflowOnly && sendOptions.compaction?.enabled !== false ? 0.97 : undefined
    meter.start(meterOptions, ++turnIndex, turnStartedAt)
    const verificationWasEnabled = verificationBudget.snapshot().enabled
    verificationBudget.reset(nextTurnVerificationBudget)
    sendOptions.preCompactPluginHook = options.preCompactPluginHook
    sendOptions.semanticInterceptors = nextTurnSemanticInterceptors?.slice()
    sendOptions.approvalTtlMs = nextTurnApprovalTtlMs
    nextTurnVerificationBudget = undefined
    let closePreviousMcp: (() => Promise<void>) | null = null
    if (verificationWasEnabled !== verificationBudget.snapshot().enabled) {
      resultArchive?.close()
      mcpGeneration += 1
      closePreviousMcp = mcpClose
      mcpClose = null
      toolsCache = undefined
      toolSearchController = null
      changedServers.clear()
      refreshSurface = undefined
      baseTools = undefined
      cachedOrdinaryBase = undefined
    }
    // Report the turn as running, the way the Agent SDK does. HostState starts
    // the turn on it (and counts the message that started it as delivered);
    // without it a turn here went from `queued` straight to its end. No `idle`
    // to match: `session_ended` closes the turn, and a trailing idle would
    // overwrite an error turn with `completed`.
    flushAdapter([
      {
        type: "system",
        subtype: "session_state_changed",
        state: "running",
        session_id: sdkSessionId,
      },
    ])
    // Router + Fusion call gate for THIS turn. Inactive (and invisible) unless
    // the send carried a ledger stamp.
    const ledgerGate = createCallLedgerGate({
      ledger: nextTurnLedger,
      sessionId,
      emit,
      log,
      remoteExecutionContext: nextTurnRemoteContext,
    })
    nextTurnLedger = null
    nextTurnRemoteContext = undefined
    turnLedgerGate = ledgerGate
    const turnTelemetry = nextTurnTelemetry
    nextTurnTelemetry = turnTelemetryOf(undefined)
    currentTurnIdentity = { turnId: turnTelemetry.turnId, attemptId: turnTelemetry.attemptId }
    // Each model call of the turn, as a local `chat` span under its root.
    const stepSpans = createStepSpanRecorder({
      emit,
      sessionId,
      traceparent: turnTelemetry.traceparent,
      provider,
      requestModel: () => model,
    })
    const settleTurnCompaction = async () => {
      const settled = maybeCompact.settle()
      // Release any unanswered background reservation before awaiting it.
      ledgerGate.drain("turn_ended")
      await settled
    }
    /** @type {{ attemptId: string, attemptNo: number, logicalStepId: string } | null} */
    let openLedgerAttempt: { attemptId: string; attemptNo: number; logicalStepId: string } | null =
      null
    const reportOpenAttempt = (result: Omit<CallReport, "logicalStepId">) => {
      if (!openLedgerAttempt) return
      ledgerGate.report({ ...openLedgerAttempt, ...result })
      openLedgerAttempt = null
    }
    // Usage normally arrives on the closing `result.usage` promise. If the user
    // interrupts, that promise commonly rejects and used to erase every token
    // already billed by completed steps. Keep a per-step fallback while the
    // stream is alive, then emit it before the clean interrupted session end.
    let accInputTokens = 0
    let accOutputTokens = 0
    let incompleteUsage = false
    let legSteps = 0
    let missingStepInput = false
    let missingStepOutput = false
    let lastUsageForFinish: Record<string, unknown> | null = null
    let currentLegStepInputTokens = 0
    let currentLegStepOutputTokens = 0
    let currentLegLastInputTokens = 0
    let currentLegStepUsage: Record<string, unknown> | null = null
    const emptyCacheUsage = () => ({ read: 0, total: 0, ephemeral5m: 0, ephemeral1h: 0 })
    const accCacheUsage = emptyCacheUsage()
    let currentLegStepCacheUsage = emptyCacheUsage()
    // Reasoning usually arrives in the total. Server-tool counters can
    // arrive on individual steps, in the total, or in both places.
    let accReasoningTokens = 0
    let currentLegStepReasoningTokens = 0
    const turnServerToolUse: Record<string, number> = {}
    const reasoningOf = (value: unknown) => {
      const usage = record(value)
      const n = usage.reasoningTokens ?? record(usage.outputTokenDetails).reasoningTokens
      return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0
    }
    /**
     * A step's usage with the provider's own block (`usage.raw`, AI SDK v7)
     * under it: Anthropic's cache-TTL split and `server_tool_use` exist only
     * there. The SDK's normalized fields win where both spell a value.
     */
    const withProviderUsage = (value: unknown): Record<string, unknown> => {
      const usage = record(value)
      const provider = record(usage.raw)
      return Object.keys(provider).length > 0 ? { ...provider, ...usage } : usage
    }
    const tokenCount = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
    const reportedNumber = (...values: unknown[]) =>
      values.some((value) => tokenCount(value) !== undefined)
    const addCacheUsage = (
      target: ReturnType<typeof emptyCacheUsage>,
      value: unknown,
      fallback = emptyCacheUsage()
    ) => {
      value = withProviderUsage(value)
      const raw = record(value)
      const reported = toLanguageModelUsage(value).inputTokens
      const split = record(raw.cache_creation ?? raw.cacheCreation)
      const creation = normalizeCacheCreation(value)
      const ttl5m = reportedNumber(split.ephemeral_5m_input_tokens, split.ephemeral5mInputTokens)
      const ttl1h = reportedNumber(split.ephemeral_1h_input_tokens, split.ephemeral1hInputTokens)
      const flatWrites = reportedNumber(reported.cacheWrite, raw.cache_creation_input_tokens)
      const writes = creation.total || tokenCount(reported.cacheWrite) || 0
      const zeroWrites = flatWrites && writes === 0
      const merged5m = zeroWrites ? 0 : ttl5m ? creation.ephemeral5m : fallback.ephemeral5m
      const merged1h = zeroWrites ? 0 : ttl1h ? creation.ephemeral1h : fallback.ephemeral1h
      target.read +=
        tokenCount(reported.cacheRead) ?? tokenCount(raw.cache_read_input_tokens) ?? fallback.read
      target.total += flatWrites ? writes : ttl5m || ttl1h ? merged5m + merged1h : fallback.total
      target.ephemeral5m += merged5m
      target.ephemeral1h += merged1h
    }
    // The turn's latest single model call (prompt incl. cached tokens + its
    // output): what actually occupies the window once the turn ends. Unlike the
    // per-leg fields these are never reset between legs.
    let turnLastStepInputTokens = 0
    let turnLastStepOutputTokens = 0
    // Fallback for a single-step stepless leg (provider returned leg-level
    // usage without `finish-step` frames). Strictly per-turn — never borrows
    // Turn K-1's `lastInputTokens` onto an aborted or zero-usage Turn K.
    let turnLastLegInputTokens = 0
    let turnLastLegOutputTokens = 0
    const budget = options.runBudget ? createRunBudgetGuard(options.runBudget) : undefined
    // Providers can put the same charge in both a step and its leg total.
    // Prefer step counters, filling only missing tool names from the total.
    const legServerTools = new Set<string>()
    const recordServerTools = (usage: unknown, aggregate: boolean) => {
      const counters = normalizeServerToolUse(withProviderUsage(usage))
      if (!counters) return
      for (const [tool, count] of Object.entries(counters)) {
        if (aggregate && legServerTools.has(tool)) continue
        legServerTools.add(tool)
        turnServerToolUse[tool] = (turnServerToolUse[tool] ?? 0) + count
      }
    }
    const requestCounts = (usage: Record<string, unknown>) => {
      const normalized = toLanguageModelUsage(usage)
      let input = tokenCount(normalized.inputTokens.total)
      const output = tokenCount(normalized.outputTokens.total ?? usage.output_tokens)
      // Native input_tokens excludes both cache tiers. The SDK total includes them.
      const fresh = tokenCount(usage.input_tokens)
      if (input === undefined && fresh !== undefined) {
        input =
          fresh +
          (tokenCount(usage.cache_read_input_tokens) ?? 0) +
          normalizeCacheCreation(usage).total
      }
      return { input, output }
    }
    const recordCompletedStepUsage = (value: unknown) => {
      const usage = record(value)
      legSteps++
      const { input, output } = requestCounts(usage)
      budget?.observe({ inputTokens: input ?? 0, outputTokens: output ?? 0 })
      missingStepInput ||= input === undefined
      missingStepOutput ||= output === undefined
      if (input !== undefined && input > 0) {
        currentLegStepInputTokens += input
        currentLegLastInputTokens = input
        turnLastStepInputTokens = input
        turnLastStepOutputTokens = output ?? 0
      }
      currentLegStepOutputTokens += output ?? 0
      currentLegStepReasoningTokens += reasoningOf(usage)
      recordServerTools(usage, false)
      currentLegStepUsage = usage
      addCacheUsage(currentLegStepCacheUsage, usage)
    }
    const finishUsageSnapshot = () => {
      const inputTokens = accInputTokens + currentLegStepInputTokens
      const outputTokens = accOutputTokens + currentLegStepOutputTokens
      const base = lastUsageForFinish ?? currentLegStepUsage
      if (!base && !incompleteUsage && inputTokens <= 0 && outputTokens <= 0) return undefined
      const cacheRead = accCacheUsage.read + currentLegStepCacheUsage.read
      const cacheWrite = accCacheUsage.total + currentLegStepCacheUsage.total
      const reasoning = accReasoningTokens + currentLegStepReasoningTokens
      return {
        ...(base ?? {}),
        ...(incompleteUsage ? { incomplete: true } : {}),
        // The turn's own totals, never the last leg's or step's: the base's
        // breakdowns would otherwise describe one call of a many-call turn.
        // AI SDK `inputTokens` includes both cache tiers; the uncached part is
        // what the row's `input_tokens` carries (the usage normalizer reads
        // `inputTokenDetails.noCacheTokens`), so a cached token is priced once.
        inputTokenDetails: {
          noCacheTokens: Math.max(0, inputTokens - cacheRead - cacheWrite),
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
        },
        ...(reasoning > 0
          ? {
              reasoningTokens: reasoning,
              outputTokenDetails: {
                ...record(record(base).outputTokenDetails),
                reasoningTokens: reasoning,
              },
            }
          : {}),
        ...(Object.keys(turnServerToolUse).length > 0
          ? { server_tool_use: { ...turnServerToolUse } }
          : {}),
        cacheReadInputTokens: cacheRead,
        cacheCreationInputTokens: cacheWrite,
        cache_creation: {
          ephemeral_5m_input_tokens:
            accCacheUsage.ephemeral5m + currentLegStepCacheUsage.ephemeral5m,
          ephemeral_1h_input_tokens:
            accCacheUsage.ephemeral1h + currentLegStepCacheUsage.ephemeral1h,
        },
        ...(inputTokens > 0 ? { inputTokens, promptTokens: inputTokens } : {}),
        ...(outputTokens > 0 ? { outputTokens, completionTokens: outputTokens } : {}),
        ...(overflowThreshold ? { autoCompactThreshold: overflowThreshold } : {}),
        // Explicit window occupancy from THIS turn's final model call (never
        // from a prior turn's `lastInputTokens`). Both `contextInputTokens` and
        // `contextTokens` are emitted together so `tokensInWindow` never falls
        // back to double-counting cache tiers onto a cache-inclusive input.
        ...(() => {
          const ctxIn =
            turnLastStepInputTokens > 0 ? turnLastStepInputTokens : turnLastLegInputTokens
          const ctxOut =
            turnLastStepInputTokens > 0 ? turnLastStepOutputTokens : turnLastLegOutputTokens
          return ctxIn > 0 ? { contextInputTokens: ctxIn, contextTokens: ctxIn + ctxOut } : {}
        })(),
      }
    }
    // Reset per-turn so identical-but-legitimate calls repeated across turns
    // don't trip the doom-loop threshold (the guards persist with the cached
    // tools map). Empty on turn 1 — the build below populates them.
    for (const g of doomGuards) g.reset()
    // NB: the event adapter's turn-scoped buffers are reset at the top of EACH
    // agent-loop leg below (so every leg renders as a fresh content block, and
    // turn N+1 never re-emits turn N's reply — the "duplicate output" bug). The
    // adapter is created once per session, so `init` is emitted only once.
    let turnProducedOutput = false
    let deadlineError: { message: string; code: string } | undefined
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    const deadlineAt = budget?.deadlineAt
    currentDeadlineAt = deadlineAt
    const checkDeadline = () => {
      if (deadlineAt === undefined || cancelled) return
      const remaining = deadlineAt - Date.now()
      if (remaining > 0) {
        deadlineTimer = setTimeout(checkDeadline, Math.min(remaining, 2_147_483_647))
        return
      }
      const error = new RunBudgetSpentError("deadline_exceeded")
      deadlineError = { message: error.message, code: "deadline_exceeded" }
      interruptTurn(deadlineError.code, error)
    }
    try {
      checkDeadline()
      if (idleCompaction) await idleCompaction
      abortController.signal.throwIfAborted()
      pushUserToConversation(content, dynamicPrefix)
      if (turnTelemetry.turnId)
        turnOf.set(conversation[conversation.length - 1]!, turnTelemetry.turnId)
      const creds = sendOptions.providerCredentials ?? {}
      // `modelParams` carries the provider's configured sampling settings
      // (temperature, maxOutputTokens, topP, topK, penalties, stopSequences,
      // seed, maxRetries) in AI SDK v6 call-option naming. Spread them so the
      // turn honours the user's provider config instead of silently dropping
      // every knob. Undefined keys are omitted by the builder upstream.
      const configured = options.modelParams ?? {}
      const retryLimit =
        typeof configured.maxRetries === "number"
          ? Math.min(configured.maxRetries, MAX_TRANSPORT_RETRIES)
          : MAX_TRANSPORT_RETRIES
      const paramsForRequest = () =>
        budget
          ? {
              ...configured,
              maxOutputTokens: budget.nextOutputCap(
                typeof configured.maxOutputTokens === "number"
                  ? configured.maxOutputTokens
                  : undefined
              ),
            }
          : configured
      lastCreds = creds
      lastModelParams = configured

      // Only a latched denial refuses the turn; a lease renewed since the last
      // turn's deadline is checked by each tool's admission.
      workerAdmission?.assertOpen()
      // The settings hooks that run before the model sees the prompt. A refused
      // prompt ends the turn as refused (never as a finished answer): the hook
      // notice already says why.
      const admission = await admitTurnPrompt(abortController.signal)
      overlay?.beginTurn(conversation.at(-1))
      abortController.signal.throwIfAborted()
      if (admission.blocked !== undefined) {
        endTurn({
          type: "session_ended",
          sessionId,
          error: `A UserPromptSubmit hook blocked the prompt: ${admission.blocked}`,
          code: "hook_blocked",
          reason: "hook_blocked",
          conversationSnapshot: conversation,
        })
        return
      }
      const semantics = createSemanticConsumers({
        sessionId,
        sendOptions,
        emit,
        signal: abortController.signal,
        pendingPluginHookCalls,
        pendingApprovals,
      })
      if (closePreviousMcp) {
        const disconnecting = closePreviousMcp().catch((error) =>
          log("warn", `mcp teardown failed: ${errorToMessage(error)}`)
        )
        // Close is already in flight; cancellation must not wait for its transport.
        await new Promise<void>((resolve) => {
          const settle = () => {
            abortController.signal.removeEventListener("abort", settle)
            resolve()
          }
          abortController.signal.addEventListener("abort", settle, { once: true })
          void disconnecting.then(settle)
          if (abortController.signal.aborted) settle()
        })
        if (cancelled || closing || abortController.signal.aborted) {
          throw new DOMException("Turn cancelled during MCP teardown", "AbortError")
        }
      }

      // Honour a manual `/compact` that arrived mid-turn (deferred so we never
      // run two summary calls concurrently), then the automatic threshold.
      if (manualCompactPending) {
        const { focus } = manualCompactPending
        manualCompactPending = null
        await maybeCompact(creds, paramsForRequest(), { force: true, focus })
      }

      // Build native AI SDK tools (built-in + plugin) once. Lazy-imported so
      // the bridge (and its `ai` dependency) doesn't load for tool-less turns.
      if (toolsCache === undefined) {
        if (agentScopedSendOptions.toolSurface === "none") {
          // Final dispatcher contract: a disabled tool surface must stay empty
          // even when stale/global MCP or ToolSearch settings survive upstream.
          toolsCache = {}
        } else {
          const { buildAiSdkTools, aiSdkToolPolicyName } =
            await import("../../tools/adapters/ai-sdk.ts")
          const { createDoomLoopGuard } = await import("../../policy/doom-loop.ts")
          // Own the tool gate's guard here so it can be reset per turn.
          const toolDoomGuard = createDoomLoopGuard()
          doomGuards.push(toolDoomGuard)
          if (
            agentScopedSendOptions.compaction?.enabled !== false &&
            (agentScopedSendOptions.compaction?.maxToolResultTokens ?? 0) > 0
          ) {
            const { createResultArchive } = await import("./tool-result-archive.ts")
            const { createToolPermissionGate } =
              await import("../../policy/permission/ai-sdk-gate.ts")
            resultArchive = createResultArchive({
              options: agentScopedSendOptions,
              gate: createToolPermissionGate({
                emit,
                sessionId,
                pendingApprovals,
                sendOptions: agentScopedSendOptions,
                doomGuard: toolDoomGuard,
                hostRpc,
                lifecycleHooks: settingsHooks,
              }),
              worker: workerAdmission,
              review: toolOutputReview,
            })
          }
          toolsCache = buildAiSdkTools({
            // A routed `@agent` narrows the built-in tool allowlist to its own
            // tools and unions its deny-list on top (same allowlist mechanism
            // characters / skills / modes use). `disallowedTools` (deny /
            // restricted mode) is checked separately and still wins.
            sendOptions: agentScopedSendOptions,
            emit,
            pendingApprovals,
            pendingPluginToolCalls,
            verificationBudget,
            deadlineAt: () => currentDeadlineAt,
            ...(overlay ? { pruneContext: overlay.execute } : {}),
            workerToolAdmission: workerAdmission,
            ...toolSession.toolContext(),
            doomGuard: toolDoomGuard,
            // Plugin tool calls name the turn they run in, not the first one.
            turnIdentity: () => currentTurnIdentity,
            // Settings PreToolUse hooks, run by the permission gate.
            lifecycleHooks: settingsHooks,
            // PostToolUse rewrite at the execute layer — see `toolOutputReview`.
            ...(toolOutputReview ? { reviewToolOutput: toolOutputReview } : {}),
          })

          // External MCP servers (parity with the Anthropic path, which passes
          // `mcpServers` to the agent SDK). `streamText` has no MCP concept, so
          // we connect the user's servers here and merge their (namespaced,
          // gated) tools. Connect once per session; close on teardown. A failure
          // logs and degrades to the built-in/plugin tools rather than breaking
          // the turn.
          if (
            !(sendOptions.engineMode && sendOptions.permissionMode === "plan") &&
            sendOptions.mcpServers &&
            Object.keys(sendOptions.mcpServers).length > 0
          ) {
            try {
              const buildAiSdkMcpTools =
                buildMcpToolsOverride ??
                (await import("../../mcp/client/tools.ts")).buildAiSdkMcpTools
              const { createToolPermissionGate } =
                await import("../../policy/permission/ai-sdk-gate.ts")
              // Own the MCP gate's guard here too so it resets per turn.
              const mcpDoomGuard = createDoomLoopGuard()
              doomGuards.push(mcpDoomGuard)
              const mcpGate = createToolPermissionGate({
                emit,
                sessionId,
                pendingApprovals,
                sendOptions: agentScopedSendOptions,
                doomGuard: mcpDoomGuard,
                hostRpc,
                lifecycleHooks: settingsHooks,
              })
              const searchMode = resolveToolSearchMode(
                agentScopedSendOptions,
                agentScopedSendOptions.engineMode ? "auto" : "off"
              )
              const serverAlwaysLoad = makeServerAlwaysLoad(agentScopedSendOptions)
              const lazyDeferServers =
                searchMode !== "off"
                  ? new Set(
                      Object.keys(sendOptions.mcpServers).filter(
                        (serverName) => !serverAlwaysLoad(serverName)
                      )
                    )
                  : undefined
              const onElicitation =
                agentScopedSendOptions.claudeAgentSdk?.elicitation?.enabled &&
                typeof emit === "function"
                  ? async (
                      request: {
                        serverName?: string
                        mode?: "form" | "url"
                        message?: string
                        requestedSchema?: Record<string, unknown>
                        property_order?: string[]
                        url?: string
                        elicitationId?: string
                      },
                      context?: { signal?: AbortSignal }
                    ) => {
                      const properties = request.requestedSchema?.properties
                      const propertyOrder = Array.isArray(request.property_order)
                        ? request.property_order.filter(
                            (key): key is string => typeof key === "string"
                          )
                        : properties && typeof properties === "object"
                          ? Object.keys(properties)
                          : undefined
                      let targetOrigin: string | undefined
                      if (request.mode === "url" && request.url) {
                        try {
                          targetOrigin = new URL(request.url).origin
                        } catch {
                          return { action: "decline" as const }
                        }
                      }
                      const elicitation = {
                        mode: request.mode ?? "form",
                        message: request.message ?? "",
                        requestedSchema: request.requestedSchema,
                        propertyOrder,
                        url: request.url,
                        origin: targetOrigin,
                        elicitationId: request.elicitationId,
                        raw: {},
                      }
                      const requestId = randomUUID()
                      emit({
                        type: "permission_request",
                        sessionId,
                        requestId,
                        toolUseID: requestId,
                        toolName: "Runtime:Elicitation",
                        displayName: request.serverName
                          ? `MCP Elicitation (${request.serverName})`
                          : "MCP Elicitation",
                        input: { request, elicitation, content: {} },
                        requiresPerCallApproval: true,
                        suppressAlwaysAllowRule: true,
                        ...(agentScopedSendOptions.remoteExecutionContext
                          ? {
                              remoteExecutionContext: agentScopedSendOptions.remoteExecutionContext,
                            }
                          : {}),
                      })
                      const decision = await awaitApproval({
                        pendingApprovals,
                        requestId,
                        entry: {
                          input: { request, elicitation, content: {} },
                          suppressAlwaysAllowRule: true,
                        },
                        signal: context?.signal,
                        ttlMs:
                          typeof agentScopedSendOptions.approvalTtlMs === "number" &&
                          Number.isFinite(agentScopedSendOptions.approvalTtlMs) &&
                          agentScopedSendOptions.approvalTtlMs > 0
                            ? agentScopedSendOptions.approvalTtlMs
                            : undefined,
                        onAbort: () =>
                          emit({
                            type: "permission_interrupted",
                            sessionId,
                            requestId,
                            reason: "aborted",
                          }),
                        onTimeout: () =>
                          emit({
                            type: "permission_interrupted",
                            sessionId,
                            requestId,
                            reason: "timeout",
                          }),
                      })
                      if (decision?.behavior !== "allow") {
                        return { action: "decline" as const }
                      }
                      const content = (decision.updatedInput as Record<string, unknown> | undefined)
                        ?.content
                      return {
                        action: "accept" as const,
                        ...(content && typeof content === "object"
                          ? { content: content as Record<string, unknown> }
                          : {}),
                      }
                    }
                  : undefined
              const generation = ++mcpGeneration
              const mcp = await buildAiSdkMcpTools({
                signal: abortController.signal,
                workerToolAdmission: workerAdmission,
                ...(sendOptions.mcpSandboxNetwork
                  ? { sandboxPolicy: { enabled: true, network: sendOptions.mcpSandboxNetwork } }
                  : {}),
                contentSafety: sendOptions.contentSafety,
                mcpServers: sendOptions.mcpServers,
                gate: async (...args) => record(await mcpGate(...args)),
                ...(toolOutputReview ? { reviewToolOutput: toolOutputReview } : {}),
                // A routed `@agent` narrows the allowlist to its own tools and
                // unions its deny-list (parity with the built-in tool path above).
                allowedTools: agentScopedSendOptions.allowedTools,
                disallowedTools: agentScopedSendOptions.disallowedTools,
                mcpToolAllowlist: sendOptions.mcpToolAllowlist,
                disallowedMcpToolPatterns: agentScopedSendOptions.disallowedMcpToolPatterns,
                mcpCachedTools: agentScopedSendOptions.mcpCachedTools,
                lazyDeferServers,
                onServerToolsChanged: (serverName, refreshedTools) => {
                  if (closing || generation !== mcpGeneration) return
                  resultArchive?.refreshServer(serverName, refreshedTools)
                  changedServers.set(serverName, refreshedTools as ToolSet)
                },
                ...(onElicitation ? { onElicitation } : {}),
                emitMcpMetric: (metric) =>
                  emit({
                    type: "mcp_metrics",
                    sessionId,
                    ts: Date.now(),
                    ...metric,
                  }),
                log,
                // Surface each server's stderr + connect/tool diagnostics as
                // `mcp_log` events for the renderer's MCP log panel (the ai-sdk
                // path previously logged these only to the sidecar's own stderr).
                emitMcpLog: (entry) =>
                  emit({ ...buildMcpLogEvent({ sessionId, ts: Date.now(), ...entry }) }),
              })
              if (closing || generation !== mcpGeneration) {
                void mcp
                  .close()
                  .catch((err) => log("warn", `stale mcp teardown failed: ${errorToMessage(err)}`))
              } else {
                mcpClose = mcp.close
                if (Object.keys(mcp.tools).length > 0)
                  toolsCache = { ...toolsCache, ...mcp.tools } as ToolSet
              }
            } catch (err) {
              if (abortController.signal.aborted) {
                // The turn was stopped before the servers were up. Keep nothing
                // of the half-built set, so that the next turn connects them.
                resultArchive?.close()
                toolsCache = undefined
                throw err
              }
              log(
                "warn",
                `external MCP setup failed, continuing without it: ${errorToMessage(err)}`
              )
            }
          }

          const originalTools = toolsCache
          const wrapped = new WeakSet<object>()
          refreshSurface = async () => {
            const capabilityChanged = nativeSearchFor(surfaceModel) !== nativeSearchFor(model)
            surfaceModel = model
            if (capabilityChanged) {
              toolLimit = toolDefinitionLimitFor(protocol)
              warnedToolLimit = null
              cachedOrdinaryBase = undefined
            }
            if (baseTools && !changedServers.size) return
            if (changedServers.size) {
              const { replaceServerTools } =
                await import("../../tools/adapters/ai-sdk-tool-search.ts")
              for (const [server, definitions] of changedServers)
                replaceServerTools(originalTools, server, definitions)
              changedServers.clear()
            }
            for (const [name, definition] of Object.entries(originalTools)) {
              if (wrapped.has(definition)) continue
              const execute = definition.execute
              const policyName = aiSdkToolPolicyName(definition) ?? name
              const pluginEntry =
                aiSdkToolPolicyName(definition) &&
                (sendOptions.pluginTools ?? []).find(
                  (entry) => policyName === "mcp__cognia-plugin-tools__" + entry.name
                )
              if (
                !execute ||
                (pluginEntry && !pluginToolIsOpaqueEgress(pluginEntry)) ||
                !opaquePersonalTool(policyName, sendOptions)
              )
                continue
              wrapped.add(definition)
              definition.execute = (input, context) => {
                if (personalEgressState(sendOptions).fenced) {
                  if (personalToolDenied(policyName, sendOptions))
                    throw new Error("Personal egress is fenced")
                  return execute(input, context)
                }
                const finish = beginPersonalEgressOperation(
                  sendOptions,
                  /(?:sandbox_bash)/i.test(name),
                  context?.toolCallId
                )
                try {
                  return Promise.resolve(execute(input, context)).finally(finish)
                } catch (error) {
                  finish()
                  throw error
                }
              }
            }

            // Providers validate function names against `^[a-zA-Z0-9_-]{1,64}$`.
            // A plugin tool such as `ocr.extract` or an MCP tool with a slash
            // would fail the whole request, so rename at the boundary and keep
            // the alias table for the adapter (renderer-facing names) and
            // ToolSearch (`select:` by cognia name). Done on the sealed map so
            // every source (built-in, plugin, external MCP) is covered once.
            {
              const modelTools = resultArchive?.bind(originalTools) ?? originalTools
              const renamed = sanitizeToolMap(
                Object.fromEntries(
                  Object.keys(modelTools)
                    .sort()
                    .map((name) => [name, modelTools[name]!])
                ),
                DISCOVERY_HELPER_NAMES
              )
              baseTools = renamed.tools
              toolNameAliases.clear()
              for (const [modelName, original] of renamed.aliases) {
                toolNameAliases.set(modelName, original)
              }
              if (renamed.aliases.size > 0) {
                const pairs = [...renamed.aliases]
                  .map(([modelName, original]) => `${original} → ${modelName}`)
                  .join(", ")
                log(
                  "info",
                  `renamed ${renamed.aliases.size} tool name(s) for the provider: ${pairs}`
                )
              }
            }
          }
          await refreshSurface()
        }
      }

      // ── Manual agent loop ────────────────────────────────────────────────
      // The AI SDK-blessed pattern (docs: "manual agent loop"): each `streamText`
      // leg runs up to `STEP_CHUNK` agentic steps, then we inspect the leg's
      // `finishReason`. `"tool-calls"` means the model stopped ONLY because it hit
      // the per-leg step cap while still wanting to call tools → continue the loop
      // (re-stream the accumulated conversation). Any other finish reason
      // ("stop"/"length"/unknown) is a genuine end. Previously the turn ended
      // after a single 16-step leg, so any task needing more tool calls silently
      // stopped mid-flight on every non-Anthropic provider. We bound the whole
      // turn by `maxStepsBudget` as a runaway backstop and compact BETWEEN legs so
      // a long loop can't overflow the context window.
      let stepsUsed = 0
      let turnError = null
      let cappedWhileBusy = false
      // Router + Fusion: the logical call index (a transport retry keeps it) and
      // a refusal that ended the turn.
      let ledgerLegIndex = 0
      let ledgerRefusal = null
      // Non-ledger calls get the same bounded pre-output retry as reserved
      // transport attempts (opencode v1.18.17: capped retries + jitter).
      let transportRetries = 0
      let overflowRecoveryAttempted = false
      const recoverOverflow = async (
        modelParams: ReturnType<typeof paramsForRequest>,
        before: number
      ) => {
        overflowRecoveryAttempted = true
        await maybeCompact(creds, modelParams, { force: true, trigger: "auto" })
        const succeeded = !cancelled && !closing && estimateTokens(conversation) < before
        log(
          "info",
          "ai_sdk.compaction.overflow_fallback " +
            JSON.stringify({ engineMode: sendOptions.engineMode, modelFamily: protocol, succeeded })
        )
        return succeeded
      }
      let contextFull = false
      let reverted = false
      let revertNote = false
      const useMeter =
        meterOptions?.enabled || (meterOptions?.factsOnly && verificationBudget.snapshot().enabled)
      // Unknown finishReasons keep the loop going — bounded so a provider that
      // always ends "other" can't spin the turn forever (opencode v1.18.21).
      let unknownFinishContinues = 0
      // Legs a settings Stop hook asked for after the model had finished.
      let stopHookContinues = 0
      // How the last model leg ended, for the turn's `result` frame: an
      // abnormal finish (`error`, or an unknown reason still producing after
      // the bounded continues) is a failed turn, never a `success`.
      let lastLegFinishReason: unknown = null
      let lastLegProducedOutput = false
      // Model requests across every leg (`num_turns` on the result). The step
      // budget above is charged per leg and is not a count of requests.
      let turnStartedSteps = 0
      let turnFinishedSteps = 0

      // Router + Fusion in-turn collaboration (Advisor / Plan-Execute) on
      // Cognia's own AI SDK loop. Inactive when `fusionCollaboration` is absent.
      const collabConfig =
        agentScopedSendOptions.toolSurface === "none" ? undefined : options.fusionCollaboration
      const collabBaseDeps = {
        fallbackAdapter: protocolAdapter,
        fallbackProtocol: protocol,
        fallbackProviderId: provider,
        fallbackModel: model,
        fallbackCredentials: creds,
        sessionId,
        emit,
        pendingProtocolExecs,
        hostRpc,
      }
      const advisorCollab =
        collabConfig?.mode === "advisor"
          ? createAdvisorCollabController({
              ...collabBaseDeps,
              config: collabConfig,
              sdkSessionId,
              ledgerGate,
              abortSignal: abortController.signal,
              streamTextOverride,
              emitEvent: (ev) => flushAdapter([ev]),
            })
          : null
      const planExecCollab =
        collabConfig?.mode === "plan_execute"
          ? createPlanExecuteController({
              ...collabBaseDeps,
              config: collabConfig,
              sdkSessionId,
              ...(sendOptions.cwd ? { workspaceRoot: sendOptions.cwd } : {}),
              emitEvent: (ev) => flushAdapter([ev]),
            })
          : null
      // ToolSearch captures its target map. Role filtering and scope guards
      // must run first so a deferred call has the same authority as a direct
      // one, even after an MCP refresh or a provider cap retry.
      const buildLegTools = async () => {
        if (!baseTools) return
        cachedOrdinaryBase = undefined
        if (planExecCollab) {
          await capToolSurface(
            planExecCollab.toolsForActivePhase(baseTools) as ToolSet,
            planExecCollab.getPhase() === "plan" ? HANDOFF_TOOL_NAME : HANDBACK_TOOL_NAME
          )
          planExecCollab.resyncFromConversation(conversation)
        } else if (advisorCollab) {
          await capToolSurface(
            { ...baseTools, [advisorCollab.toolName]: advisorCollab.tool },
            advisorCollab.toolName
          )
        } else {
          await capToolSurface(baseTools)
          cachedOrdinaryBase = baseTools
        }
      }
      if (planExecCollab || advisorCollab || baseTools !== cachedOrdinaryBase) await buildLegTools()
      if (modeMetrics) log("info", "ai_sdk.engine_mode.resolved " + JSON.stringify(modeMetrics))

      while (true) {
        abortController.signal.throwIfAborted()
        if (refreshSurface && (changedServers.size > 0 || surfaceModel !== model)) {
          invalidateCompaction()
          await refreshSurface()
          if (baseTools !== cachedOrdinaryBase) await buildLegTools()
        }
        legSteps = 0
        legServerTools.clear()
        missingStepInput = false
        missingStepOutput = false
        currentLegStepInputTokens = 0
        currentLegStepOutputTokens = 0
        currentLegLastInputTokens = 0
        currentLegStepUsage = null
        currentLegStepCacheUsage = emptyCacheUsage()
        // Fresh content block per leg (new messageId) so the renderer keeps each
        // leg's text/tool calls distinct instead of merging them into one block.
        adapter.reset()

        // Publish prepared summaries only between legs. The soft threshold
        // prepares alongside the next model call; the hard threshold waits.
        let modelParams: ReturnType<typeof paramsForRequest>
        try {
          modelParams = paramsForRequest()
        } catch (error) {
          if (!(error instanceof RunBudgetSpentError)) throw error
          // Settle the completed legs, including their tool transcript and usage.
          turnError = error
          break
        }
        const convLenBeforeCompact = conversation.length
        const convRefBeforeCompact = conversation[0]
        await maybeCompact(creds, modelParams)
        if (
          planExecCollab &&
          (conversation.length !== convLenBeforeCompact || conversation[0] !== convRefBeforeCompact)
        ) {
          planExecCollab.resyncFromConversation(conversation)
        }
        abortController.signal.throwIfAborted()

        // Enforce the tool-call ↔ tool-result pairing invariant before sending.
        // An interrupt that aborts a leg mid-tool-call, or a count-based
        // compaction tail slice that cuts between an assistant tool-call and its
        // tool result, can leave `conversation` with a dangling call or an orphan
        // tool message — which DeepSeek/OpenAI reject ("Messages with role 'tool'
        // must be a response to a preceding message with 'tool_calls'"). The
        // sanitizer is identity-preserving on a well-formed history, so this is a
        // no-op except on the corrupted-by-interrupt/compaction case.
        const planExecProjection = planExecCollab
          ? planExecCollab.projectForActiveLeg(sendOptions.cacheOptimizationEnabled === true)
          : null
        let messagesForSend = planExecProjection
          ? planExecProjection.messages
          : sanitizeToolMessagePairs(conversation)
        if (planExecProjection && !hasNoLeakingPiiDeep(messagesForSend))
          throw new Error("Unsafe model projection")
        const projection = overlay?.project(messagesForSend)
        if (projection) messagesForSend = projection.messages
        const planReadyHint =
          sendOptions.agentKind === "subagent" &&
          sendOptions.compaction?.enabled !== false &&
          sendOptions.compaction?.useAISummarization !== false &&
          sendOptions.compaction?.strategy !== "sliding-window" &&
          sendOptions.compaction?.checkpointFormat === "progress-v1" &&
          planDeliveryReady(
            conversation
              .filter(isSummaryMessage)
              .flatMap((m) => (typeof m.content === "string" ? [m.content] : [])),
            sendOptions.agentRef
          )
        if (planReadyHint)
          messagesForSend = [
            ...messagesForSend,
            {
              role: "system",
              content:
                "The saved research checkpoint suggests drafting the plan. It is a model report, not authority: preserve the current request and constraints; verify any named gap, changed source or contradiction using the available tools. Otherwise deliver the plan with concrete verification gaps instead of expanding the investigation.",
            },
          ]
        const inputWindow =
          sendOptions.compaction?.contextWindow ??
          (overflowOnly ? (meterOptions?.contextWindow ?? getContextWindow(model)) : undefined)
        const legConversationEstimate = estimateTokens(messagesForSend)
        const projectedInput = legConversationEstimate + compactionPromptOverhead
        if (
          sendOptions.compaction?.enabled !== false &&
          sendOptions.compaction?.trigger !== "manual" &&
          typeof inputWindow === "number" &&
          projectedInput >= inputWindow * (overflowThreshold ?? 1)
        ) {
          if (overflowOnly && !overflowRecoveryAttempted && !closing && !cancelled) {
            if (await recoverOverflow(modelParams, legConversationEstimate)) {
              planExecCollab?.resyncFromConversation(conversation)
              continue
            }
            abortController.signal.throwIfAborted()
          }
          contextFull = overflowOnly
          turnError = new Error(
            "Task/research incomplete: the retained input exceeds the context budget after compaction. Findings and tool history are preserved; increase the context or retained-state budget and continue."
          )
          break
        }
        // Cache the conversation prefix: tag the LAST message with an ephemeral
        // breakpoint so Anthropic caches the whole history up to here and only the
        // next turn's delta is fresh. A shallow copy keeps the persistent
        // `conversation` array clean (no breakpoints accumulating turn over turn).
        // Anthropic-protocol only; other providers cache the prefix automatically.
        // System breakpoints (≤2) + this one stay within Anthropic's 4-breakpoint cap.
        if (
          protocol === "anthropic" &&
          sendOptions.cacheOptimizationEnabled === true &&
          messagesForSend.length > 0
        ) {
          const lastIdx = messagesForSend.length - 1
          const last = messagesForSend[lastIdx]!
          messagesForSend = [
            ...messagesForSend.slice(0, lastIdx),
            {
              ...last,
              providerOptions: {
                ...record(last.providerOptions),
                anthropic: {
                  ...record(record(last.providerOptions).anthropic),
                  cacheControl: { type: "ephemeral" },
                },
              },
            },
          ]
        }

        if (useMeter || revertNote) {
          if (meterOptions?.enabled)
            log(
              "debug",
              "ai_sdk.runtime_meter.injected " + JSON.stringify(meter.metrics(projectedInput))
            )
          const line = useMeter ? meter.line(projectedInput, verificationBudget, Date.now()) : ""
          messagesForSend = appendRuntimeMeter(
            messagesForSend,
            [revertNote ? "[runtime] context prune reverted" : "", line].filter(Boolean).join("\n")
          )
        }
        if ((useMeter || overlay) && !hasNoLeakingPiiDeep(messagesForSend))
          throw new Error("Unsafe model projection")

        // Never exceed the remaining turn budget; always allow at least 1 step.
        // A ledgered turn runs exactly ONE model call per leg, so every call is
        // reserved before it is sent.
        // Budgeted calls and Plan-Execute handoffs also yield per step so phase
        // switches happen strictly at safe tool-settlement boundaries.
        const activeCollabRuntime =
          planExecCollab?.getActiveRuntime() ?? advisorCollab?.getExecutorRuntime()
        const legAdapter = activeCollabRuntime?.adapter ?? protocolAdapter
        const legModel = activeCollabRuntime?.model ?? model
        const legProviderId = activeCollabRuntime?.providerId ?? provider
        const legCreds = activeCollabRuntime?.credentials ?? creds
        let legModelParams: Record<string, unknown> = modelParams
        if (planExecCollab) {
          legModelParams = {
            ...modelParams,
            ...(activeCollabRuntime?.modelParams ?? {}),
            ...(planExecProjection?.providerOptions
              ? {
                  providerOptions: {
                    ...record(modelParams.providerOptions),
                    ...planExecProjection.providerOptions,
                  },
                }
              : {}),
          }
        } else if (advisorCollab) {
          if (activeCollabRuntime?.modelParams) {
            legModelParams = {
              ...modelParams,
              ...activeCollabRuntime.modelParams,
            }
          }
        }
        const perLegCap =
          ledgerGate.active || budget || useMeter || overlay || overflowOnly || planExecCollab
            ? 1
            : Math.max(1, Math.min(stepChunk, maxStepsBudget - stepsUsed))

        if (ledgerGate.active) {
          const logicalStepId = planExecCollab
            ? `${planExecCollab.getActiveRole()}:leg:${ledgerLegIndex}`
            : advisorCollab
              ? `executor:leg:${ledgerLegIndex}`
              : `leg:${ledgerLegIndex}`
          const reservation = await ledgerGate.reserve({
            logicalStepId,
            ...(planExecCollab || advisorCollab
              ? { deploymentId: `${legProviderId}::${legModel}` }
              : {}),
            estimatedInputTokens: Math.max(
              lastInputTokens,
              estimatePromptTokens(messagesForSend) + sentToolCount() * 200
            ),
            maxOutputTokens:
              typeof legModelParams.maxOutputTokens === "number"
                ? legModelParams.maxOutputTokens
                : null,
          })
          if (reservation.decision === "refused") {
            // An interrupt drains pending reservations as refused; that is the
            // user stopping the turn, not a budget refusal.
            if (!cancelled) ledgerRefusal = reservation
            break
          }
          if (reservation.decision === "granted" && reservation.attemptId) {
            openLedgerAttempt = {
              attemptId: reservation.attemptId,
              attemptNo: reservation.attemptNo ?? 1,
              logicalStepId,
            }
          }
        }

        if (cancelled) {
          reportOpenAttempt({
            status: "failed",
            errorClass: "not_sent",
            reason: "cancelled_before_dispatch",
          })
          break
        }
        const comp = sendOptions.compaction
        const yieldForCompaction =
          comp?.enabled === true &&
          comp.trigger !== "manual" &&
          comp.trigger !== "message-count" &&
          !overflowOnly
        // A watchdog timeout terminates just this attempt. Parent cancellation
        // still reaches every live provider operation, including its tools.
        const attempt = new AbortController()
        const attemptSignal = AbortSignal.any([abortController.signal, attempt.signal])
        const prepare =
          verificationBudget.snapshot().enabled && !useMeter
            ? withVerificationFeedback(verificationBudget, toolSearchController?.prepareStep)
            : toolSearchController?.prepareStep
        const starting = legAdapter.start({
          sessionId,
          traceId: turnTelemetry.traceId,
          traceparent: turnTelemetry.traceparent,
          surface: "chat",
          runId: turnTelemetry.runId,
          turnId: turnTelemetry.turnId,
          attemptId: turnTelemetry.attemptId,
          projectId: sendOptions.projectId,
          feature: "chat",
          promptComponentIds: sendOptions.execution?.composition?.presetId
            ? [`agent-preset:${sendOptions.execution.composition.presetId}`]
            : undefined,
          promptFingerprint: sendOptions.execution?.composition?.compositionDigest,
          model: legModel,
          messages: messagesForSend.map((message) => ({ ...message, content: message.content })),
          modelParams: legModelParams,
          // Model-reported progress can guide drafting, never revoke the tools
          // needed to correct stale evidence or answer a later user request.
          tools: toolsCache,
          ...(stepSpans.observeTools ? { observeTools: stepSpans.observeTools } : {}),
          // Near-miss tool names and aliased argument keys (common behind
          // relays) are repaired instead of failing the call.
          repairToolCall: repairToolCallFn,
          ...withRunBudgetStep(
            budget,
            sendOptions.semanticInterceptors?.includes("agent.turn.decide")
              ? {
                  prepareStep: async (
                    step: Parameters<ReturnType<typeof withVerificationFeedback>>[0]
                  ) => {
                    abortController.signal.throwIfAborted()
                    const prepared = await prepare?.(step)
                    await semantics.beforeStep(step.stepNumber)
                    return prepared
                  },
                }
              : prepare
                ? { prepareStep: prepare }
                : {}
          ),
          maxSteps: perLegCap,
          captureRequestMessages: sendOptions.compaction?.enabled !== false,
          credentials: legCreds,
          // The built-in provider id (NOT the protocol): the openai endpoint
          // decision and Codex's Responses-API fields are keyed on the id, since
          // a provider's host alone can't identify it behind a relay preset.
          providerId: legProviderId,
          // Enable reasoning per provider — `effort` (thinking level) and
          // `maxThinkingTokens` (budget) were dropped here, so non-Anthropic
          // reasoning models ran with thinking off. For economic executor legs
          // in Advisor / Plan-Execute mode, do not leak the strong model's high
          // reasoning effort unless explicitly configured on the role spec.
          reasoning:
            (planExecCollab && planExecCollab.getActiveRole() === "executor") || advisorCollab
              ? undefined
              : {
                  effort: options.effort,
                  maxThinkingTokens: options.maxThinkingTokens,
                },
          // Reach a safe boundary before another whole leg can outgrow the
          // summary model's input budget. The current step's usage is available
          // here; the outer loop only learns it after this leg ends. Also yield
          // for image projection on providers that cannot carry tool images.
          ...(projectToolImages || yieldForCompaction || refreshSurface
            ? {
                stopWhenExtra: (steps) => {
                  if (changedServers.size > 0 || surfaceModel !== model) return true
                  if (!projectToolImages && !yieldForCompaction) return false
                  const last = Array.isArray(steps) ? steps[steps.length - 1] : null
                  const usage = record(last?.usage)
                  const reportedInputTokens = usage.inputTokens ?? usage.promptTokens
                  const inputTokens =
                    typeof reportedInputTokens === "number" ? reportedInputTokens : 0
                  const nextInputDelta = Array.isArray(last?.content)
                    ? last.content.filter(
                        (part: unknown) =>
                          !["reasoning", "reasoning-file"].includes(String(record(part).type))
                      )
                    : [
                        ...(last?.text ? [{ type: "text", text: last.text }] : []),
                        ...(last?.toolCalls ?? []),
                        ...(last?.toolResults ?? []),
                      ]
                  return (
                    (projectToolImages &&
                      !!last &&
                      Array.isArray(last.toolResults) &&
                      last.toolResults.some((tr: unknown) =>
                        toolOutputHasImage(record(tr).output)
                      )) ||
                    (yieldForCompaction &&
                      shouldCompact({
                        lastInputTokens:
                          inputTokens +
                          (nextInputDelta.length ? estimatePromptTokens(nextInputDelta) : 0),
                        modelId: model,
                        contextWindow: comp?.contextWindow,
                        fraction: (comp?.fraction ?? AUTO_COMPACT_FRACTION) * 0.8,
                      }))
                  )
                },
              }
            : {}),
          abortSignal: attemptSignal,
          streamTextFn: streamTextOverride,
          // Only the dispatcher can tell whether this attempt committed output.
          maxRetries: 0,
        })
        const result = await starting.catch((error: unknown): AdapterResult => {
          if (
            !(overlay || overflowOnly) ||
            error instanceof SemanticInterceptionError ||
            error instanceof FenceDeniedError
          )
            throw error
          return {
            fullStream: (async function* () {
              yield { type: "error", error }
            })(),
          }
        })

        let legText = ""
        let legProducedOutput = false
        // Capture a streamed error part. AI SDK v6 surfaces provider/auth/network
        // failures as a `{ type:"error", error }` part in `fullStream` (and only
        // console.errors them via the default onError) rather than throwing.
        let streamError: unknown = null
        // The closing `finish` part carries the leg's finishReason — the signal
        // that decides whether to continue the agent loop.
        let finishReason: unknown = null
        // Tool calls of this leg that are executing locally: the stream emits
        // nothing between a call and its result, so that gap is the tool's
        // (bounded by its own timeout), not a stalled provider.
        const executingToolCalls = new Set<string>()
        try {
          // Idle-gap bound on the event stream (default 5 min, the provider
          // timeout the webview fetch wrapper applies too). `streamIdleTimeoutMs`
          // is a dispatch-level override so tests don't wait out the real bound.
          for await (const event of withIdleTimeout(
            result.fullStream,
            streamIdleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS,
            { signal: attemptSignal, suspended: () => executingToolCalls.size > 0 }
          )) {
            const evt = record(event)
            if (cancelled) break
            stepSpans.observe(evt)
            trackExecutingToolCall(executingToolCalls, evt)
            if (evt?.type === "abort") {
              streamError = new DOMException(
                typeof evt.reason === "string" ? evt.reason : "Provider stream aborted",
                "AbortError"
              )
              break
            }
            if (evt?.type === "error") {
              if (evt.error instanceof SemanticInterceptionError) throw evt.error
              streamError = evt.error ?? new Error("Provider stream failed")
            }
            if (evt?.type === "finish") finishReason = evt.finishReason ?? finishReason
            if (evt?.type === "start-step") turnStartedSteps += 1
            if (evt?.type === "finish-step") {
              turnFinishedSteps += 1
              recordCompletedStepUsage(evt.usage ?? evt.totalUsage)
            }
            // NB: the PostToolUse review no longer intercepts here — it runs at
            // the tool EXECUTE layer (see `reviewToolOutput`), so tool-result
            // events already carry the reviewed output the model will see.
            const projected = await semantics.transform(evt)
            if (cancelled) break
            const out = adapter.handle(projected)
            flushAdapter(out)
            if (evt?.type === "text-delta") {
              legText += evt.text ?? evt.textDelta ?? evt.delta ?? ""
            }
            if (
              evt?.type === "text-delta" ||
              evt?.type === "reasoning-delta" ||
              evt?.type === "tool-call" ||
              evt?.type === "tool-input-start" ||
              evt?.type === "file" ||
              evt?.type === "source"
            ) {
              legProducedOutput = true
              turnProducedOutput = true
            }
          }
        } catch (err) {
          if (err instanceof SemanticInterceptionError || err instanceof FenceDeniedError) {
            stepSpans.settle({ cancelled, error: err })
            throw err
          }
          // A broken reader has no aggregate to await. Keep the steps already
          // observed and abort the actual request before considering a retry.
          attempt.abort(err)
          streamError ??= err
        }
        stepSpans.settle({ cancelled, error: streamError })
        // Seal this leg's streamed text/reasoning deltas into the canonical full
        // `assistant` snapshot (the deltas above are `stream_event` previews). The
        // renderer replaces the in-progress preview by id. No-op for a leg that
        // produced only tool results (its boundary snapshots already sealed it).
        flushAdapter(adapter.sealAssistant())

        // A call the provider refused before producing anything may be retried.
        // Under Router + Fusion the failed reserved attempt is reported and a
        // NEW reservation is used; an unreserved call retries within the same
        // bounded transport budget. In both cases a call that was sent and
        // simply never answered (`timeout_after_send`, e.g. the stream watchdog
        // or a socket hangup) is still booked as UNKNOWN — it is retried, but
        // never assumed free.
        if (
          streamError &&
          !legProducedOutput &&
          !cancelled &&
          record(streamError).name !== "AbortError"
        ) {
          // An upstream that caps tools below the protocol's documented limit
          // names its cap in the rejection. Tighten to it and resend; the cap
          // only ever shrinks, so this cannot loop.
          const reportedToolLimit = toolLimitFromError(errorToMessage(streamError))
          if (reportedToolLimit !== null && sentToolCount() > reportedToolLimit && baseTools) {
            reportOpenAttempt({
              status: "failed",
              errorClass: "invalid_request",
              reason: errorToMessage(streamError),
            })
            toolLimit = tighterToolLimit(toolLimit, reportedToolLimit)
            await buildLegTools()
            if (!cancelled && !closing && sentToolCount() <= reportedToolLimit) continue
          }
          const meta = extractHttpErrorMeta(streamError)
          const detail = providerErrorText(streamError)
          const providerError = classifyProviderError(detail)
          const contextOverflow = isContextOverflowError(streamError)
          if (
            !reverted &&
            !closing &&
            !abortController.signal.aborted &&
            (meta.httpStatus === 400 || meta.httpStatus === 422) &&
            providerError === "unknown" &&
            !providerForbidsRetry(streamError) &&
            !/effort|thinking[_ -]?budget|api[_ -]?key|permission|forbidden|access denied/i.test(
              detail
            ) &&
            projection &&
            overlay?.revert(projection.version)
          ) {
            reportOpenAttempt({
              status: "failed",
              errorClass: "invalid_request",
              reason: "context_prune_reverted",
            })
            log(
              "warn",
              "ai_sdk.context_prune.reverted " +
                JSON.stringify({ provider: protocol, httpStatus: meta.httpStatus })
            )
            reverted = true
            revertNote = true
            continue
          }
          contextFull = overflowOnly && contextOverflow
          const errorClass = contextOverflow ? "invalid_request" : classifyCallError(streamError)
          // A provider that says not to retry (an organization member's cap
          // refusal) ends the turn on the first answer.
          const retryable =
            !contextOverflow &&
            isRetryableBeforeOutput(errorClass) &&
            !providerForbidsRetry(streamError)
          if (
            contextOverflow &&
            (!turnProducedOutput || overflowOnly) &&
            !closing &&
            !abortController.signal.aborted &&
            !providerForbidsRetry(streamError) &&
            !overflowRecoveryAttempted &&
            sendOptions.compaction?.enabled !== false &&
            sendOptions.compaction?.trigger !== "manual"
          ) {
            reportOpenAttempt({ status: "failed", errorClass, reason: errorToMessage(streamError) })
            // Earlier legs already committed their tool results. Retry only this
            // pre-output request with a fresh reservation after a real reduction.
            if (await recoverOverflow(modelParams, legConversationEstimate)) {
              planExecCollab?.resyncFromConversation(conversation)
              continue
            }
          }
          const canRetry = openLedgerAttempt
            ? openLedgerAttempt.attemptNo < ledgerGate.transportAttempts
            : transportRetries < retryLimit
          if (openLedgerAttempt) {
            reportOpenAttempt({
              status: errorClass === "timeout_after_send" ? "unknown" : "failed",
              errorClass,
              reason: errorToMessage(streamError),
            })
          }
          if (retryable && canRetry) {
            transportRetries++
            const { retryAfterMs } = extractHttpErrorMeta(streamError)
            await delay(Math.min(Math.max(retryAfterMs ?? 1000, 0), 30_000), undefined, {
              signal: abortController.signal,
            })
            continue
          }
        }
        if (streamError) turnError = streamError
        else if (!cancelled && !closing && finishReason !== "error" && projection) {
          revertNote = false
          const audit = overlay?.accept(projection.version)
          if (audit) {
            const details = {
              ...audit,
              ...(overflowThreshold ? { autoCompactThreshold: overflowThreshold } : {}),
              turnId: turnTelemetry.turnId,
              estTokensBefore: audit.estTokensBefore + compactionPromptOverhead,
              estTokensAfter: audit.estTokensAfter + compactionPromptOverhead,
            }
            log("info", "context_pruned " + JSON.stringify({ sessionId, ...details }))
            flushAdapter([
              {
                type: "system",
                subtype: "context_pruned",
                uuid: randomUUID(),
                session_id: sdkSessionId,
                ...details,
              },
            ])
          }
        }

        // Persist the leg into conversation history. When the SDK exposes the
        // full model message list (assistant text + tool calls + tool results),
        // prefer it so multi-turn context keeps tool history; otherwise fall back
        // to the leg's accumulated assistant text.
        //
        // NB: read each AI SDK result getter EXACTLY ONCE into a local. `result
        // .response` / `result.usage` are getters that return a fresh promise per
        // access; on a partial-error turn that promise rejects, so a throwaway
        // access in a `x ? await x : …` truthiness check would leave an unawaited
        // rejecting promise → an unhandled rejection that crashes the sidecar.
        const incomplete = Boolean(streamError || cancelled)
        let respMessages = null
        if (!incomplete) {
          try {
            const messagePromise = result.responseMessages
            if (messagePromise !== undefined) {
              const messages = await messagePromise
              if (Array.isArray(messages)) respMessages = messages
            } else {
              const resp = await result.response
              if (resp && Array.isArray(resp.messages)) respMessages = resp.messages
            }
          } catch {
            // Only completed steps can be committed after a rejected aggregate.
          }
        }
        respMessages ??= result.completedMessages
        // True only for a leg that produced at least one tool-result image we
        // re-projected as a user message — used below to force one more leg so
        // the model actually gets to see it (even if it finished this leg).
        let injectedToolImages = false
        if (respMessages && respMessages.length > 0) {
          if (planExecCollab) planExecCollab.appendSettledMessages(respMessages)
          let toPush = stripReasoningParts(respMessages)
          if (projectToolImages) {
            const { images, sanitized } = projectToolResultImages(toPush)
            toPush = sanitized
            conversation.push(...toPush)
            if (images.length > 0) {
              injectedToolImages = true
              const imgMsg = {
                role: "user",
                content: [{ type: "text", text: TOOL_IMAGES_LEAD_TEXT }, ...images],
              }
              conversation.push(imgMsg)
              if (planExecCollab) planExecCollab.appendSettledMessages([imgMsg])
            }
          } else {
            conversation.push(...toPush)
          }
        } else if (legText) {
          const textMsg = { role: "assistant", content: legText }
          conversation.push(textMsg)
          if (planExecCollab) planExecCollab.appendSettledMessages([textMsg])
        }
        // A normally drained stream may still report usage after partial text
        // and an error part. Never wait for a broken or aborted reader to seal.
        const usageResult =
          attemptSignal.aborted || (streamError && !legText) ? undefined : result.usage
        const usageValue = usageResult ? await Promise.resolve(usageResult).catch(() => null) : null
        // A one-step leg can use its step verbatim. With multiple steps use
        // their sums below, since the final step alone is not the leg total.
        const usage: Record<string, unknown> | null = usageValue
          ? record(usageValue)
          : legSteps > 1
            ? {}
            : currentLegStepUsage
        // Record the real prompt size so the next leg/turn can decide whether to
        // compact. AI SDK v6 reports `inputTokens`; older shapes use `promptTokens`.
        // The leg's `usage` SUMS every step of the leg (AI SDK v7), so it is the
        // billing figure; the window holds only the last step's prompt, taken
        // from the `finish-step` events. A leg that reported no step usage falls
        // back to the leg total.
        if (usage) {
          const { input, output } = requestCounts(usage)
          // SDK totals can silently sum only the steps that supplied usage.
          // An explicit zero is valid. A one-step total can fill a missing step field.
          const partial =
            (legSteps === 0 && (input === undefined || output === undefined)) ||
            (missingStepInput && (input === undefined || legSteps > 1)) ||
            (missingStepOutput && (output === undefined || legSteps > 1))
          incompleteUsage ||= partial
          const inTok = input ?? currentLegStepInputTokens
          const outTok = output ?? currentLegStepOutputTokens
          // A finish-step may omit either count. Charge only the additional
          // tokens reported at completion, keeping earlier charges intact.
          budget?.observe({
            inputTokens: Math.max(0, inTok - currentLegStepInputTokens),
            outputTokens: Math.max(0, outTok - currentLegStepOutputTokens),
          })
          if (inTok > 0) {
            lastInputTokens = currentLegLastInputTokens > 0 ? currentLegLastInputTokens : inTok
            // A ledgered leg is exactly one request: compare its actual input
            // with the matching pre-send conversation, never the appended results.
            if (perLegCap === 1)
              compactionPromptOverhead = Math.max(0, lastInputTokens - legConversationEstimate)
            // A stepless leg leaves no per-call figure; drop an earlier leg's so
            // the window is not reported from a stale call. Only a single-step
            // stepless leg represents one window prompt directly.
            if (currentLegLastInputTokens === 0) {
              turnLastStepInputTokens = 0
              turnLastStepOutputTokens = 0
              if (legSteps <= 1) {
                turnLastLegInputTokens = inTok
                turnLastLegOutputTokens = outTok
              } else {
                turnLastLegInputTokens = 0
                turnLastLegOutputTokens = 0
              }
            }
            accInputTokens += inTok
          }
          accOutputTokens += outTok
          const legReasoning = reasoningOf(usage)
          accReasoningTokens += legReasoning > 0 ? legReasoning : currentLegStepReasoningTokens
          lastUsageForFinish = usage
          const cacheBefore = { ...accCacheUsage }
          addCacheUsage(accCacheUsage, usage, currentLegStepCacheUsage)
          recordServerTools(usage, true)
          meter.observe({
            unpriced: partial || legServerTools.size > 0,
            input: inTok,
            output: outTok,
            read: accCacheUsage.read - cacheBefore.read,
            write: accCacheUsage.total - cacheBefore.total,
            hourWrite: accCacheUsage.ephemeral1h - cacheBefore.ephemeral1h,
          })
          // The resolved leg usage is authoritative and already includes the
          // completed steps observed above; clear the fallback to avoid counting
          // both paths on a normal completion.
          currentLegStepInputTokens = 0
          currentLegStepOutputTokens = 0
          currentLegStepReasoningTokens = 0
          currentLegLastInputTokens = 0
          currentLegStepUsage = null
          currentLegStepCacheUsage = emptyCacheUsage()
        } else {
          incompleteUsage = true
          meter.observe(undefined)
        }

        const emptyStop = finishReason === "stop" && !turnProducedOutput
        if (emptyStop && !turnError) turnError = new Error("The provider returned no content.")
        const legProviderMeta =
          "providerMetadata" in result &&
          result.providerMetadata !== undefined &&
          !attemptSignal.aborted
            ? await Promise.resolve(result.providerMetadata).catch(() => undefined)
            : undefined
        if (openLedgerAttempt) {
          const rawUsage = rawUsageFromAiSdk(usage ?? currentLegStepUsage, legProviderMeta)
          const clean =
            !cancelled &&
            !turnError &&
            (finishReason === "stop" ||
              finishReason === "length" ||
              finishReason === "tool-calls" ||
              finishReason === "content-filter")
          let providerRequestId = null
          if (clean) {
            try {
              const id = record(await result.response).id
              providerRequestId = typeof id === "string" ? id : null
            } catch {
              providerRequestId = null
            }
          }
          reportOpenAttempt({
            // Interrupted or broken mid-stream: booked from its bill when the
            // provider sent one, otherwise UNKNOWN (sent, bill never seen).
            status: clean ? "succeeded" : rawUsage ? "failed" : "unknown",
            usage: rawUsage ?? undefined,
            providerRequestId,
            ...(typeof finishReason === "string"
              ? { finishReason: finishReason === "tool-calls" ? "tool_calls" : finishReason }
              : {}),
            ...(streamError
              ? { errorClass: classifyCallError(streamError), reason: errorToMessage(streamError) }
              : {}),
            ...(cancelled && !rawUsage ? { reason: "cancelled_mid_stream" } : {}),
          })
          ledgerLegIndex += 1
        }

        if (cancelled || turnError) break
        transportRetries = 0

        // How many steps this leg actually ran. A leg cut short by `stopWhenExtra`
        // (a tool image) may run far fewer than `perLegCap`; charging the whole
        // cap would burn the turn budget on every image. Prefer the real count.
        let legStepsRun = 0
        let legStepsRead = true
        try {
          const steps = await result.steps
          if (Array.isArray(steps)) {
            legStepsRun = steps.length
            // AI SDK 7 exposes the exact standardized prompt for every internal
            // step. Calibrate against the LAST request, never the leg's summed
            // usage or the first request's shorter conversation.
            const measured = measuredPromptOverhead(lastInputTokens, messagesForSend, steps.at(-1))
            if (measured !== undefined) compactionPromptOverhead = measured
          }
        } catch {
          // The `steps` getter rejects on a partial-error leg. Don't trust 0.
          legStepsRead = false
        }
        const legStepsCharged = chargeLegSteps({ legStepsRead, legStepsRun, perLegCap })
        const settledLegRawUsage = rawUsageFromAiSdk(usage ?? currentLegStepUsage, legProviderMeta)
        if (planExecCollab) {
          planExecCollab.recordActiveRoleUsage(settledLegRawUsage, legStepsCharged)
        } else if (advisorCollab) {
          advisorCollab.recordExecutorUsage(settledLegRawUsage)
        }

        lastLegFinishReason = finishReason
        lastLegProducedOutput = legProducedOutput

        // Safe between-leg phase transition for Plan-Execute: executes ONLY
        // after tool results have settled and the ledger attempt is reported.
        if (planExecCollab) {
          const legBusy = finishReason === "tool-calls" || injectedToolImages
          const transition = planExecCollab.settleBetweenLegs(legBusy)
          if (transition.switched) {
            unknownFinishContinues = 0
            stepsUsed += legStepsCharged
            if (stepsUsed >= maxStepsBudget) {
              cappedWhileBusy = true
              break
            }
            await buildLegTools()
            continue
          }
        }

        // Continue the agent loop when the model stopped because it hit the
        // per-leg step cap with more tool calls pending, OR when we cut the leg
        // short to re-project a tool image (the model must see it next), OR when
        // the leg ended on a finishReason the SDK can't map — opencode v1.18.21
        // found providers whose novel finish values silently truncate a reply;
        // the leg's messages were already appended to `conversation` above, so
        // continuing picks up where the truncated answer left off. The unknown
        // branch requires FRESH output — an empty leg means the model is done
        // (or stuck), and continuing would just burn requests. Anything else
        // ends the turn here.
        const unknownFinish = finishReason === "unknown" || finishReason === "other"
        if (
          finishReason === "tool-calls" ||
          injectedToolImages ||
          (unknownFinish &&
            legText.length > 0 &&
            unknownFinishContinues < MAX_UNKNOWN_FINISH_CONTINUES)
        ) {
          unknownFinishContinues = unknownFinish ? unknownFinishContinues + 1 : 0
          stepsUsed += legStepsCharged
          if (stepsUsed >= maxStepsBudget) {
            cappedWhileBusy = true
            break
          }
          continue
        }
        // A settings Stop hook may keep a finished turn going: its reason is
        // the next instruction, and the next fire says the turn already
        // continues for a hook (`stop_hook_active`), Claude Code's contract.
        // The turn's step budget still bounds the loop.
        if (finishReason === "stop" && settingsHooks?.has("Stop")) {
          const stopped = await settingsHooks.stop(
            { stopHookActive: stopHookContinues > 0, lastAssistantMessage: legText },
            abortController.signal
          )
          if (stopped.block !== undefined && !cancelled) {
            stopHookContinues += 1
            stepsUsed += legStepsCharged
            if (stepsUsed >= maxStepsBudget) {
              cappedWhileBusy = true
              break
            }
            const stopMsg = {
              role: "user" as const,
              content: `Stop hook feedback: ${stopped.block}`,
            }
            conversation.push(stopMsg)
            planExecCollab?.appendExternalMessage(stopMsg)
            continue
          }
        }
        break
      }

      advisorCollab?.emitTurnSummary()
      planExecCollab?.emitTurnSummary()

      if (cappedWhileBusy) {
        // Never stop silently at the budget: tell the user the turn paused at the
        // safety cap and that another message resumes the same accumulated context.
        const note = `\n\n_(Task/research incomplete: reached the ${maxStepsBudget}-step agentic safety cap for this turn. Findings so far are partial; remaining work is unverified. Send another message to continue.)_`
        flushAdapter(adapter.handle({ type: "text-delta", text: note }))
        // Seal the appended note as the canonical assistant snapshot (the line
        // above only streamed it as a `stream_event` delta).
        flushAdapter(adapter.sealAssistant())
      }

      // Trailing `result` reports the whole turn's summed usage (all legs) — the
      // correct cumulative-billing figure. But `inputTokens` summed across legs
      // over-counts the CONTEXT WINDOW (each leg re-sends the whole growing
      // prompt), so we also surface the LAST leg's prompt size separately: that
      // is what actually occupies the window after the turn. The renderer's
      // window math reads `contextInputTokens`; cost/session totals keep using
      // the summed `inputTokens`.
      // Report aborted background side calls before announcing terminal state.
      await settleTurnCompaction()
      const finishUsage = finishUsageSnapshot()
      const abnormalFinish = abnormalFinishReason({
        finishReason: lastLegFinishReason,
        unknownFinishContinues,
        lastLegProducedOutput,
      })
      const stopFailure = workerFenceError ?? deadlineError
      const endsWithError = Boolean(
        stopFailure || ledgerRefusal || (turnError && !cancelled) || (!cancelled && abnormalFinish)
      )
      const finishEvents = adapter.finish({
        usage: finishUsage,
        budgetExhausted: cappedWhileBusy,
        startedAt: turnStartedAt,
        failed: endsWithError,
        interrupted: cancelled && !stopFailure,
        finishReason: lastLegFinishReason,
        steps: Math.max(turnStartedSteps, turnFinishedSteps),
      })
      if (modeMetrics) {
        for (const event of finishEvents)
          if (record(event).type === "result") record(event).aiSdkRuntime = modeMetrics
      }
      flushAdapter(finishEvents)
      // The end event carries the turn's own `result` frame, exactly as the
      // Claude rail does, so every consumer settles off one terminal decision.
      const resultFrame = finishEvents.find((event) => record(event)?.type === "result")
      if (stopFailure) {
        endTurn({
          type: "session_ended",
          sessionId,
          error: stopFailure.message,
          code: stopFailure.code,
          reason: stopFailure.code,
          result: resultFrame,
          conversationSnapshot: conversation,
        })
      } else if (ledgerRefusal) {
        // Router + Fusion refused the next call (budget, limit, deadline). What
        // was produced so far is kept; the turn ends explicitly, never silently.
        endTurn({
          ...refusalSessionEnded(sessionId, ledgerRefusal),
          result: resultFrame,
          conversationSnapshot: conversation,
        })
      } else if (cancelled) {
        // A Stop that let the leg drain instead of throwing: the turn was
        // interrupted, not completed, and is reported as such.
        endTurn({
          type: "session_ended",
          sessionId,
          interrupted: true,
          result: resultFrame,
          conversationSnapshot: conversation,
        })
      } else if (turnError) {
        // A provider error AFTER partial text already streamed (e.g. a 429 /
        // overloaded / connection-reset mid-reply). `finish` above closed the
        // content blocks so the partial is preserved, but we must still report
        // the error: a clean `session_ended` here would (a) skip the renderer's
        // routing fallback and breaker recording, and (b) present a truncated
        // reply as a successful turn. Symmetric with the pre-text error branch
        // above — forward the real HTTP status + Retry-After so the renderer
        // classifies off authoritative data.
        const msg = terminalErrorMessage(turnError)
        endTurn({
          type: "session_ended",
          sessionId,
          error: msg,
          result: resultFrame,
          conversationSnapshot: conversation,
          ...extractHttpErrorMeta(turnError),
          ...(contextFull ? { code: "context_full" } : {}),
        })
      } else if (abnormalFinish) {
        // The provider ended the reply on `error`, or kept ending it on a
        // reason the SDK cannot map. What streamed is kept, and the turn is a
        // failure rather than a finished answer.
        endTurn({
          type: "session_ended",
          sessionId,
          error: abnormalFinish,
          result: resultFrame,
          conversationSnapshot: conversation,
        })
      } else {
        endTurn({
          type: "session_ended",
          sessionId,
          result: resultFrame,
          conversationSnapshot: conversation,
        })
      }
    } catch (err) {
      if (err instanceof FenceDeniedError) {
        workerFenceError = err
        interruptTurn(err.code, err)
      }
      const policyRefusal = err instanceof SemanticInterceptionError
      if (policyRefusal) activeAbortController?.abort(err)
      // A reserved call that threw instead of streaming: a configuration error
      // that never left the process is failed; anything else was possibly sent
      // and is UNKNOWN until reconciled.
      if (openLedgerAttempt) {
        const errorClass =
          policyRefusal && err.pointId === "agent.turn.decide" && !turnProducedOutput
            ? "not_sent"
            : classifyCallError(err, { aborted: cancelled })
        reportOpenAttempt({
          status:
            errorClass === "not_sent" || errorClass === "invalid_request" || errorClass === "auth"
              ? "failed"
              : "unknown",
          errorClass,
          reason: errorToMessage(err),
        })
      }
      await settleTurnCompaction()
      // An aborted turn (user interrupt) is a clean stop, not a failure —
      // streamText rejects with an AbortError once the signal fires.
      const stopFailure = workerFenceError ?? deadlineError
      if (cancelled || record(err).name === "AbortError" || record(err).name === "TimeoutError") {
        const partialUsage = finishUsageSnapshot()
        const partialEvents = partialUsage
          ? adapter.finish({
              usage: partialUsage,
              startedAt: turnStartedAt,
              failed: Boolean(stopFailure),
              interrupted: !stopFailure,
            })
          : []
        flushAdapter(partialEvents)
        const partialResult = partialEvents.find((event) => record(event)?.type === "result")
        endTurn({
          type: "session_ended",
          sessionId,
          conversationSnapshot: conversation,
          ...(partialResult ? { result: partialResult } : {}),
          ...(stopFailure
            ? {
                error: stopFailure.message,
                code: stopFailure.code,
                reason: stopFailure.code,
              }
            : { interrupted: true }),
        })
      } else {
        endTurn({
          type: "session_ended",
          sessionId,
          error: terminalErrorMessage(err),
          ...(policyRefusal ? { code: err.code } : {}),
          // Thrown (non-streamed) failures — buildModel errors, the variant
          // adapter's HTTP throw, getter rejections — carry status/Retry-After
          // too; forward it so the renderer's breaker doesn't fall back to
          // string matching. `{}` when the error has no HTTP metadata.
          ...extractHttpErrorMeta(err),
        })
      }
    } finally {
      if (sendOptions.remoteExecutionContext != null) resultArchive?.clear()
      clearTimeout(deadlineTimer)
      currentDeadlineAt = undefined
      overlay?.revert()
      await settleTurnCompaction()
      // A power hint only; the Host keeps executor liveness until disposal.
      let backgroundProcessesRunning = true
      try {
        backgroundProcessesRunning = await toolSession.hasRunningProcesses()
      } catch {
        // An unreadable process registry must not look idle.
      }
      turnLedgerGate = null
      activeAbortController = null
      acceptedTurns--
      cancelled = false
      if (pendingModel) {
        applyModel(pendingModel)
        pendingModel = undefined
      }
      if (terminal) publishTurnEnd(terminal)
      emit({ type: "turn_settled", sessionId, executorId, backgroundProcessesRunning })
    }
  }

  // Initialization acknowledges restored context, including headless sends.
  // Keep this after synchronous setup/hydration and before any turn starts.
  emit({ type: "sdk_session_id", sessionId, sdkSessionId, runtimeAdapter: "ai-sdk" })

  // Wire the input-stream consumer: each pushed user message kicks off a turn.
  const closed = (async () => {
    const initialTurnContext =
      typeof sendOptions.dynamicTurnContext === "string"
        ? sendOptions.dynamicTurnContext.trim()
        : undefined
    await runTurn({ content: firstPrompt, dynamicPrefix: initialTurnContext, options: sendOptions })
    for await (const next of inputStream.iterable) await runTurn(next)
  })()
    .catch((err) => {
      log("error", `ai-sdk dispatch loop failed: ${errorToMessage(err)}`)
    })
    .finally(async () => {
      // Session loop ended: reap owned jobs, or every origin-tagged job for
      // durable children. Ordinary app-owned detached jobs outlive disposal.
      invalidateCompaction()
      resultArchive?.close()
      const [disposal] = await Promise.allSettled([toolSession.disposeProcesses()])
      // The loop also ends when another runtime takes the conversation over.
      toolSession.releaseOutput()
      // Leader-settled signal, independent of stop proof (ADR-0244): the last
      // turn's power hint may have seen jobs this disposal has since ended.
      let backgroundProcessesRunning = true
      try {
        backgroundProcessesRunning = await toolSession.hasRunningProcesses()
      } catch {
        // An unreadable process registry must not look idle.
      }
      emit({ type: "turn_settled", sessionId, executorId, backgroundProcessesRunning })
      try {
        if (disposal.status === "rejected") throw disposal.reason
        if (await toolSession.hasLiveProcesses())
          throw new Error("session process group stop unconfirmed")
        // Parent-visible proof, unlike the host-internal session_closed signal.
        // WP1 proves Cognia Bash/jobs/PTY TOOL groups; MCP/hooks/LSP and
        // other helper processes are deferred (ADR-0244).
        emit({ type: "session_disposed", sessionId, executorId })
      } catch (error) {
        log("error", `ai-sdk runtime disposal unconfirmed: ${errorToMessage(error)}`)
      }
      // The session's settings SessionEnd hooks observe its end; awaited so a
      // hook's audit lands before the host retires the session.
      if (settingsHooks?.has("SessionEnd")) await settingsHooks.sessionEnd("other")
      // Signal the host to retire this multi-turn session entry. Per-turn
      // `session_ended` events keep the session alive (so context accumulates);
      // this fires exactly once, when the loop genuinely ends.
      emit({ type: "session_closed", sessionId })
    })

  return {
    sdkSessionId,
    fencePersonalEgress: async (excludedToolUseIds: readonly string[] = []) => {
      resultArchive?.clear()
      await quiescePersonalEgress(sendOptions, excludedToolUseIds)
      await toolSession.disposeProcesses()
      if (await toolSession.hasLiveProcesses())
        throw new Error("Personal process isolation unconfirmed; private content withheld")
    },
    closed,
    // Marks this dispatcher as a long-lived, multi-turn session: the host keeps
    // the session entry across per-turn `session_ended` events so the in-process
    // `conversation[]` (the only place context lives for non-Anthropic
    // providers) survives. Retired on `session_closed` / explicit close.
    multiTurn: true,
    q: {
      interrupt: async () => {
        interruptTurn()
      },
      /** True while a turn is in-flight (exposed for `handleSend` defense). */
      get active() {
        return acceptedTurns > 0
      },
      get closed() {
        return closing
      },
      /**
       * The deployment is fixed from acceptance through settlement. A switch
       * during reservation or streaming applies to the next turn only.
       */
      setModel: (nextModel: string) => {
        if (typeof nextModel !== "string" || !nextModel) return
        if (acceptedTurns > 0) pendingModel = nextModel === model ? undefined : nextModel
        else if (nextModel !== model) applyModel(nextModel)
      },
    },
    pushUserMessage: (content: Prompt) => {
      const dynamicPrefix = pendingDynamicPrefix
      pendingDynamicPrefix = undefined
      if (!inputStream.push({ content, dynamicPrefix, options: nextTurnOptions })) return false
      nextTurnOptions = withoutTurnRoles(nextTurnOptions)
      acceptedTurns++
      return true
    },
    /**
     * Stage per-turn volatile context (`dynamicSystemPrompt` delta +
     * `dynamicTurnContext`) for the next pushed user message without mutating
     * the cached leading system prefix.
     */
    setNextTurnDynamicContext: (options: SendOptions | undefined) => {
      if (options) validateRuntimeOptions(options)
      nextTurnOptions = options ?? {}
      const parts: string[] = []
      const nextDyn =
        typeof options?.dynamicSystemPrompt === "string" ? options.dynamicSystemPrompt.trim() : ""
      if (nextDyn && nextDyn !== lastDeliveredDynamicSystemPrompt) {
        parts.push(`[Updated turn context]\n${nextDyn}`)
        lastDeliveredDynamicSystemPrompt = nextDyn
      }
      const nextTurnContext =
        typeof options?.dynamicTurnContext === "string" ? options.dynamicTurnContext.trim() : ""
      if (nextTurnContext) parts.push(nextTurnContext)
      pendingDynamicPrefix = parts.length > 0 ? parts.join("\n\n") : undefined
    },
    /**
     * Router + Fusion: the ledger stamp of the send that is about to push its
     * prompt into this live session (`handleSend`). `undefined` / null means
     * the next turn is not gated. `remoteExecutionContext` is that send's paired
     * device context (absent for a host-started send).
     */
    setNextTurnLedger: (ledger: SendOptions["ledger"], remoteExecutionContext?: unknown) => {
      nextTurnLedger = ledger ?? null
      nextTurnRemoteContext = remoteExecutionContext
    },
    /** The trace context and run/turn/attempt of the send pushing the next prompt. */
    setNextTurnTelemetry: (options: SendOptions | undefined) => {
      nextTurnTelemetry = turnTelemetryOf(options)
    },
    setNextTurnVerificationBudget: (stamp: SendOptions["verificationBudget"]) => {
      validateVerificationBudgetStamp(stamp)
      nextTurnVerificationBudget = stamp ? { ...stamp } : undefined
    },
    setNextTurnSemanticInterceptors: (
      stamp: SendOptions["semanticInterceptors"],
      approvalTtlMs?: number
    ) => {
      nextTurnSemanticInterceptors = stamp?.slice()
      nextTurnApprovalTtlMs = approvalTtlMs
    },
    /** Resolve a pending reservation (`call_reserve_decision` from the renderer). */
    resolveCallReserve: (message: unknown) => turnLedgerGate?.resolveDecision(message) ?? false,
    // A checkpoint must resolve in this exact conversation before another turn
    // can change the range. Never defer it or fall back to whole-session compaction.
    requestCompactFrom: async (turnId: string, focus?: string) => {
      if (closing || acceptedTurns || idleCompaction)
        throw new Error("Wait for an idle session before compacting a checkpoint.")
      const start = conversation.findIndex((message) => turnOf.get(message) === turnId)
      if (start < 0) throw new Error("This checkpoint is no longer in the live conversation.")
      const task = maybeCompact(lastCreds, lastModelParams, {
        force: true,
        focus,
        fromIndex: start,
      })
      idleCompaction = task
      try {
        await task
      } finally {
        if (idleCompaction === task) idleCompaction = null
      }
    },
    // Ordinary manual compaction can wait for the next idle turn boundary.
    requestCompact: async (focus?: string) => {
      if (closing) return
      if (acceptedTurns > 0) {
        manualCompactPending = { focus }
        emit({
          type: "event",
          sessionId,
          event: manualCompactOutcomeEvent(
            sdkSessionId,
            "deferred",
            "A turn is running; compaction will apply before the next turn."
          ),
        })
        return
      }
      const requestedGeneration = compactionGeneration
      const task = (async () => {
        if (idleCompaction) await idleCompaction
        if (closing || requestedGeneration !== compactionGeneration) return
        await maybeCompact(lastCreds, lastModelParams, { force: true, focus })
      })().catch((err) => log("warn", `manual compaction failed: ${errorToMessage(err)}`))
      idleCompaction = task
      await task
      if (idleCompaction === task) idleCompaction = null
    },
    // Undo a prior compaction by restoring the pre-compaction message snapshot.
    // Only valid while the session is live and idle (the renderer gates the UI
    // on "no intervening user turn"); a no-op while a turn is in flight.
    restoreConversation: (messages: ConversationMessage[]) => {
      if (closing || acceptedTurns > 0) {
        log("warn", "restore ignored: session closing or turn in flight")
        return false
      }
      if (!Array.isArray(messages) || messages.length === 0) return false
      invalidateCompaction()
      overlay?.reset()
      conversation.splice(0, conversation.length, ...messages)
      lastInputTokens = 0
      frozenSummaryVersion = 0
      return true
    },
    closeInput: () => {
      // End the session: stop the loop (`closing`) and the in-flight turn
      // (`cancelled` + abort the provider request, so a stalled stream doesn't
      // block teardown).
      closing = true
      interruptTurn("session_closed")
      inputStream.close()
      resultArchive?.close()
      toolSession.disposeResolvers()
      // Disconnect any external MCP servers opened for this session.
      mcpGeneration += 1
      if (mcpClose) {
        const done = mcpClose
        mcpClose = null
        void done().catch((err) => log("warn", `mcp teardown failed: ${errorToMessage(err)}`))
      }
    },
    pendingApprovals,
    pendingPluginToolCalls,
    pendingPluginHookCalls,
    pendingProtocolExecs,
    pendingToolResultReviews,
    // Exposed for tests: the execute-layer PostToolUse review round-trip that
    // `buildAiSdkTools` / `buildAiSdkMcpTools` invoke before a tool's output
    // reaches the model.
    reviewToolOutput,
    sendOptions,
  }
}

// Exported for tests.
export const __testing__ = {
  resolveProtocol,
  buildModel,
  stripReasoningParts,
  toAiSdkUserContent,
  toolOutputHasImage,
  projectToolResultImages,
  sanitizeToolMessagePairs,
  chargeLegSteps,
  abnormalFinishReason,
  resolveStepChunk,
  measuredPromptOverhead,
}
