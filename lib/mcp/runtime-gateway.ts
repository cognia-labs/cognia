/**
 * Runtime gateway managing Model Context Protocol (MCP) server connections and invocations.
 *
 * Pools scoped MCP client connections, enforces policy grants, circuit-breaks
 * failing servers, caches discovered tool/resource/prompt capabilities, and
 * emits audit logs and latency metrics.
 */

import type {
  McpCachedToolEntry,
  McpCapabilityCacheRow,
  McpMetricsEvent,
  McpRuntimeStatusSnapshot,
  McpServer,
} from "@cognia/agent-config-types"

import { ProviderHealth } from "@cognia/web-search/provider-health"
import { isMarkedMcpUnauthorized } from "@cognia/agent-contracts/mcp-oauth"
import { getDb } from "@/lib/db/schema"
import { getActiveManagedMcpConnection } from "@/lib/db/external-services"
import { isTauri } from "@/lib/tauri"
import { fingerprintMcpDefinition } from "./server-definition"
import {
  isMcpSseUnauthorized,
  openMcpClient,
  type McpClientInfo,
  type OpenedMcp,
} from "./transport"
import { gatewayDenial, type McpExecutionGrant, type McpExecutionSurface } from "./policy"
import { appendMcpAuditLog } from "@/lib/db/mcp-audit-log"

const DISCOVERY_WINDOW_MS = 5 * 60_000
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_TOOL_TIMEOUT_MS = 60_000
const DEFAULT_CAPABILITY_TTL_MS = 5 * 60_000

interface Lease {
  key: string
  scopeId: string
  serverId: string
  fingerprint: string
  opened: OpenedMcp
}

interface LeaseEntry {
  scopeId: string
  serverId: string
  lease: Promise<Lease>
}

interface CircuitState {
  failures: number
  openUntil: number
  cooldownMs: number
}

class Semaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(private readonly limit: number) {}

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiters.push(resolve))
    this.active += 1
    try {
      return await operation()
    } finally {
      this.active -= 1
      this.waiters.shift()?.()
    }
  }
}

/** Configuration options for {@link McpRuntimeGateway} timeouts, retries, and concurrency. */
export interface RuntimeGatewayOptions {
  open?: typeof openMcpClient
  now?: () => number
  maxConcurrentConnects?: number
  connectTimeoutMs?: number
  toolTimeoutMs?: number
  capabilityTtlMs?: number
  connectAttempts?: number
  retryDelayMs?: number
}

/** Input payload for invoking an MCP tool through {@link McpRuntimeGateway}. */
export interface RuntimeInvokeInput {
  credentialContext?: import("@/lib/execution/personal-egress").PersonalEgressContext
  scopeId: string
  server: McpServer
  toolName: string
  args?: Record<string, unknown>
  signal?: AbortSignal
  deadlineMs?: number
  surface: McpExecutionSurface
  interactive?: boolean
  grant?: McpExecutionGrant
  authProvider?: unknown
  /** Refresh the exact endpoint/scope credential after an explicit 401. */
  refreshAuth?: () => Promise<{ server?: McpServer; authProvider?: unknown } | void>
  clientInfo?: McpClientInfo
}

/** Input payload for reading an MCP resource URI through {@link McpRuntimeGateway}. */
export interface RuntimeReadResourceInput extends Omit<
  RuntimeInvokeInput,
  "toolName" | "args" | "deadlineMs"
> {
  uri: string
  deadlineMs?: number
}

/** Input payload for fetching an MCP prompt template through {@link McpRuntimeGateway}. */
export interface RuntimeGetPromptInput extends Omit<
  RuntimeInvokeInput,
  "toolName" | "args" | "deadlineMs"
> {
  promptName: string
  arguments?: Record<string, string>
  deadlineMs?: number
}

/** Discovered tools, resources, and prompts returned by an MCP server probe. */
export interface RuntimeDiscoveryResult {
  tools: McpCapabilityCacheRow["tools"]
  resources: McpCapabilityCacheRow["resources"]
  prompts: McpCapabilityCacheRow["prompts"]
  cacheHit: boolean
}

type StatusListener = (status: McpRuntimeStatusSnapshot) => void

/** Snapshot of connection, invocation, and error counters for an MCP runtime gateway. */
export interface McpRuntimeMetricsSnapshot {
  connectionAttempts: number
  successfulConnections: number
  failedConnections: number
  connectionLatencyMs: number
  warmReuses: number
  capabilityCacheHits: number
  retries: number
  toolCalls: number
  timeouts: number
  policyDenials: number
}

type MetricsListener = (metrics: McpRuntimeMetricsSnapshot) => void

function emptyMetrics(): McpRuntimeMetricsSnapshot {
  return {
    connectionAttempts: 0,
    successfulConnections: 0,
    failedConnections: 0,
    connectionLatencyMs: 0,
    warmReuses: 0,
    capabilityCacheHits: 0,
    retries: 0,
    toolCalls: 0,
    timeouts: 0,
    policyDenials: 0,
  }
}

/** Pooled MCP runtime gateway handling discovery, tool calls, resources, and prompts. */
export class McpRuntimeGateway {
  private readonly discoveryWindows = new Map<string, number>()
  private readonly discoveryHealth: ProviderHealth
  private readonly open: typeof openMcpClient
  private readonly now: () => number
  private readonly connectTimeoutMs: number
  private readonly toolTimeoutMs: number
  private readonly capabilityTtlMs: number
  private readonly connectAttempts: number
  private readonly retryDelayMs: number
  private readonly semaphore: Semaphore
  private readonly leases = new Map<string, LeaseEntry>()
  private readonly circuits = new Map<string, CircuitState>()
  private readonly statuses = new Map<string, McpRuntimeStatusSnapshot>()
  private readonly listeners = new Set<StatusListener>()
  private metrics = emptyMetrics()
  private readonly metricsListeners = new Set<MetricsListener>()

  constructor(options: RuntimeGatewayOptions = {}) {
    this.open = options.open ?? openMcpClient
    this.now = options.now ?? (() => Date.now())
    this.discoveryHealth = new ProviderHealth({ enabled: true, failureThreshold: 3 }, this.now)
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
    this.capabilityTtlMs = options.capabilityTtlMs ?? DEFAULT_CAPABILITY_TTL_MS
    this.connectAttempts = Math.max(1, options.connectAttempts ?? 2)
    this.retryDelayMs = options.retryDelayMs ?? 300
    this.semaphore = new Semaphore(options.maxConcurrentConnects ?? 4)
  }

  subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getStatusSnapshot(): McpRuntimeStatusSnapshot[] {
    return [...this.statuses.values()]
  }

  subscribeMetrics(listener: MetricsListener): () => void {
    this.metricsListeners.add(listener)
    return () => this.metricsListeners.delete(listener)
  }

  /** Reuse the gateway's session observations when projecting a cold cache.
   * The host sends only an advisory bucket. This never opens a transport. */
  async projectCachedTools(
    servers: ReadonlyArray<Pick<McpServer, "name" | "managedBy" | "toolRiskRules">>,
    cached: Record<string, McpCachedToolEntry[]>,
    sessionId?: string
  ) {
    const { withReviewedReadRoutes } = await import("@/lib/external-services/routing")
    const now = this.now()
    return withReviewedReadRoutes(servers, cached, (server, tool) => {
      if (!sessionId) return 0
      const key = JSON.stringify([sessionId, server, tool])
      const started = this.discoveryWindows.get(key)
      if (started === undefined || now - started >= DISCOVERY_WINDOW_MS) return 0
      const row = this.discoveryHealth.snapshotAll([key])[key]!
      if (row.totalFailures + row.totalSuccesses < 3) return 0
      return row.circuitBreakerOpen || row.successRate < 0.5 ? -1 : row.successRate >= 0.9 ? 1 : 0
    })
  }

  private recordDiscoveryOutcome(event: McpMetricsEvent) {
    if (!event.sessionId || !event.server || !event.toolName) return
    if (event.event !== "tool_call" && event.event !== "tool_error") return
    if (event.event === "tool_error" && !/^HTTP (?:429|5\d\d|5xx)$/.test(event.error ?? "")) return
    const key = JSON.stringify([event.sessionId, event.server, event.toolName])
    const now = this.now()
    const windows = this.discoveryWindows
    if (now - (windows.get(key) ?? -Infinity) >= DISCOVERY_WINDOW_MS) {
      windows.delete(key)
      this.discoveryHealth.reset(key)
      if (windows.size >= 512) {
        const oldest = windows.keys().next().value!
        windows.delete(oldest)
        this.discoveryHealth.reset(oldest)
      }
      windows.set(key, now)
    }
    this.discoveryHealth.recordResult(key, event.event === "tool_call")
  }

  getMetricsSnapshot(): McpRuntimeMetricsSnapshot {
    return { ...this.metrics }
  }

  /**
   * Ingest live sidecar `mcp_metrics` telemetry from chat turns so the MCP
   * Health tab reflects actual sidecar connection, latency, tool-call, and
   * circuit-breaker activity.
   */
  recordExternalMetric(event: McpMetricsEvent): void {
    this.recordDiscoveryOutcome(event)
    const scopeId = event.sessionId || "sidecar"
    switch (event.event) {
      case "connect":
        this.bumpMetric("connectionAttempts")
        this.bumpMetric("successfulConnections")
        if (typeof event.latencyMs === "number" && Number.isFinite(event.latencyMs)) {
          this.bumpMetric("connectionLatencyMs", Math.max(0, Math.round(event.latencyMs)))
        }
        this.emit(scopeId, event.server, "ready")
        break
      case "connect_error":
        this.bumpMetric("connectionAttempts")
        this.bumpMetric("failedConnections")
        if (typeof event.latencyMs === "number" && Number.isFinite(event.latencyMs)) {
          this.bumpMetric("connectionLatencyMs", Math.max(0, Math.round(event.latencyMs)))
        }
        this.emit(scopeId, event.server, "failed", classifyMcpError(event.error ?? ""))
        break
      case "circuit_open":
        this.emit(scopeId, event.server, "degraded", "circuit-open")
        break
      case "tool_call":
        this.bumpMetric("toolCalls")
        break
      case "tool_error":
        this.bumpMetric("toolCalls")
        this.recordOperationError(event.error ?? "")
        break
      case "tools_changed":
        this.emit(scopeId, event.server, "ready")
        break
    }
  }

  async invoke(input: RuntimeInvokeInput): Promise<{
    isError: boolean
    content: unknown[]
    structuredContent?: unknown
  }> {
    const startedAt = this.now()
    this.bumpMetric("toolCalls")
    let sent = false
    try {
      // Desktop WebViews cannot spawn stdio MCP processes or import Node's
      // `node:net`/`node:dns`/`undici` egress guard for http/sse. Route all
      // transports through the sidecar's guarded feature_call while still
      // running OAuth `refreshAuth` retry on HTTP 401.
      if (isTauri() && this.open === openMcpClient) {
        const { callMcpToolViaSidecar } = await import("./discovery")
        const result = await this.withTauriSidecarRetry(
          input,
          true,
          "MCP tool call timed out",
          (activeInput, signal, timeoutMs) => {
            sent = true
            return callMcpToolViaSidecar(
              activeInput.server,
              activeInput.toolName,
              activeInput.args,
              {
                abortSignal: signal,
                surface: activeInput.surface,
                interactive: activeInput.interactive,
                grant: activeInput.grant,
                timeoutMs,
                skipAudit: true,
              },
              { now: this.now }
            )
          }
        )
        void auditOutbound(input, startedAt, this.now(), result.isError ? "tool-error" : undefined)
        return {
          isError: result.isError,
          content: result.content,
          structuredContent: result.structuredContent,
        }
      }
      const { assertPersonalEgress } = await import("@/lib/execution/personal-egress")
      await assertPersonalEgress(input.credentialContext ?? {})
      const timeoutMs = Math.min(input.deadlineMs ?? this.toolTimeoutMs, this.toolTimeoutMs)
      const result = await this.withAuthRefreshRetry(
        input,
        (lease, activeInput) => {
          sent = true
          return callToolWithTimeout(
            lease.opened.client,
            { name: activeInput.toolName, arguments: activeInput.args ?? {} },
            timeoutMs,
            activeInput.signal,
            "MCP tool call timed out",
            activeInput.credentialContext
          )
        },
        true
      )
      void auditOutbound(input, startedAt, this.now(), result.isError ? "tool-error" : undefined)
      return {
        isError: result.isError ?? false,
        content: result.content ?? [],
        structuredContent: result.structuredContent,
      }
    } catch (error) {
      this.recordOperationError(error)
      void auditOutbound(input, startedAt, this.now(), classifyMcpError(error, "call-failed"))
      if (!sent && error instanceof Error) Object.assign(error, { notSent: true })
      throw error
    }
  }

  async readResource(input: RuntimeReadResourceInput): Promise<{
    contents: Array<{
      uri: string
      mimeType?: string
      text?: string
      blob?: string
      _meta?: Record<string, unknown>
    }>
  }> {
    const startedAt = this.now()
    try {
      const runtimeInput = { ...input, toolName: "resources/read" }
      // Desktop WebViews cannot spawn stdio MCP processes or open Node raw
      // sockets directly; route through the sidecar's guarded feature_call.
      if (isTauri() && this.open === openMcpClient) {
        const { readMcpResourceViaSidecar } = await import("./discovery")
        const result = await this.withTauriSidecarRetry(
          runtimeInput,
          false,
          "MCP resource read timed out",
          (activeInput, signal, timeoutMs) =>
            readMcpResourceViaSidecar(
              activeInput.server,
              input.uri,
              {
                abortSignal: signal,
                surface: activeInput.surface,
                interactive: activeInput.interactive,
                grant: activeInput.grant,
                timeoutMs,
                skipAudit: true,
              },
              { now: this.now }
            )
        )
        void auditOutbound(input, startedAt, this.now(), undefined, "call", "resources/read")
        return { contents: result.contents ?? [] }
      }
      const result = await this.withAuthRefreshRetry(runtimeInput, (lease, activeInput) =>
        withTimeout(
          lease.opened.client.readResource({ uri: input.uri }),
          Math.min(input.deadlineMs ?? this.toolTimeoutMs, this.toolTimeoutMs),
          activeInput.signal,
          "MCP resource read timed out"
        )
      )
      void auditOutbound(input, startedAt, this.now(), undefined, "call", "resources/read")
      return { contents: result.contents ?? [] }
    } catch (error) {
      this.recordOperationError(error)
      void auditOutbound(
        input,
        startedAt,
        this.now(),
        classifyMcpError(error, "resource-read-failed"),
        "call",
        "resources/read"
      )
      throw error
    }
  }

  async getPrompt(input: RuntimeGetPromptInput): Promise<{
    description?: string
    messages: Array<{ role: "user" | "assistant"; content: unknown }>
  }> {
    const startedAt = this.now()
    try {
      const runtimeInput = { ...input, toolName: "prompts/get" }
      if (isTauri() && this.open === openMcpClient) {
        const { getMcpPromptViaSidecar } = await import("./discovery")
        const result = await this.withTauriSidecarRetry(
          runtimeInput,
          false,
          "MCP prompt retrieval timed out",
          (activeInput, signal, timeoutMs) =>
            getMcpPromptViaSidecar(
              activeInput.server,
              input.promptName,
              input.arguments,
              {
                abortSignal: signal,
                surface: activeInput.surface,
                interactive: activeInput.interactive,
                grant: activeInput.grant,
                timeoutMs,
                skipAudit: true,
              },
              { now: this.now }
            )
        )
        void auditOutbound(input, startedAt, this.now(), undefined, "call", "prompts/get")
        return { description: result.description, messages: result.messages ?? [] }
      }
      const result = await this.withAuthRefreshRetry(runtimeInput, (lease, activeInput) =>
        withTimeout(
          lease.opened.client.getPrompt({
            name: input.promptName,
            arguments: input.arguments,
          }),
          Math.min(input.deadlineMs ?? this.toolTimeoutMs, this.toolTimeoutMs),
          activeInput.signal,
          "MCP prompt retrieval timed out"
        )
      )
      void auditOutbound(input, startedAt, this.now(), undefined, "call", "prompts/get")
      return { description: result.description, messages: result.messages ?? [] }
    } catch (error) {
      this.recordOperationError(error)
      void auditOutbound(
        input,
        startedAt,
        this.now(),
        classifyMcpError(error, "prompt-get-failed"),
        "call",
        "prompts/get"
      )
      throw error
    }
  }

  async discover(
    input: Omit<RuntimeInvokeInput, "toolName" | "args" | "deadlineMs">
  ): Promise<RuntimeDiscoveryResult> {
    const startedAt = this.now()
    try {
      const revision = await this.authorize({ ...input, toolName: "tools/list" }, false)
      const fingerprint = runtimeFingerprint(input.server)
      const cacheId = `${input.server.id}:${fingerprint}`
      const cached = await readCapabilityCache(cacheId, this.now())
      if (cached) {
        this.bumpMetric("capabilityCacheHits")
        await projectManagedCapabilities(input.server, cached, revision)
        void auditOutbound(input, startedAt, this.now(), undefined, "discover", "capabilities/list")
        return { ...cached, cacheHit: true }
      }

      const lease = await this.getLease({ ...input, toolName: "tools/list" })
      const [tools, resources, prompts] = await this.semaphore.run(async () =>
        withTimeout(
          Promise.all([
            lease.opened.client.listTools(),
            optionalCapability(() => lease.opened.client.listResources(), { resources: [] }),
            optionalCapability(() => lease.opened.client.listPrompts(), { prompts: [] }),
          ]),
          this.connectTimeoutMs,
          input.signal,
          "MCP capability discovery timed out"
        )
      )
      const row: McpCapabilityCacheRow = {
        id: cacheId,
        serverId: input.server.id,
        fingerprint,
        tools: tools.tools ?? [],
        resources: resources.resources ?? [],
        prompts: (prompts.prompts ?? []).map(
          ({ name, description, arguments: promptArguments }) => ({
            name,
            description,
            arguments: promptArguments,
          })
        ),
        expiresAt: this.now() + this.capabilityTtlMs,
        updatedAt: this.now(),
      }
      await writeCapabilityCache(input.server, row, revision)
      await projectManagedCapabilities(input.server, row, revision)
      void auditOutbound(input, startedAt, this.now(), undefined, "discover", "capabilities/list")
      return { tools: row.tools, resources: row.resources, prompts: row.prompts, cacheHit: false }
    } catch (error) {
      this.recordOperationError(error)
      void auditOutbound(
        input,
        startedAt,
        this.now(),
        classifyMcpError(error, "discovery-failed"),
        "discover",
        "capabilities/list"
      )
      throw error
    }
  }

  async closeScope(scopeId: string): Promise<void> {
    const entries = [...this.leases.entries()].filter(([, entry]) => entry.scopeId === scopeId)
    await Promise.all(
      entries.map(async ([key, entry]) => {
        this.leases.delete(key)
        try {
          const lease = await entry.lease
          this.emit(scopeId, lease.serverId, "closing")
          await lease.opened.close()
          this.emit(scopeId, lease.serverId, "idle")
        } catch {
          // Failed/late connects already clean themselves up.
        }
      })
    )
  }

  async reconnect(scopeId: string, serverId: string): Promise<void> {
    this.circuits.delete(serverId)
    await this.closeLeases((entry) => entry.scopeId === scopeId && entry.serverId === serverId)
  }

  /** Close every warm lease for `serverId`, in all scopes (trust revoked or server disabled). */
  async closeServer(serverId: string): Promise<void> {
    const closing = this.closeLeases((entry) => entry.serverId === serverId)
    try {
      const { unregisterMcpChatSurfaces } =
        await import("@/lib/external-services/providers/mcp-chat")
      unregisterMcpChatSurfaces(serverId)
    } catch {
      // Best-effort: chat surfaces may not be loaded in bare CLI/test harnesses.
    }
    await closing
  }

  /** Re-sync cached `@resource` / `/mcp__*` chat surfaces when a server becomes runnable. */
  async refreshServerChatSurfaces(serverId: string): Promise<void> {
    try {
      const { hydrateMcpChatSurfacesForServer } =
        await import("@/lib/external-services/providers/mcp-chat")
      await hydrateMcpChatSurfacesForServer(serverId)
    } catch {
      // Best-effort: chat surfaces may not be loaded in bare CLI/test harnesses.
    }
  }

  private async closeLeases(matches: (entry: LeaseEntry) => boolean): Promise<void> {
    const matching = [...this.leases.entries()].filter(([, entry]) => matches(entry))
    await Promise.all(
      matching.map(async ([key, entry]) => {
        if (this.leases.get(key) === entry) this.leases.delete(key)
        await entry.lease.then((value) => value.opened.close()).catch(() => undefined)
      })
    )
  }

  /**
   * Policy for every operation, not only when a lease is opened. A warm lease
   * is keyed by the definition fingerprint, which disabling, blocking or
   * narrowing a grant does not change, so without this a revoked server kept
   * executing through its existing connection. Saved per-tool deny rules
   * (exact, glob and portable deny policies) are enforced here as well; the
   * transport only sees the server, never which tool is being called.
   */
  private async authorize(
    input: RuntimeInvokeInput,
    toolCall: boolean
  ): Promise<string | undefined> {
    const denial = gatewayDenial(input, toolCall, this.now())
    if (!denial) {
      if (!input.server.managedBy) return
      const connection = await getActiveManagedMcpConnection(input.server)
      if (connection) {
        const surface = input.surface
        if (
          (surface === "chat" || surface === "workflow") &&
          !connection.enabledSurfaces.includes(surface)
        )
          throw new Error(`MCP execution deny: this service is not offered in ${surface}`)
        return connection.updatedAt
      }
      await this.closeServer(input.server.id)
      throw new Error("MCP execution deny: managed service connection unavailable")
    }
    if (denial.revoke === "server") await this.closeServer(input.server.id)
    else if (denial.revoke === "scope") {
      // Not `reconnect`: a policy refusal says nothing about server health,
      // so it must not reset the circuit breaker.
      await this.closeLeases(
        (entry) => entry.scopeId === input.scopeId && entry.serverId === input.server.id
      )
    }
    throw new Error(denial.message)
  }

  async invalidateCapabilities(serverId: string): Promise<void> {
    try {
      await getDb().mcpCapabilityCache.where("serverId").equals(serverId).delete()
    } catch {
      // Non-browser runtimes may use only the live connection cache.
    }
  }

  private async getLease(input: RuntimeInvokeInput): Promise<Lease> {
    const fingerprint = runtimeFingerprint(input.server)
    const key = `${input.scopeId}:${input.server.id}:${fingerprint}`
    const existing = this.leases.get(key)
    if (existing) {
      this.bumpMetric("warmReuses")
      return existing.lease
    }

    const pending = this.connect(input, key, fingerprint)
    const entry: LeaseEntry = { scopeId: input.scopeId, serverId: input.server.id, lease: pending }
    this.leases.set(key, entry)
    try {
      return await pending
    } catch (error) {
      if (this.leases.get(key) === entry) this.leases.delete(key)
      throw error
    }
  }

  private async withTauriSidecarRetry<T>(
    input: RuntimeInvokeInput,
    toolCall: boolean,
    timeoutMessage: string,
    execute: (activeInput: RuntimeInvokeInput, signal: AbortSignal, timeoutMs: number) => Promise<T>
  ): Promise<T> {
    const { assertPersonalEgress, runPersonalEgressOperation } =
      await import("@/lib/execution/personal-egress")
    const runAttempt = async (activeInput: RuntimeInvokeInput): Promise<T> => {
      await this.authorize(activeInput, toolCall)
      const source = activeInput.credentialContext ?? {}
      await assertPersonalEgress(source)
      if (activeInput.signal?.aborted) throw new Error("MCP operation aborted")
      const timeoutMs = Math.min(activeInput.deadlineMs ?? this.toolTimeoutMs, this.toolTimeoutMs)
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(timeoutMessage)
      }
      const controller = new AbortController()
      let timedOut = false
      const forwardAbort = () => controller.abort()
      activeInput.signal?.addEventListener("abort", forwardAbort, { once: true })
      const abortTimer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
      try {
        const operation = runPersonalEgressOperation(source, () =>
          execute(activeInput, controller.signal, timeoutMs)
        )
        return await withTimeout(operation, timeoutMs, activeInput.signal, timeoutMessage)
      } catch (error) {
        if (timedOut) throw new Error(timeoutMessage)
        throw error
      } finally {
        clearTimeout(abortTimer)
        activeInput.signal?.removeEventListener("abort", forwardAbort)
      }
    }
    try {
      return await runAttempt(input)
    } catch (error) {
      if (!input.refreshAuth || !isExplicitUnauthorized(error)) throw error
      const refreshed = await input.refreshAuth()
      const retryInput: RuntimeInvokeInput = {
        ...input,
        ...(refreshed?.server ? { server: refreshed.server } : {}),
        ...(refreshed && "authProvider" in refreshed
          ? { authProvider: refreshed.authProvider }
          : {}),
      }
      this.bumpMetric("retries")
      return runAttempt(retryInput)
    }
  }

  private async withAuthRefreshRetry<T>(
    input: RuntimeInvokeInput,
    operation: (lease: Lease, activeInput: RuntimeInvokeInput) => Promise<T>,
    toolCall = false
  ): Promise<T> {
    await this.authorize(input, toolCall)
    const { assertPersonalEgress } = await import("@/lib/execution/personal-egress")
    // Run callers supply Host provenance; UI/discovery callers may be background.
    const source = input.credentialContext ?? {}
    await assertPersonalEgress(source)
    try {
      const lease = await this.getLease(input)
      await assertPersonalEgress(source)
      return await operation(lease, input)
    } catch (error) {
      if (!input.refreshAuth || !isExplicitUnauthorized(error)) throw error
      await this.reconnect(input.scopeId, input.server.id)
      const refreshed = await input.refreshAuth()
      const retryInput: RuntimeInvokeInput = {
        ...input,
        ...(refreshed?.server ? { server: refreshed.server } : {}),
        ...(refreshed && "authProvider" in refreshed
          ? { authProvider: refreshed.authProvider }
          : {}),
      }
      this.bumpMetric("retries")
      await this.authorize(retryInput, toolCall)
      const lease = await this.getLease(retryInput)
      await assertPersonalEgress(source)
      return operation(lease, retryInput)
    }
  }

  private async connect(
    input: RuntimeInvokeInput,
    key: string,
    fingerprint: string
  ): Promise<Lease> {
    const startedAt = this.now()
    const circuit = this.circuits.get(input.server.id)
    if (circuit && circuit.openUntil > this.now()) {
      this.emit(input.scopeId, input.server.id, "degraded", "circuit-open")
      void auditOutbound(input, startedAt, this.now(), "circuit-open", "connect", "initialize")
      throw new Error(`MCP circuit open until ${circuit.openUntil}`)
    }
    this.emit(input.scopeId, input.server.id, "connecting")
    let lastError: unknown
    for (let attempt = 0; attempt < this.connectAttempts; attempt += 1) {
      this.bumpMetric("connectionAttempts")
      if (attempt > 0) {
        this.bumpMetric("retries")
        if (this.retryDelayMs > 0) await delay(this.retryDelayMs * 2 ** (attempt - 1))
      }
      if (input.signal?.aborted) {
        lastError = new Error("MCP connect aborted")
        break
      }
      // `open` ends the connection with its signal. Later callers share this
      // connection, so the signal of the first one ends only the connecting.
      const connecting = new AbortController()
      const stopConnecting = () => connecting.abort(input.signal?.reason)
      input.signal?.addEventListener("abort", stopConnecting, { once: true })
      try {
        const opened = await this.semaphore.run(() =>
          withTimeout(
            this.open(input.server, {
              signal: connecting.signal,
              authProvider: input.authProvider,
              clientInfo: input.clientInfo,
              surface: input.surface,
              interactive: input.interactive ?? false,
              grant: input.grant,
              toolName: input.toolName,
              fingerprint: fingerprintMcpDefinition(input.server),
              onToolsChanged: () => this.invalidateCapabilities(input.server.id),
              onCapabilitiesChanged: () => this.invalidateCapabilities(input.server.id),
            }),
            this.connectTimeoutMs,
            input.signal,
            "MCP connect timed out",
            (late) => void late.close()
          )
        )
        this.circuits.delete(input.server.id)
        this.bumpMetric("successfulConnections")
        this.bumpMetric("connectionLatencyMs", this.now() - startedAt)
        this.emit(input.scopeId, input.server.id, "ready")
        void auditOutbound(input, startedAt, this.now(), undefined, "connect", "initialize")
        return { key, scopeId: input.scopeId, serverId: input.server.id, fingerprint, opened }
      } catch (error) {
        lastError = error
        if (input.signal?.aborted || isExplicitUnauthorized(error)) break
      } finally {
        input.signal?.removeEventListener("abort", stopConnecting)
      }
    }
    const errorCode = classifyMcpError(lastError)
    this.bumpMetric("failedConnections")
    if (errorCode !== "blocked" && errorCode !== "needs-auth") this.recordFailure(input.server.id)
    this.emit(
      input.scopeId,
      input.server.id,
      errorCode === "needs-auth" ? "needs-auth" : errorCode === "blocked" ? "blocked" : "failed",
      errorCode
    )
    void auditOutbound(input, startedAt, this.now(), errorCode, "connect", "initialize")
    throw lastError
  }

  private recordFailure(serverId: string): void {
    const prior = this.circuits.get(serverId) ?? { failures: 0, openUntil: 0, cooldownMs: 30_000 }
    const failures = prior.failures + 1
    const cooldownMs = Math.min(failures > 3 ? prior.cooldownMs * 2 : 30_000, 300_000)
    this.circuits.set(serverId, {
      failures,
      cooldownMs,
      openUntil: failures >= 3 ? this.now() + cooldownMs : 0,
    })
  }

  private emit(
    scopeId: string,
    serverId: string,
    state: McpRuntimeStatusSnapshot["state"],
    errorCode?: string
  ): void {
    const status = { scopeId, serverId, state, updatedAt: this.now(), errorCode }
    this.statuses.set(`${scopeId}:${serverId}`, status)
    this.listeners.forEach((listener) => listener(status))
  }

  private bumpMetric(key: keyof McpRuntimeMetricsSnapshot, by = 1): void {
    this.metrics = { ...this.metrics, [key]: this.metrics[key] + by }
    const snapshot = this.getMetricsSnapshot()
    this.metricsListeners.forEach((listener) => listener(snapshot))
  }

  private recordOperationError(error: unknown): void {
    const code = classifyMcpError(error)
    if (code === "timeout") this.bumpMetric("timeouts")
    if (code === "blocked") this.bumpMetric("policyDenials")
  }
}

/** Compute a stable configuration fingerprint used to detect MCP server definition changes. */
export function runtimeFingerprint(server: McpServer): string {
  return `${server.revision ?? 1}:${server.credentialVersion ?? 0}:${fingerprintMcpDefinition(server)}`
}

/**
 * Persist capabilities discovered OUTSIDE the gateway: settings tests run
 * through the sidecar directly (`testMcpServer`) because they must work before
 * a server is enabled. Writing the result through the same cache keeps one
 * source of truth for "which tools does this server have", which is what the
 * per-tool switches and the glob deny rules read.
 *
 * Returns false when a managed server's service was paused, replaced or
 * changed since `connectionRevision`, in which case nothing is kept.
 */
export async function recordMcpCapabilities(
  server: McpServer,
  capabilities: Pick<McpCapabilityCacheRow, "tools" | "resources" | "prompts">,
  connectionRevision?: string
): Promise<boolean> {
  const stillInUse = async () =>
    !server.managedBy || Boolean(await getActiveManagedMcpConnection(server, connectionRevision))
  if (!(await stillInUse())) return false
  const now = Date.now()
  const fingerprint = runtimeFingerprint(server)
  await writeCapabilityCache(
    server,
    {
      id: `${server.id}:${fingerprint}`,
      serverId: server.id,
      fingerprint,
      tools: capabilities.tools,
      resources: capabilities.resources,
      prompts: capabilities.prompts,
      expiresAt: now + DEFAULT_CAPABILITY_TTL_MS,
      updatedAt: now,
    },
    connectionRevision
  )
  await projectManagedCapabilities(server, capabilities, connectionRevision)
  return stillInUse()
}

async function projectChatCapabilities(
  server: McpServer,
  row: Pick<McpCapabilityCacheRow, "tools" | "resources" | "prompts">
): Promise<void> {
  try {
    const { syncMcpChatSurfaces } = await import("@/lib/external-services/providers/mcp-chat")
    syncMcpChatSurfaces(server, row)
  } catch {
    // Best-effort: chat surfaces may not be loaded in bare CLI/test harnesses.
  }
}

async function readCapabilityCache(id: string, now: number): Promise<McpCapabilityCacheRow | null> {
  try {
    const row = await getDb().mcpCapabilityCache.get(id)
    return row && row.expiresAt > now ? row : null
  } catch {
    return null
  }
}

async function writeCapabilityCache(
  server: McpServer,
  row: McpCapabilityCacheRow,
  revision?: string
): Promise<void> {
  try {
    const db = getDb()
    if (server.managedBy) {
      const written = await db.transaction(
        "rw",
        db.serviceConnections,
        db.mcpCapabilityCache,
        async () => {
          if (!(await getActiveManagedMcpConnection(server, revision))) return false
          await db.mcpCapabilityCache.put(row)
          return true
        }
      )
      if (!written) return
    } else {
      await db.mcpCapabilityCache.put(row)
    }
    // Mirror the tool names onto the synced summary. The capability cache is
    // host-local, so a paired client would otherwise see a server with no
    // tools and nothing to toggle.
    const { projectMcpSummaryTools } = await import("@/lib/db/mcp-servers")
    await projectMcpSummaryTools(
      row.serverId,
      row.tools.map((tool) => tool.name)
    )
  } catch {
    // Persistence is best-effort in CLI/tests; the scoped connection is still valid.
  }
}

async function projectManagedCapabilities(
  server: McpServer,
  row: Pick<McpCapabilityCacheRow, "tools" | "resources" | "prompts">,
  revision?: string
): Promise<void> {
  if (!server.managedBy) return projectChatCapabilities(server, row)
  try {
    const { projectManagedMcpCapabilities } = await import("@/lib/external-services/providers/mcp")
    const connection = await getActiveManagedMcpConnection(server, revision)
    if (connection) projectManagedMcpCapabilities(server, row, connection.enabledSurfaces)
  } catch {
    // The service may be disabled while discovery is completing. Its native
    // MCP cache stays valid, but no catalog route is published without a live
    // service contribution.
  }
}

/** A managed server stopped answering: its service offers none of its capabilities for now. */
export function clearManagedMcpCapabilities(server: McpServer, revision?: string): Promise<void> {
  return projectManagedCapabilities(server, { tools: [], resources: [], prompts: [] }, revision)
}

/** A managed server was deleted: its service keeps nothing that it offered. */
export async function withdrawDeletedMcpCapabilities({ id, managedBy }: McpServer): Promise<void> {
  if (!managedBy) return
  const { withdrawManagedMcpCapabilities } = await import("@/lib/external-services/providers/mcp")
  await withdrawManagedMcpCapabilities({
    ...managedBy,
    providerRef: { kind: "mcp", serverId: id },
  })
}

/**
 * Whether a failed tool call never reached the server: no connection, or a
 * refusal on this side. Every other failure leaves open what the tool did, so
 * repeating the call could do it twice.
 */
export function isMcpCallNotSent(error: unknown): error is Error {
  return error instanceof Error && "notSent" in error && error.notSent === true
}

/** A stable code for a failed operation, as status and audit rows show it. */
export function classifyMcpError(error: unknown, fallback = "connect-failed"): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/auth|unauthorized|401/i.test(message)) return "needs-auth"
  if (/execution (?:deny|ask)|trust is blocked|pending MCP/i.test(message)) return "blocked"
  if (/timeout|timed out/i.test(message)) return "timeout"
  if (/abort/i.test(message)) return "aborted"
  return fallback
}

/**
 * Whether a failure means the server refused our credential, so refreshing
 * the token and trying again is the fix.
 *
 * Only structural signals count: the SDK's `UnauthorizedError`, an HTTP
 * status of 401 (`SdkHttpError.status`, a fetch-style `status`), the SDK's
 * `SseError` with code 401, or the sidecar's leading 401 marker on an
 * error that crossed IPC as text. Words in a message never count: a tool's
 * JSON-RPC error saying "Unauthorized: repo scope missing" is the tool's
 * answer, and treating it as an expired token would refresh and run the tool
 * a second time, then report the refresh's failure instead of the tool's.
 */
export function isExplicitUnauthorized(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const candidate = error as {
    name?: unknown
    status?: unknown
    statusCode?: unknown
    code?: unknown
    message?: unknown
  }
  return (
    candidate.name === "UnauthorizedError" ||
    candidate.status === 401 ||
    candidate.statusCode === 401 ||
    isMcpSseUnauthorized(error) ||
    (typeof candidate.message === "string" && isMarkedMcpUnauthorized(candidate.message))
  )
}

async function optionalCapability<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/method not found|unsupported|-32601/i.test(message)) return fallback
    throw error
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function callToolWithTimeout(
  client: OpenedMcp["client"],
  params: { name: string; arguments?: Record<string, unknown> },
  timeoutMs: number,
  signal: AbortSignal | undefined,
  message: string,
  personalContext: RuntimeInvokeInput["credentialContext"]
) {
  const { assertPersonalEgress } = await import("@/lib/execution/personal-egress")
  await assertPersonalEgress(personalContext ?? {})
  if (signal?.aborted) throw new Error("MCP operation aborted")
  const controller = new AbortController()
  let timedOut = false
  const forwardAbort = () => controller.abort()
  signal?.addEventListener("abort", forwardAbort, { once: true })
  const abortTimer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const { runPersonalEgressOperation } = await import("@/lib/execution/personal-egress")
  const operation = runPersonalEgressOperation(personalContext ?? {}, () =>
    client.callTool(params, undefined, {
      signal: controller.signal,
      timeout: timeoutMs,
    })
  )
  try {
    return await withTimeout(operation, timeoutMs, signal, message)
  } catch (error) {
    if (timedOut) throw new Error(message)
    throw error
  } finally {
    clearTimeout(abortTimer)
    signal?.removeEventListener("abort", forwardAbort)
  }
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  message: string,
  onLate?: (value: T) => void
): Promise<T> {
  if (signal?.aborted) throw new Error("MCP operation aborted")
  let timeout: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  const gate = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), timeoutMs)
    if (signal) {
      abort = () => reject(new Error("MCP operation aborted"))
      signal.addEventListener("abort", abort, { once: true })
    }
  })
  try {
    return await Promise.race([operation, gate])
  } catch (error) {
    if (onLate) void operation.then(onLate).catch(() => undefined)
    throw error
  } finally {
    if (timeout) clearTimeout(timeout)
    if (signal && abort) signal.removeEventListener("abort", abort)
  }
}

/** Shared default {@link McpRuntimeGateway} instance used across the application. */
export const defaultMcpRuntimeGateway = new McpRuntimeGateway()

async function auditOutbound(
  input: Pick<RuntimeInvokeInput, "server" | "surface"> &
    Partial<Pick<RuntimeInvokeInput, "toolName">>,
  startedAt: number,
  completedAt: number,
  errorCode?: string,
  phase: "connect" | "discover" | "call" = "call",
  tool = input.toolName ?? "unknown"
): Promise<void> {
  try {
    const denied = errorCode === "blocked"
    await appendMcpAuditLog({
      ts: completedAt,
      tool,
      scope: "n/a",
      allowed: !denied,
      latencyMs: completedAt - startedAt,
      direction: "outbound",
      phase,
      serverId: input.server.id,
      executionSurface: input.surface,
      decision: denied ? "deny" : "allow",
      durationMs: completedAt - startedAt,
      errorCode,
    })
  } catch {
    // Audit storage must never change the tool result.
  }
}
