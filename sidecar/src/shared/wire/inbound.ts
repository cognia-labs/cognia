import type {
  AdapterCredentials,
  CodeAdapterSpec,
  OpenAiCompatibleVariantSpec,
} from "./protocol-adapters.ts"
import type {
  AgentLocalExtensionRef,
  AgentQualifiedToolPermissionRule,
  AgentSubagentRuntimeOptions,
} from "@cognia/agent-contracts/session-operations"
import type { ConversationMessage } from "./conversation.ts"
import type { HookSource } from "@cognia/hooks-kernel"
import type { VerificationBudgetStamp } from "@cognia/agent-config-types/execution-budget"
import type { RunAuthorityV1 } from "@cognia/agent-config-types/agent-capability-grant"
import type {
  AgentEffortLevel,
  AgentPermissionMode,
  AgentSettingSource,
} from "@cognia/agent-config-types/agent-modes"
import type { EngineMode, RuntimeMeterOptions } from "@cognia/agent-contracts/engine-mode"
import type { AgentMessageOrigin } from "@cognia/agent-contracts/message-origin"
import type {
  AgentDefinition,
  ClaudeAgentSdkOptionsV1,
  McpServerWireConfig,
} from "@cognia/agent-config-types/claude-agent-sdk-options"

/** Optional Host-derived ordering hints. Only applies to reviewed reads. */
export interface ReviewedReadRoute {
  group: string
  quality: number
  preferred: boolean
}

/** Role model specification for in-turn Router + Fusion collaboration (Advisor / Plan-Execute). */
export interface FusionCollaborationRoleSpec {
  model: string
  providerId: string
  protocol?: string
  credentials?: AdapterCredentials
  modelParams?: Record<string, unknown>
  protocolAdapterSpec?: CodeAdapterSpec | OpenAiCompatibleVariantSpec
  maxOutputTokens?: number
}

/**
 * In-turn multi-model coding collaboration options for Cognia's own AI SDK loop:
 * - `advisor` (Economic / Lite): economic executor edits & tests; calls zero-tool
 *   strong advisor on demand (bounded by `maxConsultations`).
 * - `plan_execute` (Balanced / Max): read-only strong planner sets rules and hands
 *   off to sole-writer economic executor; active or step-cap handback returns to
 *   planner at safe tool-settlement boundaries with A → B → A prefix projection.
 */
export interface FusionCollaborationConfig {
  mode: "advisor" | "plan_execute"
  advisor?: FusionCollaborationRoleSpec
  maxConsultations?: number
  planner?: FusionCollaborationRoleSpec
  executor?: FusionCollaborationRoleSpec
  maxExecutorStepsPerSegment?: number
  maxReplanCycles?: number
}

/** Host-visible fields; rail-owned options remain additive on the wire. */
export interface SendOptions {
  /** CLI worker-dispatch sends only: mandatory, fail-closed tool admission. */
  workerToolAdmission?: true
  /**
   * A subagent of a fenced turn: admit against the root session that owns the
   * fence instead of this child's own session id.
   */
  workerToolAdmissionSessionId?: string
  runAuthority?: RunAuthorityV1
  inheritedRunAuthority?: SendOptions["runAuthority"]
  runAuthorityMcpServerIds?: Record<string, string>
  /** ADR-0243 ledger hold: cap each model request at `tokens`; stop at `deadlineAt`. */
  runBudget?: { tokens?: number; deadlineAt?: number }
  personalEgressFenced?: boolean
  personalEgressReadTools?: string[]
  personalEgressState?: { fenced: boolean }
  contentSafety?: { injectionProtection: boolean }
  semanticInterceptors?: Array<"model.stream.transform" | "agent.turn.decide">
  /** Opt into the PreCompact bridge only when the host has a subscriber. */
  preCompactPluginHook?: boolean
  approvalTtlMs?: number
  verificationBudget?: VerificationBudgetStamp
  turnId?: string
  /** A paired device's own id for this turn, stamped on its frames beside `turnId`. */
  clientTurnId?: string
  cwd?: string
  provider?: string
  model?: string
  permissionMode?: AgentPermissionMode
  toolSurface?: string
  systemPrompt?: unknown
  appendSystemPrompt?: unknown
  dynamicSystemPrompt?: string
  /** Per-turn volatile turn-level context (e.g. contextual skills) delivered on the user turn side. */
  dynamicTurnContext?: string
  agents?: Record<string, AgentDefinition>
  subagentRuntime?: AgentSubagentRuntimeOptions
  runtimeExtensions?: AgentLocalExtensionRef[]
  toolPermissionRules?: AgentQualifiedToolPermissionRule[]
  /** Per-server MCP tool allowlists (server key → bare tool names). */
  mcpToolAllowlist?: Record<string, string[]>
  /** Per-server MCP glob deny patterns (server key → bare tool patterns). */
  disallowedMcpToolPatterns?: Record<string, string[]>
  /** Cached tool metadata per MCP server for lazy connection of deferred servers. */
  mcpCachedTools?: Record<
    string,
    Array<{
      name: string
      description?: string
      inputSchema?: unknown
      outputSchema?: unknown
      reviewedRead?: ReviewedReadRoute
      annotations?: {
        title?: string
        readOnlyHint?: boolean
        destructiveHint?: boolean
        idempotentHint?: boolean
        openWorldHint?: boolean
      }
    }>
  >
  pluginTools?: readonly {
    name: string
    description?: string
    jsonSchema?: unknown
    pluginId?: string
    manifestPath?: string
    timeoutMs?: unknown
    /** Per-call human approval: no grant, mode or auto-answer may skip it. */
    requiresApproval?: unknown
  }[]
  ledger?: { runId?: string; transportAttempts?: number; deploymentId?: string }
  /** In-turn Router + Fusion collaboration (Advisor or Plan-Execute) on Cognia's AI SDK loop. */
  fusionCollaboration?: FusionCollaborationConfig
  claudeAgentSdk?: ClaudeAgentSdkOptionsV1
  execution?: {
    identity?: { runId?: string; attemptId?: string; parentRunId?: string }
    tenantId?: string
    modelBindings?: { primary?: string; fast?: string }
    composition?: { toolPresentation?: string; presetId?: string; compositionDigest?: string }
    route?: { kind?: string; endpoint?: string }
    hostRef?: string
    runtimeAdapter?: string
    capabilities?: { effective?: readonly string[] }
  }
  fallbackModel?: string
  resumeSessionId?: string
  forkFromSessionId?: string
  resume?: string
  forkSession?: boolean
  maxBudgetUsd?: number
  maxTurns?: number
  maxThinkingTokens?: number
  traceparent?: string
  allowedTools?: string[]
  disallowedTools?: string[]
  additionalDirectories?: string[]
  trustedWorkspaceRoots?: string[]
  workspaceSnapshotEnabled?: boolean
  builtinTools?: Record<string, boolean | undefined>
  builtinProcessSandbox?: {
    launcher?: string
    writableRoots: readonly string[]
    readableRoots?: readonly string[]
    network?: boolean
    unavailableReason?: string
    [key: string]: unknown
  }
  /** Emit `file_pre_mutation` frames for a host that rewinds file changes. */
  fileCheckpointFrames?: boolean
  backgroundProcessHost?: string
  codeGraph?: { watch?: boolean }
  lsp?: Record<string, unknown>
  mcpServers?: Record<string, McpServerWireConfig>
  mcpSandboxNetwork?: "off" | "on" | "allowlist"
  mcpDeclaredBy?: Record<string, string>
  env?: Record<string, string | undefined>
  appendHeaders?: Record<string, string>
  planTools?: boolean
  toolExecutionTimeoutMs?: number
  providerCredentials?: AdapterCredentials
  modelParams?: Record<string, unknown>
  protocolAdapterSpec?: CodeAdapterSpec | OpenAiCompatibleVariantSpec
  initialConversation?: ConversationMessage[]
  traceId?: string
  projectId?: string
  compaction?: {
    maxToolResultTokens?: number
    enabled?: boolean
    trigger?: string
    messageCountThreshold?: number
    contextWindow?: number
    fraction?: number
    fractionIsDefault?: boolean
    strategy?: string
    keepRecent?: number
    keepRecentTokens?: number
    preserveSystemMessages?: boolean
    retainedFraction?: number
    summaryPrompt?: string
    checkpointFormat?: "progress-v1"
    useAISummarization?: boolean
    maxSummaryTokens?: number
    requestedMaxSummaryTokens?: number
    checkpointTokenBudget?: number
    checkpointTokenBudgetIsDefault?: boolean
    postCompactionTokenBudget?: number
    postCompactionTokenBudgetIsDefault?: boolean
    summaryTokenBudgetIsDefault?: boolean
    summaryInputBudget?: number
    background?: boolean
    enableUndo?: boolean
    captureUndoSnapshot?: boolean
    summarizeToolResults?: boolean
    preserveToolCallMetadata?: boolean
    summary?: {
      model?: string
      providerId?: string
      credentials?: AdapterCredentials
      protocol?: string
      protocolAdapterSpec?: CodeAdapterSpec | OpenAiCompatibleVariantSpec
    }
  }
  toolSearchEnabled?: boolean
  toolSearchMode?: "auto" | "on" | "off"
  alwaysLoadServers?: string[]
  alwaysLoadTools?: string[]
  includePartialMessages?: boolean
  settingSources?: AgentSettingSource[]
  /** Lane-specific runtime policy for direct turns (ADR-0268). */
  engineMode?: EngineMode
  /** Diagnostic label only, never a grant or runtime binding. */
  aiSdkSandboxTier?: "os" | "container" | "microvm" | "cua-desktop"
  runtimeMeter?: RuntimeMeterOptions
  bashMaxTimeoutMs?: number
  contextPruneEnabled?: boolean
  agent?: string
  forwardSubagentText?: boolean
  strictMcpConfig?: boolean
  effort?: AgentEffortLevel
  bypassPermissionsConfirmed?: boolean
  agentKind?: string
  agentRef?: string
  telemetry?: { child?: boolean; enhanced?: boolean }
  /**
   * Provenance of the user message sent into the Claude Agent SDK
   * (`SDKUserMessage.origin`), per turn. Absent means unattributed: the host
   * stamps `{ kind: "human" }` only on keyboard input a person typed, and an
   * unattended (`permissionProfile`) or worker-fenced run never carries it.
   */
  messageOrigin?: AgentMessageOrigin
  isSynthetic?: boolean
  clientComposed?: boolean
  /**
   * The Host's settings hooks, each group stamped with the layer it came from
   * (`managed`, `user`, `project`, `local`, `plugin`, `builtin`).
   */
  hooks?: Record<
    string,
    {
      matcher?: string
      agents?: string
      toolKinds?: string
      source?: HookSource
      hooks?: Record<string, unknown>[]
    }[]
  >
  /** Merged `allowedHttpHookUrls` allowlist injected by the Host from managed/user settings. */
  allowedHttpHookUrls?: string[]
  [key: string]: unknown
}
export type Prompt = string | unknown[]
export interface HostCommand {
  type: string
  sessionId?: string
  commandId?: string
  options?: SendOptions
  [key: string]: unknown
}
