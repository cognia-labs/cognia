/**
 * A2A (Agent2Agent) protocol adapter — interop with external A2A-speaking
 * agents over the JSON-RPC binding (Thread D).
 *
 * A2A is Google's / the Linux Foundation's open agent-interop protocol. Unlike
 * ACP (a local stdio coding agent), an A2A agent is a remote HTTP service:
 *  - Discovery: GET `<base>/.well-known/agent-card.json` → AgentCard
 *    (name, url, capabilities.streaming, skills).
 *  - Send: JSON-RPC 2.0 `message/send` (await final Task) or `message/stream`
 *    (Server-Sent Events of JSON-RPC responses) to the agent's url.
 *  - Cancel: `tasks/cancel` with the in-flight task id.
 *
 * This adapter maps A2A's Task / Message / status-update / artifact-update
 * results onto Cognia's `ExternalAgentEvent` stream, so an A2A agent can back a
 * team teammate or be dispatched like any other external agent. It reuses the
 * `ProtocolAdapter` contract + `BaseProtocolAdapter.execute()` event collector.
 *
 * Spec: https://a2a-protocol.org/latest/specification/ (JSON-RPC binding).
 */

import type {
  ExternalAgentConfig,
  ExternalAgentSession,
  ExternalAgentMessage,
  ExternalAgentEvent,
  ExternalAgentExecutionOptions,
  AcpCapabilities,
  AcpContentBlock,
} from "@cognia/agent-contracts/external-agent"
import type { SessionCreateOptions } from "@cognia/agent-contracts/adapter"
import type { AgentFetch, AgentOutboundGate } from "@cognia/agent-contracts/host"
import { BaseProtocolAdapter } from "@cognia/agent-runtime-kit/base-adapter"
import { promptInputPassesGate } from "@cognia/agent-runtime-kit/prompt-gate"
import { readServerSentEvents } from "@cognia/agent-runtime-kit/sse"
import { A2A_EXECUTION_SEMANTICS, A2A_PROTOCOL } from "./manifest"

/**
 * How long a turn keeps following its task after the stream that started it
 * ended without a terminal state (or `message/send` answered with a task still
 * working). Push notifications are not used: a desktop or Host is usually not
 * reachable by the remote agent, so the client re-subscribes and polls.
 */
export const A2A_TASK_FOLLOW_MS = 60 * 60_000
/** First wait between recovery attempts; doubles up to {@link A2A_TASK_FOLLOW_MAX_DELAY_MS}. */
export const A2A_TASK_FOLLOW_INITIAL_DELAY_MS = 1_000
export const A2A_TASK_FOLLOW_MAX_DELAY_MS = 30_000
/** How long one request of the follower may take to answer. */
export const A2A_TASK_FOLLOW_REQUEST_MS = 30_000
/** How long a re-subscription may say nothing before the task is read instead. */
export const A2A_TASK_FOLLOW_QUIET_MS = 5 * 60_000

/**
 * What one session needs to go on in another process: the context the agent
 * minted for the conversation (the client never makes one up, A2A §3.4.1) and
 * the task the conversation is still in.
 */
export interface A2aSessionRecord {
  sessionId: string
  /** The agent configuration the session belongs to. */
  agentId: string
  /**
   * SHA-256 of the configured endpoints. A context lives on one deployment,
   * and an agent pointed somewhere else does not inherit it. Hashed, so a
   * token carried in the URL is never stored.
   */
  endpointKey: string
  contextId?: string
  /** Interrupted (input- or auth-required), or not yet seen to end. */
  taskId?: string
  createdAt: number
  updatedAt: number
}

/**
 * The host's store for {@link A2aSessionRecord}s, keyed by session id.
 *
 * Without one a session lives only as long as the adapter, and nothing can be
 * resumed. A write that fails costs only the resume: the next process finds
 * no record, says it cannot resume, and the conversation goes on with the
 * transcript handed over instead of the agent's own context.
 */
export interface A2aSessionStore {
  get(sessionId: string): Promise<A2aSessionRecord | undefined>
  put(record: A2aSessionRecord): Promise<void>
  delete(sessionId: string): Promise<void>
}

async function endpointKeyOf(endpoint: string, rpcEndpoint: string | undefined): Promise<string> {
  const bytes = new TextEncoder().encode(`${endpoint}\n${rpcEndpoint ?? ""}`)
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** A connection that failed while its stream was read. `cause` says how. */
class StreamBroken {
  constructor(readonly cause: unknown) {}
}

/**
 * A signal that fires with `outer`, or when `allow` was not called again within
 * the time it gave last.
 */
function silenceLimit(outer?: AbortSignal): {
  signal: AbortSignal
  allow: (ms: number) => void
  stop: () => void
} {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const onOuter = () => controller.abort(outer?.reason)
  if (outer?.aborted) onOuter()
  else outer?.addEventListener("abort", onOuter, { once: true })
  return {
    signal: controller.signal,
    allow(ms) {
      clearTimeout(timer)
      timer = setTimeout(
        () => controller.abort(new DOMException("The A2A agent did not answer", "TimeoutError")),
        ms
      )
    },
    stop() {
      clearTimeout(timer)
      outer?.removeEventListener("abort", onOuter)
    },
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** A2A TaskState string values (JSON-RPC binding). */
export type A2aTaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "canceled"
  | "failed"
  | "rejected"
  | "auth-required"
  | "unknown"

type A2aWireTaskState =
  | A2aTaskState
  | "TASK_STATE_UNSPECIFIED"
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_REJECTED"
  | "TASK_STATE_AUTH_REQUIRED"

interface A2aFilePayload {
  name?: string
  mimeType?: string
  /** Base64-encoded inline bytes (FilePart with FileWithBytes). */
  bytes?: string
  /** Remote URI (FilePart with FileWithUri). */
  uri?: string
}

interface A2aPart {
  kind?: "text" | "file" | "data"
  text?: string
  /** FilePart payload (A2A §6.6). */
  file?: A2aFilePayload
  /** DataPart structured JSON payload (A2A §6.6). */
  data?: unknown
  /** A2A 1.0 file bytes / URL fields (member presence is the discriminator). */
  raw?: string
  url?: string
  filename?: string
  mediaType?: string
}

interface A2aMessage {
  kind?: "message"
  messageId?: string
  role?: "user" | "agent" | "ROLE_USER" | "ROLE_AGENT"
  parts?: A2aPart[]
  contextId?: string
  taskId?: string
}

interface A2aTaskStatus {
  state: A2aWireTaskState
  message?: A2aMessage
  timestamp?: string
}

interface A2aTask {
  kind?: "task"
  id: string
  contextId?: string
  status: A2aTaskStatus
  artifacts?: Array<{ artifactId?: string; parts?: A2aPart[] }>
  history?: A2aMessage[]
}

interface A2aStatusUpdate {
  kind: "status-update"
  taskId: string
  contextId?: string
  status: A2aTaskStatus
  final?: boolean
}

interface A2aArtifactUpdate {
  kind: "artifact-update"
  taskId: string
  contextId?: string
  artifact: { artifactId?: string; parts?: A2aPart[] }
  /**
   * When true, the artifact's parts are appended to the previously-streamed
   * content for the same `artifactId`; when false/absent the parts replace it
   * (the first/only chunk of a fresh artifact). A2A §7.2.1.
   */
  append?: boolean
  /** Marks the final chunk of a multi-part artifact. */
  lastChunk?: boolean
}

/** Any A2A result an RPC / stream event can carry. */
export type A2aResult = A2aMessage | A2aTask | A2aStatusUpdate | A2aArtifactUpdate

interface A2aV1Response {
  task?: A2aTask
  message?: A2aMessage
  statusUpdate?: Omit<A2aStatusUpdate, "kind" | "final">
  artifactUpdate?: Omit<A2aArtifactUpdate, "kind">
}

type A2aWireResult = A2aResult | A2aV1Response

/** JSON-RPC 2.0 error object (A2A §8). */
export interface A2aRpcErrorBody {
  code: number
  message: string
  data?: unknown
}

/** A JSON-RPC error surfaced from an A2A RPC or stream frame. */
export class A2aRpcError extends Error {
  readonly code: number
  readonly data?: unknown
  constructor(method: string, body: A2aRpcErrorBody) {
    super(`A2A ${method} error ${body.code}: ${body.message}`)
    this.name = "A2aRpcError"
    this.code = body.code
    this.data = body.data
  }
}

interface AgentCard {
  name?: string
  description?: string
  url?: string
  capabilities?: { streaming?: boolean; pushNotifications?: boolean }
  skills?: Array<{ name?: string; description?: string }>
  /** §5.7 — agent serves an authenticated extended card with more detail. */
  supportsAuthenticatedExtendedCard?: boolean
  /** A2A 1.0 interfaces, ordered by preference. */
  supportedInterfaces?: Array<{
    url: string
    protocolBinding: string
    protocolVersion: string
    tenant?: string
  }>
}

/** Summary of a remote task reconciled during `resumeSession` (ADV06). */
export interface A2aRecoveredTaskSummary {
  taskId: string
  state: string
  artifacts: Array<{ artifactId: string; blocks: AcpContentBlock[] }>
  text?: string
  error?: string
}

const MAX_RETIRED_TASK_IDS = 64
const retiredTaskIdsByCtx = new WeakMap<A2aSessionCtx, Set<string>>()

function isTaskIdRetired(ctx: A2aSessionCtx, taskId: string | undefined): boolean {
  return Boolean(taskId && retiredTaskIdsByCtx.get(ctx)?.has(taskId))
}

function retireTaskId(ctx: A2aSessionCtx, taskId: string | undefined): void {
  if (!taskId) return
  if (ctx.taskId === taskId) delete ctx.taskId
  let retired = retiredTaskIdsByCtx.get(ctx)
  if (!retired) {
    retired = new Set()
    retiredTaskIdsByCtx.set(ctx, retired)
  }
  if (retired.has(taskId)) return
  if (retired.size >= MAX_RETIRED_TASK_IDS) {
    const oldest = retired.values().next().value
    if (oldest !== undefined) retired.delete(oldest)
  }
  retired.add(taskId)
}

/** Per-session A2A context (the contextId threads a multi-turn conversation). */
interface A2aSessionCtx {
  contextId?: string
  taskId?: string
  /** Offline-completed task summary recovered during `resumeSession` (ADV06). */
  recoveredTask?: A2aRecoveredTaskSummary
  /** Substantive events from an offline-completed task, drained on next turn (ADV06). */
  pendingRecoveryEvents?: ExternalAgentEvent[]
  options?: SessionCreateOptions
  artifacts?: Map<string, { blocks: AcpContentBlock[]; complete: boolean }>
  /**
   * The status message last rendered for the task. A re-subscription opens
   * with the whole Task and every poll returns it again, so the same status
   * message would otherwise be appended to the reply once per look.
   */
  lastStatusMessage?: string
  /** Set when the host keeps sessions: where this one is written. */
  persist?: A2aSessionPersistence
}

interface A2aSessionPersistence {
  sessionId: string
  agentId: string
  endpointKey: string
  createdAt: number
  /** What the store holds, as far as this process knows; unset after a failed write. */
  saved?: { contextId?: string; taskId?: string }
  /** Writes run in order, so the store never ends up behind the session. */
  writing: Promise<void>
}

/** Tasks are immutable once here; no message may target them again. */
const TERMINAL_TASK_STATES: ReadonlySet<A2aTaskState> = new Set([
  "completed",
  "canceled",
  "failed",
  "rejected",
])

function blocksOfParts(parts: A2aPart[] | undefined): AcpContentBlock[] {
  return (parts ?? []).flatMap((part): AcpContentBlock[] => {
    if (typeof part.text === "string") return [{ type: "text", text: part.text }]
    const data = part.file?.bytes ?? part.raw
    const uri = part.file?.uri ?? part.url
    const name = part.file?.name ?? part.filename ?? "file"
    const mimeType = part.file?.mimeType ?? part.mediaType ?? "application/octet-stream"
    if (data !== undefined)
      return [
        {
          type: "resource",
          resource: { uri: `a2a:${encodeURIComponent(name)}`, mimeType, blob: data },
        },
      ]
    if (uri !== undefined) return [{ type: "resource_link", uri, name, mimeType }]
    if (part.data !== undefined) return [{ type: "text", text: textOfParts([part]) }]
    return []
  })
}

/**
 * Render an A2A part list to a text representation. Text parts pass through;
 * file and data parts become compact human-readable markers for status errors.
 * Artifact delivery uses blocksOfParts so binary bodies remain intact.
 */
function textOfParts(parts: A2aPart[] | undefined): string {
  if (!parts) return ""
  const out: string[] = []
  for (const p of parts) {
    const kind =
      p.kind ??
      (typeof p.text === "string"
        ? "text"
        : p.raw !== undefined || p.url !== undefined
          ? "file"
          : p.data !== undefined
            ? "data"
            : "text")
    if (kind === "text" && typeof p.text === "string") {
      out.push(p.text)
    } else if (kind === "file" && (p.file || p.raw !== undefined || p.url !== undefined)) {
      const label = p.file?.name ?? p.filename ?? p.file?.uri ?? p.url ?? "file"
      const uri = p.file?.uri ?? p.url
      const inline = p.file?.bytes ?? p.raw
      const where = uri ? ` (${uri})` : inline ? " (inline)" : ""
      const mimeType = p.file?.mimeType ?? p.mediaType
      const mime = mimeType ? ` ${mimeType}` : ""
      out.push(`[file: ${label}${mime}${where}]`)
    } else if (kind === "data" && p.data !== undefined) {
      try {
        out.push(`\n\`\`\`json\n${JSON.stringify(p.data, null, 2)}\n\`\`\`\n`)
      } catch {
        out.push("[data]")
      }
    }
  }
  return out.join("")
}

/**
 * Map one A2A result object onto Cognia events, threading the session ctx
 * (taskId / contextId). Pure + exported so the marshaling is unit-testable
 * without a live HTTP server.
 */
export function mapA2aResult(
  wireResult: A2aWireResult,
  ctx: A2aSessionCtx
): { events: ExternalAgentEvent[]; done: boolean } {
  const result = unwrapA2aResult(wireResult)
  const now = new Date()
  const events: ExternalAgentEvent[] = []
  const pushText = (text: string) => {
    if (text) events.push({ type: "message_delta", timestamp: now, delta: { type: "text", text } })
  }
  const pushParts = (parts: A2aPart[] | undefined, id: string) => {
    const blocks = blocksOfParts(parts)
    if (blocks.every((block) => block.type === "text")) {
      for (const block of blocks) if (block.type === "text") pushText(block.text)
    } else {
      events.push({
        type: "artifact_update",
        artifactId: id,
        blocks,
        complete: true,
        timestamp: now,
      })
    }
  }
  const pushArtifact = (
    artifact: A2aArtifactUpdate["artifact"],
    id: string,
    append = false,
    complete = false,
    snapshot = false
  ) => {
    const artifacts = (ctx.artifacts ??= new Map())
    const previous = artifacts.get(id)
    const blocks = [...(append ? (previous?.blocks ?? []) : []), ...blocksOfParts(artifact.parts)]
    const isComplete = Boolean(complete)
    artifacts.set(id, { blocks, complete: isComplete })
    // A Task snapshot (re-subscription, poll) repeats artifacts already shown;
    // the completed terminal state finalizes incomplete artifacts below.
    if (
      snapshot &&
      previous &&
      previous.complete === isComplete &&
      JSON.stringify(previous.blocks) === JSON.stringify(blocks)
    )
      return
    events.push({
      type: "artifact_update",
      artifactId: id,
      blocks,
      complete: isComplete,
      timestamp: now,
    })
  }
  const kind =
    result.kind ??
    ("artifact" in result
      ? "artifact-update"
      : "status" in result
        ? "id" in result
          ? "task"
          : "status-update"
        : "message")

  // L2: Ignore late frames belonging to an already-cancelled or terminal task
  // so stale SSE/poll responses never restore a retired `ctx.taskId`.
  const frameTaskId =
    kind === "message"
      ? (result as A2aMessage).taskId
      : kind === "artifact-update"
        ? (result as A2aArtifactUpdate).taskId
        : "id" in result
          ? (result as A2aTask).id
          : (result as A2aStatusUpdate).taskId
  if (isTaskIdRetired(ctx, frameTaskId)) {
    return { events: [], done: true }
  }

  if (kind === "message") {
    const msg = result as A2aMessage
    if (msg.contextId) ctx.contextId = msg.contextId
    if (msg.taskId) ctx.taskId = msg.taskId
    pushParts(msg.parts, `message:${msg.messageId ?? msg.taskId ?? crypto.randomUUID()}`)
    // A bare message reply (no task) is a complete turn.
    events.push({ type: "done", timestamp: now, success: true })
    return { events, done: true }
  }

  if (kind === "artifact-update") {
    const upd = result as A2aArtifactUpdate
    ctx.taskId = upd.taskId
    if (upd.contextId) ctx.contextId = upd.contextId
    pushArtifact(
      upd.artifact,
      `${upd.taskId}:${upd.artifact.artifactId ?? "default"}`,
      upd.append,
      upd.lastChunk
    )
    return { events, done: false }
  }

  // task or status-update — both carry a TaskStatus.
  const status = (result as A2aTask | A2aStatusUpdate).status
  const taskId = "id" in result ? (result as A2aTask).id : (result as A2aStatusUpdate).taskId
  if (taskId) ctx.taskId = taskId
  const contextId = (result as A2aTask | A2aStatusUpdate).contextId
  if (contextId) ctx.contextId = contextId

  // The status carries an optional message; emit its text once per message.
  if (status?.message?.parts?.length) {
    const statusKey = `${taskId ?? ""}\u0000${status.message.messageId ?? JSON.stringify(status.message.parts)}`
    if (ctx.lastStatusMessage !== statusKey) {
      ctx.lastStatusMessage = statusKey
      pushParts(status.message.parts, `status:${taskId}`)
    }
  }
  const state = normalizeTaskState(status?.state)
  // A full Task object may also carry artifacts. Only a `completed` task may
  // mark snapshot artifacts complete; canceled/failed/working snapshots keep
  // `complete: false` so partial artifacts are never falsely finalized.
  if (kind === "task") {
    const snapshotComplete = state === "completed"
    for (const [index, art] of ((result as A2aTask).artifacts ?? []).entries()) {
      const artifactId = `${taskId}:${art.artifactId ?? index}`
      const existingComplete = ctx.artifacts?.get(artifactId)?.complete === true
      pushArtifact(art, artifactId, false, snapshotComplete || existingComplete, true)
    }
  }
  if (TERMINAL_TASK_STATES.has(state)) {
    // A conversation outlives its tasks. Interrupted tasks remain addressable;
    // terminal tasks must never be targeted by the next user message or
    // resurrected by late in-flight frames (L2).
    // Only a `completed` task may finalize buffered artifacts as `complete: true`;
    // a canceled/failed/rejected task must never falsely mark partial chunks complete.
    retireTaskId(ctx, taskId ?? ctx.taskId)
    if (state === "completed") {
      for (const [artifactId, entry] of ctx.artifacts ?? []) {
        if (
          !entry.complete &&
          !events.some(
            (event) => event.type === "artifact_update" && event.artifactId === artifactId
          )
        ) {
          events.push({
            type: "artifact_update",
            artifactId,
            blocks: entry.blocks,
            complete: true,
            timestamp: now,
          })
        }
      }
    }
    delete ctx.artifacts
    delete ctx.lastStatusMessage
  }
  const isFinal = "final" in result ? Boolean((result as A2aStatusUpdate).final) : false

  switch (state) {
    case "submitted":
    case "working":
      events.push({ type: "progress", timestamp: now, progress: 0, message: state })
      return { events, done: false }
    case "input-required":
    case "auth-required": {
      // The agent paused for more input or for credentials — both are
      // *interrupted* (resumable) states per the spec, not terminal completion.
      // Preserve `taskPause` (reason + taskId/contextId + prompt message) so
      // durable child runs and delegations project a waiting interrupt instead
      // of marking the work completed, while interactive chat turns can
      // still display the prompt and continue on the live contextId.
      const pauseMessage = status?.message ? textOfParts(status.message.parts) : ""
      events.push({
        type: "done",
        timestamp: now,
        success: true,
        stopReason: "end_turn",
        taskPause: {
          reason: state,
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
          ...(ctx.contextId ? { contextId: ctx.contextId } : {}),
          ...(pauseMessage ? { message: pauseMessage } : {}),
        },
      })
      return { events, done: true }
    }
    case "completed":
      events.push({ type: "done", timestamp: now, success: true })
      return { events, done: true }
    case "canceled":
      events.push({ type: "done", timestamp: now, success: false, stopReason: "cancelled" })
      return { events, done: true }
    case "failed":
    case "rejected":
      events.push({
        type: "error",
        timestamp: now,
        error: `A2A task ${state}${status?.message ? `: ${textOfParts(status.message.parts)}` : ""}`,
        code: state,
      })
      return { events, done: true }
    default:
      // Unknown — only terminate if the stream said this was the final event.
      if (isFinal) events.push({ type: "done", timestamp: now, success: true })
      return { events, done: isFinal }
  }
}

function unwrapA2aResult(result: A2aWireResult): A2aResult {
  if ("task" in result && result.task) return result.task
  if ("message" in result && result.message) return result.message
  if ("statusUpdate" in result && result.statusUpdate) {
    return { kind: "status-update", ...result.statusUpdate }
  }
  if ("artifactUpdate" in result && result.artifactUpdate) {
    return { kind: "artifact-update", ...result.artifactUpdate }
  }
  return result as A2aResult
}

function normalizeTaskState(state: A2aWireTaskState | undefined): A2aTaskState {
  const states: Record<string, A2aTaskState> = {
    TASK_STATE_UNSPECIFIED: "unknown",
    TASK_STATE_SUBMITTED: "submitted",
    TASK_STATE_WORKING: "working",
    TASK_STATE_COMPLETED: "completed",
    TASK_STATE_FAILED: "failed",
    TASK_STATE_CANCELED: "canceled",
    TASK_STATE_INPUT_REQUIRED: "input-required",
    TASK_STATE_REJECTED: "rejected",
    TASK_STATE_AUTH_REQUIRED: "auth-required",
  }
  return state ? (states[state] ?? (state as A2aTaskState)) : "unknown"
}

function assertSessionOptions(options: SessionCreateOptions | undefined): void {
  if (options?.mcpServers?.length) throw new Error("A2A does not support client MCP server mounts")
  if (options?.additionalDirectories?.length)
    throw new Error("A2A does not support local workspace root grants")
}

export interface A2aClientDeps {
  /**
   * The host's streaming fetch. A bare `fetch` was wrong on the desktop twice:
   * `message/stream` answers with SSE, and a renderer `fetch` to an
   * operator-supplied agent host is blocked by `connect-src` before it leaves
   * the WebView — and would ignore the configured proxy if it got out. The
   * host's fetch fixes both and still serves the non-streaming calls, whose
   * bodies simply end.
   */
  fetch: AgentFetch
  /** Every outbound message passes it. */
  outboundGate: AgentOutboundGate
  /** Where sessions are kept across processes; see {@link A2aSessionStore}. */
  sessions?: A2aSessionStore
}

export class A2aClientAdapter extends BaseProtocolAdapter {
  readonly protocol = A2A_PROTOCOL
  readonly semantics = A2A_EXECUTION_SEMANTICS

  private readonly fetchImpl: AgentFetch
  private readonly outboundGate: AgentOutboundGate
  private readonly sessionStore?: A2aSessionStore
  private endpointKey?: string
  private endpoint = ""
  private rpcUrl = ""
  private headers: Record<string, string> = {}
  private card?: AgentCard
  private protocolVersion: "0.3" | "1.0" = "0.3"
  private tenant?: string
  private readonly sessionCtx = new Map<string, A2aSessionCtx>()
  private rpcId = 0

  constructor(deps: A2aClientDeps) {
    super()
    this.fetchImpl = deps.fetch
    this.outboundGate = deps.outboundGate
    this.sessionStore = deps.sessions
  }

  async connect(config: ExternalAgentConfig): Promise<void> {
    this._config = config
    const net = config.network
    if (!net?.endpoint) {
      throw new Error("A2A agent requires network.endpoint")
    }
    this._connectionStatus = "connecting"
    try {
      const parsedEndpoint = parseHttpUrl(net.endpoint, "network.endpoint")
      this.endpoint = net.endpoint.replace(/\/$/, "")
      this.headers = buildAuthHeaders(net)
      this.endpointKey = await endpointKeyOf(this.endpoint, net.rpcEndpoint)

      // Discover the Agent Card. A reachable card sets streaming capability; a
      // missing card degrades to non-streaming rather than failing the connect.
      this.card = await this.fetchAgentCard().catch(() => undefined)
      const jsonRpcInterface = this.card?.supportedInterfaces?.find(
        (candidate) =>
          candidate.protocolBinding.toUpperCase() === "JSONRPC" &&
          (candidate.protocolVersion === "0.3" || candidate.protocolVersion === "1.0")
      )
      if (this.card?.supportedInterfaces !== undefined && !jsonRpcInterface) {
        throw new Error("A2A agent does not advertise a supported JSON-RPC interface")
      }
      this.protocolVersion = jsonRpcInterface?.protocolVersion === "1.0" ? "1.0" : "0.3"
      this.tenant = jsonRpcInterface?.tenant
      this.rpcUrl = resolveTrustedRpcUrl(
        parsedEndpoint,
        net.rpcEndpoint,
        jsonRpcInterface?.url ?? this.card?.url
      )
      this._capabilities = toAcpCapabilities(this.card)
      this._connectionStatus = "connected"
    } catch (error) {
      this._connectionStatus = "error"
      throw error
    }
  }

  async disconnect(): Promise<void> {
    this.sessionCtx.clear()
    this._sessions.clear()
    this._connectionStatus = "disconnected"
  }

  async createSession(options?: SessionCreateOptions): Promise<ExternalAgentSession> {
    assertSessionOptions(options)
    const id = this.generateSessionId()
    const now = new Date()
    const session = this.registerSession(id, options, now, now)
    // The agent owns context creation; reuse the opaque contextId it returns.
    this.sessionCtx.set(id, {
      options: options ? structuredClone(options) : undefined,
      persist: this.persistenceFor(id, now.getTime()),
    })
    return session
  }

  /**
   * Whether `sessionId` can be resumed: live here, or kept in the host's
   * store for this agent and endpoint. Before `connect` the configuration is
   * not known; {@link resumeSession} checks it then.
   */
  async canResumeSession(sessionId: string): Promise<boolean> {
    if (this._sessions.has(sessionId)) return true
    const record = await this.sessionStore?.get(sessionId).catch(() => undefined)
    if (!record || (!record.contextId && !record.taskId)) return false
    if (!this._config || this.endpointKey === undefined) return true
    return record.agentId === this._config.id && record.endpointKey === this.endpointKey
  }

  /**
   * Re-attach a session another process started: the next message carries
   * the agent's context id again, so the agent answers within the same
   * conversation. A task the session was still in is read first, and one that
   * ended (or that the agent forgot) while nothing followed it is dropped,
   * because a terminal task never takes another message.
   */
  async resumeSession(
    sessionId: string,
    options?: SessionCreateOptions
  ): Promise<ExternalAgentSession> {
    assertSessionOptions(options)
    const config = this._config
    if (!config || this.endpointKey === undefined) throw new Error("A2A agent is not connected")
    const live = this._sessions.get(sessionId)
    const liveCtx = this.sessionCtx.get(sessionId)
    if (live && liveCtx) {
      if (options) liveCtx.options = structuredClone(options)
      return live
    }
    if (!this.sessionStore) throw new Error("A2A sessions are not kept on this host")
    const record = await this.sessionStore.get(sessionId)
    if (!record || (!record.contextId && !record.taskId))
      throw new Error(`A2A session ${sessionId} has no saved conversation`)
    if (record.agentId !== config.id || record.endpointKey !== this.endpointKey) {
      await this.sessionStore.delete(sessionId).catch(() => undefined)
      throw new Error(
        `A2A session ${sessionId} belongs to another agent endpoint; its conversation stayed there`
      )
    }
    const persist = this.persistenceFor(sessionId, record.createdAt)
    const ctx: A2aSessionCtx = {
      options: options ? structuredClone(options) : undefined,
      ...(record.contextId ? { contextId: record.contextId } : {}),
      ...(record.taskId ? { taskId: record.taskId } : {}),
      ...(persist
        ? { persist: { ...persist, saved: { contextId: record.contextId, taskId: record.taskId } } }
        : {}),
    }
    if (ctx.taskId) await this.reconcileTask(ctx)
    const session = this.registerSession(
      sessionId,
      options,
      new Date(record.createdAt),
      new Date(record.updatedAt),
      ctx.recoveredTask ? { recoveredTask: ctx.recoveredTask } : undefined
    )
    this.sessionCtx.set(sessionId, ctx)
    return session
  }

  /** Ends the session here. Its record stays, so it can be resumed later. */
  async closeSession(sessionId: string): Promise<void> {
    this._sessions.delete(sessionId)
    this.sessionCtx.delete(sessionId)
  }

  private registerSession(
    id: string,
    options: SessionCreateOptions | undefined,
    createdAt: Date,
    lastActivityAt: Date,
    metadata?: Record<string, unknown>
  ): ExternalAgentSession {
    const session: ExternalAgentSession = {
      id,
      agentId: this._config?.id ?? "a2a",
      status: "active",
      ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(this._capabilities ? { capabilities: this._capabilities } : {}),
      ...(metadata ? { metadata } : {}),
      createdAt,
      lastActivityAt,
    }
    this._sessions.set(id, session)
    return session
  }

  private persistenceFor(sessionId: string, createdAt: number): A2aSessionPersistence | undefined {
    if (!this.sessionStore || !this._config || this.endpointKey === undefined) return undefined
    return {
      sessionId,
      agentId: this._config.id,
      endpointKey: this.endpointKey,
      createdAt,
      saved: {},
      writing: Promise.resolve(),
    }
  }

  /** Queue a write of the session's context and task when either changed. */
  private remember(ctx: A2aSessionCtx): void {
    const persist = ctx.persist
    const store = this.sessionStore
    if (!persist || !store || (!ctx.contextId && !ctx.taskId)) return
    if (persist.saved?.contextId === ctx.contextId && persist.saved?.taskId === ctx.taskId) return
    const record: A2aSessionRecord = {
      sessionId: persist.sessionId,
      agentId: persist.agentId,
      endpointKey: persist.endpointKey,
      ...(ctx.contextId ? { contextId: ctx.contextId } : {}),
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      createdAt: persist.createdAt,
      updatedAt: Date.now(),
    }
    persist.saved = { contextId: ctx.contextId, taskId: ctx.taskId }
    persist.writing = persist.writing
      .then(() => store.put(record))
      .catch(() => {
        // See A2aSessionStore: a lost write costs the resume, not the turn.
        // Forget what was saved so the next change writes the whole state.
        persist.saved = undefined
      })
  }

  /**
   * Read a resumed session's task once. An ended or forgotten one leaves the
   * session; one still running or waiting for input stays its target. When an
   * offline task finished with artifacts or a final message, preserve them on
   * both `session.metadata.recoveredTask` and `pendingRecoveryEvents` (ADV06).
   * An agent that cannot be reached now keeps it too: the next turn meets it.
   */
  private async reconcileTask(ctx: A2aSessionCtx): Promise<void> {
    const taskId = ctx.taskId
    if (!taskId) return
    try {
      const polled = await this.getTask(taskId)
      const task = polled ? unwrapA2aResult(polled) : undefined
      const state = normalizeTaskState(
        task && "status" in task ? (task as A2aTask).status?.state : undefined
      )
      if (polled && TERMINAL_TASK_STATES.has(state)) {
        const { events } = mapA2aResult(polled, ctx)
        retireTaskId(ctx, taskId)
        const recoveryEvents = events.filter((ev) => ev.type !== "done")
        const artifacts = recoveryEvents
          .filter(
            (ev): ev is Extract<ExternalAgentEvent, { type: "artifact_update" }> =>
              ev.type === "artifact_update"
          )
          .map((ev) => ({ artifactId: ev.artifactId, blocks: ev.blocks }))
        const text = recoveryEvents
          .filter(
            (ev): ev is Extract<ExternalAgentEvent, { type: "message_delta" }> =>
              ev.type === "message_delta" && ev.delta.type === "text"
          )
          .map((ev) => (ev.delta.type === "text" ? ev.delta.text : ""))
          .join("")
        const errorEvent = recoveryEvents.find(
          (ev): ev is Extract<ExternalAgentEvent, { type: "error" }> => ev.type === "error"
        )
        ctx.recoveredTask = {
          taskId,
          state,
          artifacts,
          ...(text ? { text } : {}),
          ...(errorEvent ? { error: errorEvent.error } : {}),
        }
        const substantiveRecoveryEvents = recoveryEvents.filter(
          (ev) => ev.type === "artifact_update" || ev.type === "message_delta"
        )
        if (substantiveRecoveryEvents.length > 0) {
          ctx.pendingRecoveryEvents = substantiveRecoveryEvents
        }
      } else if (state === "input-required" || state === "auth-required") {
        const pauseMessage =
          task && "status" in task && (task as A2aTask).status?.message
            ? textOfParts((task as A2aTask).status!.message!.parts)
            : ""
        ctx.recoveredTask = {
          taskId,
          state,
          artifacts: [],
          ...(pauseMessage ? { text: pauseMessage } : {}),
        }
      }
    } catch (error) {
      if (error instanceof A2aRpcError && error.code === -32001) retireTaskId(ctx, taskId)
    }
    this.remember(ctx)
    await ctx.persist?.writing
  }

  async *prompt(
    sessionId: string,
    message: ExternalAgentMessage,
    options?: ExternalAgentExecutionOptions
  ): AsyncIterable<ExternalAgentEvent> {
    const ctx = this.sessionCtx.get(sessionId) ?? {
      persist: this.persistenceFor(sessionId, Date.now()),
    }
    this.sessionCtx.set(sessionId, ctx)

    try {
      if (!promptInputPassesGate(message, this.outboundGate, { sessionId })) {
        throw new Error("A2A outbound payload blocked by the PII gate")
      }
      const isV1 = this.protocolVersion === "1.0"
      const parts = buildA2aParts(message, isV1)
      const sessionOptions = ctx.options
      const envelope = options?.instructionEnvelope ?? sessionOptions?.instructionEnvelope
      const context = options?.context ?? sessionOptions?.context
      // Routing metadata contains local credentials and grants, not task text.
      const safeContext = context
        ? Object.fromEntries(
            Object.entries(context)
              .filter(
                ([key]) => !["mcpServers", "additionalDirectories", "chatSessionId"].includes(key)
              )
              .map(([key, value]) => [
                key,
                key === "custom" && value && typeof value === "object"
                  ? Object.fromEntries(
                      Object.entries(value).filter(
                        ([name]) =>
                          !["mcpServers", "additionalDirectories", "chatSessionId"].includes(name)
                      )
                    )
                  : value,
              ])
          )
        : undefined
      const instructions = [
        options?.systemPrompt ?? sessionOptions?.systemPrompt,
        envelope?.developerInstructions,
        envelope?.customInstructions,
        envelope?.skillsSummary,
        envelope?.projectContextSummary,
        safeContext ? JSON.stringify(safeContext) : undefined,
        (options?.briefMode ?? sessionOptions?.briefMode) ? "Keep responses concise." : undefined,
      ]
        .filter(Boolean)
        .join("\n\n")
      if (instructions) {
        const text = `Cognia task instructions and context:\n${instructions}`
        parts.unshift(isV1 ? { text } : { kind: "text", text })
      }

      const a2aMessage: A2aMessage = {
        ...(isV1 ? {} : { kind: "message" as const }),
        messageId: this.generateMessageId(),
        role: isV1 ? "ROLE_USER" : "user",
        parts,
        ...(ctx.contextId ? { contextId: ctx.contextId } : {}),
        ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      }
      if (!this.outboundGate(a2aMessage)) {
        throw new Error("A2A outbound payload blocked by the PII gate")
      }

      // Drain offline-recovered artifacts/messages only after outbound
      // PII gates pass so a rejected prompt never discards recovered results.
      if (ctx.pendingRecoveryEvents?.length) {
        const recovered = ctx.pendingRecoveryEvents
        delete ctx.pendingRecoveryEvents
        for (const ev of recovered) yield ev
      }

      const streaming = this.card?.capabilities?.streaming === true
      if (streaming) {
        yield* this.streamPrompt(a2aMessage, ctx, options?.signal)
      } else {
        yield* this.sendPrompt(a2aMessage, ctx, options?.signal)
      }
    } catch (err) {
      if (options?.signal?.aborted) {
        yield { type: "done", timestamp: new Date(), success: false, stopReason: "cancelled" }
        return
      }
      yield {
        type: "error",
        timestamp: new Date(),
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      // The turn is over once the store has what it ended with.
      await ctx.persist?.writing
    }
  }

  /** Non-streaming `message/send` — one JSON-RPC response carrying a Task/Message. */
  private async *sendPrompt(
    message: A2aMessage,
    ctx: A2aSessionCtx,
    signal?: AbortSignal
  ): AsyncIterable<ExternalAgentEvent> {
    // `rpc` throws an A2aRpcError on a JSON-RPC error body, surfaced by the
    // caller's catch as an `error` event.
    const res = await this.rpc(
      this.method("message/send", "SendMessage"),
      this.params({ message }),
      signal
    )
    const result = (res?.result ?? res) as A2aWireResult
    const { events, done } = mapA2aResult(result, ctx)
    this.remember(ctx)
    for (const ev of events) yield ev
    if (done) return
    // The agent answered with a task it is still working on. The turn is not
    // over until the task is; follow it instead of ending with no terminal.
    if (yield* this.followTask(ctx, signal)) return
    yield* this.unfinished(ctx)
  }

  /**
   * Streaming `message/stream` — Server-Sent Events of JSON-RPC responses.
   * If the SSE stream drops before a terminal event, whether it ended or broke,
   * and the agent assigned a task id, follow that task (A2A §7.9) so a transient
   * disconnect does not strand the turn with no `done`/`error`.
   */
  private async *streamPrompt(
    message: A2aMessage,
    ctx: A2aSessionCtx,
    signal?: AbortSignal
  ): AsyncIterable<ExternalAgentEvent> {
    const initial = await this.openSseStream(
      this.method("message/stream", "SendStreamingMessage"),
      this.params({ message }),
      signal
    )
    const outcome = yield* this.consumeSse(initial, ctx, signal)
    if (outcome === true) return
    // Without a task nothing can tell how far the agent came.
    if (outcome instanceof StreamBroken && !ctx.taskId) throw outcome.cause
    // The stream ended without a terminal event. Follow the task, if one was
    // created; the prompt is never sent again.
    if (yield* this.followTask(ctx, signal)) return
    yield* this.unfinished(ctx)
  }

  /**
   * Follow the session's task to a terminal or interrupted state after the
   * stream that started it ended: re-subscribe (A2A SubscribeToTask) while the
   * agent streams, and read it (GetTask) between attempts, backing off from
   * {@link A2A_TASK_FOLLOW_INITIAL_DELAY_MS} to {@link A2A_TASK_FOLLOW_MAX_DELAY_MS},
   * until a subscription has had no news for {@link A2A_TASK_FOLLOW_MS}. No
   * single request can hold it longer than that: each has its own limit, and a
   * subscription that stays open is limited by its silence, not its length. A
   * re-subscription refused for a task that already finished (the spec answers
   * UnsupportedOperation) is not the turn's failure: the next read reports how
   * it ended. Returns whether it ended.
   */
  private async *followTask(
    ctx: A2aSessionCtx,
    signal?: AbortSignal
  ): AsyncGenerator<ExternalAgentEvent, boolean, undefined> {
    const taskId = ctx.taskId
    if (!taskId) return false
    let deadline = Date.now() + A2A_TASK_FOLLOW_MS
    /** `limit`, or what is left of the time to follow. */
    const within = (limit: number) => Math.max(1, Math.min(limit, deadline - Date.now()))
    let delay = A2A_TASK_FOLLOW_INITIAL_DELAY_MS
    let subscribe = this.card?.capabilities?.streaming === true
    for (;;) {
      signal?.throwIfAborted()
      if (subscribe) {
        const limit = silenceLimit(signal)
        try {
          limit.allow(within(A2A_TASK_FOLLOW_REQUEST_MS))
          const stream = await this.openSseStream(
            this.method("tasks/resubscribe", "SubscribeToTask"),
            this.params({ id: taskId }),
            limit.signal
          )
          limit.allow(within(A2A_TASK_FOLLOW_QUIET_MS))
          const outcome = yield* this.consumeSse(stream, ctx, limit.signal, {
            rpcErrors: "return",
            onFrame: (index) => {
              // Every subscription opens with the task as it is (A2A §7.9). Only
              // what follows is news, or an agent that closes each time after
              // that first frame would be followed for ever.
              if (index > 0) {
                deadline = Date.now() + A2A_TASK_FOLLOW_MS
                delay = A2A_TASK_FOLLOW_INITIAL_DELAY_MS
              }
              limit.allow(within(A2A_TASK_FOLLOW_QUIET_MS))
            },
          })
          if (outcome === true) return true
          if (outcome === "rpc-error") subscribe = false
        } catch (error) {
          if (signal?.aborted) throw error
          // Unreachable for now, or no such method: the read below decides.
        } finally {
          limit.stop()
        }
      }
      const limit = silenceLimit(signal)
      try {
        limit.allow(within(A2A_TASK_FOLLOW_REQUEST_MS))
        const polled = await this.getTask(taskId, limit.signal)
        if (polled) {
          const { events, done } = mapA2aResult(polled, ctx)
          this.remember(ctx)
          for (const ev of events) yield ev
          if (done) return true
        }
      } catch (error) {
        if (signal?.aborted) throw error
        // TaskNotFound is final: the agent no longer knows the task.
        if (error instanceof A2aRpcError && error.code === -32001) {
          retireTaskId(ctx, taskId)
          this.remember(ctx)
          yield {
            type: "error",
            timestamp: new Date(),
            error: `A2A task ${taskId} is no longer known to the agent`,
            code: String(error.code),
            recoverable: false,
          }
          yield { type: "done", timestamp: new Date(), success: false }
          return true
        }
      } finally {
        limit.stop()
      }
      if (Date.now() + delay > deadline) return false
      await abortableDelay(delay, signal)
      delay = Math.min(delay * 2, A2A_TASK_FOLLOW_MAX_DELAY_MS)
    }
  }

  /**
   * The turn could not see its task end. Not a success, and not a cancellation:
   * the task keeps its identity, so the conversation can still reach it.
   */
  private async *unfinished(
    ctx: A2aSessionCtx
  ): AsyncGenerator<ExternalAgentEvent, void, undefined> {
    yield {
      type: "error",
      timestamp: new Date(),
      error: ctx.taskId
        ? `A2A task ${ctx.taskId} did not reach a terminal state while this turn followed it; it was not cancelled`
        : "A2A stream ended before a terminal task state",
      recoverable: false,
    }
    yield { type: "done", timestamp: new Date(), success: false }
  }

  /** Open an SSE POST for a streaming method and validate the response. */
  private async openSseStream(
    method: string,
    params: unknown,
    signal?: AbortSignal
  ): Promise<Response> {
    const response = await this.fetchImpl(this.rpcUrl, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...this.requestHeaders(),
      },
      body: JSON.stringify(this.jsonRpc(method, params)),
      ...(signal ? { signal } : {}),
    })
    if (!response.ok || !response.body) {
      throw new Error(`A2A ${method} failed: HTTP ${response.status}`)
    }
    return response
  }

  /**
   * Consume one SSE response: yield mapped events, surface JSON-RPC error
   * frames as `error` events, and return whether a terminal event was seen. A
   * connection that broke is returned, so the caller can tell it from a fault in
   * what the agent sent. Cancelling with `signal` throws.
   */
  private async *consumeSse(
    response: Response,
    ctx: A2aSessionCtx,
    signal?: AbortSignal,
    options: { rpcErrors?: "fail" | "return"; onFrame?: (index: number) => void } = {}
  ): AsyncGenerator<ExternalAgentEvent, boolean | "rpc-error" | StreamBroken, undefined> {
    const frames = readServerSentEvents(response.body as ReadableStream<Uint8Array>, signal)
    let broken: StreamBroken | undefined
    let index = 0
    const readable = async function* () {
      try {
        yield* frames
      } catch (error) {
        if (signal?.aborted) throw error
        broken = new StreamBroken(error)
      }
    }
    for await (const data of readable()) {
      let parsed: { result?: A2aWireResult; error?: A2aRpcErrorBody } | A2aWireResult
      try {
        parsed = JSON.parse(data)
      } catch {
        continue
      }
      const errBody = (parsed as { error?: A2aRpcErrorBody }).error
      if (errBody && typeof errBody.code === "number") {
        // A refused re-subscription is the follower's to interpret.
        if (options.rpcErrors === "return") return "rpc-error"
        yield {
          type: "error",
          timestamp: new Date(),
          error: `A2A stream error ${errBody.code}: ${errBody.message}`,
          code: String(errBody.code),
        }
        yield { type: "done", timestamp: new Date(), success: false }
        return true
      }
      const result = ((parsed as { result?: A2aWireResult }).result ?? parsed) as A2aWireResult
      const { events, done } = mapA2aResult(result, ctx)
      this.remember(ctx)
      options.onFrame?.(index)
      index += 1
      for (const ev of events) yield ev
      if (done) return true
    }
    return broken ?? false
  }

  /** `tasks/get` — fetch the current state of a task (poll / drop recovery). */
  private async getTask(taskId: string, signal?: AbortSignal): Promise<A2aWireResult | undefined> {
    const res = await this.rpc(
      this.method("tasks/get", "GetTask"),
      this.params({ id: taskId }),
      signal
    )
    return (res?.result ?? res) as A2aWireResult | undefined
  }

  async respondToPermission(): Promise<void> {
    // A2A has no ACP-style interactive permission prompts — no-op.
  }

  async cancel(sessionId: string): Promise<void> {
    const ctx = this.sessionCtx.get(sessionId)
    if (ctx?.taskId) {
      const taskId = ctx.taskId
      const response = await this.rpc(
        this.method("tasks/cancel", "CancelTask"),
        this.params({ id: taskId })
      )
      // Only a confirmed terminal response retires the task. A failed or
      // nonterminal cancellation must retain its identity for recovery.
      if (ctx.taskId === taskId && response) {
        mapA2aResult((response.result ?? response) as A2aWireResult, ctx)
        this.remember(ctx)
        await ctx.persist?.writing
      }
    }
  }

  override async healthCheck(): Promise<boolean> {
    if (!this.endpoint) return false
    const card = await this.fetchAgentCard().catch(() => undefined)
    return Boolean(card)
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private async fetchAgentCard(): Promise<AgentCard> {
    // Current spec path is `/.well-known/agent-card.json`; older agents only
    // serve the legacy `/.well-known/agent.json`. Try the canonical path first
    // and fall back so both generations of agents are discoverable.
    try {
      return await this.fetchCardAt(`${this.endpoint}/.well-known/agent-card.json`, "1.0")
    } catch {
      return await this.fetchCardAt(`${this.endpoint}/.well-known/agent.json`)
    }
  }

  private async fetchCardAt(url: string, version?: string): Promise<AgentCard> {
    const res = await this.fetchImpl(url, {
      redirect: "error",
      headers: { ...this.headers, ...(version ? { "A2A-Version": version } : {}) },
    })
    if (!res.ok) throw new Error(`agent card HTTP ${res.status}`)
    return (await res.json()) as AgentCard
  }

  private jsonRpc(method: string, params: unknown) {
    this.rpcId += 1
    return { jsonrpc: "2.0", id: this.rpcId, method, params }
  }

  private method(legacy: string, v1: string): string {
    return this.protocolVersion === "1.0" ? v1 : legacy
  }

  private params<T extends Record<string, unknown>>(params: T): T & { tenant?: string } {
    return this.protocolVersion === "1.0" && this.tenant
      ? { tenant: this.tenant, ...params }
      : params
  }

  private requestHeaders(): Record<string, string> {
    return {
      ...this.headers,
      ...(this.protocolVersion === "1.0" ? { "A2A-Version": "1.0" } : {}),
    }
  }

  private async rpc(
    method: string,
    params: unknown,
    signal?: AbortSignal
  ): Promise<{ result?: A2aWireResult } | undefined> {
    const res = await this.fetchImpl(this.rpcUrl, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", ...this.requestHeaders() },
      body: JSON.stringify(this.jsonRpc(method, params)),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) throw new Error(`A2A ${method} failed: HTTP ${res.status}`)
    const body = (await res.json()) as { result?: A2aWireResult; error?: A2aRpcErrorBody }
    // A JSON-RPC error is delivered with HTTP 200 and an `error` member; without
    // this check a `TaskNotFound` / `UnsupportedOperation` / method-not-found
    // would be mis-read as a successful result.
    if (body?.error && typeof body.error.code === "number") {
      throw new A2aRpcError(method, body.error)
    }
    return body
  }
}

/**
 * Build the A2A parts array for an outbound message from Cognia's content
 * blocks. Text → TextPart; image/file → FilePart (inline base64 or URI);
 * structured data is not produced from chat content (no source block).
 */
function buildA2aParts(message: ExternalAgentMessage, v1: boolean): A2aPart[] {
  const parts: A2aPart[] = []
  for (const c of message.content) {
    if (c.type === "text") {
      if (c.text) parts.push(v1 ? { text: c.text } : { kind: "text", text: c.text })
    } else if (c.type === "image") {
      const hasUrl = c.source.type === "url" && Boolean(c.source.url)
      const hasData = c.source.type !== "url" && c.source.data !== undefined
      if (!hasUrl && !hasData) {
        throw new Error("A2A image content or URL is required")
      }
      if (v1) {
        parts.push({
          ...(hasUrl ? { url: c.source.url } : { raw: c.source.data }),
          ...(c.alt ? { filename: c.alt } : {}),
          mediaType: c.source.mediaType,
        })
      } else {
        const file: A2aFilePayload = { mimeType: c.source.mediaType }
        if (hasUrl) file.uri = c.source.url
        else file.bytes = c.source.data
        if (c.alt) file.name = c.alt
        parts.push({ kind: "file", file })
      }
    } else if (c.type === "file") {
      if (c.content !== undefined && c.encoding !== "base64") {
        parts.push(v1 ? { text: c.content } : { kind: "text", text: c.content })
      } else if (c.content !== undefined && v1) {
        parts.push({
          raw: c.content,
          filename: c.path,
          ...(c.mimeType ? { mediaType: c.mimeType } : {}),
        })
      } else if (c.content !== undefined) {
        const file: A2aFilePayload = { name: c.path }
        if (c.mimeType) file.mimeType = c.mimeType
        file.bytes = c.content
        parts.push({ kind: "file", file })
      } else if (/^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(c.path)) {
        if (v1) {
          parts.push({
            url: c.path,
            filename: c.path,
            ...(c.mimeType ? { mediaType: c.mimeType } : {}),
          })
        } else {
          parts.push({
            kind: "file",
            file: { uri: c.path, name: c.path, ...(c.mimeType ? { mimeType: c.mimeType } : {}) },
          })
        }
      } else {
        throw new Error(`A2A file content or URL is required for path-only file: ${c.path}`)
      }
    }
  }
  // A2A requires at least one part; default to an empty text part.
  if (parts.length === 0) parts.push(v1 ? { text: "" } : { kind: "text", text: "" })
  return parts
}

function parseHttpUrl(raw: string, label: string): URL {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`A2A ${label} is not a valid URL`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`A2A ${label} must use http or https`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`A2A ${label} must not embed credentials`)
  }
  return parsed
}

/**
 * Resolve the RPC URL without allowing an untrusted Agent Card to redirect
 * configured credentials and prompts to a different origin. When the caller
 * explicitly pins `network.rpcEndpoint`, that endpoint is honored directly;
 * otherwise any URL advertised by the Agent Card must stay on the same origin
 * as `network.endpoint`.
 */
function resolveTrustedRpcUrl(
  endpointUrl: URL,
  pinnedRpcEndpoint: string | undefined,
  discoveredUrl: string | undefined
): string {
  if (pinnedRpcEndpoint) {
    return parseHttpUrl(pinnedRpcEndpoint, "network.rpcEndpoint").href
  }
  if (!discoveredUrl) {
    return endpointUrl.href.replace(/\/$/, "")
  }
  const parsedDiscovered = parseHttpUrl(discoveredUrl, "Agent Card RPC URL")
  if (parsedDiscovered.origin !== endpointUrl.origin) {
    throw new Error(
      `A2A Agent Card advertised a cross-origin RPC endpoint (${parsedDiscovered.origin}); configure network.rpcEndpoint explicitly to allow a different origin`
    )
  }
  return parsedDiscovered.href
}

function buildAuthHeaders(net: ExternalAgentConfig["network"]): Record<string, string> {
  const headers: Record<string, string> = { ...(net?.headers ?? {}) }
  if (net?.authMethod === "bearer" && net.bearerToken) {
    headers.authorization = `Bearer ${net.bearerToken}`
  } else if (net?.authMethod === "api-key" && net.apiKey) {
    headers["x-api-key"] = net.apiKey
  }
  return headers
}

function toAcpCapabilities(card: AgentCard | undefined): AcpCapabilities | undefined {
  return { streaming: card?.capabilities?.streaming ?? false, mcpTools: false } as AcpCapabilities
}
