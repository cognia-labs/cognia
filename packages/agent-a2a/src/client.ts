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
  ExternalAgentTaskReading,
} from "@cognia/agent-contracts/external-agent"
import type { SessionCreateOptions } from "@cognia/agent-contracts/adapter"
import type { AgentFetch, AgentOutboundGate } from "@cognia/agent-contracts/host"
import { BaseProtocolAdapter } from "@cognia/agent-runtime-kit/base-adapter"
import { contentBlocksText } from "@cognia/agent-runtime-kit/content-blocks"
import {
  TURN_DELIVERY_UNCERTAIN_ERROR_CODE,
  TURN_STOP_UNCONFIRMED_ERROR_CODE,
} from "@cognia/agent-runtime-kit/turn-accumulator"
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
/** How long the agent may take to answer that a task is cancelled. */
export const A2A_CANCEL_REQUEST_MS = 10_000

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

/** A stream that failed before it was over. `cause` says how. */
class StreamBroken {
  constructor(readonly cause: unknown) {}
}

/** The connection was lost before the agent reacted to a message for its paused task. */
class A2aUnansweredError extends Error {
  constructor(taskId: string) {
    super(
      `The connection was lost before the A2A agent answered, and task ${taskId} still waits for input`
    )
    this.name = "A2aUnansweredError"
  }
}

/** One message on its way to the agent, and the reply to it. */
interface A2aTurn {
  sessionId: string
  /** Ends the turn's requests: with the caller's signal, or once its task is over. */
  stop: AbortController
  /** The task the turn is in: the one it continues, then the one the agent named. */
  taskId?: string
  /** The agent answered this message, so it has it. */
  accepted: boolean
  /** A cancel that came before the agent named a task. */
  cancelRequested?: boolean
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

class A2aHttpError extends Error {
  constructor(
    method: string,
    readonly status: number
  ) {
    super(`A2A ${method} failed: HTTP ${status}`)
    this.name = "A2aHttpError"
  }
}

/** JSON-RPC and A2A (§8) errors that turn a request away before any work starts. */
const REFUSAL_CODES: ReadonlySet<number> = new Set([
  -32700, -32600, -32601, -32602, -32001, -32003, -32004, -32005, -32007, -32008, -32009,
])
const TASK_NOT_FOUND = -32001
const TASK_NOT_CANCELABLE = -32002

/** Raised before a byte of the request is written. */
const NEVER_CONNECTED_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
])

/** Whether `error` proves that the agent did not take the message. */
function provesNotDelivered(error: unknown): boolean {
  if (error instanceof A2aRpcError) return REFUSAL_CODES.has(error.code)
  if (error instanceof A2aHttpError)
    return error.status >= 400 && error.status < 500 && error.status !== 408
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const code = (cause as { code?: unknown }).code
    if (typeof code === "string" && NEVER_CONNECTED_CODES.has(code)) return true
  }
  return false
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
/**
 * The tasks that are over, each with the events that ended it. A task ends
 * once, but both the stream it runs in and the answer to a cancel report it:
 * whichever comes second is a late frame, and a turn that missed the first one
 * reads here how its task ended.
 */
const retiredTasksByCtx = new WeakMap<A2aSessionCtx, Map<string, ExternalAgentEvent[]>>()

function isTaskIdRetired(ctx: A2aSessionCtx, taskId: string | undefined): boolean {
  return Boolean(taskId && retiredTasksByCtx.get(ctx)?.has(taskId))
}

function retireTaskId(
  ctx: A2aSessionCtx,
  taskId: string | undefined,
  outcome: ExternalAgentEvent[] = []
): void {
  if (!taskId) return
  if (ctx.taskId === taskId) delete ctx.taskId
  let retired = retiredTasksByCtx.get(ctx)
  if (!retired) {
    retired = new Map()
    retiredTasksByCtx.set(ctx, retired)
  }
  if (retired.has(taskId)) return
  if (retired.size >= MAX_RETIRED_TASK_IDS) {
    const oldest = retired.keys().next().value
    if (oldest !== undefined) retired.delete(oldest)
  }
  retired.set(taskId, outcome)
}

/** What the events that ended a task say about it. */
function summarizeEndedTask(
  taskId: string,
  events: readonly ExternalAgentEvent[]
): A2aRecoveredTaskSummary {
  const artifacts = events.flatMap((ev) =>
    ev.type === "artifact_update" ? [{ artifactId: ev.artifactId, blocks: ev.blocks }] : []
  )
  const text = events
    .map((ev) => (ev.type === "message_delta" && ev.delta.type === "text" ? ev.delta.text : ""))
    .join("")
  const error = events.find((ev) => ev.type === "error")
  const end = events.find((ev) => ev.type === "done")
  return {
    taskId,
    state: end?.success
      ? "completed"
      : end?.stopReason === "cancelled"
        ? "canceled"
        : error?.code === "rejected"
          ? "rejected"
          : "failed",
    artifacts,
    ...(text ? { text } : {}),
    ...(error ? { error: error.error } : {}),
  }
}

function readingOf(ended: A2aRecoveredTaskSummary): ExternalAgentTaskReading {
  const text =
    (ended.text ?? "") + contentBlocksText(ended.artifacts.flatMap((artifact) => artifact.blocks))
  return {
    taskId: ended.taskId,
    state: ended.state === "completed" || ended.state === "canceled" ? ended.state : "failed",
    ...(text ? { text } : {}),
    ...(ended.error ? { error: ended.error } : {}),
  }
}

/** Per-session A2A context (the contextId threads a multi-turn conversation). */
interface A2aSessionCtx {
  contextId?: string
  taskId?: string
  /** Offline-completed task summary recovered during `resumeSession` (ADV06). */
  recoveredTask?: A2aRecoveredTaskSummary
  /** A task that ended offline, as the turn of its own it was; see `subscribeSessionEvents`. */
  recoveredTurn?: ExternalAgentEvent[]
  /** The turn that runs now. */
  turn?: A2aTurn
  /** The cancel on its way, so a caller's cancel and its signal ask once. */
  cancelling?: { taskId: string; request: Promise<void> }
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
/** The task waits for its owner and goes on with the next message. */
const PAUSED_TASK_STATES: ReadonlySet<A2aTaskState> = new Set(["input-required", "auth-required"])

/** The state a Task or a status update carries; undefined for anything else. */
function taskStateOf(wire: A2aWireResult | undefined): A2aTaskState | undefined {
  const result = wire && unwrapA2aResult(wire)
  return result && "status" in result ? normalizeTaskState(result.status?.state) : undefined
}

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
    // The record is this array itself, so it also holds the terminal frame added below.
    retireTaskId(ctx, taskId ?? ctx.taskId, events)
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
      // A failed task was a running one, even when it is the first thing heard:
      // say so, or the message looks undelivered and is sent again.
      events.push({ type: "progress", timestamp: now, progress: 0, message: "working" })
    // falls through
    case "rejected":
      events.push({
        type: "error",
        timestamp: now,
        error: `A2A task ${state}${status?.message ? `: ${textOfParts(status.message.parts)}` : ""}`,
        code: state,
      })
      events.push({ type: "done", timestamp: now, success: false })
      return { events, done: true }
    default:
      // Unknown says nothing about the task, whatever the stream does next.
      return { events, done: false }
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
    for (const ctx of this.sessionCtx.values())
      ctx.turn?.stop.abort(new Error("Disconnected from the A2A agent"))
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

  /**
   * A task that ended while no process followed it is a turn of its own. It
   * goes to whoever watches the session, never into the answer to the next
   * message; without a watcher `metadata.recoveredTask` still tells of it.
   */
  subscribeSessionEvents(
    sessionId: string,
    listener: (event: ExternalAgentEvent) => void
  ): () => void {
    let subscribed = true
    // Not before the caller holds its subscription, as with any later event.
    queueMicrotask(() => {
      const ctx = this.sessionCtx.get(sessionId)
      const recovered = subscribed ? ctx?.recoveredTurn : undefined
      if (!ctx || !recovered) return
      delete ctx.recoveredTurn
      for (const event of recovered) listener({ ...event, sessionId })
    })
    return () => {
      subscribed = false
    }
  }

  /** Ends the session here. Its record stays, so it can be resumed later. */
  async closeSession(sessionId: string): Promise<void> {
    this.sessionCtx.get(sessionId)?.turn?.stop.abort(new Error("The A2A session was closed"))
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
   * both `session.metadata.recoveredTask` and `recoveredTurn` (ADV06).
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
        const { events: recoveryEvents } = mapA2aResult(polled, ctx)
        const ended = summarizeEndedTask(taskId, recoveryEvents)
        ctx.recoveredTask = ended
        if (ended.text || ended.artifacts.length > 0 || ended.error) {
          ctx.recoveredTurn = [{ type: "session_start", timestamp: new Date() }, ...recoveryEvents]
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
      if (error instanceof A2aRpcError && error.code === TASK_NOT_FOUND) retireTaskId(ctx, taskId)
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
    const turn: A2aTurn = {
      sessionId,
      stop: new AbortController(),
      accepted: false,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
    }
    const signal = options?.signal
    const onAbort = () => turn.stop.abort(signal?.reason)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
    ctx.turn = turn
    this.updateSession(sessionId, { status: "executing" })
    let sent = false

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

      turn.stop.signal.throwIfAborted()
      sent = true
      let finished = false
      for await (const event of this.runTurn(a2aMessage, ctx, turn)) {
        if (event.type === "done") finished = true
        yield event
      }
      if (!finished) yield* this.unfinished(ctx)
    } catch (err) {
      const outcome = this.outcomeOf(ctx, turn)
      if (signal?.aborted) {
        yield* this.stoppedByOwner(ctx, turn, sent)
      } else if (outcome) {
        yield* outcome
      } else {
        // The next message must not name a task the agent has forgotten.
        if (err instanceof A2aRpcError && err.code === TASK_NOT_FOUND) {
          retireTaskId(ctx, ctx.taskId)
          this.remember(ctx)
        }
        yield {
          type: "error",
          timestamp: new Date(),
          error: err instanceof Error ? err.message : String(err),
          ...(sent && (turn.accepted || !provesNotDelivered(err))
            ? { code: TURN_DELIVERY_UNCERTAIN_ERROR_CODE }
            : {}),
        }
        yield { type: "done", timestamp: new Date(), success: false }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort)
      this.releaseTurn(ctx, turn)
      // The turn is over once the store has what it ended with.
      await ctx.persist?.writing
    }
  }

  private releaseTurn(ctx: A2aSessionCtx, turn: A2aTurn): void {
    if (ctx.turn !== turn) return
    delete ctx.turn
    this.updateSession(turn.sessionId, { status: "idle" })
  }

  /** How the turn's task ended, when something other than the turn's stream learned it. */
  private outcomeOf(ctx: A2aSessionCtx, turn: A2aTurn): ExternalAgentEvent[] | undefined {
    const outcome = turn.taskId && retiredTasksByCtx.get(ctx)?.get(turn.taskId)
    return outcome && outcome.length > 0 ? outcome : undefined
  }

  /**
   * The owner stopped waiting. The task runs on the agent's side, so ending the
   * request here stops nothing: the agent is asked, and a turn it did not
   * confirm as stopped says so.
   */
  private async *stoppedByOwner(
    ctx: A2aSessionCtx,
    turn: A2aTurn,
    sent: boolean
  ): AsyncGenerator<ExternalAgentEvent, void, undefined> {
    const taskId = turn.taskId
    if (sent && taskId && !isTaskIdRetired(ctx, taskId)) {
      let reason = "the agent did not confirm that it stopped"
      try {
        await this.cancelTask(ctx, taskId)
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error)
      }
      if (!isTaskIdRetired(ctx, taskId)) {
        yield {
          type: "error",
          timestamp: new Date(),
          error: `A2A task ${taskId} may still be running: ${reason}`,
          code: TURN_STOP_UNCONFIRMED_ERROR_CODE,
          recoverable: false,
        }
      }
    }
    // The task may have ended by itself before the agent read the request.
    const outcome = sent ? this.outcomeOf(ctx, turn) : undefined
    if (outcome) yield* outcome
    else yield { type: "done", timestamp: new Date(), success: false, stopReason: "cancelled" }
  }

  /**
   * Send the message, as `message/stream` where the agent streams and as
   * `message/send` where it does not, and stay with its task until that is over.
   * However the first request ends before then (an answer with a task still
   * working, a stream that closed or broke, an error in the middle), the task is
   * asked about next (A2A §7.9) and the message is never sent again.
   */
  private async *runTurn(
    message: A2aMessage,
    ctx: A2aSessionCtx,
    turn: A2aTurn
  ): AsyncGenerator<ExternalAgentEvent, void, undefined> {
    const signal = turn.stop.signal
    let failure: StreamBroken | undefined
    try {
      if (this.card?.capabilities?.streaming === true) {
        const stream = await this.openSseStream(
          this.method("message/stream", "SendStreamingMessage"),
          this.params({ message }),
          signal
        )
        const outcome = yield* this.consumeSse(stream, ctx, turn, signal)
        if (outcome === true) return
        if (outcome instanceof StreamBroken) failure = outcome
      } else {
        const res = await this.rpc(
          this.method("message/send", "SendMessage"),
          this.params({ message }),
          signal
        )
        const { events, done } = this.observe((res?.result ?? res) as A2aWireResult, ctx, turn)
        yield* events
        if (done) return
      }
    } catch (error) {
      if (signal.aborted) throw error
      failure = new StreamBroken(error)
    }
    // Without a task nothing can tell how far the agent came, and a message it
    // turned away changed nothing about the task it was meant for.
    if (failure && (!ctx.taskId || (!turn.accepted && provesNotDelivered(failure.cause))))
      throw failure.cause
    if (yield* this.followTask(ctx, turn)) return
    yield* this.unfinished(ctx)
  }

  /** Map one result of the turn and remember what it says about the session. */
  private observe(
    result: A2aWireResult,
    ctx: A2aSessionCtx,
    turn: A2aTurn
  ): ReturnType<typeof mapA2aResult> {
    const mapped = mapA2aResult(result, ctx)
    turn.accepted = true
    if (ctx.taskId) turn.taskId = ctx.taskId
    this.remember(ctx)
    if (turn.cancelRequested && ctx.taskId) {
      turn.cancelRequested = false
      // The turn ends when the agent says so; a refused cancel leaves it running.
      void this.cancelTask(ctx, ctx.taskId).catch(() => undefined)
    }
    // A frame of a task that is already over brings nothing but the fact.
    return mapped.done && mapped.events.length === 0
      ? { events: this.outcomeOf(ctx, turn) ?? [], done: true }
      : mapped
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
    turn: A2aTurn
  ): AsyncGenerator<ExternalAgentEvent, boolean, undefined> {
    const signal = turn.stop.signal
    const taskId = ctx.taskId
    if (!taskId) return false
    let deadline = Date.now() + A2A_TASK_FOLLOW_MS
    /** `limit`, or what is left of the time to follow. */
    const within = (limit: number) => Math.max(1, Math.min(limit, deadline - Date.now()))
    let delay = A2A_TASK_FOLLOW_INITIAL_DELAY_MS
    let subscribe = this.card?.capabilities?.streaming === true
    for (;;) {
      signal.throwIfAborted()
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
          const outcome = yield* this.consumeSse(stream, ctx, turn, limit.signal, {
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
          // A refused re-subscription is no failure of the turn: see above.
          if (outcome instanceof StreamBroken && outcome.cause instanceof A2aRpcError)
            subscribe = false
        } catch (error) {
          if (signal.aborted || error instanceof A2aUnansweredError) throw error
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
          this.assertAnswered(polled, taskId, turn)
          const { events, done } = this.observe(polled, ctx, turn)
          yield* events
          if (done) return true
          if (taskStateOf(polled) === "unknown") {
            yield {
              type: "error",
              timestamp: new Date(),
              error: `The A2A agent cannot tell how task ${taskId} stands; it was not cancelled`,
              code: TURN_DELIVERY_UNCERTAIN_ERROR_CODE,
              recoverable: false,
            }
            yield { type: "done", timestamp: new Date(), success: false }
            return true
          }
        }
      } catch (error) {
        if (signal.aborted || error instanceof A2aUnansweredError) throw error
        // TaskNotFound is final: the agent no longer knows the task.
        if (error instanceof A2aRpcError && error.code === TASK_NOT_FOUND) {
          retireTaskId(ctx, taskId)
          this.remember(ctx)
          yield {
            type: "error",
            timestamp: new Date(),
            error: `A2A task ${taskId} is no longer known to the agent`,
            code: TURN_DELIVERY_UNCERTAIN_ERROR_CODE,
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
   * A message that answers a paused task got no reply, and the task is still
   * paused: nothing shows whether the answer arrived. Reporting the old pause
   * again would read as if the agent had taken it and asked once more.
   */
  private assertAnswered(result: A2aWireResult, taskId: string, turn: A2aTurn): void {
    const state = taskStateOf(result)
    if (!turn.accepted && state && PAUSED_TASK_STATES.has(state))
      throw new A2aUnansweredError(taskId)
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
      code: TURN_DELIVERY_UNCERTAIN_ERROR_CODE,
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
    if (!response.ok || !response.body) throw new A2aHttpError(method, response.status)
    return response
  }

  /**
   * Consume one SSE response: yield mapped events and return whether a terminal
   * event was seen. A connection that broke and a JSON-RPC error frame are both
   * returned, so the caller can tell them from a stream that ended. Cancelling
   * with `signal` throws.
   *
   * With `onFrame` the stream is a re-subscription: it opens with the task as it
   * was before, which alone does not answer the message.
   */
  private async *consumeSse(
    response: Response,
    ctx: A2aSessionCtx,
    turn: A2aTurn,
    signal: AbortSignal,
    options: { onFrame?: (index: number) => void } = {}
  ): AsyncGenerator<ExternalAgentEvent, boolean | StreamBroken, undefined> {
    const frames = readServerSentEvents(response.body as ReadableStream<Uint8Array>, signal)
    let broken: StreamBroken | undefined
    let index = 0
    const readable = async function* () {
      try {
        yield* frames
      } catch (error) {
        if (signal.aborted) throw error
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
      if (errBody && typeof errBody.code === "number")
        return new StreamBroken(new A2aRpcError("stream", errBody))
      const result = ((parsed as { result?: A2aWireResult }).result ?? parsed) as A2aWireResult
      if (options.onFrame && turn.taskId) this.assertAnswered(result, turn.taskId, turn)
      const { events, done } = this.observe(result, ctx, turn)
      options.onFrame?.(index)
      index += 1
      yield* events
      if (done) return true
      // `final` says that the stream is over, not how the task went.
      if ((unwrapA2aResult(result) as Partial<A2aStatusUpdate>).final === true) return false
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

  /**
   * Ask the agent to cancel the session's task. Resolving means that the agent
   * took the request, not that the task is over: the running turn ends when its
   * task does, whether this answer or the turn's own stream says so first.
   */
  async cancel(sessionId: string): Promise<void> {
    const ctx = this.sessionCtx.get(sessionId)
    if (ctx?.taskId) await this.cancelTask(ctx, ctx.taskId)
    else if (ctx?.turn) ctx.turn.cancelRequested = true
  }

  /**
   * How a task of this session stands. One whose end was already heard answers
   * from that; any other is asked about, and an end found this way leaves the
   * session as if its turn had reported it. Throws when the agent cannot be
   * reached, which says nothing about the task.
   */
  async readSessionTask(sessionId: string, taskId: string): Promise<ExternalAgentTaskReading> {
    const ctx = this.sessionCtx.get(sessionId)
    const heard = ctx && retiredTasksByCtx.get(ctx)?.get(taskId)
    if (heard?.length) return readingOf(summarizeEndedTask(taskId, heard))
    const limit = silenceLimit()
    let polled: A2aWireResult | undefined
    try {
      limit.allow(A2A_TASK_FOLLOW_REQUEST_MS)
      polled = await this.getTask(taskId, limit.signal)
    } catch (error) {
      if (!(error instanceof A2aRpcError) || error.code !== TASK_NOT_FOUND) throw error
      if (ctx) {
        retireTaskId(ctx, taskId)
        this.remember(ctx)
        await ctx.persist?.writing
      }
      return { taskId, state: "not_found" }
    } finally {
      limit.stop()
    }
    const state = taskStateOf(polled) ?? "unknown"
    if (!polled || !TERMINAL_TASK_STATES.has(state)) {
      return {
        taskId,
        state: PAUSED_TASK_STATES.has(state)
          ? "paused"
          : state === "unknown"
            ? "unknown"
            : "working",
      }
    }
    const { events } = mapA2aResult(polled, ctx?.taskId === taskId ? ctx : {})
    if (ctx) {
      this.remember(ctx)
      await ctx.persist?.writing
    }
    return readingOf(summarizeEndedTask(taskId, events))
  }

  private cancelTask(ctx: A2aSessionCtx, taskId: string): Promise<void> {
    if (ctx.cancelling?.taskId === taskId) return ctx.cancelling.request
    const request = this.requestCancel(ctx, taskId).finally(() => {
      if (ctx.cancelling?.request === request) delete ctx.cancelling
    })
    ctx.cancelling = { taskId, request }
    return request
  }

  private async requestCancel(ctx: A2aSessionCtx, taskId: string): Promise<void> {
    const limit = silenceLimit()
    try {
      limit.allow(A2A_CANCEL_REQUEST_MS)
      let answer: A2aWireResult | undefined
      try {
        const response = await this.rpc(
          this.method("tasks/cancel", "CancelTask"),
          this.params({ id: taskId }),
          limit.signal
        )
        answer = (response?.result ?? response) as A2aWireResult | undefined
      } catch (error) {
        // A task that already ended is not cancelable either (A2A §3.1.5).
        if (!(error instanceof A2aRpcError) || error.code !== TASK_NOT_CANCELABLE) throw error
        answer = await this.getTask(taskId, limit.signal)
        const state = taskStateOf(answer)
        if (!state || !TERMINAL_TASK_STATES.has(state)) throw error
      }
      // Only a confirmed terminal response retires the task. A failed or
      // nonterminal cancellation must retain its identity for recovery.
      if (ctx.taskId !== taskId || !answer) return
      mapA2aResult(answer, ctx)
      const turn = ctx.turn
      if (turn?.taskId === taskId && isTaskIdRetired(ctx, taskId)) {
        // The turn need not wait for a stream that may never say it again, and
        // the session is free even when nobody reads the turn any more.
        turn.stop.abort(new Error(`A2A task ${taskId} is over`))
        this.releaseTurn(ctx, turn)
      }
      this.remember(ctx)
      await ctx.persist?.writing
    } finally {
      limit.stop()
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
    if (!res.ok) throw new A2aHttpError(method, res.status)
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
