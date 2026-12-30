/**
 * Native HTTP and SSE protocol adapter for Crush (`crush server` v1 API).
 * Manages workspace/client registration, SSE event subscriptions, incremental message decoding,
 * turn cancellation, and interactive tool permission grants behind host ports.
 */

import type { SessionCreateOptions } from "@cognia/agent-contracts/adapter"
import type {
  AgentApprovalPolicy,
  AgentDiagnosticRedactor,
  AgentFetch,
  AgentOutboundGate,
  AgentToolPreApproval,
} from "@cognia/agent-contracts/host"
import type {
  AcpPermissionRequest,
  AcpPermissionResponse,
  ExternalAgentConfig,
  ExternalAgentEvent,
  ExternalAgentExecutionOptions,
  ExternalAgentMessage,
  ExternalAgentSession,
} from "@cognia/agent-contracts/external-agent"
import { BaseProtocolAdapter } from "@cognia/agent-runtime-kit/base-adapter"
import { promptInputPassesGate } from "@cognia/agent-runtime-kit/prompt-gate"
import {
  composeInstructions,
  turnInstructions,
} from "@cognia/agent-runtime-kit/session-instructions"
import { TURN_DELIVERY_UNCERTAIN_ERROR_CODE } from "@cognia/agent-runtime-kit/turn-accumulator"
import { CrushEventDecoder, readCrushStream } from "./events"
import { CRUSH_EXECUTION_SEMANTICS, CRUSH_PROTOCOL } from "./manifest"

/** Handle to a running Crush v1 HTTP service owned by a session. */
export interface CrushOwnedService {
  endpoint: string
  headers?: Record<string, string>
  close(): Promise<void>
}
/** Factory that starts a session-scoped Crush HTTP service for a workspace directory. */
export type CrushServiceLauncher = (
  config: ExternalAgentConfig,
  cwd: string,
  signal?: AbortSignal
) => Promise<CrushOwnedService>
/** Host dependencies injected into `CrushAdapter` for networking, PII gating, and approvals. */
export interface CrushClientDeps {
  fetch: AgentFetch
  outboundGate: AgentOutboundGate
  redactDiagnostic: AgentDiagnosticRedactor
  approvalPolicy: AgentApprovalPolicy
  isToolPreApproved?: AgentToolPreApproval
  launch?: CrushServiceLauncher
}
interface Turn {
  controller: AbortController
  cancelled: boolean
  /** `sent` from the moment the prompt may have reached Crush, `accepted` once it said so. */
  phase: "preparing" | "sent" | "accepted"
  /** Crush confirmed a cancel request it got after it had the prompt. */
  stopped: boolean
}
interface NativeSession {
  service: CrushOwnedService
  workspaceId: string
  clientId: string
  /** The instructions this session runs under. */
  instructions: string
  /** The instructions its native conversation already holds. */
  delivered?: string
  turn?: Turn
  pending: Map<string, Record<string, unknown>>
}
/** Crush answered and refused, so what was asked did not happen. */
class CrushRefusal extends Error {}

/** Protocol adapter communicating with Crush over its v1 HTTP and SSE API. */
export class CrushAdapter extends BaseProtocolAdapter {
  readonly protocol = CRUSH_PROTOCOL
  readonly semantics = CRUSH_EXECUTION_SEMANTICS
  private states = new Map<string, NativeSession>()
  constructor(private readonly deps: CrushClientDeps) {
    super()
  }
  async connect(config: ExternalAgentConfig): Promise<void> {
    await this.disconnect()
    this._connectionStatus = "connecting"
    try {
      if (config.requireApprovalFor?.length)
        throw new Error(
          "Crush cannot force an approval for native tools that do not request permission"
        )
      if (!config.network?.endpoint && !this.deps.launch)
        throw new Error("Crush needs a confined service launcher or loopback endpoint")
      if (config.network?.endpoint) {
        endpoint(config.network.endpoint)
        await this.request(fromConfig(config), "/v1/health")
      }
      this._config = config
      this._capabilities = { streaming: true, mcpTools: false }
      this._connectionStatus = "connected"
    } catch (error) {
      this._connectionStatus = "error"
      throw error
    }
  }
  async disconnect(): Promise<void> {
    await Promise.all([...this.states.keys()].map((id) => this.closeSession(id)))
    this._sessions.clear()
    this._connectionStatus = "disconnected"
  }
  override async healthCheck(): Promise<boolean> {
    if (!this.isConnected()) return false
    const active = this.states.values().next().value as NativeSession | undefined
    if (active) {
      try {
        await this.request(active.service, "/v1/health")
        return true
      } catch {
        return false
      }
    }
    if (this._config?.network?.endpoint) {
      try {
        await this.request(fromConfig(this._config), "/v1/health")
        return true
      } catch {
        return false
      }
    }
    return false
  }
  async createSession(options: SessionCreateOptions = {}): Promise<ExternalAgentSession> {
    return this.open(undefined, options)
  }
  async resumeSession(
    id: string,
    options: SessionCreateOptions = {}
  ): Promise<ExternalAgentSession> {
    if (this.states.has(id)) return this._sessions.get(id)!
    return this.open(id, options)
  }
  private async open(
    id: string | undefined,
    options: SessionCreateOptions
  ): Promise<ExternalAgentSession> {
    if (!this.isConnected() || !this._config) throw new Error("Crush is not connected")
    rejectUnsupported(options)
    const cwd = options.cwd ?? this._config.process?.cwd
    if (!cwd || !/^(?:\/|[A-Za-z]:[\\/])/.test(cwd) || cwd.includes("\0"))
      throw new Error("Crush requires an absolute workspace")
    const instructions = composeInstructions(options)
    if (!this.deps.outboundGate(instructions))
      throw new Error("Crush instructions blocked by the PII gate")
    const service = this.deps.launch
      ? await this.deps.launch(this._config, cwd)
      : fromConfig(this._config)
    let state: NativeSession | undefined
    try {
      endpoint(service.endpoint)
      await this.request(service, "/v1/health")
      const clientId = crypto.randomUUID()
      const workspace = object(
        await (
          await this.request(service, "/v1/workspaces", "POST", {
            path: cwd,
            client_id: clientId,
            // Every tool call asks, so it reaches Cognia's approval. Older
            // servers read `yolo`; newer ones read `permission_mode` (empty
            // means normal). Each ignores the field it does not know.
            yolo: false,
            permission_mode: "normal",
          })
        ).json()
      )
      const workspaceId = nonempty(workspace.id)
      if (!workspaceId) throw new Error("Crush did not return a workspace identity")
      state = { service, workspaceId, clientId, instructions, pending: new Map() }
      // A workspace already open keeps the mode it was opened with, and a
      // config default may still apply: only one that asks may run here.
      const mode = workspace.permission_mode
      if (workspace.yolo === true || (mode !== undefined && mode !== "normal"))
        throw new Error(
          `Crush workspace runs tools without asking (permission mode ${String(mode ?? "yolo")})`
        )
      await this.request(service, path(state, "/agent/init"), "POST", { interactive: true })
      const native = object(
        await (
          await this.request(
            service,
            path(state, id ? `/sessions/${encodeURIComponent(id)}` : "/sessions"),
            id ? "GET" : "POST",
            id ? undefined : { title: "Cognia" }
          )
        ).json()
      )
      if (!nonempty(native.id) || (id && native.id !== id))
        throw new Error("Crush did not return the requested native session")
      id = String(native.id)
      const now = new Date()
      const session: ExternalAgentSession = {
        id,
        agentId: this._config.id,
        status: "active",
        permissionMode: options.permissionMode ?? this._config.defaultPermissionMode ?? "default",
        allowedTools: options.allowedTools,
        createdAt: now,
        lastActivityAt: now,
        metadata: { cwd, workspaceId, nativeSessionId: id },
      }
      this.states.set(id, state)
      this._sessions.set(id, session)
      return session
    } catch (error) {
      if (state)
        await this.request(
          service,
          `/v1/clients/${encodeURIComponent(state.clientId)}`,
          "DELETE"
        ).catch(() => {})
      await service.close()
      throw error
    }
  }
  async closeSession(id: string): Promise<void> {
    const state = this.states.get(id)
    if (!state) return
    try {
      await this.cancel(id)
      await this.request(
        state.service,
        `/v1/clients/${encodeURIComponent(state.clientId)}`,
        "DELETE"
      )
    } finally {
      await state.service.close()
      this.states.delete(id)
      this._sessions.delete(id)
    }
  }
  async cancel(id: string): Promise<void> {
    const state = this.states.get(id)
    const turn = state?.turn
    if (!state || !turn) return
    turn.cancelled = true
    try {
      // Before the prompt is sent there is nothing of this turn to stop, and the
      // request would stop whatever else runs in the session.
      if (turn.phase !== "preparing") {
        const accepted = turn.phase === "accepted"
        await this.stopNativeRun(state, id, turn.controller.signal)
        turn.stopped = accepted
      }
    } catch (error) {
      // The turn ended on its own first, and took this request down with it.
      if (state.turn === turn) throw error
    } finally {
      turn.controller.abort()
      if (state.turn === turn) state.pending.clear()
    }
  }
  private async stopNativeRun(
    state: NativeSession,
    id: string,
    signal?: AbortSignal
  ): Promise<void> {
    await this.request(
      state.service,
      path(state, `/agent/sessions/${encodeURIComponent(id)}/cancel`),
      "POST",
      undefined,
      signal
    )
  }
  async respondToPermission(id: string, response: AcpPermissionResponse): Promise<void> {
    const state = this.state(id),
      native = state.pending.get(response.requestId)
    if (!native) throw new Error("Crush permission request is not pending")
    await this.request(state.service, path(state, "/permissions/grant"), "POST", {
      permission: native,
      action: response.granted
        ? response.scope === "session"
          ? "allow_session"
          : "allow"
        : "deny",
    })
    state.pending.delete(response.requestId)
  }
  async *prompt(
    id: string,
    message: ExternalAgentMessage,
    options: ExternalAgentExecutionOptions = {}
  ): AsyncIterable<ExternalAgentEvent> {
    const state = this.state(id),
      session = this._sessions.get(id)!
    if (state.turn) throw new Error("Crush session already has a turn in flight")
    rejectUnsupported(options)
    const instructions = turnInstructions(state.instructions, options)
    const prompt = [
      instructions === state.delivered ? "" : instructions,
      ...message.content.map((part) => {
        if (part.type === "text") return part.text
        if (part.type === "file" && part.content !== undefined && part.encoding !== "base64")
          return `File context (${part.path}):\n${part.content}`
        throw new Error(`Crush does not support ${part.type} content through this adapter`)
      }),
    ]
      .filter(Boolean)
      .join("\n\n")
    if (
      !promptInputPassesGate(message, this.deps.outboundGate, { options }) ||
      !this.deps.outboundGate(prompt)
    )
      throw new Error("Crush prompt blocked by the PII gate")
    const controller = new AbortController()
    const turn: Turn = { controller, cancelled: false, phase: "preparing", stopped: false }
    state.turn = turn
    const base = () => ({ sessionId: id, timestamp: new Date() })
    const messageId = this.generateMessageId(),
      runId = crypto.randomUUID(),
      prior = new Set<string>(),
      decoder = new CrushEventDecoder(id, runId, messageId, prior)
    const abort = () => {
      void this.cancel(id).catch(() => {})
    }
    options.signal?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(abort, options.timeout ?? this._config?.timeout ?? 300_000)
    session.status = "executing"
    try {
      if (options.signal?.aborted) abort()
      controller.signal.throwIfAborted()
      const history: unknown = await (
        await this.request(
          state.service,
          path(state, `/sessions/${encodeURIComponent(id)}/messages`),
          "GET",
          undefined,
          controller.signal
        )
      ).json()
      if (!Array.isArray(history)) throw new Error("Malformed Crush session history")
      for (const message of history) {
        const native = object(message)
        if (typeof native.id !== "string") throw new Error("Malformed Crush message identity")
        prior.add(native.id)
      }
      // The stream comes first: Crush refuses `current-session` from a
      // client with no open stream (409), and a subscription established
      // before the prompt is posted cannot be outrun by a fast turn.
      const events = await this.request(
        state.service,
        path(state, `/events?client_id=${encodeURIComponent(state.clientId)}`),
        "GET",
        undefined,
        controller.signal
      )
      if (!events.body) throw new Error("Crush returned no event stream")
      await this.request(
        state.service,
        path(state, `/current-session?client_id=${encodeURIComponent(state.clientId)}`),
        "POST",
        { session_id: id },
        controller.signal
      )
      // A cancel during the requests above must not be overtaken by the prompt.
      controller.signal.throwIfAborted()
      turn.phase = "sent"
      await this.request(
        state.service,
        path(state, "/agent"),
        "POST",
        { session_id: id, run_id: runId, prompt },
        controller.signal
      )
      turn.phase = "accepted"
      state.instructions = instructions
      state.delivered = instructions
      yield { ...base(), type: "message_start", messageId, role: "assistant" }
      for await (const raw of readCrushStream(events.body)) {
        const wire = object(JSON.parse(raw))
        const inner = ["permission_request", "question_batch_request"].includes(String(wire.type))
          ? object(object(wire.payload).payload)
          : {}
        // The first-party server scopes this client's stream to the current
        // session and its descendants. Preserve child-session permissions so
        // native delegation cannot stall or lose the host approval boundary.
        if (wire.type === "permission_request" && nonempty(inner.session_id)) {
          const requestId = nonempty(inner.id),
            name = nonempty(inner.tool_name)
          if (!requestId || !name) throw new Error("Malformed Crush permission request")
          const request: AcpPermissionRequest = {
            id: requestId,
            requestId,
            sessionId: id,
            toolCallId: nonempty(inner.tool_call_id),
            title: nonempty(inner.description) ?? name,
            toolInfo: { id: name, name },
            rawInput: object(inner.params ?? {}),
          }
          state.pending.set(requestId, inner)
          const configured = this.deps.approvalPolicy(this._config, request),
            mode = options.permissionMode ?? session.permissionMode
          const granted =
            mode === "plan"
              ? false
              : configured === "ask"
                ? undefined
                : configured === "approve"
                  ? true
                  : mode === "bypassPermissions"
                    ? true
                    : mode === "dontAsk"
                      ? (this.deps.isToolPreApproved?.(
                          name,
                          request.rawInput,
                          options.allowedTools ?? session.allowedTools
                        ) ?? false)
                      : undefined
          if (granted === undefined) yield { ...base(), type: "permission_request", request }
          else await this.respondToPermission(id, { requestId, granted })
        } else if (wire.type === "question_batch_request" && nonempty(inner.session_id))
          throw new Error("Crush interactive questions require an unsupported elicitation control")
        for (const event of decoder.decode(wire))
          yield event.type === "error" && event.error
            ? { ...event, error: this.deps.redactDiagnostic(event.error) }
            : event
        if (decoder.ended) break
      }
      if (!decoder.ended && !turn.cancelled)
        throw new Error("Crush stream ended without its run_complete event")
      if (!decoder.ended) yield { ...base(), type: "done", success: false, stopReason: "cancelled" }
    } catch (error) {
      if (!turn.cancelled)
        yield {
          ...base(),
          type: "error",
          error: this.deps.redactDiagnostic(error instanceof Error ? error.message : String(error)),
          ...(turn.phase === "sent" && !(error instanceof CrushRefusal)
            ? { code: TURN_DELIVERY_UNCERTAIN_ERROR_CODE }
            : {}),
        }
      yield {
        ...base(),
        type: "done",
        success: false,
        stopReason: turn.cancelled ? "cancelled" : "refusal",
      }
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", abort)
      if (!decoder.ended && turn.phase !== "preparing" && !turn.stopped)
        await this.stopNativeRun(state, id).catch(() => {})
      controller.abort()
      state.turn = undefined
      state.pending.clear()
      session.status = "active"
      session.lastActivityAt = new Date()
    }
  }
  private state(id: string): NativeSession {
    const value = this.states.get(id)
    if (!value) throw new Error("Unknown Crush session")
    return value
  }
  private async request(
    service: CrushOwnedService,
    route: string,
    method = "GET",
    body?: unknown,
    signal?: AbortSignal
  ): Promise<Response> {
    if (body !== undefined && !this.deps.outboundGate(body))
      throw new Error("Crush payload blocked by the PII gate")
    const response = await this.deps.fetch(endpoint(service.endpoint) + route, {
      method,
      redirect: "error",
      headers: { "Content-Type": "application/json", ...service.headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
      timeout: route.includes("/events?") ? undefined : 15_000,
    })
    if (!response.ok) throw new CrushRefusal(`Crush HTTP ${response.status}`)
    return response
  }
}
function path(state: NativeSession, suffix: string): string {
  return `/v1/workspaces/${encodeURIComponent(state.workspaceId)}${suffix}`
}
function endpoint(raw: string): string {
  const u = new URL(raw)
  if (
    !["http:", "https:"].includes(u.protocol) ||
    !["127.0.0.1", "[::1]"].includes(u.hostname) ||
    u.username ||
    u.password ||
    u.pathname !== "/" ||
    u.search ||
    u.hash
  )
    throw new Error("Crush requires a confined loopback origin")
  return u.origin
}
function fromConfig(config: ExternalAgentConfig): CrushOwnedService {
  return {
    endpoint: config.network!.endpoint,
    headers: {
      ...config.network?.headers,
      ...(config.network?.bearerToken
        ? { Authorization: `Bearer ${config.network.bearerToken}` }
        : {}),
    },
    close: async () => {},
  }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Malformed Crush response")
  return value as Record<string, unknown>
}
function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined
}
function rejectUnsupported(options: SessionCreateOptions | ExternalAgentExecutionOptions): void {
  const o = options as SessionCreateOptions & ExternalAgentExecutionOptions
  const servers = o.context?.custom?.mcpServers
  if (o.mcpServers?.length || (Array.isArray(servers) && servers.length))
    throw new Error("Crush host MCP injection is not supported")
  if (o.additionalDirectories?.length || o.files?.length || o.model || o.reasoningEffort)
    throw new Error("Unsupported Crush workspace, model, or file control")
}
