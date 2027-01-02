/**
 * Agent executor entrypoint.
 *
 * Plugins call `executeAgent(prompt, config)` to dispatch a one-shot
 * agent run. cognia-next's authoritative agent execution path is the
 * tool-enabled Claude SDK invocation driven through the Tauri sidecar
 * (`lib/ai/agent/execution/run-and-capture.ts` + `lib/claude/build-options.ts`).
 *
 * Two execution channels:
 *  - `channel: "sidecar"` — when `config.toolsEnabled` is set AND the
 *    desktop sidecar is available, the run rides the SAME tool-enabled
 *    pipeline connectors and the `agent.turn` workflow node use, so the
 *    agent can actually call Bash/Read/Edit/plugin tools (subject to the
 *    existing per-tool approval gate). This closes the long-standing
 *    "tools accepted but dropped" gap.
 *  - `channel: "text"` — the web/mobile fallback (or when tools were not
 *    requested): a single `streamText` completion with the resolved
 *    provider. No tool dispatch is possible without the sidecar.
 *
 * The result always reports which channel ran and whether tools were
 * available, so callers can degrade gracefully.
 */

import type { TurnOutcome } from "@cognia/agent-config-types/turn-outcome"
import type { ModelMessage } from "ai"
import { Validator } from "jsonschema"
import { helperDesktopLimit } from "@/lib/automation/desktop-window"
import { createTextStreamTerminal } from "@/lib/ai/text-stream-terminal"
import { uncachedInputTokens } from "@/lib/ai/chat/usage-normalize"
import { partitionPrompt } from "@/lib/ai/prompt-partition"
import { webviewSafeTelemetry } from "@/lib/ai/webview-safe-telemetry"
import {
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
  type ProviderSettingsEntry,
  type RichCustomProviderEntry,
} from "@/lib/ai/provider-resolution"
import type { AppSettings, BuiltinEngine, Character } from "@cognia/agent-config-types"
import { claude55CapabilitiesForModel } from "@cognia/provider-types/reasoning-effort-tables"
import {
  AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
  foldCapabilityGrants,
  type AgentCapabilityGrantV1,
  type CapabilityGrantSourceKind,
} from "@cognia/agent-config-types/agent-capability-grant"
import {
  capturedTurnUnfinished,
  type CaptureStreamEvent,
} from "@/lib/ai/agent/execution/capture-types"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import type { ExecutionLeaseInfo } from "@/lib/execution/types"
import { turnCostAuthority } from "@/lib/usage/turn-cost-authority"
import type { DispatchContext } from "@/lib/ai/agent/execution/delegation/dispatch-context-registry"
import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"
import { buildJsonInstruction, parseStructured } from "@/lib/workflow/nodes/ai/structured"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import { EXECUTOR_FALLBACK_PROMPT } from "@/lib/agent/prompts/executor"
import { estimateCJKTokenCount } from "@cognia/rag/cjk-tokenizer"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { modelNotChosenError, ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import {
  resolveAppDefaultModel,
  resolveEffectiveBuiltInModelSelection,
} from "@/lib/ai/app-default-model"
import { canSignIn } from "@/lib/ai/background-model"
import { resolveDerivedDefault, resolveModelForBuiltInProvider } from "@/lib/ai/model-options"
import {
  ensureProviderSignIns,
  getProviderAvailability,
  providerAvailabilityContext,
} from "@/lib/ai/provider-availability"
import { claimedTurn } from "@/lib/usage/claimed-turn-usage"
import type { CapturedModelCall } from "@/lib/ai/agent/execution/capture-types"
import {
  applyCircuitBreakerSettings,
  buildRoutingEngine,
} from "@cognia/provider-routing/build-preview-engine"
import type { AutoRoutingSettings } from "@cognia/provider-types/auto-router"
import type { ModelMapping, RoutingConfig } from "@cognia/provider-types/model-mapping"
import type {
  PluginAgentOutputFormat,
  PluginToolPermissionFn,
} from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import type { PluginPostToolUseFn } from "@cognia/plugin-contract/types/plugin/plugin-agent-hooks"
import { routingAttemptPolicy } from "@/lib/ai/routing/attempt-policy"
import { credentialState } from "@/lib/ai/routing/provider-credential"
import { hasOwnKey } from "@/lib/host-secrets/remote-host-keys"
import {
  runRoutedAttempts,
  runRoutedCapture,
  type RoutedAttempt,
} from "@/lib/ai/routing/run-attempts"
import { routingPolicy } from "@/lib/ai/routing/routing-policy"
import { decideAgentTurn, transformModelStreamPart } from "@/lib/plugin/interceptors/consumers"
import { withholdForReaders } from "@cognia/plugin-contract/types/execution/personal-visibility"

export interface AgentTool {
  /** Stable id; defaults to `name` when the caller omits it. */
  id?: string
  name: string
  description?: string
  schema?: Record<string, unknown>
  /**
   * Parameter definition consumed by the AI SDK's tool-calling layer.
   * Either a JSON-Schema literal or a Zod schema (the bridge converts
   * raw JSON Schema to Zod and forwards it as-is). Mirrors `schema` for
   * plugin authors who used the older field name; both are accepted,
   * `parameters` wins when set.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parameters?: Record<string, unknown> | any
  /**
   * When true, the host pauses before invoking the tool and asks the
   * user (or the permission guard) to approve. Plugin authors set this
   * for actions with side effects.
   */
  requiresApproval?: boolean
  /**
   * Tool implementation. Returns a JSON-serialisable result. The
   * runtime wraps non-Promise returns in `Promise.resolve()` so callers
   * can always `.then` / `.catch`.
   */
  execute: (input: Record<string, unknown>) => Promise<unknown>
  /**
   * Optional per-tool permission gate (allow / deny / rewrite args). Composes
   * with a run-level `canUseTool`; the tool-level gate runs first.
   */
  canUseTool?: PluginToolPermissionFn
}

export interface ExecuteAgentConfig {
  /** Host-owned structural parent for workflow and other nested agent turns. */
  parentRunId?: string
  /** Host-held producer identity; never copy this from plugin/tool payloads. */
  executionIdentity?: { runId: string; sessionId?: string; attemptId?: string }
  /** Explicit personal marks on completion content without a durable run. */
  personalMarks?: readonly import("@cognia/plugin-contract/types/execution/acting-identity").PersonalMarkV1[]
  /** Trusted workflow execution identity, never inferred from prompt text. */
  knowledgeAccess?: import("@cognia/plugin-contract/lib/knowledge-base/runtime/progressive-reading").KnowledgeReadingAccess
  systemPrompt?: string
  model?: string
  tools?: AgentTool[]
  /**
   * Agentic-turn ceiling for this run. Rides the run's capability grant as
   * `maxTurns` (clamped to 1–100) on the tool rail; the single-completion text
   * rail has no agentic loop to bound.
   */
  maxSteps?: number
  temperature?: number
  abortSignal?: AbortSignal
  /** The caller's own copy of the provider settings; omitted, the live ones are read. */
  providerSettings?: Record<string, ProviderSettingsEntry>
  /**
   * Accepts either the lean resolver shape or the rich `AppSettings`
   * `customProviders` rows — this is forwarded verbatim to
   * `createProviderSettingsSnapshot`, which takes the rich shape. Declaring the
   * lean one here was narrower than reality and forced every real caller to
   * cast its settings across.
   */
  customProviders?: RichCustomProviderEntry[]
  /** The app default pair of that copy. */
  defaultProvider?: string
  defaultModel?: string
  /** Existing alias registry used by Auto and explicit alias selections. */
  modelMappings?: ModelMapping[]
  /** Existing reliability, fallback, filter, and plugin routing policy. */
  routingConfig?: RoutingConfig
  /** Existing Auto policy; absent or disabled preserves the manual default. */
  autoRouting?: AutoRoutingSettings
  /**
   * The provider of `model`, or on its own the provider to run on with its own
   * default model. Lets a subagent run on a different provider than the
   * dispatching session (e.g. a DeepSeek chat delegating to a Claude reviewer).
   */
  provider?: string
  /**
   * Opt into the tool-enabled sidecar pipeline. When `true` AND the
   * desktop sidecar is reachable, the run goes through `resolveSendOptions`
   * + `runAndCaptureAssistantReply` so the host's tool surface (Bash, Read,
   * Edit, plugin tools, MCP, …) is available. When the sidecar is absent
   * (web/mobile) the run silently degrades to the text-only channel and
   * `toolsAvailable` comes back `false`.
   */
  toolsEnabled?: boolean
  /**
   * Resolve an existing persona for the tool-enabled run (its system
   * prompt, model, allowed tools, skills, MCP servers, computer-use config
   * all flow through `resolveSendOptions`). When omitted, a minimal
   * in-memory character is synthesised from `systemPrompt` / `model` /
   * `allowedTools`. Ignored on the text-only channel.
   */
  characterId?: string
  /** Absolute working directory the tool-enabled run is scoped to. */
  cwd?: string
  /**
   * The lightweight SSH workspace this run works in, inherited from the
   * conversation that launched it (ADR-0082 D1.2): a dispatched subagent, a
   * plan step. The run's session is created bound to it, so it gets what its
   * parent gets: no local file or shell tools, the `ssh_workspace_*` tools,
   * the folder's trust and the model context. It replaces `cwd` and
   * `additionalDirectories`, which are local. A run on an existing session
   * (`sessionId`) is refused unless that session is bound to the same folder.
   */
  remoteWorkspace?: SessionSshWorkspaceBinding
  /**
   * More absolute roots the run works in beside `cwd`: the task copies of the
   * workspace's other repositories when the run's bundle mounts them (ADR-0147,
   * 2026-11-08 amendment). The send resolver adds them to its additional
   * directories (`bundleRoots`). Ignored on the text-only channel.
   */
  additionalDirectories?: string[]
  /**
   * Tool surface for this run. Without a `characterId` it is the synthesised
   * character's allow list; with one it restricts the agent's own resolved
   * surface (an intersection, never a widening).
   */
  allowedTools?: string[]
  /**
   * Tools the run must never see. Joins the resolved deny list through the
   * run's capability grant, so nothing later in the chain re-admits them.
   */
  disallowedTools?: string[]
  /**
   * Explicit MCP server IDs this run may access. Without a `characterId` it
   * scopes the synthesised character; with one it restricts via grant.mcpServers.only.
   */
  mcpServerIds?: string[]
  /**
   * Explicit skill IDs this run may access (isolated-by-default subagent skills).
   */
  skillIds?: string[]
  /**
   * Extra per-invocation capability grants, outermost first (skills, MCP
   * servers, knowledge bases, prompt fragments, tool additions, a permission
   * cap). Applied inside `resolveSendOptions` after the grant derived from this
   * config's own fields, so every clamp that governs the agent governs them.
   */
  capabilityGrants?: readonly AgentCapabilityGrantV1[]
  /** Who launched this run, stamped on the derived grant. Defaults to `automation`. */
  grantSource?: { kind: CapabilityGrantSourceKind; id?: string }
  /** Reasoning-effort dial for this run, ahead of the session/character chain. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max"
  /**
   * Wall-clock timeout (ms) for the tool-enabled run; 0 disables it. Dispatched
   * subagents default to 0; other callers retain the capture runner's default.
   * Stream-idle protection remains independent of this wall-clock limit.
   */
  timeoutMs?: number
  /**
   * Live text deltas (text channel only — the sidecar stream is not
   * re-chunked here). Lets workflow nodes surface streaming output.
   */
  onDelta?: (delta: string) => void
  /**
   * Append to the resolved system prompt instead of replacing it
   * (preset-with-append). On the sidecar channel this rides
   * `SendOptions.appendSystemPrompt` so character/skill blocks are preserved.
   */
  appendSystem?: string
  /**
   * Request structured JSON output. A JSON-only instruction is appended to the
   * system prompt and the final text is parsed via `parseStructured`; the
   * parsed value lands on `result.object` (parse failures surface on
   * `result.parseError`, never thrown). Reuses the repo's JSON-mode idiom — no
   * native `generateObject`.
   */
  outputFormat?: PluginAgentOutputFormat
  /**
   * Per-tool-call permission gate. On the sidecar channel it answers the
   * sidecar's `permission_request` round-trip (so it can allow / deny /
   * **rewrite** tool arguments). Only *ask*-tier tools reach it.
   */
  canUseTool?: PluginToolPermissionFn
  /**
   * Typed stream events (text deltas + tool calls). On the sidecar channel
   * these come from the capture loop; on the text channel only text deltas.
   */
  onEvent?: (event: CaptureStreamEvent) => void
  /**
   * Set by a caller that accounts for this run itself (`lib/usage/turn-meter.ts`):
   * it hears of every model call, and it books the run's usage row, so nobody
   * else does. `traceparent` is the span the calls belong under.
   */
  accounting?: { onModelCall: (call: CapturedModelCall) => void; traceparent?: string }
  /**
   * Independent lifetime evidence; capture completion/timeout is not stop. The
   * completion rail, which has no runtime of its own, reports once it is over.
   */
  onExecutorStarted?: (stopped: Promise<void>) => void
  /**
   * PostToolUse lifecycle hook. Fired after each tool returns on the sidecar
   * channel (driven from the capture loop's `tool-result` events). Observational
   * here; a returned `updatedToolOutput` is honored only when the tool-result
   * review round-trip is engaged (see {@link onToolResultReview}). Never fires on
   * the text channel (no tools run).
   */
  onPostToolUse?: PluginPostToolUseFn
  /**
   * Run this turn on an EXISTING persistent session instead of an ephemeral
   * one. The session is NOT deleted afterwards and its SDK session id is
   * persisted for resume (the sidecar continues the conversation on the next
   * send). Powers the plugin Agent SDK's multi-turn sessions (Package D).
   */
  sessionId?: string
  /**
   * Prior conversation turns, used ONLY on the text channel to give a
   * degraded multi-turn experience where the sidecar (and its native resume)
   * is unavailable. Ignored on the sidecar channel (resume handles continuity).
   */
  priorMessages?: Array<{
    role: "user" | "assistant"
    content: string
    metadata?: Record<string, unknown>
  }>
  /**
   * Nested-dispatch context for this run (depth, maxDepth, parent chain). When
   * present, the run is a dispatched subagent: the executor registers it by the
   * ephemeral session id so the `dispatch_agent` host tool can thread depth, and
   * `resolveSendOptions` gates whether THIS run is itself offered `dispatch_agent`
   * (only when `depth < maxDepth`). Absent for top-level chat / plain plugin runs.
   */
  dispatchContext?: DispatchContext
  /**
   * True when this run is a dispatched subagent (set unconditionally by
   * `dispatchSubagent`). A dispatched run WITHOUT a `dispatchContext` is a
   * LEAF (its def never opted into nesting): `resolveDispatchAgentGate` must
   * withhold `dispatch_agent` from it — including the plan-mode force-offer —
   * instead of treating it as a top-level chat (CLI leaf parity).
   */
  isDispatchedSubagent?: boolean
  /**
   * Parent permission ceiling for this dispatched run. Threaded into
   * `resolveSendOptions` so the child's resolved tool surface is intersected /
   * unioned / mode-clamped against the parent (fail-closed). Set by the
   * `dispatch_agent` host tool from the caller's resolved ceiling. Absent for a
   * top-level / unconstrained run (no parent ⇒ no ceiling).
   */
  permissionCeiling?: AgentPermissionCeiling
  /**
   * Permission-ask routing for a dispatched run: registered under the child's
   * ephemeral session id so the renderer's `permission_request` listener can
   * re-bucket asks into the PARENT chat session instead of auto-denying against
   * the unopened ephemeral session. Set by the `dispatch_agent` host tool.
   */
  approvalRoute?: import("@cognia/plugin-contract/types/plugin/plugin-agent-sdk").PluginDispatchApprovalRoute
  /**
   * The session that waits for this run, when neither {@link approvalRoute} nor
   * the run it belongs to names it. `null` when nobody waits: it runs in the background.
   */
  calledFrom?: ExecutionLeaseInfo["calledFrom"] | null
  /**
   * Router + Fusion attribution for this run's completion-rail calls (ADR-0188
   * D27). An Agent's generations sit on the `agentsWorkflows` surface: with that
   * switch on, every completion-rail routing attempt is reserved before it is
   * sent and settled from the provider's usage. Omitted, a call is booked as
   * `agent-executor`, origin `agent`, with no workspace.
   *
   * The tool-enabled (sidecar) rail books nothing by this field and only takes
   * the workspace from it: the sidecar ledgers a send when `resolveSendOptions`
   * stamps `SendOptions.ledger`, which today only a chat composer turn does.
   */
  ledger?: ExecuteAgentLedger
}

/** Who an Agent run's ledgered calls belong to (see {@link ExecuteAgentConfig.ledger}). */
export interface ExecuteAgentLedger {
  /** Stable id of the feature running the Agent, e.g. `workflow:<stepId>`. */
  featureId: string
  /** `workflow` for a workflow node's run; `agent` (the default) otherwise. */
  origin?: "agent" | "workflow"
  /**
   * Workspace whose data the run carries, for the data-class policy (D30). The
   * run also works there: its skills, servers and folder are that workspace's.
   * Left out, they are those of the workspace open right now.
   */
  workspaceId?: string | null
}

/** The workspace a run belongs to: the one its parent works in, else its caller's. */
async function runWorkspaceId(config: ExecuteAgentConfig): Promise<string | undefined> {
  const parentSessionId = config.approvalRoute?.parentSessionId
  const inherited = parentSessionId
    ? (
        await import("@/lib/ai/agent/execution/delegation/dispatch-context-registry")
      ).getResolvedPermissionCeiling(parentSessionId)?.projectId
    : undefined
  return inherited ?? config.ledger?.workspaceId ?? undefined
}

export type ExecuteAgentChannel = "sidecar" | "text"

export interface ExecuteAgentUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** Prompt-cache reads, when the provider reported them. */
  cacheReadTokens?: number
  /** Prompt-cache writes, when the provider reported them. */
  cacheCreationTokens?: number
  /**
   * USD the runtime reported for the turn (the SDK result's
   * `total_cost_usd`). Only a positive figure is carried: a zero there cannot
   * be told from "not priced" (`effectiveCostUsdDetailed`).
   */
  costUsd?: number
}

export interface ExecuteAgentResult {
  text: string
  /** Host-owned response state to persist with the assistant row, never model instructions. */
  messageMetadata?: Record<string, unknown>
  finishReason?: string
  /**
   * How the tool-enabled turn ended, off the runtime's terminal frame, when
   * it reported one. A ceiling, a reply cut at the token limit or refused, or
   * a stop is returned rather than thrown, and a cut or refused reply still
   * carries `finishReason: "stop"`: a caller that acts on the run's work
   * checks `agentResultUnfinished` (`execution/capture-types.ts`), not the
   * finish reason alone.
   */
  turnOutcome?: TurnOutcome
  /** Which execution channel actually ran. */
  channel: ExecuteAgentChannel
  /** Whether the tool-enabled loop was used (true only on the sidecar channel). */
  toolsAvailable: boolean
  /**
   * Token usage when the channel reports it: the AI SDK's on the text channel,
   * the SDK result message's on the sidecar channel. Undefined otherwise.
   */
  usage?: ExecuteAgentUsage
  /**
   * The provider and model that served the turn, after any routing fallback.
   * Undefined when the channel did not name a model (the provider's own
   * default answered on the sidecar channel).
   */
  servedBy?: { providerId: string; modelId: string }
  /** Parsed object when `outputFormat` was requested and parsing succeeded. */
  object?: unknown
  /** Set (never thrown) when structured parsing failed. */
  parseError?: string
}

/**
 * Build the structured-output JSON instruction appended to the system prompt
 * when `outputFormat` is requested. Stringifies the schema for the model.
 */
function structuredInstruction(outputFormat: PluginAgentOutputFormat | undefined): string {
  if (!outputFormat) return ""
  let schemaText: string
  try {
    schemaText = JSON.stringify(outputFormat.schema, null, 2)
  } catch {
    schemaText = ""
  }
  return buildJsonInstruction(schemaText)
}

/** Join a base system prompt with optional append + structured instruction. */
export function composeSystem(
  base: string | undefined,
  ...extra: Array<string | undefined>
): string {
  return [base, ...extra].filter((s): s is string => Boolean(s && s.trim())).join("\n\n")
}

/**
 * Adapt a {@link PluginToolPermissionFn} into the capture layer's
 * `onPermissionRequest` responder (`approveTool` decision shape).
 */
function permissionResponderFor(
  canUseTool: PluginToolPermissionFn | undefined,
  signal: AbortSignal | undefined
) {
  // No responder means the existing UI/policy owns the request. The capture's
  // mandatory pre-tool gate can deny egress, but cannot invent consent.
  if (!canUseTool) return undefined
  return async (req: { toolName: string; input: Record<string, unknown> }) => {
    const decision = await canUseTool(req.toolName, req.input, { signal })
    return decision.behavior === "deny"
      ? { decision: "deny" as const, message: decision.message }
      : { decision: "allow" as const, updatedInput: decision.updatedInput }
  }
}

/**
 * Adapt a {@link PluginPostToolUseFn} into the capture layer's
 * `onToolResultReview` responder. The capture loop calls this once per tool
 * result — at the rewrite round-trip on the ai-sdk channel (where
 * `updatedToolOutput` is honored) or at observation otherwise (where it is
 * ignored). The single firing point lives in the capture loop so the hook is
 * never called twice for the same tool.
 */
function toolResultReviewResponderFor(
  onPostToolUse: PluginPostToolUseFn | undefined,
  signal: AbortSignal | undefined
) {
  if (!onPostToolUse) return undefined
  return async (req: {
    toolName: string
    input: Record<string, unknown>
    result: unknown
    isError: boolean
  }) => {
    const r = await onPostToolUse(
      { toolName: req.toolName, input: req.input, result: req.result, isError: req.isError },
      { ...(signal ? { signal } : {}) }
    )
    return { updatedToolOutput: r ? r.updatedToolOutput : undefined }
  }
}

export { EXECUTOR_FALLBACK_PROMPT } from "@/lib/agent/prompts/executor"

/**
 * Build a minimal in-memory `Character` from a config that has no
 * `characterId`. Mirrors `lib/squads/teammate/teammate-character.ts` — the
 * synthesised character is never persisted, it is handed straight to
 * `resolveSendOptions` as `BuildOptionsContext.character`. `fallbackSystemPrompt`
 * is the resolved {@link EXECUTOR_FALLBACK_PROMPT}, used only when the config
 * carries no system prompt.
 */
function synthesizeCharacter(config: ExecuteAgentConfig, fallbackSystemPrompt: string): Character {
  const ts = Date.now()
  return {
    id: "__plugin-agent__",
    name: "Plugin Agent",
    avatarColor: "oklch(0.6 0 0)",
    systemPrompt: config.systemPrompt?.trim() || fallbackSystemPrompt,
    createdAt: ts,
    updatedAt: ts,
    ...(config.model ? { model: config.model } : {}),
    ...(config.allowedTools && config.allowedTools.length > 0
      ? { allowedTools: [...config.allowedTools] }
      : {}),
    ...(config.mcpServerIds !== undefined ? { mcpServerIds: [...config.mcpServerIds] } : {}),
    ...(config.skillIds !== undefined ? { skillIds: [...config.skillIds] } : {}),
    ...(config.cwd ? { workingDir: config.cwd } : {}),
  }
}

/**
 * This config's own knobs as a capability grant, so they are applied inside
 * `resolveSendOptions` rather than patched onto its result. The caller's model
 * and provider head the model chain as one pair. With a `characterId`
 * `allowedTools` narrows the agent's surface; without one it already lives on
 * the synthesised character and is not repeated here.
 */
export function executeAgentConfigGrant(
  config: ExecuteAgentConfig,
  hasPersona: boolean
): AgentCapabilityGrantV1 | undefined {
  const grant: AgentCapabilityGrantV1 = {
    schemaVersion: AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
    source: config.grantSource ?? {
      kind: config.isDispatchedSubagent ? "subagent" : "automation",
    },
  }
  let touched = false
  if (config.model?.trim()) {
    grant.model = config.model.trim()
    touched = true
  }
  if (config.provider) {
    grant.provider = config.provider
    touched = true
  }
  if (hasPersona && config.allowedTools && config.allowedTools.length > 0) {
    grant.tools = { restrictTo: [...config.allowedTools] }
    touched = true
  }
  if (config.disallowedTools && config.disallowedTools.length > 0) {
    grant.tools = { ...grant.tools, deny: [...config.disallowedTools] }
    touched = true
  }
  if (hasPersona && config.mcpServerIds !== undefined) {
    grant.mcpServers = { only: [...config.mcpServerIds] }
    touched = true
  }
  if (hasPersona && config.skillIds !== undefined) {
    grant.skills = { only: [...config.skillIds] }
    touched = true
  }
  if (config.appendSystem?.trim()) {
    grant.instructions = [config.appendSystem.trim()]
    touched = true
  }
  if (typeof config.maxSteps === "number" && Number.isFinite(config.maxSteps)) {
    grant.maxTurns = Math.min(100, Math.max(1, Math.floor(config.maxSteps)))
    touched = true
  }
  return touched ? grant : undefined
}

function runGrants(
  config: ExecuteAgentConfig,
  hasPersona: boolean
): AgentCapabilityGrantV1[] | undefined {
  const own = executeAgentConfigGrant(config, hasPersona)
  const grants = [...(own ? [own] : []), ...(config.capabilityGrants ?? [])]
  return grants.length > 0 ? grants : undefined
}

/**
 * Retrieval inputs for the context an agent is bound to: its knowledge bases
 * (and the grants' additions) and its twin. The resolver still decides whether
 * to inject; this only hands it the query, mirroring what the chat composer
 * does, and the twin the shared vector leg when one is configured. `{}` when
 * nothing is bound. Without a vector leg both search by keyword.
 */
export async function buildAgentBoundContext(
  prompt: string,
  character: Character,
  grants: readonly AgentCapabilityGrantV1[] | undefined
): Promise<{
  retrievalUserMessage?: string
  twinDeps?: import("@/types/modules/ports/retrieval-runtime").TwinRuntimeDepsForBuild
  twinUserMessage?: string
}> {
  const grantKnowledge = foldCapabilityGrants(grants)?.knowledgeBases?.add ?? []
  const hasKnowledge = (character.knowledgeBaseIds?.length ?? 0) > 0 || grantKnowledge.length > 0
  const hasTwin = Boolean(character.twinId)
  if (!prompt.trim() || (!hasKnowledge && !hasTwin)) return {}
  // The shared retrieval adapters, through the port the retrieval module provides.
  const deps = hasTwin
    ? await import("@/lib/modules/ports")
        .then(({ loadPort }) => loadPort("retrieval-runtime"))
        .then((retrieval) => retrieval?.vectorDeps())
        .catch(() => undefined)
    : undefined
  return {
    ...(hasKnowledge ? { retrievalUserMessage: prompt } : {}),
    ...(hasTwin ? { twinUserMessage: prompt, ...(deps ? { twinDeps: deps } : {}) } : {}),
  }
}

/**
 * Run one tool-enabled turn through the desktop sidecar. Creates a fresh
 * ephemeral session (the sidecar tracks one in-flight query per session id),
 * resolves the full send options, drives `runAndCaptureAssistantReply`, and
 * tears the session down afterwards — exactly the path the `agent.turn`
 * workflow node and teammate dispatch already use, now sanctioned for plugins.
 */
async function runToolEnabledStandalone(
  prompt: string,
  config: ExecuteAgentConfig,
  /** Answer in text only, under exactly this system prompt. */
  textOnly?: { system: string | undefined }
): Promise<{
  text: string
  usage?: ExecuteAgentUsage
  servedBy?: ExecuteAgentResult["servedBy"]
  finishReason?: string
  turnOutcome?: TurnOutcome
}> {
  const [
    { resolveCharacterById },
    sessionsDb,
    settingsDb,
    buildOpts,
    runner,
    { registerDispatchContext, clearDispatchContext, clearResolvedPermissionCeiling },
  ] = await Promise.all([
    import("@/lib/db/characters"),
    import("@/lib/db/sessions"),
    import("@/lib/db/settings"),
    import("@/lib/claude/build-options"),
    import("@/lib/ai/agent/execution/run-and-capture"),
    import("@/lib/ai/agent/execution/delegation/dispatch-context-registry"),
  ])

  // Persistent-session mode (Package D): reuse an existing ChatSession and do
  // not delete it; resume continuity flows through its `engineSession` pointer.
  const persistent = typeof config.sessionId === "string" && config.sessionId.length > 0
  const existingRow = persistent ? await sessionsDb.getSession(config.sessionId!) : undefined
  if (persistent && !existingRow) {
    throw new Error(`executeAgent: session "${config.sessionId}" not found`)
  }

  let character: Character
  const characterId = config.characterId ?? existingRow?.characterId
  const capabilityGrants = runGrants(config, Boolean(characterId))
  if (characterId) {
    const resolved = await resolveCharacterById(characterId)
    if (!resolved) {
      throw new Error(`executeAgent: character "${characterId}" not found`)
    }
    character = resolved
  } else {
    const fallback = config.systemPrompt?.trim()
      ? ""
      : (await resolvePromptAsync(EXECUTOR_FALLBACK_PROMPT)).text
    character = synthesizeCharacter(config, fallback)
  }

  const { remoteWorkspaceExecutionContext, assertSessionRemoteWorkspace } =
    await import("@/lib/workspace/remote-workspace-inheritance")
  const remoteWorkspace = config.remoteWorkspace
  // Named here because a session created without a workspace is filed under the
  // one that is open, and nothing later can tell that from a choice.
  const workspaceId = await runWorkspaceId(config)
  const session =
    existingRow ??
    (await sessionsDb.createSession({
      title: "Plugin Agent",
      programmaticCreator: "plugin-agent-executor",
      characterId: character.id,
      ...(workspaceId ? { projectId: workspaceId } : {}),
      ...(await helperDesktopLimit(config.approvalRoute?.parentSessionId)),
      // A child of a conversation in a remote folder works in that folder: its
      // session carries the binding and no local directory.
      ...(remoteWorkspace
        ? { executionContext: remoteWorkspaceExecutionContext(remoteWorkspace) }
        : config.cwd
          ? { workingDir: config.cwd }
          : {}),
    }))
  // Fail closed: a reused session that lost the binding would run locally.
  if (remoteWorkspace) assertSessionRemoteWorkspace(session, remoteWorkspace)
  // Register this run's nesting context by its session id BEFORE the send, so
  // a `dispatch_agent` call the subagent makes mid-run resolves its depth/chain.
  if (config.dispatchContext) {
    registerDispatchContext(session.id, config.dispatchContext)
  }
  // Register the approval route BEFORE the send so even the run's first
  // permission ask re-buckets into the parent session (no race window).
  if (config.approvalRoute) {
    const { registerSubagentApprovalRoute } =
      await import("@/lib/ai/agent/execution/delegation/subagent-approval-routes")
    registerSubagentApprovalRoute(session.id, config.approvalRoute)
  }
  let releaseRemoteWorkspace: (() => Promise<void>) | undefined
  let childRunId: string | undefined
  let childFailed = true
  try {
    let executionIdentity = config.executionIdentity
    const route = config.approvalRoute
    // The dispatch job belongs to the parent chat. Its ephemeral worker must
    // present a run owned by its own session at the tool IPC boundary.
    if (!persistent && config.isDispatchedSubagent && route && executionIdentity) {
      const expected = `execution:job:${route.runId}`
      const { resolveExecutingRun, startToolExecutionRun } =
        await import("@/lib/execution/acting-authority")
      const job = await resolveExecutingRun(route.parentSessionId, expected)
      if (
        executionIdentity.runId !== expected ||
        (executionIdentity.sessionId && executionIdentity.sessionId !== route.parentSessionId) ||
        !job ||
        job.kind !== "job" ||
        !job.actingIdentity
      ) {
        throw new Error("executeAgent: invalid dispatch job identity")
      }
      const child = await startToolExecutionRun(session.id, {
        parentRunId: job.id,
        title: route.subagentId,
      })
      childRunId = child.id
      if (child.actingIdentity?.rootRunId !== job.actingIdentity.rootRunId) {
        throw new Error("executeAgent: dispatch root changed")
      }
      const { bindRemoteWorkflowChild } = await import("@/lib/task-workspace/remote-workflow")
      releaseRemoteWorkspace = await bindRemoteWorkflowChild(
        route.parentSessionId,
        job.id,
        session.id,
        child.id
      )
      executionIdentity = { runId: child.id, sessionId: session.id }
    }
    const appSettings = await settingsDb.getSettings().catch(() => undefined)
    const baseSessionRow = (await sessionsDb.getSession(session.id)) ?? session
    // `effort` sits at the head of the resolver's effort chain, so the run's
    // own dial (a subagent definition's `effort`) wins over the session and
    // character defaults. In-memory only: a reused session keeps its own.
    // Inherit parent resolved ceiling (including sandboxEnabled / sandboxTier /
    // sandboxPolicy / projectId / environment) when running as a dispatched
    // subagent so children can never escape parent isolation boundaries (AGT02).
    const { getResolvedPermissionCeiling } =
      await import("@/lib/ai/agent/execution/delegation/dispatch-context-registry")
    const { deriveExternalSessionPermission } =
      await import("@/lib/ai/agent/external/policy/permission-cascade")
    const parentRecordedCeiling = config.approvalRoute?.parentSessionId
      ? getResolvedPermissionCeiling(config.approvalRoute.parentSessionId)
      : undefined
    const effectiveCeiling:
      | import("@/lib/ai/agent/external/policy/permission-cascade").ResolvedSessionCeiling
      | undefined =
      parentRecordedCeiling && config.permissionCeiling
        ? deriveExternalSessionPermission(parentRecordedCeiling, config.permissionCeiling)
        : (parentRecordedCeiling ?? config.permissionCeiling)

    const inheritedProjectId = effectiveCeiling?.projectId
    const inheritedEnvironment = effectiveCeiling?.environment
    const sessionRow = {
      ...baseSessionRow,
      ...(config.effort ? { effort: config.effort } : {}),
      ...(effectiveCeiling?.sandboxEnabled ? { sandboxEnabled: true } : {}),
      ...(effectiveCeiling?.sandboxTier ? { sandboxTier: effectiveCeiling.sandboxTier } : {}),
      ...(inheritedProjectId && !baseSessionRow.projectId ? { projectId: inheritedProjectId } : {}),
      ...((inheritedProjectId || inheritedEnvironment) && baseSessionRow.executionContext
        ? {
            executionContext: {
              ...baseSessionRow.executionContext,
              ...(inheritedProjectId && !baseSessionRow.executionContext.projectId
                ? { projectId: inheritedProjectId }
                : {}),
              ...(inheritedEnvironment && !baseSessionRow.executionContext.environment
                ? { environment: inheritedEnvironment }
                : {}),
            },
          }
        : {}),
    }
    // Agent-bound retrieval: the agent's own knowledge bases (plus any a grant
    // attached) and its twin. Built only when something is bound, so an
    // unbound run pays no vector-store handshake. User-level long-term memory
    // stays a chat-surface feature and is not recalled here.
    const boundContext = textOnly
      ? {}
      : await buildAgentBoundContext(prompt, character, capabilityGrants)
    const sendOptions = await buildOpts.resolveSendOptions({
      ...(executionIdentity ? { executionIdentity } : {}),
      session: sessionRow,
      character,
      appSettings: appSettings ?? null,
      ...boundContext,
      ...(config.knowledgeAccess ? { knowledgeAccess: config.knowledgeAccess } : {}),
      ...(config.dispatchContext ? { dispatchContext: config.dispatchContext } : {}),
      ...(config.isDispatchedSubagent ? { isDispatchedSubagent: true } : {}),
      ...(effectiveCeiling ? { permissionCeiling: effectiveCeiling } : {}),
      ...(config.capabilityGrants ? { capabilityGrants: config.capabilityGrants } : {}),
      ...(typeof config.temperature === "number" && Number.isFinite(config.temperature)
        ? { temperature: config.temperature }
        : {}),
      ...(executeAgentConfigGrant(config, Boolean(characterId))
        ? { ownOptionGrants: [executeAgentConfigGrant(config, Boolean(characterId))!] }
        : {}),
      ...(config.additionalDirectories?.length && !remoteWorkspace
        ? { bundleRoots: config.additionalDirectories }
        : {}),
      routingSurface: "agent",
      routingContextHint: { promptText: prompt },
    })
    if (config.isDispatchedSubagent) {
      sendOptions.agentKind = "subagent"
      if (config.approvalRoute) sendOptions.agentRef = config.approvalRoute.subagentId
    }
    // The structured-output instruction rides `appendSystemPrompt` after the
    // grant's fragments (before any dynamic tail) so the resolved character/skill
    // blocks and Anthropic cache breakpoint both survive.
    const structured = structuredInstruction(config.outputFormat)
    if (structured) {
      const existingAppend = sendOptions.appendSystemPrompt ?? ""
      const dynTail = sendOptions.dynamicSystemPrompt
      if (dynTail && existingAppend.endsWith(dynTail)) {
        const head = existingAppend.slice(0, existingAppend.length - dynTail.length).trim()
        sendOptions.appendSystemPrompt = head
          ? `${head}\n\n${structured}\n\n${dynTail}`
          : `${structured}\n\n${dynTail}`
      } else {
        const appended = composeSystem(sendOptions.appendSystemPrompt, structured)
        if (appended) sendOptions.appendSystemPrompt = appended
      }
    }
    if (textOnly) {
      const { TEXT_ONLY_TURN } = await import("@/lib/ai/headless-turn-llm-client")
      Object.assign(sendOptions, TEXT_ONLY_TURN)
      if (textOnly.system) {
        sendOptions.systemPrompt = textOnly.system
        delete sendOptions.appendSystemPrompt
        delete sendOptions.dynamicSystemPrompt
      }
    }
    if (
      !hasNoLeakingPiiDeep({
        prompt,
        systemPrompt: sendOptions.systemPrompt,
        appendSystemPrompt: sendOptions.appendSystemPrompt,
      })
    ) {
      throw new Error("executeAgent: outbound agent prompt rejected by the PII gate")
    }

    // PostToolUse hook: opt into the sidecar tool-result review round-trip so
    // the ai-sdk channel can REWRITE tool output before the model sees it. The
    // capture loop fires `onPostToolUse` exactly once per tool (review on the
    // ai-sdk channel, observation otherwise).
    const onToolResultReview = toolResultReviewResponderFor(
      config.onPostToolUse,
      config.abortSignal
    )
    if (config.onPostToolUse) {
      ;(sendOptions as Record<string, unknown>).toolResultReviewEnabled = true
    }

    if (config.accounting?.traceparent) sendOptions.traceparent = config.accounting.traceparent

    const { readCallerSession } = await import("@/lib/execution/run-tree")
    const { result, options: answeredOptions } = await runRoutedCapture({
      sessionId: session.id,
      options: sendOptions,
      settings: appSettings,
      surface: "agent-executor",
      session: sessionRow,
      character,
      temperature: config.temperature,
      capture: {
        signal: config.abortSignal,
        ...(config.onExecutorStarted ? { onExecutorStarted: config.onExecutorStarted } : {}),
        preserveBudgetEvidence: config.isDispatchedSubagent === true,
        ...(typeof config.timeoutMs === "number" || config.isDispatchedSubagent
          ? { timeoutMs: config.timeoutMs ?? 0 }
          : {}),
        ...(config.onEvent ? { onEvent: config.onEvent } : {}),
        ...(config.accounting ? { onModelCall: config.accounting.onModelCall } : {}),
        execution: {
          kind: "subagent",
          label: `Subagent ${session.id.slice(0, 8)}`,
          ...(session.projectId ? { projectId: session.projectId } : {}),
          ...(config.approvalRoute
            ? {
                dispatchRunId: config.approvalRoute.runId,
                ...(config.approvalRoute.backgrounded
                  ? {}
                  : { calledFrom: config.approvalRoute.parentSessionId }),
              }
            : {
                calledFrom:
                  config.calledFrom === undefined
                    ? await readCallerSession(config.parentRunId ?? config.executionIdentity?.runId)
                    : (config.calledFrom ?? undefined),
              }),
        },
        onPermissionRequest: permissionResponderFor(config.canUseTool, config.abortSignal),
        ...(onToolResultReview ? { onToolResultReview } : {}),
      },
      send: (options, capture) =>
        runner.runAndCaptureAssistantReply(
          session.id,
          prompt,
          config.accounting ? claimedTurn(session.id, options) : options,
          capture
        ),
    })
    // Point the persistent session at the answering rail's conversation so its
    // next send resumes it (resolveSendOptions reads it as resumeSessionId).
    if (persistent && result.sdkSessionId) {
      const { sidecarEngineOfOptions } = await import("@/lib/chat/engine-session")
      await sessionsDb
        .recordSidecarConversation(
          session.id,
          sidecarEngineOfOptions(answeredOptions),
          result.sdkSessionId
        )
        .catch(() => undefined)
    }
    // Surface usage (best-effort) for the caller's result and trace. The SDK
    // result carries it at `session_ended`.
    if (releaseRemoteWorkspace) {
      const release = releaseRemoteWorkspace
      releaseRemoteWorkspace = undefined
      await release()
    }
    childFailed = capturedTurnUnfinished(result) !== null
    const usage = result.usage
      ? sidecarUsage(result.usage, turnCostAuthority(answeredOptions))
      : undefined
    const servedBy =
      answeredOptions.provider && answeredOptions.model
        ? { providerId: answeredOptions.provider, modelId: answeredOptions.model }
        : undefined
    return {
      text: [result.text, result.budgetContinuationContext].filter(Boolean).join("\n\n"),
      ...(usage ? { usage } : {}),
      ...(servedBy ? { servedBy } : {}),
      ...(result.resultSubtype
        ? { finishReason: result.resultSubtype === "success" ? "stop" : result.resultSubtype }
        : {}),
      ...(result.turnOutcome ? { turnOutcome: result.turnOutcome } : {}),
    }
  } finally {
    if (config.dispatchContext) clearDispatchContext(session.id)
    if (config.approvalRoute) {
      // Clear AFTER the run settles; the drain's `permission_interrupted` for
      // orphaned asks re-buckets via the store's requestId fallback scan, so a
      // cleared route never strands the interrupt marker.
      void import("@/lib/ai/agent/execution/delegation/subagent-approval-routes")
        .then(({ clearSubagentApprovalRoute }) => clearSubagentApprovalRoute(session.id))
        .catch(() => undefined)
    }
    // Drop the ceiling resolveSendOptions deposited for this run's session id so
    // a re-used ephemeral id never inherits a stale ceiling.
    clearResolvedPermissionCeiling(session.id)
    const { forgetContextSessionState } =
      await import("@/lib/ai/agent/execution/contributions/context-session-state")
    forgetContextSessionState(session.id)
    // Ephemeral sessions are torn down; persistent ones survive for resume.
    if (!persistent) {
      // The one-shot runtime must reap its tools too; deleting its DB row is
      // not executor-stop evidence. Persistent conversations keep their loop.
      void import("@/lib/ai/agent/execution/sidecar-client")
        .then(({ closeSession }) => closeSession(session.id))
        .catch(() => undefined)
      // Join the cascade before callers can close or replace the turn database.
      await sessionsDb.deleteSession(session.id).catch(() => undefined)
    }
    if (releaseRemoteWorkspace) await releaseRemoteWorkspace().catch(() => undefined)
    if (childRunId) {
      const { finishToolExecutionRun } = await import("@/lib/execution/acting-authority")
      await finishToolExecutionRun(
        childRunId,
        config.abortSignal?.aborted ? "cancelled" : childFailed
      )
    }
  }
}

/**
 * Agent rail (ADR-0090 Phase 6): the tool-enabled sidecar turn, exported so
 * `AgentExecutionService` consumes the SAME body executeAgent always ran —
 * one implementation, two entrances during migration.
 */
export async function runAgentRail(
  prompt: string,
  config: ExecuteAgentConfig
): Promise<ExecuteAgentResult> {
  const { text, usage, servedBy, finishReason, turnOutcome } = await runToolEnabledStandalone(
    prompt,
    config
  )
  return {
    text,
    finishReason: finishReason ?? "stop",
    ...(turnOutcome ? { turnOutcome } : {}),
    channel: "sidecar",
    toolsAvailable: true,
    ...(usage ? { usage } : {}),
    ...(servedBy ? { servedBy } : {}),
    ...finalizeStructured(text, config.outputFormat),
  }
}

export async function executeAgent(
  prompt: string,
  config: ExecuteAgentConfig = {}
): Promise<ExecuteAgentResult> {
  // ADR-0090: the unified service is THE authority — one resolver decision,
  // fail-closed hard capabilities (fail-before-spend), and an explicit-only
  // completion fallback that carries `degradedReason`. The rails it runs are
  // the bodies this function used to inline (`runAgentRail` /
  // `runCompletionRail`), so this is a delegation, not a second path.
  //
  // The environment comes from the host profile, not from `isTauri()`: this
  // function is what Squad leads and teammates run through, and on the
  // headless brain the old `{ isTauri: false, isHeadlessHost: false }` made
  // every one of them a host-less web renderer that degraded to a tool-less
  // completion.
  const [{ executeAgentTurn }, { resolveAgentExecutionEnvironment }] = await Promise.all([
    import("@/lib/ai/agent/execution/agent-execution-service"),
    import("@/lib/ai/agent/execution/host-environment"),
  ])
  return executeAgentTurn(prompt, config, resolveAgentExecutionEnvironment())
}

/**
 * Completion (text) rail: a single `streamText` completion with the resolved
 * provider. Exported for `AgentExecutionService` — same body as always.
 */
export async function runCompletionRail(
  prompt: string,
  config: ExecuteAgentConfig = {}
): Promise<ExecuteAgentResult> {
  let hostAnswers = false
  try {
    return await completeOnRail(prompt, config, () => {
      hostAnswers = true
    })
  } finally {
    // The call ran in this process, so it is over however it settled: an abort
    // rejects it. A host turn can outlive its caller and proves its own end.
    if (!hostAnswers) config.onExecutorStarted?.(Promise.resolve())
  }
}

async function completeOnRail(
  prompt: string,
  config: ExecuteAgentConfig,
  onHostTurn: () => void
): Promise<ExecuteAgentResult> {
  const explicitPersonalContent = Boolean(
    config.personalMarks?.length ||
    config.priorMessages?.some(
      (message) =>
        Array.isArray(message.metadata?.personalMarks) && message.metadata.personalMarks.length > 0
    )
  )
  let credentialContext: import("@/lib/execution/personal-credential").PersonalCredentialContext = {
    ...(config.executionIdentity?.runId
      ? config.executionIdentity.sessionId
        ? { sessionId: config.executionIdentity.sessionId }
        : {}
      : config.sessionId
        ? { sessionId: config.sessionId }
        : {}),
    ...(config.executionIdentity?.runId ? { executionRunId: config.executionIdentity.runId } : {}),
    ...(explicitPersonalContent ? { personalEgressBlocked: true as const } : {}),
  }
  if (!config.executionIdentity?.runId && config.sessionId) {
    try {
      const { resolveExecutingRun } = await import("@/lib/execution/acting-authority")
      const consuming = await resolveExecutingRun(config.sessionId)
      if (consuming) credentialContext = { ...credentialContext, executionRunId: consuming.id }
    } catch {
      /* No proven consuming run remains compatible unless content is marked. */
    }
  }
  const { personalEgressOptionsSource } = await import("@/lib/execution/personal-egress")
  const producer = personalEgressOptionsSource(config)
  if (producer) {
    const { bindPersonalOperationSources } = await import("@/lib/execution/personal-operation")
    bindPersonalOperationSources(credentialContext, [producer])
  }
  // Stored-history builders
  // materialize legacy marks before flattening; keep those marks effective at
  // this final boundary, including routing/ledger prompts and later retries.
  if (config.priorMessages?.length) {
    const projected = withholdForReaders(
      config.priorMessages.map((message, index) => ({
        ...message,
        id: `completion-history:${index}`,
      })),
      []
    )
    config = { ...config, priorMessages: projected.messages }
  }
  // Renderer callers share one already-hydrated settings store. Reading that
  // in-memory snapshot here closes every public Agent entrypoint without
  // adding a Dexie/network operation or threading the same tuple through each
  // plugin, dispatch, plan, team, and external-bridge adapter.
  // Lifecycle hooks: this degraded text-only rail is NOT covered by
  // settings.json hooks. It exists precisely because the sidecar is
  // unavailable (web / mobile), and the sidecar is where SDK-native hooks are
  // registered — so there is nothing to fire against here. Deliberate: see the
  // Hooks settings coverage list.
  const liveSettings = await import("@/stores/settings")
    .then(({ useSettingsStore }) => useSettingsStore.getState().settings)
    .catch(() => undefined)
  // The agent a caller named still speaks on this rail: its prompt, model and
  // provider stand in wherever the caller left them unset, and the grants'
  // model and instruction fragments apply as they would on the tool rail, and
  // so do the skills they name, as text. Tools and MCP servers need the sidecar
  // and are not offered here.
  let persona: Character | undefined
  if (config.characterId) {
    const { resolveCharacterById } = await import("@/lib/db/characters")
    persona = await resolveCharacterById(config.characterId)
    if (!persona) throw new Error(`executeAgent: character "${config.characterId}" not found`)
  }
  const asked = config
  const railGrant = foldCapabilityGrants(runGrants(config, Boolean(persona)))
  config = {
    ...config,
    systemPrompt: config.systemPrompt ?? persona?.systemPrompt,
    effort: railGrant?.effort ?? config.effort,
  }
  const railInstructions = railGrant?.instructions?.join("\n\n")
  const settings = {
    ...liveSettings,
    ...(config.defaultProvider
      ? { defaultProvider: config.defaultProvider, defaultModel: config.defaultModel }
      : {}),
    providerSettings: config.providerSettings ?? liveSettings?.providerSettings,
    customProviders: config.customProviders ?? liveSettings?.customProviders,
    modelMappings: config.modelMappings ?? liveSettings?.modelMappings,
    routingConfig: config.routingConfig ?? liveSettings?.routingConfig,
    autoRouting: config.autoRouting ?? liveSettings?.autoRouting,
  } as AppSettings
  const { autoRouting, routingConfig } = settings

  // The run starts from the same pair as a chat turn.
  if (!resolveAppDefaultModel(settings).provider) {
    await ensureProviderSignIns(settings.customProviders)
  }
  const selection = resolveEffectiveBuiltInModelSelection({
    overrides: [{ model: railGrant?.model, provider: railGrant?.provider }],
    character: persona,
    appSettings: settings,
    ...resolveDerivedDefault(providerAvailabilityContext(settings)),
  })
  if (selection.unconfigured) throw modelNotChosenError()
  // The provider somebody named, as opposed to the default or one found for the model.
  const namedProvider =
    railGrant?.model || railGrant?.provider ? railGrant.provider : persona?.providerId
  const { autoRequested, alias: aliasRequested } = selection
  const providerVisiblePayload: Record<string, unknown> = {}
  const railSkills = railGrant?.skills?.add?.length
    ? await (
        await import("@/lib/skills/chosen-skill-bodies")
      ).readChosenSkillBodies(railGrant.skills, {
        sessionId: credentialContext.sessionId,
        executionRunId: credentialContext.executionRunId,
        scope: { projectId: await runWorkspaceId(config) },
      })
    : undefined
  const system = composeSystem(
    config.systemPrompt,
    railInstructions,
    railSkills?.text,
    structuredInstruction(config.outputFormat)
  )
  if (config.priorMessages && config.priorMessages.length > 0) {
    // System content travels in the top-level instructions option — AI SDK 7
    // rejects `{ role: "system" }` inside `messages`, and `priorMessages` is an
    // arbitrary caller-supplied history that may lead with one.
    Object.assign(
      providerVisiblePayload,
      partitionPrompt(
        [
          ...config.priorMessages.map((message) => ({
            role: message.role,
            content: message.content,
          })),
          { role: "user", content: prompt },
        ] as ModelMessage[],
        system
      )
    )
  } else {
    providerVisiblePayload.prompt = prompt
    if (system) providerVisiblePayload.system = system
  }
  // Gates the exact payload handed to the provider, instructions included.
  if (!hasNoLeakingPiiDeep(providerVisiblePayload)) {
    throw new Error("executeAgent: outbound prompt rejected by the PII gate")
  }
  if (railSkills) {
    const { countDeliveredSkills } = await import("@/lib/skills/usage")
    const runId = credentialContext.executionRunId
    void countDeliveredSkills({ sessionId: runId ?? "", turnId: runId }, railSkills.skillIds).catch(
      () => undefined
    )
  }

  // A concrete provider/model is a hard manual selection.
  let manualSelection: { providerId: string; modelId: string } | undefined
  if (!autoRequested && !aliasRequested) {
    const { provider: providerId } = selection
    const modelId = resolveModelForBuiltInProvider(
      providerId,
      selection.model,
      settings.providerSettings,
      settings.customProviders
    )
    if (!modelId) throw new Error(`executeAgent: provider "${providerId}" has no model`)
    manualSelection = { providerId, modelId }
  }

  // An Anthropic key is used here directly; without one the agent host answers,
  // on Claude Code and its sign-in.
  const keyedHere: BuiltinEngine | undefined = hasOwnKey(settings.providerSettings?.anthropic)
    ? "ai-sdk"
    : undefined
  const engine = buildRoutingEngine(settings, {
    overrides: { getCredential: (id) => credentialState(settings, id, { engine: keyedHere }) },
  })
  if (routingConfig) applyCircuitBreakerSettings(routingConfig)
  const basePolicy = autoRouting?.dataPolicy
  const dataPolicy = namedProvider
    ? {
        locality: basePolicy?.locality ?? ("any" as const),
        allowedProviderIds: basePolicy?.allowedProviderIds?.includes(namedProvider)
          ? [namedProvider]
          : basePolicy?.allowedProviderIds
            ? []
            : [namedProvider],
        ...(basePolicy?.excludedProviderIds
          ? { excludedProviderIds: basePolicy.excludedProviderIds }
          : {}),
      }
    : basePolicy
  const ledgerText = [
    ...(config.priorMessages ?? []).map((message) => message.content),
    prompt,
  ].join("\n")
  const plan = await engine.planRoute({
    surface: "agent",
    selection: autoRequested
      ? { kind: "auto" }
      : aliasRequested
        ? { kind: "alias", alias: aliasRequested }
        : { kind: "manual", ...manualSelection! },
    promptText: prompt,
    estimatedInputTokens: estimateCJKTokenCount(ledgerText) + estimateCJKTokenCount(system ?? ""),
    taskHints: {
      // What the run config already knows: transcript depth when the caller
      // carried one (text-channel multi-turn), fenced code in the task prompt,
      // the configured tool surface, and the run's own effort dial.
      ...(config.priorMessages ? { messageCount: config.priorMessages.length } : {}),
      hasCode: /```/.test(prompt),
      toolCount: (config.tools?.length ?? 0) + (config.allowedTools?.length ?? 0),
      ...(config.effort ? { requestedEffort: config.effort } : {}),
    },
    requirements: {
      streaming: true,
      structuredOutput: Boolean(config.outputFormat),
    },
    sessionId: config.sessionId,
    ...routingPolicy(settings),
    dataPolicy,
  })
  // Every routing attempt is its own reservation (ADR-0188 D27): the surface
  // is `agentsWorkflows`, and off — the default — no lease is taken and the
  // request below is exactly what it was.
  const { beginLedgeredGeneration, usageOfResult } = await import("@/lib/ai/ledgered-model-call")
  const operationId = `completion:${globalThis.crypto.randomUUID()}`
  const sessionId = config.sessionId ?? operationId
  const snapshot = createProviderSettingsSnapshot({
    defaultProvider: undefined,
    providerSettings: settings.providerSettings as ExecuteAgentConfig["providerSettings"],
    customProviders: settings.customProviders as ExecuteAgentConfig["customProviders"],
  })

  /**
   * Whether the agent host can answer for a provider this process has no key
   * for: a subscription account and a key the Host holds never leave it. A turn
   * there takes one prompt, and its egress is not fenced per request.
   */
  const hostCanAnswer = async (providerId: string): Promise<boolean> => {
    if (explicitPersonalContent || config.priorMessages?.length) return false
    const { agentHostAvailable, resolveAgentExecutionEnvironment } =
      await import("@/lib/ai/agent/execution/host-environment")
    if (!agentHostAvailable(resolveAgentExecutionEnvironment())) return false
    await ensureProviderSignIns(settings.customProviders)
    return getProviderAvailability(providerId, settings).status !== "needs_setup"
  }
  const answerOnHost = async (
    candidate: { providerId: string; modelId: string },
    { commit, recordedElsewhere }: RoutedAttempt
  ): Promise<ExecuteAgentResult> => {
    onHostTurn()
    recordedElsewhere()
    const { text, usage, servedBy, finishReason, turnOutcome } = await runToolEnabledStandalone(
      prompt,
      {
        ...asked,
        // Its own conversation: this turn must not become the one a chat resumes.
        sessionId: undefined,
        model: candidate.modelId,
        provider: candidate.providerId,
        // The pair is settled, so a grant that asked for an alias asks no more,
        // and the skills it names are already in `system`.
        capabilityGrants: asked.capabilityGrants?.map(
          ({ model: _model, provider: _provider, skills: _skills, ...grant }) => grant
        ),
        onEvent: (event) => {
          if (event.type === "text-delta" && event.delta) {
            commit("text-delta")
            config.onDelta?.(event.delta)
          }
          config.onEvent?.(event)
        },
      },
      { system }
    )
    return {
      text,
      finishReason: finishReason ?? "stop",
      ...(turnOutcome ? { turnOutcome } : {}),
      channel: "sidecar",
      toolsAvailable: false,
      ...(usage ? { usage } : {}),
      servedBy: servedBy ?? candidate,
      ...finalizeStructured(text, config.outputFormat),
    }
  }

  const attempt = async (
    candidate: { providerId: string; modelId: string },
    routed: RoutedAttempt
  ): Promise<ExecuteAgentResult> => {
    const attemptController = new AbortController()
    const attemptSignal = config.abortSignal
      ? AbortSignal.any([config.abortSignal, attemptController.signal])
      : attemptController.signal
    const semanticContext = { operationId, sessionId, signal: attemptSignal, credentialContext }
    let lease: import("@/lib/ai/ledgered-model-call").LedgeredGenerationLease | null = null
    let budget: import("@/lib/execution/run-budget-rail").RailBudget | undefined
    let sent = false
    let streamed = false
    let metered: import("@/lib/execution/run-budget-rail").MeteredUsage | undefined
    let billed: ReturnType<typeof usageOfResult> = null
    let sentAt = 0
    let answered = false
    try {
      const resolution = resolveFeatureProvider(
        {
          featureId: "plugin-agent-executor",
          routeProfile: "general-text",
          selectionMode: "explicit-provider",
          providerId: candidate.providerId,
          fallbackMode: "none",
        },
        snapshot
      )
      if (
        resolution.kind === "resolved"
          ? !canSignIn(resolution)
          : resolution.code === "missing_credential"
      ) {
        if (await hostCanAnswer(candidate.providerId)) return await answerOnHost(candidate, routed)
        throw new ProviderResolutionError({
          reason: `Provider "${candidate.providerId}" has no API key on this device.`,
          code: "missing_credential",
          nextAction: "add_api_key",
          providerId: candidate.providerId,
        })
      }
      if (resolution.kind !== "resolved") throw new ProviderResolutionError(resolution)
      routed.signsInWith({ key: resolution.apiKey })
      const [{ streamText }, { createFeatureProviderModel }] = await Promise.all([
        import("ai"),
        import("@/lib/ai/provider-consumption"),
      ])
      const model = createFeatureProviderModel({
        ...resolution,
        model: candidate.modelId,
      })
      const { applyParameterDefaults, buildProviderAttemptModelParams } =
        await import("@/lib/ai/providers/provider-attempt-options")
      const modelParams = applyParameterDefaults(
        buildProviderAttemptModelParams(candidate.providerId, candidate.modelId, settings),
        plan.parameterDefaults,
        { ...candidate, settings }
      )
      // A ledger refusal terminates the request before any provider dispatch.
      lease = await beginLedgeredGeneration({
        binding: {
          surface: "agentsWorkflows",
          origin: config.ledger?.origin ?? "agent",
          featureId: config.ledger?.featureId ?? "agent-executor",
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          workspaceId: config.ledger?.workspaceId ?? null,
        },
        prompt: ledgerText,
        system,
        maxOutputTokens:
          typeof modelParams?.maxOutputTokens === "number"
            ? modelParams.maxOutputTokens
            : undefined,
        // Without a loaded settings store the seam reads its own host's row.
        ...(liveSettings ? { settings } : {}),
      })
      const options: Record<string, unknown> = {
        model,
        ...modelParams,
        ...providerVisiblePayload,
        // This rail is the web/mobile fallback: keep a failed or stopped stream
        // from leaking the SDK's tracing promise (see webview-safe-telemetry).
        telemetry: webviewSafeTelemetry(),
        // A ledgered attempt: no hidden SDK retries, and the reserved output bound.
        ...(lease ? lease.options : {}),
      }
      const supportsSampling =
        resolution.protocol !== "anthropic" ||
        claude55CapabilitiesForModel(candidate.modelId)?.supportsSampling !== false
      if (
        supportsSampling &&
        typeof config.temperature === "number" &&
        Number.isFinite(config.temperature)
      ) {
        options.temperature = config.temperature
      }
      if (config.effort) options.reasoning = config.effort
      options.abortSignal = attemptSignal
      // ADR-0243: this one model step reserves from its run tree's ledger.
      const { beginRailBudget } = await import("@/lib/execution/run-budget-rail")
      budget = await beginRailBudget(
        config.executionIdentity?.runId,
        { providerId: candidate.providerId, modelId: candidate.modelId },
        { signal: attemptSignal, ...(liveSettings ? { pricing: { settings } } : {}) }
      )
      if (budget) {
        options.abortSignal = budget.signal
        if (budget.tokens !== undefined) {
          // The hold's tokens pay for the prompt as well as the answer.
          const { estimateTokens } = await import("@cognia/router-fusion")
          const left = budget.tokens - estimateTokens(`${system ?? ""}\n${ledgerText}`)
          // Not sent: the catch below settles the hold at nothing.
          if (left < 1) {
            const { RunBudgetError } = await import("@/lib/execution/run-ledger")
            throw new RunBudgetError("budget_exhausted")
          }
          options.maxOutputTokens = Math.max(
            1,
            Math.min(Number(options.maxOutputTokens ?? Infinity), Math.floor(left))
          )
        }
      }

      // This rail makes exactly one model step and exposes no tools. Gate that
      // step before dispatch so a policy refusal cannot become a provider retry.
      await decideAgentTurn(
        { sessionId, step: 0 },
        semanticContext,
        config.canUseTool
          ? async (verdict) => {
              const answer = await config.canUseTool!(
                "agent.turn.decide",
                { step: 0, reason: verdict.reason },
                { signal: config.abortSignal }
              )
              return answer.behavior === "allow"
            }
          : undefined
      )
      const terminal = createTextStreamTerminal()
      options.onError = terminal.onError
      const signal = budget?.signal ?? attemptSignal
      signal.throwIfAborted()
      sent = true
      sentAt = Date.now()
      const result = streamText(options as Parameters<typeof streamText>[0])
      let text = ""
      let providerText = ""
      for await (const chunk of result.textStream) {
        if (chunk.length > 0) {
          routed.commit("text-delta")
          streamed = true
        }
        providerText += chunk
        const projected = await transformModelStreamPart(
          { type: "text-delta", text: chunk },
          semanticContext
        )
        signal.throwIfAborted()
        text += projected.text
        config.onDelta?.(projected.text)
        config.onEvent?.({ type: "text-delta", delta: projected.text })
      }
      const rawUsage = await Promise.resolve(result.usage).catch(() => undefined)
      const providerMetadata = await Promise.resolve(result.providerMetadata).catch(() => undefined)
      // Fusion settles the SDK's inclusive totals. The run budget and Agent
      // usage price cache reads/writes separately, so split at this boundary.
      if (rawUsage?.inputTokens !== undefined && rawUsage.outputTokens !== undefined) {
        billed = usageOfResult(rawUsage, providerMetadata)
        metered = {
          inputTokens: uncachedInputTokens(rawUsage),
          outputTokens: rawUsage.outputTokens,
          cacheReadTokens: billed?.cacheReadTokens ?? 0,
          cacheCreationTokens: billed?.cacheWriteTokens ?? 0,
        }
      }
      const finishReason = await terminal.finish(result, signal)
      if (lease) await lease.succeeded(billed)
      await budget?.finish(metered, true)
      answered = true
      return {
        text,
        finishReason,
        channel: "text",
        toolsAvailable: false,
        ...(metered
          ? {
              usage: {
                inputTokens: metered.inputTokens!,
                outputTokens: metered.outputTokens!,
                totalTokens: metered.inputTokens! + metered.outputTokens!,
                ...(metered.cacheReadTokens ? { cacheReadTokens: metered.cacheReadTokens } : {}),
                ...(metered.cacheCreationTokens
                  ? { cacheCreationTokens: metered.cacheCreationTokens }
                  : {}),
              },
            }
          : {}),
        servedBy: { providerId: candidate.providerId, modelId: candidate.modelId },
        ...finalizeStructured(providerText, config.outputFormat),
      }
    } catch (error) {
      // A terminal error may carry measured usage. Preserve it even though
      // the text is unusable. Without a measured bill keep the original hold.
      await budget?.finish(sent ? metered : { inputTokens: 0, outputTokens: 0 }, !sent || !!metered)
      if (lease) {
        await (streamed && !billed
          ? lease.unknown("stream_interrupted")
          : lease.failed(error, billed))
      }
      throw error
    } finally {
      attemptController.abort()
      if (sent) {
        config.accounting?.onModelCall({
          id: `text:${crypto.randomUUID()}`,
          providerId: candidate.providerId,
          model: candidate.modelId,
          startedAt: sentAt,
          endedAt: Date.now(),
          outcome: answered ? "ok" : streamed || metered ? "incomplete" : "error",
          ...(metered
            ? {
                usage: {
                  inputTokens: metered.inputTokens ?? 0,
                  outputTokens: metered.outputTokens ?? 0,
                  cacheReadTokens: metered.cacheReadTokens ?? 0,
                  cacheCreationTokens: metered.cacheCreationTokens ?? 0,
                },
              }
            : {}),
        })
      }
    }
  }

  return runRoutedAttempts({
    plan,
    policy: routingAttemptPolicy({
      settings: {
        ...settings,
        // A provider the caller named also bounds the mapping's own fallback lists.
        autoRouting: { ...autoRouting, dataPolicy } as AppSettings["autoRouting"],
      },
      plan,
      engine: keyedHere,
    }),
    signal: config.abortSignal,
    record: {
      attemptKey: operationId,
      surface: "chat",
      usageOf: ({ usage }) =>
        usage && {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadInputTokens: usage.cacheReadTokens ?? 0,
          cacheCreationInputTokens: usage.cacheCreationTokens ?? 0,
        },
    },
    attempt: ({ providerId, modelId }, routed) => attempt({ providerId, modelId }, routed),
  })
}

/**
 * The sidecar result message's usage as an {@link ExecuteAgentUsage}. The SDK's
 * `total_cost_usd` rides along only when it prices this turn
 * (`turnCostAuthority`) and is positive: the ai-sdk channel writes 0 when it
 * could not price the turn.
 */
export function sidecarUsage(
  usage: UsageInfo,
  costAuthority: boolean | undefined
): ExecuteAgentUsage {
  const inputTokens = usage.inputTokens ?? 0
  const outputTokens = usage.outputTokens ?? 0
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(usage.cacheReadInputTokens ? { cacheReadTokens: usage.cacheReadInputTokens } : {}),
    ...(usage.cacheCreationInputTokens
      ? { cacheCreationTokens: usage.cacheCreationInputTokens }
      : {}),
    ...(costAuthority !== false && typeof usage.totalCostUsd === "number" && usage.totalCostUsd > 0
      ? { costUsd: usage.totalCostUsd }
      : {}),
  }
}

/**
 * Parse + lightly validate the final text against `outputFormat`. Returns the
 * fields to spread onto the result: `object` on success, `parseError` on
 * failure (never throws). When no schema is requested, returns `{}`.
 */
function finalizeStructured(
  text: string,
  outputFormat: PluginAgentOutputFormat | undefined
): { object?: unknown; parseError?: string } {
  if (!outputFormat) return {}
  const { value, error } = parseStructured(text)
  if (error) return { parseError: error }
  const validation = new Validator().validate(value, outputFormat.schema)
  if (!validation.valid) {
    return { parseError: validation.errors.map((issue) => issue.stack).join("; ") }
  }
  return { object: value }
}
