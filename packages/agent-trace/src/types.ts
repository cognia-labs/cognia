/**
 * Agent-trace public type contracts.
 *
 * These live inside the package so package-local typechecks do not need to
 * pull in the app-level `types/` or `lib/logging` trees.
 */

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal"

export interface StructuredLogEntry {
  id: string
  timestamp: string
  level: LogLevel
  message: string
  module: string
  traceId?: string
  sessionId?: string
  data?: Record<string, unknown>
  tags?: string[]
}

/** Top-level OTel `gen_ai.operation.name`. */
export type SpanOperationName =
  "invoke_agent" | "execute_tool" | "chat" | "invoke_workflow" | "retrieval" | "embeddings"

/**
 * OTel `gen_ai.provider.name` well-known values, plus Cognia vendor extensions.
 *
 * Open on purpose: the semantic convention requires a well-known value when one
 * applies and permits a custom value otherwise, so an unrecognized provider id
 * is emitted verbatim rather than mislabelled. Use
 * `providerNameFromId()` from `./provider-name` to resolve one.
 */
export type SpanProviderName =
  // OTel GenAI well-known values.
  | "anthropic"
  | "aws.bedrock"
  | "azure.ai.inference"
  | "azure.ai.openai"
  | "cohere"
  | "deepseek"
  | "gcp.gemini"
  | "gcp.gen_ai"
  | "gcp.vertex_ai"
  | "groq"
  | "ibm.watsonx.ai"
  | "mistral_ai"
  | "openai"
  | "perplexity"
  | "x_ai"
  // Cognia vendor extensions — non-model surfaces that still emit spans.
  | "cognia.plugin"
  /** The settings.json lifecycle-hook runtime (`hook_audit` envelopes). */
  | "cognia.hook"
  | "cognia.team"
  | "cognia.connector"
  | "cognia.workflow"
  | "cognia.twin"
  // Any other provider id, carried verbatim as a spec-legal custom value.
  | (string & {})

/** Surface that produced the span. */
export type SpanSurface =
  | "chat"
  | "agent-team"
  | "plugin-hook"
  | "connector"
  | "workflow"
  // Surfaces that emit spans of their own rather than riding a chat turn.
  // `plugin-hook` stays the hook-GATE surface; `plugin` is direct plugin
  // execution (the WASM bridge).
  | "mcp"
  | "retrieval"
  | "embedding"
  | "plugin"
  /** Turns and tool calls driven over the Agent SDK's RPC host (ADR-0142). */
  | "agent-rpc"

/** OTel span kind — `client`/`server` mark the two sides of a process hop. */
export type SpanKind = "internal" | "client" | "server"

/** Lifecycle state of a persisted span. */
export type SpanStatus = "pending" | "ok" | "error" | "incomplete"

export interface SpanEvent {
  name: string
  at: number
  attributes?: Record<string, unknown>
}

export interface SpanUsage {
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  /**
   * Cache-write split by TTL. Both are subsets of `cacheCreationTokens` and are
   * present only when the provider reported the breakdown — a 1-hour write bills
   * at 2x base input against 1.25x for a 5-minute one, so collapsing them loses
   * the only signal that separates the two rates.
   */
  cacheCreation5mTokens?: number
  cacheCreation1hTokens?: number
}

export interface SpanHandoff {
  fromAgent: string
  toAgent: string
  reason?: string
}

export interface AgentTraceSpan {
  /** Primary key — same as `spanId`. */
  id: string

  /** Owning workspace id — Workspace isolation column (Dexie v86); inherits the session's project. */
  projectId?: string

  // W3C identifiers: traceId is 32 lower-case hex characters and spanId is 16.
  traceId: string
  spanId: string
  parentSpanId?: string

  startTime: number
  endTime?: number
  durationMs?: number

  operationName: SpanOperationName
  providerName: SpanProviderName

  requestModel?: string
  responseModel?: string
  agentId?: string
  agentName?: string
  toolName?: string

  usage?: SpanUsage
  costUsdEstimate?: number
  finishReasons?: string[]

  errorType?: string
  errorMessage?: string

  /**
   * OTel span kind. Absent on rows written before v172 ⇒ read as `"internal"`,
   * which is what they were.
   */
  spanKind?: SpanKind

  /**
   * Lifecycle state. Absent on pre-v172 rows ⇒ read as `"ok"` (or `"error"`
   * when `errorType` is set), which is what a persisted row meant then.
   */
  status?: SpanStatus

  // ADR-0090 execution identity joins the span to the canonical event log.
  runId?: string
  turnId?: string
  attemptId?: string

  sessionId: string
  surface: SpanSurface
  pluginId?: string
  handoff?: SpanHandoff

  events?: SpanEvent[]

  // Opt-in content. Captured only when
  // `transports.agentTrace.captureContent === true`, and only after the
  // payload passes `packages/redact/src/index.ts:hasNoLeakingPii`.
  inputPreview?: string
  outputPreview?: string

  metadata?: Record<string, unknown>
}

/** Versioned wire batch accepted by the Cognia Host Langfuse ingress. */
export interface AgentTraceBatchV1 {
  schemaVersion: 1
  spans: AgentTraceSpan[]
  /**
   * The destination the batch was collected for. The Host resolves its
   * credentials when the batch arrives and refuses one collected for another
   * destination (409), so a queue built under one Langfuse project never
   * reaches the next one.
   */
  destination?: AgentTraceBatchDestination
  /** Optional caller timeout budget in ms; Host clamps to its ceiling (audit A03). */
  timeoutMs?: number
}

/** A Langfuse destination as the renderer configured it (never the secret). */
export interface AgentTraceBatchDestination {
  baseUrl: string
  publicKey: string
}

/** Runtime-neutral context passed to AI SDK instrumentation at a call boundary. */
export interface CogniaAiTelemetryContext {
  sessionId: string
  surface: SpanSurface
  traceId?: string
  parentSpanId?: string
  traceparent?: string
  runId?: string
  turnId?: string
  attemptId?: string
  projectId?: string
  feature?: string
  promptComponentIds?: string[]
  promptVersion?: string
  promptFingerprint?: string
}

export const AGENT_TRACE_SPAN_KIND = "agent-trace-span" as const

export interface AgentTraceSpanLogPayload {
  kind: typeof AGENT_TRACE_SPAN_KIND
  span: AgentTraceSpan
}
