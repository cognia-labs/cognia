/**
 * Broker runtime (`ManagedIdeBrokerRuntime`) bridging a managed code-server
 * IDE instance with Cognia's plugin host.
 *
 * Routes IDE RPC requests and notifications, enforces host trust, permission
 * guards, and user consent prompts, and records diagnostic RPC traces.
 */
import type { CodeServerBrokerNotification, CodeServerBrokerRequest } from "@/lib/codeserver/client"
import { codeServerClient, CODESERVER_EVENTS } from "@/lib/codeserver/client"
import { isHostTrusted } from "@/lib/workspace/host-trust"
import { getPluginManager } from "@/lib/plugin/core/manager"
import { invokePluginApi } from "@/lib/plugin/core/transport"
import { getPluginConsentBroker } from "@/lib/plugin/security/consent-broker"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { onTauriEvent } from "@/lib/tauri/events"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import { useAccountStore } from "@/stores/account/account-store"
import type { Plugin, PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import type { PluginToolPermissionResult } from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import type {
  PluginIdeExecutableResource,
  PluginIdeProtocolServer,
  PluginIdeProviderDeclaration,
} from "@cognia/plugin-contract/types/plugin/plugin-ide"

import { IDE_CAPABILITY_CATALOG, IDE_PROVIDER_CATALOG } from "./catalog"
import { isDevModeActive, isPluginSimulated, simulatedDecision } from "./dev-mode"
import { normalizeIdeManifest } from "./manifest"
import {
  ManagedProtocolRuntime,
  type ManagedProtocolFamily,
  type ManagedProtocolRequest,
  type ManagedProtocolStart,
} from "./protocol-runtime"

const DEFAULT_PROVIDER_TIMEOUT_MS = 30_000
const CIRCUIT_FAILURE_LIMIT = 3
const CIRCUIT_OPEN_MS = 30_000
const MAX_READ_CONCURRENCY = 8
const MAX_RPC_TRACES = 500
const MAX_AGENT_EVENT_QUEUE = 256

/**
 * How the renderer handled one broker request, recorded only while Managed IDE
 * Dev Mode is on. The host's frame trace (`codeserver_broker_trace`) shows the
 * wire; this adds what only the renderer knows: the plugin, provider and
 * operation, and whether a simulated permission was in force. The two join on
 * root, generation and request id.
 */
export interface ManagedIdeRpcTrace {
  timestamp: number
  durationMs: number
  method: string
  root: string
  generation: number
  requestId: string
  /** A Dev Mode permission simulation applied to this plugin. */
  simulated: boolean
  pluginId?: string
  providerId?: string
  operation?: string
  outcome: "success" | "error"
  errorCode?: number
  errorCategory?: string
}

const rpcTraces: ManagedIdeRpcTrace[] = []

export function getManagedIdeRpcTraces(): ManagedIdeRpcTrace[] {
  return rpcTraces.map((trace) => ({ ...trace }))
}

export function clearManagedIdeRpcTraces(): void {
  rpcTraces.length = 0
}

const CONTEXTUAL_PERMISSIONS = new Set<PluginPermission>([
  "shell:execute",
  "process:spawn",
  "debug:control",
  "tests:run",
  "notebook:execute",
  "agent:control",
  "filesystem:write",
])

const WRITE_PERMISSIONS = new Set<PluginPermission>([
  "editor:write",
  "filesystem:write",
  "git:write",
  "shell:execute",
  "process:spawn",
  "debug:control",
  "tests:run",
  "notebook:execute",
  "agent:control",
])

const PROVIDER_EVENTS: Partial<Record<PluginIdeProviderDeclaration["kind"], Set<string>>> = {
  "text-document-content": new Set(["change"]),
  "file-system": new Set(["change"]),
  "tree-data": new Set(["change"]),
  "file-decoration": new Set(["change"]),
  "language-status-item": new Set(["change"]),
  authentication: new Set(["sessionsChanged"]),
  "chat-participant": new Set(["stream", "approval"]),
  "language-model-chat-provider": new Set(["stream", "approval"]),
  "language-model-tool": new Set(["stream", "approval"]),
  "mcp-server-definition": new Set(["definitionsChanged"]),
}

export interface ManagedIdeAgentInvocationContext {
  signal: AbortSignal
  onEvent(event: import("@/lib/ai/agent/execution/capture-types").CaptureStreamEvent): void
  requestApproval(
    toolName: string,
    input: Record<string, unknown>
  ): Promise<PluginToolPermissionResult>
}

export interface ManagedIdeBrokerDependencies {
  getPlugin(pluginId: string): Plugin | undefined
  isWorkspaceTrusted(root: string): Promise<boolean>
  validatePaths(root: string, paths: string[]): Promise<string[]>
  createContent(
    root: string,
    generation: number,
    pluginId: string,
    providerId: string,
    permission: PluginPermission | null,
    bytes: Uint8Array
  ): Promise<unknown>
  redeemContent(
    root: string,
    generation: number,
    pluginId: string,
    providerId: string,
    permission: PluginPermission | null,
    handleId: string
  ): Promise<Uint8Array>
  authorize(pluginId: string, permission: PluginPermission, reason: string): Promise<boolean>
  requirePermission(pluginId: string, permission: PluginPermission, reason: string): void
  invoke(pluginId: string, handler: string, args: unknown[]): Promise<unknown>
  activate?(pluginId: string, event: string): Promise<void>
  invokeAgent(
    agentId: string,
    prompt: string,
    context: ManagedIdeAgentInvocationContext
  ): Promise<unknown>
  protocolStart(input: ManagedProtocolStart): Promise<{
    sessionId: string
    connection?: { endpoint?: string; headers?: Record<string, string>; capabilities?: unknown }
  }>
  protocolRequest(input: ManagedProtocolRequest): Promise<unknown>
  protocolCancel(input: {
    root: string
    generation: number
    pluginId: string
    protocolId: string
    consumerId?: string
    invocationId: string
  }): Promise<boolean>
  protocolDocument(
    input: Omit<ManagedProtocolRequest, "method" | "payload" | "invocationId"> & {
      operation: "open" | "change" | "close"
      uri: string
      languageId?: string
      text?: string
    }
  ): Promise<void>
  protocolStop(input: {
    root: string
    generation: number
    pluginId: string
    protocolId: string
    consumerId?: string
  }): Promise<void>
  /** Release what the protocol sessions hold besides their processes. */
  protocolDispose?(): Promise<void>
  getUserId(): string
  stateGet(pluginId: string, scope: ManagedIdeStateScope, key: string): Promise<unknown>
  stateSet(
    pluginId: string,
    scope: ManagedIdeStateScope,
    key: string,
    value: unknown
  ): Promise<void>
  stateDelete(pluginId: string, scope: ManagedIdeStateScope, key: string): Promise<void>
  stateKeys(pluginId: string, scope: ManagedIdeStateScope): Promise<string[]>
  secretGet(pluginId: string, scope: ManagedIdeStateScope, key: string): Promise<string | null>
  secretSet(
    pluginId: string,
    scope: ManagedIdeStateScope,
    key: string,
    value: string
  ): Promise<void>
  secretDelete(pluginId: string, scope: ManagedIdeStateScope, key: string): Promise<void>
  secretKeys(pluginId: string, scope: ManagedIdeStateScope): Promise<string[]>
  /** Send a provider event to the extension host (`codeserver_broker_notify`). */
  notify(
    root: string,
    generation: number,
    params: {
      pluginId: string
      providerId: string
      invocationId?: string
      event: string
      payload?: unknown
    }
  ): Promise<void>
  expectedHostId: string
  now(): number
}

export interface ManagedIdeStateScope {
  userId: string
  hostId: string
  workspaceRoot: string
  area: "global" | "workspace" | "secrets"
}

export interface ProviderInvokeParams {
  invocationId: string
  pluginId: string
  pluginVersion: string
  manifestHash: string
  catalogHash: string
  hostId: string
  workspaceRoot: string
  workspaceTrusted: boolean
  providerId: string
  providerKind: string
  handler: string
  permission: PluginPermission | null
  operation: string
  arguments: unknown[]
  capabilityTicket?: string
}

interface ProtocolParams {
  invocationId: string
  pluginId: string
  pluginVersion: string
  manifestHash: string
  catalogHash: string
  hostId: string
  workspaceRoot: string
  workspaceTrusted: boolean
  family: ManagedProtocolFamily
  protocolId: string
  consumerId?: string
  capabilityTicket?: string
  method?: string
  payload?: unknown
  document?: {
    operation: "open" | "change" | "close"
    uri: string
    languageId?: string
    text?: string
  }
}

interface ManagedIdeStateParams {
  pluginId: string
  pluginVersion: string
  manifestHash: string
  catalogHash: string
  hostId: string
  workspaceRoot: string
  workspaceTrusted: boolean
  area: "global" | "workspace"
  key?: string
  value?: unknown
}

interface CircuitState {
  failures: number
  openUntil: number
}

interface InflightInvocation {
  controller: AbortController
  pluginId: string
  providerId: string
  operation: string
  eventTail: Promise<void>
  queuedEvents: number
  approvals: Map<
    string,
    {
      resolve: (decision: PluginToolPermissionResult) => void
      reject: (error: unknown) => void
    }
  >
}

interface InflightProtocolInvocation {
  controller: AbortController
  root: string
  generation: number
  invocationId: string
  pluginId: string
  protocolId: string
  consumerId?: string
}

/** How long a call ticket is valid after it was issued or last used. */
const PROTOCOL_TICKET_MS = 5 * 60_000
const PROTOCOL_SWEEP_MS = 60_000
const PROTOCOL_IDLE_SWEEPS = PROTOCOL_TICKET_MS / PROTOCOL_SWEEP_MS

/**
 * A protocol process that was started for one plugin over one connection.
 *
 * The extension stops it when it is done. When that request never comes, the
 * sweep ends it: every call and every `cognia/protocol/renew` starts the wait
 * anew, and a session that saw neither for longer than a ticket lives is
 * nobody's. The renewal is for an endpoint the extension uses directly, since
 * those calls do not pass through here.
 */
interface ProtocolSession {
  root: string
  generation: number
  pluginId: string
  protocolId: string
  consumerId?: string
  tickets: Set<string>
  /**
   * Sweeps since the last use. Counted and not timed, because the sessions of a
   * computer that slept for an hour have not been idle for an hour.
   */
  idleSweeps: number
  /** Nothing uses it any more; its process still has to end. */
  retired: boolean
  stopping?: Promise<void>
}

function managedProviderActivation(
  provider: PluginIdeProviderDeclaration,
  operation: string
): string | undefined {
  const metadata = provider.metadata ?? {}
  if (provider.kind === "custom-editor" && operation === "resolve")
    return `onCustomEditor:${provider.id}`
  if (provider.kind === "file-system" && typeof metadata.scheme === "string")
    return `onFileSystem:${metadata.scheme}`
  if (
    (provider.kind === "notebook-serializer" || provider.kind === "notebook-controller") &&
    typeof metadata.notebookType === "string"
  )
    return `onNotebook:${metadata.notebookType}`
  if (provider.kind === "debug-configuration" && typeof metadata.debugType === "string")
    return `onDebugResolve:${metadata.debugType}`
  return undefined
}

export class ManagedIdeBrokerRuntime {
  private readonly generations = new Map<string, number>()
  private readonly circuits = new Map<string, CircuitState>()
  private readonly tickets = new Map<string, { scope: string; expiresAt: number }>()
  private readonly protocolTickets = new Map<string, { scope: string; expiresAt: number }>()
  private readonly protocolSessions = new Map<string, ProtocolSession>()
  private protocolSweep: ReturnType<typeof setInterval> | null = null
  private readonly inflight = new Map<string, InflightInvocation>()
  private readonly inflightProtocols = new Map<string, InflightProtocolInvocation>()
  /**
   * JSON-RPC request id → the invocation it started, so a generic
   * `$/cancelRequest` from the extension (its request deadline passed) can
   * stop the same work a `cognia/provider/cancel` would.
   */
  private readonly requestInvocations = new Map<string, string>()
  private readonly scheduler = new ProviderScheduler(MAX_READ_CONCURRENCY)

  constructor(
    private readonly dependencies: ManagedIdeBrokerDependencies = createManagedIdeBrokerDependencies()
  ) {}

  async dispatch(request: CodeServerBrokerRequest): Promise<unknown> {
    const startedAt = this.dependencies.now()
    const requestKey = this.requestKey(request.root, request.generation, request.id)
    const invocationId = invocationIdOf(request.params)
    if (invocationId !== null) {
      this.requestInvocations.set(
        requestKey,
        this.invocationKey(request.root, request.generation, invocationId)
      )
    }
    try {
      const result = await this.dispatchInner(request)
      this.recordTrace(request, startedAt, "success")
      return result
    } catch (error) {
      this.recordTrace(request, startedAt, "error", error)
      throw error
    } finally {
      this.requestInvocations.delete(requestKey)
    }
  }

  private async dispatchInner(request: CodeServerBrokerRequest): Promise<unknown> {
    if (request.method === "cognia/contribution/activate") return this.activateContribution(request)
    if (request.method.startsWith("cognia/protocol/")) {
      return this.dispatchProtocol(request)
    }
    if (
      request.method.startsWith("cognia/state/") ||
      request.method.startsWith("cognia/secrets/")
    ) {
      return this.dispatchManagedStorage(request)
    }
    if (request.method !== "cognia/provider/invoke") {
      throw brokerError(-32601, "IDE_BROKER_METHOD_NOT_FOUND", request.method)
    }
    const params = validateInvokeParams(request.params)
    const { plugin, normalized } = await this.verifyManifestScope(request, params)
    const provider = findProvider(normalized.providers, params)
    const mutation =
      provider.kind === "file-system" &&
      ["writeFile", "createDirectory", "delete", "rename", "copy"].includes(params.operation)
    const effectiveProvider = mutation
      ? { ...provider, permission: "filesystem:write" as const }
      : provider
    if (
      effectiveProvider.permission &&
      !(plugin.manifest.permissions ?? []).includes(effectiveProvider.permission)
    )
      throw brokerError(-32003, "IDE_PERMISSION_NOT_DECLARED", effectiveProvider.permission)
    if (
      mutation &&
      (provider.metadata?.options as { isReadonly?: unknown } | undefined)?.isReadonly === true
    )
      throw brokerError(-32003, "IDE_FILESYSTEM_READONLY", provider.id)
    const providerArguments = (await transformContentHandles(params.arguments, {
      decode: (handleId) =>
        this.dependencies.redeemContent(
          request.root,
          request.generation,
          params.pluginId,
          params.providerId,
          provider.permission ?? null,
          handleId
        ),
    })) as unknown[]
    const hostPaths = collectHostPaths(
      providerArguments,
      provider.kind === "file-system" && typeof provider.metadata?.scheme === "string"
        ? provider.metadata.scheme
        : undefined
    )
    if (hostPaths.length > 0) {
      await this.dependencies.validatePaths(request.root, hostPaths)
    }

    const circuitKey = `${params.pluginId}:${params.providerId}`
    this.assertCircuitClosed(circuitKey)
    const timeoutMs = provider.metadata?.timeoutMs
    const deadline =
      typeof timeoutMs === "number" && timeoutMs > 0
        ? Math.min(timeoutMs, DEFAULT_PROVIDER_TIMEOUT_MS)
        : DEFAULT_PROVIDER_TIMEOUT_MS
    const invocationKey = this.invocationKey(request.root, request.generation, params.invocationId)
    if (this.inflight.has(invocationKey)) {
      throw brokerError(-32600, "IDE_DUPLICATE_INVOCATION_ID", params.invocationId)
    }
    const controller = new AbortController()
    this.inflight.set(invocationKey, {
      controller,
      pluginId: params.pluginId,
      providerId: params.providerId,
      operation: params.operation,
      eventTail: Promise.resolve(),
      queuedEvents: 0,
      approvals: new Map(),
    })
    const operation = async () => {
      const invocation = this.inflight.get(invocationKey)
      if (!invocation) {
        throw brokerError(-32800, "IDE_PROVIDER_CANCELLED", params.invocationId)
      }
      const result = await withDeadline(
        (async () => {
          const event = managedProviderActivation(provider, params.operation)
          if (event) await this.dependencies.activate?.(params.pluginId, event)
          controller.signal.throwIfAborted()
          this.acceptGeneration(request.root, request.generation)
          const current = this.dependencies.getPlugin(params.pluginId)
          if (
            !current ||
            current.status !== "enabled" ||
            current.manifest.version !== params.pluginVersion ||
            (await hashIdeManifest(
              normalizeIdeManifest(params.pluginId, current.manifest).manifest
            )) !== params.manifestHash
          )
            throw brokerError(-32004, "IDE_PLUGIN_NOT_ACTIVE", params.pluginId)
          await this.authorizeProvider(current, effectiveProvider, params)
          await this.verifyManifestScope(request, params)
          controller.signal.throwIfAborted()
          if (
            this.inflight.get(invocationKey) !== invocation ||
            this.dependencies.getPlugin(params.pluginId)?.status !== "enabled"
          )
            throw brokerError(-32800, "IDE_PROVIDER_INVOCATION_STALE", params.invocationId)
          return provider.handler.startsWith("$agent:")
            ? this.dependencies.invokeAgent(
                provider.handler.slice("$agent:".length),
                agentPrompt(providerArguments),
                {
                  signal: controller.signal,
                  onEvent: (event) => {
                    this.queueInvocationEvent({
                      request,
                      params,
                      provider,
                      invocationKey,
                      invocation,
                      event: "stream",
                      payload: event,
                    })
                  },
                  requestApproval: (toolName, input) =>
                    this.requestAgentApproval({
                      request,
                      params,
                      provider,
                      invocationKey,
                      invocation,
                      toolName,
                      input,
                    }),
                }
              )
            : this.dependencies.invoke(params.pluginId, provider.handler, [
                params.operation,
                ...providerArguments,
              ])
        })(),
        deadline,
        controller.signal
      )
      await invocation.eventTail
      return result
    }
    const write = effectiveProvider.permission
      ? WRITE_PERMISSIONS.has(effectiveProvider.permission)
      : false
    const key = `${request.root}:${params.providerId}`
    try {
      const result = await this.scheduler.run(key, write, operation)
      this.circuits.delete(circuitKey)
      return await transformContentHandles(result, {
        encode: (bytes) =>
          this.dependencies.createContent(
            request.root,
            request.generation,
            params.pluginId,
            params.providerId,
            provider.permission ?? null,
            bytes
          ),
      })
    } catch (error) {
      if (!isCancellationError(error)) this.recordFailure(circuitKey)
      throw error
    } finally {
      if (this.inflight.get(invocationKey)?.controller === controller) {
        controller.abort(brokerError(-32800, "IDE_PROVIDER_INVOCATION_CLOSED", params.invocationId))
        this.rejectApprovals(
          this.inflight.get(invocationKey),
          brokerError(-32800, "IDE_PROVIDER_INVOCATION_CLOSED", params.invocationId)
        )
        this.inflight.delete(invocationKey)
      }
    }
  }

  private async verifyManifestScope(
    request: CodeServerBrokerRequest,
    params: Pick<
      ProviderInvokeParams,
      | "workspaceRoot"
      | "hostId"
      | "workspaceTrusted"
      | "pluginId"
      | "pluginVersion"
      | "catalogHash"
      | "manifestHash"
    >
  ) {
    this.acceptGeneration(request.root, request.generation)
    if (params.workspaceRoot !== request.root)
      throw brokerError(-32002, "IDE_WORKSPACE_SCOPE_MISMATCH", params.workspaceRoot)
    if (params.hostId !== this.dependencies.expectedHostId)
      throw brokerError(-32002, "IDE_HOST_SCOPE_MISMATCH", params.hostId)
    if (!params.workspaceTrusted || !(await this.dependencies.isWorkspaceTrusted(request.root)))
      throw brokerError(-32003, "IDE_WORKSPACE_UNTRUSTED", request.root)
    const plugin = this.dependencies.getPlugin(params.pluginId)
    if (!plugin) throw brokerError(-32004, "IDE_PLUGIN_NOT_ACTIVE", params.pluginId)
    if (plugin.manifest.version !== params.pluginVersion)
      throw brokerError(-32001, "IDE_PLUGIN_VERSION_MISMATCH", params.pluginVersion)
    if (params.catalogHash !== IDE_CAPABILITY_CATALOG.catalogHash)
      throw brokerError(-32001, "IDE_CATALOG_MISMATCH", params.catalogHash)
    const normalized = normalizeIdeManifest(params.pluginId, plugin.manifest).manifest
    if (params.manifestHash !== (await hashIdeManifest(normalized)))
      throw brokerError(-32001, "IDE_MANIFEST_HASH_MISMATCH", params.manifestHash)
    return { plugin, normalized }
  }

  private async activateContribution(request: CodeServerBrokerRequest): Promise<unknown> {
    const raw = request.params as Record<string, unknown> | undefined
    for (const field of [
      "pluginId",
      "pluginVersion",
      "manifestHash",
      "catalogHash",
      "workspaceRoot",
      "hostId",
      "walkthroughId",
      "invocationId",
    ])
      if (typeof raw?.[field] !== "string" || !raw[field])
        throw brokerError(-32602, "IDE_CONTRIBUTION_PARAMS_INVALID", field)
    const params = raw as unknown as Pick<
      ProviderInvokeParams,
      | "pluginId"
      | "pluginVersion"
      | "manifestHash"
      | "catalogHash"
      | "workspaceRoot"
      | "hostId"
      | "workspaceTrusted"
      | "invocationId"
    > & { walkthroughId: string }
    const { normalized } = await this.verifyManifestScope(request, params)
    if (!normalized.contributions.walkthroughs?.some((entry) => entry.id === params.walkthroughId))
      throw brokerError(-32602, "IDE_WALKTHROUGH_NOT_DECLARED", params.walkthroughId)
    const key = this.invocationKey(request.root, request.generation, params.invocationId)
    if (this.inflight.has(key))
      throw brokerError(-32600, "IDE_DUPLICATE_INVOCATION_ID", params.invocationId)
    const controller = new AbortController()
    this.inflight.set(key, {
      controller,
      pluginId: params.pluginId,
      providerId: params.walkthroughId,
      operation: "open",
      eventTail: Promise.resolve(),
      queuedEvents: 0,
      approvals: new Map(),
    })
    try {
      await withDeadline(
        this.dependencies.activate?.(params.pluginId, `onWalkthrough:${params.walkthroughId}`) ??
          Promise.resolve(),
        DEFAULT_PROVIDER_TIMEOUT_MS,
        controller.signal
      )
      controller.signal.throwIfAborted()
      const { plugin } = await this.verifyManifestScope(request, params)
      controller.signal.throwIfAborted()
      if (plugin.status !== "enabled")
        throw brokerError(-32004, "IDE_PLUGIN_NOT_ACTIVE", params.pluginId)
      return { walkthroughId: params.walkthroughId }
    } finally {
      this.inflight.delete(key)
    }
  }

  private async dispatchManagedStorage(request: CodeServerBrokerRequest): Promise<unknown> {
    const params = validateManagedIdeStateParams(request.method, request.params)
    this.acceptGeneration(request.root, request.generation)
    const plugin = await this.validateManagedStorageScope(request, params)
    const secret = request.method.startsWith("cognia/secrets/")
    const operation = request.method.slice(request.method.lastIndexOf("/") + 1)
    if (secret) {
      const permission: PluginPermission =
        operation === "get" || operation === "keys" ? "secrets:read" : "secrets:write"
      if (!(plugin.manifest.permissions ?? []).includes(permission)) {
        throw brokerError(-32003, "IDE_PERMISSION_NOT_DECLARED", permission)
      }
      this.dependencies.requirePermission(
        params.pluginId,
        permission,
        `Managed IDE secret storage ${operation}`
      )
    }
    const scope: ManagedIdeStateScope = {
      userId: this.dependencies.getUserId(),
      hostId: params.hostId,
      workspaceRoot: request.root,
      area: secret ? "secrets" : params.area,
    }
    if (!scope.userId) {
      throw brokerError(-32002, "IDE_USER_SCOPE_UNAVAILABLE")
    }
    switch (request.method) {
      case "cognia/state/get":
        return this.dependencies.stateGet(params.pluginId, scope, params.key!)
      case "cognia/state/set":
        await this.dependencies.stateSet(params.pluginId, scope, params.key!, params.value)
        return null
      case "cognia/state/delete":
        await this.dependencies.stateDelete(params.pluginId, scope, params.key!)
        return null
      case "cognia/state/keys":
        return this.dependencies.stateKeys(params.pluginId, scope)
      case "cognia/secrets/get":
        return this.dependencies.secretGet(params.pluginId, scope, params.key!)
      case "cognia/secrets/set":
        await this.dependencies.secretSet(
          params.pluginId,
          scope,
          params.key!,
          params.value as string
        )
        return null
      case "cognia/secrets/delete":
        await this.dependencies.secretDelete(params.pluginId, scope, params.key!)
        return null
      case "cognia/secrets/keys":
        return this.dependencies.secretKeys(params.pluginId, scope)
      default:
        throw brokerError(-32601, "IDE_BROKER_METHOD_NOT_FOUND", request.method)
    }
  }

  private async validateManagedStorageScope(
    request: CodeServerBrokerRequest,
    params: ManagedIdeStateParams
  ): Promise<Plugin> {
    if (params.workspaceRoot !== request.root) {
      throw brokerError(-32002, "IDE_WORKSPACE_SCOPE_MISMATCH", params.workspaceRoot)
    }
    if (params.hostId !== this.dependencies.expectedHostId) {
      throw brokerError(-32002, "IDE_HOST_SCOPE_MISMATCH", params.hostId)
    }
    if (!params.workspaceTrusted || !(await this.dependencies.isWorkspaceTrusted(request.root))) {
      throw brokerError(-32003, "IDE_WORKSPACE_UNTRUSTED", request.root)
    }
    const plugin = this.dependencies.getPlugin(params.pluginId)
    if (!plugin || plugin.status !== "enabled") {
      throw brokerError(-32004, "IDE_PLUGIN_NOT_ACTIVE", params.pluginId)
    }
    if (plugin.manifest.version !== params.pluginVersion) {
      throw brokerError(-32001, "IDE_PLUGIN_VERSION_MISMATCH", params.pluginVersion)
    }
    if (params.catalogHash !== IDE_CAPABILITY_CATALOG.catalogHash) {
      throw brokerError(-32001, "IDE_CATALOG_MISMATCH", params.catalogHash)
    }
    const normalized = normalizeIdeManifest(params.pluginId, plugin.manifest).manifest
    if (params.manifestHash !== (await hashIdeManifest(normalized))) {
      throw brokerError(-32001, "IDE_MANIFEST_HASH_MISMATCH", params.manifestHash)
    }
    return plugin
  }

  private async dispatchProtocol(request: CodeServerBrokerRequest): Promise<unknown> {
    const params = validateProtocolParams(request.params)
    this.acceptGeneration(request.root, request.generation)
    if (request.method === "cognia/protocol/stop") {
      return this.stopProtocol(request, params)
    }
    const { plugin, server, executable } = await this.validateProtocolScope(request, params)
    const permission: PluginPermission = params.family === "dap" ? "debug:control" : "process:spawn"
    if (!(plugin.manifest.permissions ?? []).includes(permission)) {
      throw brokerError(-32003, "IDE_PERMISSION_NOT_DECLARED", permission)
    }
    const scope = `${request.root}:${request.generation}:${params.pluginId}:${params.protocolId}:${params.consumerId ?? "shared"}:${permission}`
    this.dependencies.requirePermission(
      params.pluginId,
      permission,
      `Managed IDE ${params.family} protocol callback`
    )

    if (request.method === "cognia/protocol/start") {
      if (
        !(await this.dependencies.authorize(
          params.pluginId,
          permission,
          `Managed IDE ${params.family} protocol start`
        ))
      ) {
        throw brokerError(-32003, "IDE_CONTEXTUAL_CONFIRMATION_DENIED", permission)
      }
      // The user may have taken longer to answer than the connection lived.
      this.assertCurrentGeneration(request)
      const result = await this.dependencies.protocolStart({
        root: request.root,
        generation: request.generation,
        pluginId: params.pluginId,
        pluginVersion: params.pluginVersion,
        manifestHash: params.manifestHash,
        consumerId: params.consumerId,
        family: params.family,
        server,
        executable,
      })
      const session = this.registerProtocolSession(request, params)
      try {
        this.assertCurrentGeneration(request)
      } catch (error) {
        // Whoever asked for it is gone, and nobody else would stop it.
        await this.retireProtocolSession(session)
        throw error
      }
      const capabilityTicket = crypto.randomUUID()
      this.protocolTickets.set(capabilityTicket, {
        scope,
        expiresAt: this.dependencies.now() + PROTOCOL_TICKET_MS,
      })
      session.tickets.add(capabilityTicket)
      return { ...result, capabilityTicket }
    }

    const session = this.protocolSessions.get(protocolSessionKey(request, params))
    if (request.method === "cognia/protocol/renew") {
      if (!session || session.retired) {
        throw brokerError(-32004, "IDE_PROTOCOL_SESSION_NOT_RUNNING", params.protocolId)
      }
      session.idleSweeps = 0
      // As any other call would: a ticket that has expired stays expired.
      if (params.capabilityTicket) this.validateProtocolTicket(params.capabilityTicket, scope)
      return null
    }
    if (!params.capabilityTicket || !this.validateProtocolTicket(params.capabilityTicket, scope)) {
      throw brokerError(-32003, "IDE_CAPABILITY_TICKET_INVALID", params.protocolId)
    }
    if (session) session.idleSweeps = 0
    if (request.method === "cognia/protocol/request") {
      if (typeof params.method !== "string" || params.method.length === 0) {
        throw brokerError(-32602, "IDE_PROTOCOL_METHOD_REQUIRED")
      }
      const hostPaths = collectHostPaths(params.payload)
      if (hostPaths.length > 0) {
        await this.dependencies.validatePaths(request.root, hostPaths)
      }
      const invocationKey = this.invocationKey(
        request.root,
        request.generation,
        params.invocationId
      )
      if (this.inflightProtocols.has(invocationKey)) {
        throw brokerError(-32600, "IDE_DUPLICATE_INVOCATION_ID", params.invocationId)
      }
      const controller = new AbortController()
      this.inflightProtocols.set(invocationKey, {
        controller,
        root: request.root,
        generation: request.generation,
        invocationId: params.invocationId,
        pluginId: params.pluginId,
        protocolId: params.protocolId,
        consumerId: params.consumerId,
      })
      try {
        return await withAbort(
          this.dependencies.protocolRequest({
            root: request.root,
            generation: request.generation,
            pluginId: params.pluginId,
            family: params.family,
            protocolId: params.protocolId,
            consumerId: params.consumerId,
            invocationId: params.invocationId,
            method: params.method,
            payload: params.payload,
          }),
          controller.signal
        )
      } finally {
        if (this.inflightProtocols.get(invocationKey)?.controller === controller) {
          this.inflightProtocols.delete(invocationKey)
        }
      }
    }
    if (request.method === "cognia/protocol/document") {
      if (!params.document) {
        throw brokerError(-32602, "IDE_PROTOCOL_DOCUMENT_REQUIRED")
      }
      const hostPaths = collectHostPaths(params.document)
      if (hostPaths.length > 0) {
        await this.dependencies.validatePaths(request.root, hostPaths)
      }
      await this.dependencies.protocolDocument({
        root: request.root,
        generation: request.generation,
        pluginId: params.pluginId,
        family: params.family,
        protocolId: params.protocolId,
        consumerId: params.consumerId,
        ...params.document,
      })
      return null
    }
    throw brokerError(-32601, "IDE_BROKER_METHOD_NOT_FOUND", request.method)
  }

  /**
   * Ending a session asks for less than calling it: only that the plugin owns
   * it. An expired ticket, a disabled plugin or a workspace that is no longer
   * trusted are reasons to end a process, not to keep it.
   */
  private async stopProtocol(
    request: CodeServerBrokerRequest,
    params: ProtocolParams
  ): Promise<null> {
    if (params.workspaceRoot !== request.root) {
      throw brokerError(-32002, "IDE_WORKSPACE_SCOPE_MISMATCH", params.workspaceRoot)
    }
    const session = this.protocolSessions.get(protocolSessionKey(request, params))
    if (session) {
      await this.retireProtocolSession(session)
      return null
    }
    const foreign = [...this.protocolSessions.values()].some(
      (entry) =>
        entry.root === request.root &&
        entry.protocolId === params.protocolId &&
        entry.pluginId !== params.pluginId
    )
    if (foreign) throw brokerError(-32003, "IDE_PROTOCOL_SESSION_NOT_OWNED", params.protocolId)
    // It ended before the request arrived.
    return null
  }

  private assertCurrentGeneration(request: CodeServerBrokerRequest): void {
    if (this.generations.get(request.root) !== request.generation) {
      throw brokerError(-32005, "IDE_STALE_GENERATION", String(request.generation))
    }
  }

  private registerProtocolSession(
    request: CodeServerBrokerRequest,
    params: ProtocolParams
  ): ProtocolSession {
    const key = protocolSessionKey(request, params)
    const existing = this.protocolSessions.get(key)
    if (existing && !existing.retired) {
      existing.idleSweeps = 0
      return existing
    }
    const session: ProtocolSession = {
      root: request.root,
      generation: request.generation,
      pluginId: params.pluginId,
      protocolId: params.protocolId,
      consumerId: params.consumerId,
      tickets: new Set(),
      idleSweeps: 0,
      retired: false,
    }
    this.protocolSessions.set(key, session)
    if (!this.protocolSweep) {
      this.protocolSweep = setInterval(() => this.sweepProtocolSessions(), PROTOCOL_SWEEP_MS)
      // In the headless host it must not keep the process alive.
      ;(this.protocolSweep as { unref?: () => void }).unref?.()
    }
    return session
  }

  /** Revoke the tickets of a session and end its process. A failed attempt is repeated by the sweep. */
  private retireProtocolSession(session: ProtocolSession): Promise<void> {
    session.retired = true
    for (const ticket of session.tickets) this.protocolTickets.delete(ticket)
    session.tickets.clear()
    session.stopping ??= this.dependencies
      .protocolStop({
        root: session.root,
        generation: session.generation,
        pluginId: session.pluginId,
        protocolId: session.protocolId,
        consumerId: session.consumerId,
      })
      .then(
        () => {
          const key = protocolSessionKey(session, session)
          if (this.protocolSessions.get(key) === session) this.protocolSessions.delete(key)
          if (this.protocolSessions.size === 0 && this.protocolSweep) {
            clearInterval(this.protocolSweep)
            this.protocolSweep = null
          }
        },
        (error: unknown) => {
          session.stopping = undefined
          throw error
        }
      )
    return session.stopping
  }

  private sweepProtocolSessions(): void {
    for (const session of this.protocolSessions.values()) {
      session.idleSweeps += 1
      if (session.retired || session.idleSweeps > PROTOCOL_IDLE_SWEEPS) {
        void this.retireProtocolSession(session).catch(() => undefined)
      }
    }
  }

  private async validateProtocolScope(
    request: CodeServerBrokerRequest,
    params: ProtocolParams
  ): Promise<{
    plugin: Plugin
    server: PluginIdeProtocolServer
    executable: PluginIdeExecutableResource
  }> {
    if (params.workspaceRoot !== request.root) {
      throw brokerError(-32002, "IDE_WORKSPACE_SCOPE_MISMATCH", params.workspaceRoot)
    }
    if (params.hostId !== this.dependencies.expectedHostId) {
      throw brokerError(-32002, "IDE_HOST_SCOPE_MISMATCH", params.hostId)
    }
    if (!params.workspaceTrusted || !(await this.dependencies.isWorkspaceTrusted(request.root))) {
      throw brokerError(-32003, "IDE_WORKSPACE_UNTRUSTED", request.root)
    }
    const plugin = this.dependencies.getPlugin(params.pluginId)
    if (!plugin || plugin.status !== "enabled") {
      throw brokerError(-32004, "IDE_PLUGIN_NOT_ACTIVE", params.pluginId)
    }
    if (plugin.manifest.version !== params.pluginVersion) {
      throw brokerError(-32001, "IDE_PLUGIN_VERSION_MISMATCH", params.pluginVersion)
    }
    if (params.catalogHash !== IDE_CAPABILITY_CATALOG.catalogHash) {
      throw brokerError(-32001, "IDE_CATALOG_MISMATCH", params.catalogHash)
    }
    const normalized = normalizeIdeManifest(params.pluginId, plugin.manifest).manifest
    if (params.manifestHash !== (await hashIdeManifest(normalized))) {
      throw brokerError(-32001, "IDE_MANIFEST_HASH_MISMATCH", params.manifestHash)
    }
    const server = normalized.protocols[params.family].find(
      (entry) => entry.id === params.protocolId
    )
    if (!server) {
      throw brokerError(-32004, "IDE_PROTOCOL_NOT_DECLARED", params.protocolId)
    }
    const executable = normalized.executables.find((entry) => entry.id === server.executable)
    if (!executable) {
      throw brokerError(-32004, "IDE_EXECUTABLE_NOT_DECLARED", server.executable)
    }
    return { plugin, server, executable }
  }

  private validateProtocolTicket(ticket: string, scope: string): boolean {
    const value = this.protocolTickets.get(ticket)
    if (!value || value.scope !== scope || value.expiresAt < this.dependencies.now()) {
      this.protocolTickets.delete(ticket)
      return false
    }
    value.expiresAt = this.dependencies.now() + PROTOCOL_TICKET_MS
    return true
  }

  cancel(notification: CodeServerBrokerNotification): boolean {
    if (this.generations.get(notification.root) !== notification.generation) return false
    if (notification.method === "$/cancelRequest") {
      return this.cancelRequest(notification)
    }
    if (notification.method === "cognia/protocol/cancel") {
      const params = validateProtocolCancellationParams(notification.params)
      const invocation = this.inflightProtocols.get(
        this.invocationKey(notification.root, notification.generation, params.invocationId)
      )
      if (
        !invocation ||
        invocation.pluginId !== params.pluginId ||
        invocation.protocolId !== params.protocolId ||
        invocation.consumerId !== params.consumerId
      ) {
        return false
      }
      invocation.controller.abort(
        brokerError(-32800, "IDE_PROTOCOL_CANCELLED", params.invocationId)
      )
      void this.dependencies.protocolCancel({
        root: notification.root,
        generation: notification.generation,
        pluginId: params.pluginId,
        protocolId: params.protocolId,
        consumerId: params.consumerId,
        invocationId: params.invocationId,
      })
      return true
    }
    if (notification.method === "cognia/provider/approvalResponse") {
      const params = validateApprovalResponseParams(notification.params)
      const invocation = this.inflight.get(
        this.invocationKey(notification.root, notification.generation, params.invocationId)
      )
      if (
        !invocation ||
        invocation.pluginId !== params.pluginId ||
        invocation.providerId !== params.providerId
      ) {
        return false
      }
      const approval = invocation.approvals.get(params.requestId)
      if (!approval) return false
      invocation.approvals.delete(params.requestId)
      approval.resolve(
        params.decision === "allow"
          ? {
              behavior: "allow",
              ...(params.updatedInput ? { updatedInput: params.updatedInput } : {}),
            }
          : { behavior: "deny", message: params.message ?? "Denied in Pro IDE" }
      )
      return true
    }
    if (notification.method !== "cognia/provider/cancel") return false
    const params = validateCancellationParams(notification.params)
    const invocation = this.inflight.get(
      this.invocationKey(notification.root, notification.generation, params.invocationId)
    )
    if (
      !invocation ||
      invocation.pluginId !== params.pluginId ||
      invocation.providerId !== params.providerId ||
      invocation.operation !== params.operation
    ) {
      return false
    }
    invocation.controller.abort(brokerError(-32800, "IDE_PROVIDER_CANCELLED", params.invocationId))
    this.rejectApprovals(
      invocation,
      brokerError(-32800, "IDE_PROVIDER_CANCELLED", params.invocationId)
    )
    return true
  }

  private queueInvocationEvent(input: {
    request: CodeServerBrokerRequest
    params: ProviderInvokeParams
    provider: PluginIdeProviderDeclaration
    invocationKey: string
    invocation: InflightInvocation
    event: "stream" | "approval"
    payload: unknown
  }): void {
    if (
      input.invocation.controller.signal.aborted ||
      this.inflight.get(input.invocationKey) !== input.invocation
    ) {
      return
    }
    input.invocation.queuedEvents += 1
    if (input.invocation.queuedEvents > MAX_AGENT_EVENT_QUEUE) {
      const error = brokerError(-32010, "IDE_AGENT_EVENT_QUEUE_SATURATED", {
        capacity: MAX_AGENT_EVENT_QUEUE,
      })
      input.invocation.controller.abort(error)
      this.rejectApprovals(input.invocation, error)
      return
    }
    input.invocation.eventTail = input.invocation.eventTail
      .then(() => this.emitInvocationEvent(input))
      .catch((error) => {
        input.invocation.controller.abort(error)
        this.rejectApprovals(input.invocation, error)
        throw error
      })
      .finally(() => {
        input.invocation.queuedEvents -= 1
      })
  }

  private requestAgentApproval(input: {
    request: CodeServerBrokerRequest
    params: ProviderInvokeParams
    provider: PluginIdeProviderDeclaration
    invocationKey: string
    invocation: InflightInvocation
    toolName: string
    input: Record<string, unknown>
  }): Promise<PluginToolPermissionResult> {
    if (
      input.invocation.controller.signal.aborted ||
      this.inflight.get(input.invocationKey) !== input.invocation
    ) {
      return Promise.reject(
        brokerError(-32800, "IDE_PROVIDER_CANCELLED", input.params.invocationId)
      )
    }
    const requestId = crypto.randomUUID()
    const decision = new Promise<PluginToolPermissionResult>((resolve, reject) => {
      input.invocation.approvals.set(requestId, { resolve, reject })
    })
    this.queueInvocationEvent({
      ...input,
      event: "approval",
      payload: {
        requestId,
        toolName: input.toolName,
        input: input.input,
      },
    })
    return decision
  }

  private async emitInvocationEvent(input: {
    request: CodeServerBrokerRequest
    params: ProviderInvokeParams
    provider: PluginIdeProviderDeclaration
    invocationKey: string
    invocation: InflightInvocation
    event: "stream" | "approval"
    payload: unknown
  }): Promise<void> {
    if (
      this.inflight.get(input.invocationKey) !== input.invocation ||
      input.invocation.controller.signal.aborted ||
      this.generations.get(input.request.root) !== input.request.generation
    ) {
      throw brokerError(-32800, "IDE_PROVIDER_INVOCATION_STALE", input.params.invocationId)
    }
    if (!(await this.dependencies.isWorkspaceTrusted(input.request.root))) {
      throw brokerError(-32003, "IDE_WORKSPACE_UNTRUSTED", input.request.root)
    }
    const plugin = this.dependencies.getPlugin(input.params.pluginId)
    if (!plugin || plugin.status !== "enabled") {
      throw brokerError(-32004, "IDE_PLUGIN_NOT_ACTIVE", input.params.pluginId)
    }
    const normalized = normalizeIdeManifest(input.params.pluginId, plugin.manifest).manifest
    const declared = normalized.providers.find((entry) => entry.id === input.params.providerId)
    if (
      !declared ||
      declared.kind !== input.provider.kind ||
      !PROVIDER_EVENTS[declared.kind]?.has(input.event)
    ) {
      throw brokerError(
        -32602,
        "IDE_PROVIDER_EVENT_UNSUPPORTED",
        `${input.provider.kind}:${input.event}`
      )
    }
    if (declared.permission) {
      this.dependencies.requirePermission(
        input.params.pluginId,
        declared.permission,
        `Managed IDE ${declared.kind}:${input.event}`
      )
    }
    await this.dependencies.notify(input.request.root, input.request.generation, {
      pluginId: input.params.pluginId,
      providerId: input.params.providerId,
      invocationId: input.params.invocationId,
      event: input.event,
      payload: input.payload,
    })
  }

  private rejectApprovals(invocation: InflightInvocation | undefined, error: unknown): void {
    if (!invocation) return
    for (const approval of invocation.approvals.values()) approval.reject(error)
    invocation.approvals.clear()
  }

  async emitProviderEvent(input: {
    root: string
    pluginId: string
    providerId: string
    event: string
    payload?: unknown
  }): Promise<void> {
    const generation = this.generations.get(input.root)
    if (generation === undefined) {
      throw brokerError(-32005, "IDE_BROKER_NOT_CONNECTED", input.root)
    }
    if (!(await this.dependencies.isWorkspaceTrusted(input.root))) {
      throw brokerError(-32003, "IDE_WORKSPACE_UNTRUSTED", input.root)
    }
    const plugin = this.dependencies.getPlugin(input.pluginId)
    if (!plugin || plugin.status !== "enabled") {
      throw brokerError(-32004, "IDE_PLUGIN_NOT_ACTIVE", input.pluginId)
    }
    const normalized = normalizeIdeManifest(input.pluginId, plugin.manifest).manifest
    const provider = normalized.providers.find((entry) => entry.id === input.providerId)
    if (!provider) {
      throw brokerError(-32004, "IDE_PROVIDER_NOT_DECLARED", input.providerId)
    }
    if (!PROVIDER_EVENTS[provider.kind]?.has(input.event)) {
      throw brokerError(-32602, "IDE_PROVIDER_EVENT_UNSUPPORTED", `${provider.kind}:${input.event}`)
    }
    if (
      provider.permission &&
      (!(plugin.manifest.permissions ?? []).includes(provider.permission) ||
        !(await this.dependencies.authorize(
          input.pluginId,
          provider.permission,
          `Managed IDE ${provider.kind}:${input.event}`
        )))
    ) {
      throw brokerError(-32003, "IDE_PERMISSION_DENIED", provider.permission)
    }
    await this.dependencies.notify(input.root, generation, {
      pluginId: input.pluginId,
      providerId: input.providerId,
      event: input.event,
      payload: input.payload,
    })
  }

  disconnect(root: string): void {
    this.retireRoot(root, brokerError(-32005, "IDE_BROKER_DISCONNECTED", root))
    this.generations.delete(root)
  }

  /** Nothing calls this runtime any more: end everything it started. */
  dispose(): void {
    for (const root of [...this.generations.keys()]) this.disconnect(root)
    void this.dependencies.protocolDispose?.()
  }

  private recordTrace(
    request: CodeServerBrokerRequest,
    startedAt: number,
    outcome: ManagedIdeRpcTrace["outcome"],
    error?: unknown
  ): void {
    if (!isDevModeActive()) return
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {}
    const structured = error === undefined ? undefined : toStructuredError(error)
    rpcTraces.push({
      timestamp: startedAt,
      durationMs: Math.max(0, this.dependencies.now() - startedAt),
      method: request.method,
      root: request.root,
      generation: request.generation,
      requestId: String(request.id),
      simulated: typeof params.pluginId === "string" && isPluginSimulated(params.pluginId),
      ...(typeof params.pluginId === "string" ? { pluginId: params.pluginId } : {}),
      ...(typeof params.providerId === "string" ? { providerId: params.providerId } : {}),
      ...(typeof params.operation === "string" ? { operation: params.operation } : {}),
      outcome,
      ...(structured ? { errorCode: structured.code, errorCategory: structured.message } : {}),
    })
    if (rpcTraces.length > MAX_RPC_TRACES) {
      rpcTraces.splice(0, rpcTraces.length - MAX_RPC_TRACES)
    }
  }

  private invocationKey(root: string, generation: number, invocationId: string): string {
    return `${root}\0${generation}\0${invocationId}`
  }

  private requestKey(root: string, generation: number, id: string | number): string {
    return `${root}\0${generation}\0${typeof id}:${String(id)}`
  }

  /**
   * The extension withdrew one of its requests (its deadline passed). Stop the
   * provider or protocol invocation it started; requests that start nothing
   * cancellable (state and secret reads) simply finish and are discarded.
   */
  private cancelRequest(notification: CodeServerBrokerNotification): boolean {
    const id = (notification.params as { id?: unknown } | null)?.id
    if (typeof id !== "string" && typeof id !== "number") return false
    const invocationKey = this.requestInvocations.get(
      this.requestKey(notification.root, notification.generation, id)
    )
    if (!invocationKey) return false
    const error = brokerError(-32800, "IDE_REQUEST_CANCELLED", String(id))
    const invocation = this.inflight.get(invocationKey)
    if (invocation) {
      invocation.controller.abort(error)
      this.rejectApprovals(invocation, error)
      return true
    }
    const protocol = this.inflightProtocols.get(invocationKey)
    if (protocol) {
      protocol.controller.abort(error)
      void this.dependencies.protocolCancel({
        root: protocol.root,
        generation: protocol.generation,
        pluginId: protocol.pluginId,
        protocolId: protocol.protocolId,
        consumerId: protocol.consumerId,
        invocationId: protocol.invocationId,
      })
      return true
    }
    return false
  }

  private acceptGeneration(root: string, generation: number): void {
    const current = this.generations.get(root)
    if (current !== undefined && generation < current) {
      throw brokerError(-32005, "IDE_STALE_GENERATION", String(generation))
    }
    if (current !== generation) {
      if (current !== undefined) {
        this.retireRoot(
          root,
          brokerError(-32005, "IDE_CONNECTION_GENERATION_REPLACED", {
            previous: current,
            current: generation,
          })
        )
      }
      this.generations.set(root, generation)
      for (const ticket of this.tickets.keys()) {
        if (ticket.startsWith(`${root}:`)) this.tickets.delete(ticket)
      }
      for (const [ticket, value] of this.protocolTickets) {
        if (value.scope.startsWith(`${root}:`)) this.protocolTickets.delete(ticket)
      }
    }
  }

  private retireRoot(root: string, error: Error): void {
    const prefix = `${root}\0`
    for (const [key, invocation] of this.inflight) {
      if (!key.startsWith(prefix)) continue
      invocation.controller.abort(error)
      this.rejectApprovals(invocation, error)
    }
    for (const [key, invocation] of this.inflightProtocols) {
      if (!key.startsWith(prefix)) continue
      this.inflightProtocols.delete(key)
      invocation.controller.abort(error)
      void this.dependencies.protocolCancel({
        root: invocation.root,
        generation: invocation.generation,
        pluginId: invocation.pluginId,
        protocolId: invocation.protocolId,
        consumerId: invocation.consumerId,
        invocationId: invocation.invocationId,
      })
    }
    for (const ticket of this.tickets.keys()) {
      if (ticket.startsWith(`${root}:`)) this.tickets.delete(ticket)
    }
    for (const [ticket, value] of this.protocolTickets) {
      if (value.scope.startsWith(`${root}:`)) this.protocolTickets.delete(ticket)
    }
    for (const session of this.protocolSessions.values()) {
      if (session.root !== root) continue
      void this.retireProtocolSession(session).catch(() => undefined)
    }
  }

  private async authorizeProvider(
    plugin: Plugin,
    provider: PluginIdeProviderDeclaration,
    params: ProviderInvokeParams
  ): Promise<void> {
    const permission = provider.permission
    if (!permission) return
    if (!(plugin.manifest.permissions ?? []).includes(permission)) {
      throw brokerError(-32003, "IDE_PERMISSION_NOT_DECLARED", permission)
    }
    const reason = `Managed IDE ${provider.kind}:${params.operation}`
    if (!CONTEXTUAL_PERMISSIONS.has(permission)) {
      if (!(await this.dependencies.authorize(params.pluginId, permission, reason))) {
        throw brokerError(-32003, "IDE_PERMISSION_DENIED", permission)
      }
      return
    }

    const scope = `${params.workspaceRoot}:${params.pluginId}:${params.providerId}:${permission}`
    if (params.capabilityTicket && this.consumeTicket(params.capabilityTicket, scope)) return
    if (!(await this.dependencies.authorize(params.pluginId, permission, reason))) {
      throw brokerError(-32003, "IDE_CONTEXTUAL_CONFIRMATION_DENIED", permission)
    }
    const ticket = this.issueTicket(scope)
    if (!this.consumeTicket(ticket, scope)) {
      throw brokerError(-32603, "IDE_CAPABILITY_TICKET_INVALID", permission)
    }
  }

  private issueTicket(scope: string): string {
    const token = `${scope}:${crypto.randomUUID()}`
    this.tickets.set(token, { scope, expiresAt: this.dependencies.now() + 30_000 })
    return token
  }

  private consumeTicket(token: string, scope: string): boolean {
    const ticket = this.tickets.get(token)
    this.tickets.delete(token)
    return Boolean(ticket && ticket.scope === scope && ticket.expiresAt >= this.dependencies.now())
  }

  private assertCircuitClosed(key: string): void {
    const circuit = this.circuits.get(key)
    if (!circuit) return
    if (circuit.openUntil > 0 && circuit.openUntil <= this.dependencies.now()) {
      this.circuits.delete(key)
      return
    }
    if (circuit.openUntil === 0) return
    throw brokerError(-32010, "IDE_PROVIDER_CIRCUIT_OPEN", key)
  }

  private recordFailure(key: string): void {
    const previous = this.circuits.get(key) ?? { failures: 0, openUntil: 0 }
    const failures = previous.failures + 1
    this.circuits.set(key, {
      failures,
      openUntil: failures >= CIRCUIT_FAILURE_LIMIT ? this.dependencies.now() + CIRCUIT_OPEN_MS : 0,
    })
  }
}

export async function attachManagedIdeBroker(
  runtime = new ManagedIdeBrokerRuntime()
): Promise<() => void> {
  const unlistenRequest = await onTauriEvent<CodeServerBrokerRequest>(
    CODESERVER_EVENTS.brokerRequest,
    (request) => {
      void runtime.dispatch(request).then(
        (result) => codeServerClient.respondToBroker(request, { result }),
        (error) =>
          codeServerClient.respondToBroker(request, {
            error: toStructuredError(error),
          })
      )
    }
  )
  const unlistenNotification = await onTauriEvent<CodeServerBrokerNotification>(
    CODESERVER_EVENTS.brokerNotification,
    (notification) => {
      runtime.cancel(notification)
    }
  )
  const unlistenExit = await onTauriEvent<{ root: string }>(
    CODESERVER_EVENTS.instanceExited,
    ({ root }) => runtime.disconnect(root)
  )
  return () => {
    unlistenExit()
    unlistenNotification()
    unlistenRequest()
    runtime.dispose()
  }
}

export interface ManagedIdeBrokerEventTransport {
  subscribe<T>(event: string, handler: (payload: T) => void): () => void
}

/**
 * Headless equivalent of `attachManagedIdeBroker`. The brain receives broker
 * frames over the companion event stream and executes providers in its own
 * PluginManager; responses use the service-scoped companion transport.
 */
export function attachManagedIdeBrokerTransport(
  eventTransport: ManagedIdeBrokerEventTransport,
  runtime = new ManagedIdeBrokerRuntime()
): () => void {
  const unsubscribeRequest = eventTransport.subscribe<CodeServerBrokerRequest>(
    CODESERVER_EVENTS.brokerRequest,
    (request) => {
      void runtime.dispatch(request).then(
        (result) => codeServerClient.respondToBroker(request, { result }),
        (error) =>
          codeServerClient.respondToBroker(request, {
            error: toStructuredError(error),
          })
      )
    }
  )
  const unsubscribeNotification = eventTransport.subscribe<CodeServerBrokerNotification>(
    CODESERVER_EVENTS.brokerNotification,
    (notification) => runtime.cancel(notification)
  )
  const unsubscribeExit = eventTransport.subscribe<{ root: string }>(
    CODESERVER_EVENTS.instanceExited,
    ({ root }) => runtime.disconnect(root)
  )
  return () => {
    unsubscribeExit()
    unsubscribeNotification()
    unsubscribeRequest()
    runtime.dispose()
  }
}

function protocolSessionKey(
  connection: { root: string; generation: number },
  protocol: { pluginId: string; protocolId: string; consumerId?: string }
): string {
  return [
    connection.root,
    connection.generation,
    protocol.pluginId,
    protocol.protocolId,
    protocol.consumerId ?? "shared",
  ].join("\0")
}

export async function hashIdeManifest(manifest: unknown): Promise<string> {
  const encoded = new TextEncoder().encode(canonicalJson(manifest))
  const digest = await crypto.subtle.digest("SHA-256", encoded)
  return `sha256:${Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")}`
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

export function createManagedIdeBrokerDependencies(): ManagedIdeBrokerDependencies {
  const protocols = new ManagedProtocolRuntime()
  return {
    expectedHostId: "local",
    notify: (root, generation, params) => codeServerClient.notifyBroker(root, generation, params),
    getPlugin: (pluginId) => usePluginStore.getState().plugins[pluginId],
    isWorkspaceTrusted: isHostTrusted,
    validatePaths: (root, paths) => codeServerClient.validateBrokerPaths(root, paths),
    createContent: (root, generation, pluginId, providerId, permission, bytes) =>
      codeServerClient.createBrokerContent(
        root,
        generation,
        pluginId,
        providerId,
        permission,
        "application/octet-stream",
        Array.from(bytes)
      ),
    redeemContent: async (root, generation, pluginId, providerId, permission, handleId) =>
      Uint8Array.from(
        await codeServerClient.redeemBrokerContent(
          root,
          generation,
          pluginId,
          providerId,
          permission,
          handleId
        )
      ),
    async authorize(pluginId, permission, reason) {
      // Dev Mode permission simulation: `allow` and `deny` decide outright,
      // `ask` puts the question to the user even for a permission that would
      // not normally prompt. Off, `simulatedDecision` is always undefined.
      const simulated = simulatedDecision(pluginId, permission)
      if (simulated === "allow") return true
      if (simulated === "deny") return false
      if (simulated === "ask") {
        return getPluginConsentBroker().request({ pluginId, permission, reason })
      }
      const guard = getPermissionGuard()
      guard.require(pluginId, permission, reason)
      if (!CONTEXTUAL_PERMISSIONS.has(permission)) return true
      return getPluginConsentBroker().request({ pluginId, permission, reason })
    },
    requirePermission(pluginId, permission, reason) {
      // A synchronous check cannot ask, so a simulated `ask` falls through to
      // the real guard here.
      const simulated = simulatedDecision(pluginId, permission)
      if (simulated === "allow") return
      if (simulated === "deny") {
        throw brokerError(-32003, "IDE_PERMISSION_DENIED", `${pluginId}: ${permission} (simulated)`)
      }
      getPermissionGuard().require(pluginId, permission, reason)
    },
    invoke: (pluginId, handler, args) =>
      getPluginManager().invokeIdeProvider(pluginId, handler, args),
    activate: (pluginId, event) =>
      getPluginManager().activateManagedIdeContribution(
        pluginId,
        event as import("@/lib/plugin/core/manager").PluginActivationRuntimeEvent
      ),
    invokeAgent: async (agentId, prompt, context) => {
      const { dispatchSubagentAsChildRun } = await import("@/lib/plugin/agent-sdk/dispatch")
      // An IDE agent request is its own run (ADR-0252 §3): it gets its row.
      const result = await dispatchSubagentAsChildRun(
        agentId,
        prompt,
        {
          abortSignal: context.signal,
          _onEvent: context.onEvent,
          _canUseTool: (toolName, input) => context.requestApproval(toolName, input),
        },
        { surface: "plugin" }
      )
      return {
        result: { metadata: { runId: result.runId } },
      }
    },
    protocolStart: (input) => protocols.start(input),
    protocolRequest: (input) => protocols.request(input),
    protocolCancel: (input) => protocols.cancel(input),
    protocolDocument: (input) => protocols.document(input),
    protocolStop: (input) => protocols.stop(input),
    protocolDispose: () => protocols.dispose(),
    getUserId: () =>
      process.env.COGNIA_ACCOUNT_ID ??
      useAccountStore.getState().activeAccountId ??
      "local-default",
    stateGet: (pluginId, scope, key) =>
      invokePluginApi(pluginId, "managedIdeState:get", { scope, key }),
    stateSet: (pluginId, scope, key, value) =>
      invokePluginApi(pluginId, "managedIdeState:set", { scope, key, value }),
    stateDelete: (pluginId, scope, key) =>
      invokePluginApi(pluginId, "managedIdeState:delete", { scope, key }),
    stateKeys: (pluginId, scope) =>
      invokePluginApi<string[]>(pluginId, "managedIdeState:keys", { scope }),
    secretGet: (pluginId, scope, key) =>
      invokePluginApi<string | null>(pluginId, "managedIdeSecrets:get", { scope, key }),
    secretSet: (pluginId, scope, key, value) =>
      invokePluginApi(pluginId, "managedIdeSecrets:set", { scope, key, value }),
    secretDelete: (pluginId, scope, key) =>
      invokePluginApi(pluginId, "managedIdeSecrets:delete", { scope, key }),
    secretKeys: (pluginId, scope) =>
      invokePluginApi<string[]>(pluginId, "managedIdeSecrets:keys", { scope }),
    now: Date.now,
  }
}

function agentPrompt(args: unknown[]): string {
  const request = args[0]
  if (
    request &&
    typeof request === "object" &&
    typeof (request as { prompt?: unknown }).prompt === "string"
  ) {
    return (request as { prompt: string }).prompt
  }
  throw brokerError(-32602, "IDE_AGENT_PROMPT_INVALID")
}

function validateInvokeParams(value: unknown): ProviderInvokeParams {
  if (!value || typeof value !== "object") {
    throw brokerError(-32602, "IDE_PROVIDER_PARAMS_INVALID", "params")
  }
  const params = value as Partial<ProviderInvokeParams>
  const required = [
    "pluginId",
    "invocationId",
    "pluginVersion",
    "manifestHash",
    "catalogHash",
    "hostId",
    "workspaceRoot",
    "providerId",
    "providerKind",
    "handler",
    "operation",
  ] as const
  for (const key of required) {
    if (typeof params[key] !== "string" || params[key].length === 0) {
      throw brokerError(-32602, "IDE_PROVIDER_PARAMS_INVALID", key)
    }
  }
  if (typeof params.workspaceTrusted !== "boolean") {
    throw brokerError(-32602, "IDE_PROVIDER_PARAMS_INVALID", "workspaceTrusted")
  }
  if (!Array.isArray(params.arguments)) {
    throw brokerError(-32602, "IDE_PROVIDER_PARAMS_INVALID", "arguments")
  }
  return params as ProviderInvokeParams
}

function validateProtocolParams(value: unknown): ProtocolParams {
  if (!value || typeof value !== "object") {
    throw brokerError(-32602, "IDE_PROTOCOL_PARAMS_INVALID")
  }
  const params = value as Partial<ProtocolParams>
  for (const key of [
    "invocationId",
    "pluginId",
    "pluginVersion",
    "manifestHash",
    "catalogHash",
    "hostId",
    "workspaceRoot",
    "protocolId",
  ] as const) {
    if (typeof params[key] !== "string" || params[key].length === 0) {
      throw brokerError(-32602, "IDE_PROTOCOL_PARAMS_INVALID", key)
    }
  }
  if (!["lsp", "dap", "mcp"].includes(params.family ?? "")) {
    throw brokerError(-32602, "IDE_PROTOCOL_PARAMS_INVALID", "family")
  }
  if (typeof params.workspaceTrusted !== "boolean") {
    throw brokerError(-32602, "IDE_PROTOCOL_PARAMS_INVALID", "workspaceTrusted")
  }
  return params as ProtocolParams
}

function validateManagedIdeStateParams(method: string, value: unknown): ManagedIdeStateParams {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw brokerError(-32602, "IDE_STORAGE_PARAMS_INVALID")
  }
  const params = value as Partial<ManagedIdeStateParams>
  for (const key of [
    "pluginId",
    "pluginVersion",
    "manifestHash",
    "catalogHash",
    "hostId",
    "workspaceRoot",
  ] as const) {
    if (typeof params[key] !== "string" || params[key].length === 0) {
      throw brokerError(-32602, "IDE_STORAGE_PARAMS_INVALID", key)
    }
  }
  if (params.area !== "global" && params.area !== "workspace") {
    throw brokerError(-32602, "IDE_STORAGE_PARAMS_INVALID", "area")
  }
  if (typeof params.workspaceTrusted !== "boolean") {
    throw brokerError(-32602, "IDE_STORAGE_PARAMS_INVALID", "workspaceTrusted")
  }
  const operation = method.slice(method.lastIndexOf("/") + 1)
  if (!["get", "set", "delete", "keys"].includes(operation)) {
    throw brokerError(-32601, "IDE_BROKER_METHOD_NOT_FOUND", method)
  }
  if (operation !== "keys") {
    if (
      typeof params.key !== "string" ||
      params.key.length === 0 ||
      params.key.length > 1024 ||
      params.key.includes("\0")
    ) {
      throw brokerError(-32602, "IDE_STORAGE_KEY_INVALID")
    }
  }
  if (method === "cognia/secrets/set" && typeof params.value !== "string") {
    throw brokerError(-32602, "IDE_SECRET_VALUE_INVALID")
  }
  if (method === "cognia/state/set") {
    try {
      if (!Object.hasOwn(params, "value") || JSON.stringify(params.value) === undefined) {
        throw new Error("value is not JSON-serializable")
      }
    } catch {
      throw brokerError(-32602, "IDE_STORAGE_VALUE_INVALID")
    }
  }
  return params as ManagedIdeStateParams
}

function invocationIdOf(params: unknown): string | null {
  if (!params || typeof params !== "object") return null
  const value = (params as { invocationId?: unknown }).invocationId
  return typeof value === "string" && value.length > 0 ? value : null
}

function validateCancellationParams(
  value: unknown
): Pick<ProviderInvokeParams, "invocationId" | "pluginId" | "providerId" | "operation"> {
  if (!value || typeof value !== "object") {
    throw brokerError(-32602, "IDE_PROVIDER_CANCEL_PARAMS_INVALID")
  }
  const params = value as Record<string, unknown>
  for (const key of ["invocationId", "pluginId", "providerId", "operation"] as const) {
    if (typeof params[key] !== "string" || params[key].length === 0) {
      throw brokerError(-32602, "IDE_PROVIDER_CANCEL_PARAMS_INVALID", key)
    }
  }
  return params as Pick<
    ProviderInvokeParams,
    "invocationId" | "pluginId" | "providerId" | "operation"
  >
}

function validateApprovalResponseParams(value: unknown): {
  invocationId: string
  requestId: string
  pluginId: string
  providerId: string
  decision: "allow" | "deny"
  updatedInput?: Record<string, unknown>
  message?: string
} {
  if (!value || typeof value !== "object") {
    throw brokerError(-32602, "IDE_AGENT_APPROVAL_PARAMS_INVALID")
  }
  const params = value as Record<string, unknown>
  for (const key of ["invocationId", "requestId", "pluginId", "providerId"] as const) {
    if (typeof params[key] !== "string" || params[key].length === 0) {
      throw brokerError(-32602, "IDE_AGENT_APPROVAL_PARAMS_INVALID", key)
    }
  }
  if (params.decision !== "allow" && params.decision !== "deny") {
    throw brokerError(-32602, "IDE_AGENT_APPROVAL_PARAMS_INVALID", "decision")
  }
  if (
    params.updatedInput !== undefined &&
    (!params.updatedInput ||
      typeof params.updatedInput !== "object" ||
      Array.isArray(params.updatedInput))
  ) {
    throw brokerError(-32602, "IDE_AGENT_APPROVAL_PARAMS_INVALID", "updatedInput")
  }
  if (params.message !== undefined && typeof params.message !== "string") {
    throw brokerError(-32602, "IDE_AGENT_APPROVAL_PARAMS_INVALID", "message")
  }
  return params as {
    invocationId: string
    requestId: string
    pluginId: string
    providerId: string
    decision: "allow" | "deny"
    updatedInput?: Record<string, unknown>
    message?: string
  }
}

function validateProtocolCancellationParams(value: unknown): {
  invocationId: string
  pluginId: string
  protocolId: string
  consumerId?: string
} {
  if (!value || typeof value !== "object") {
    throw brokerError(-32602, "IDE_PROTOCOL_CANCEL_PARAMS_INVALID")
  }
  const params = value as Record<string, unknown>
  for (const key of ["invocationId", "pluginId", "protocolId"] as const) {
    if (typeof params[key] !== "string" || params[key].length === 0) {
      throw brokerError(-32602, "IDE_PROTOCOL_CANCEL_PARAMS_INVALID", key)
    }
  }
  if (params.consumerId !== undefined && typeof params.consumerId !== "string") {
    throw brokerError(-32602, "IDE_PROTOCOL_CANCEL_PARAMS_INVALID", "consumerId")
  }
  return params as {
    invocationId: string
    pluginId: string
    protocolId: string
    consumerId?: string
  }
}

function findProvider(
  providers: PluginIdeProviderDeclaration[],
  params: ProviderInvokeParams
): PluginIdeProviderDeclaration {
  const provider = providers.find((entry) => entry.id === params.providerId)
  if (
    !provider ||
    provider.kind !== params.providerKind ||
    provider.handler !== params.handler ||
    (provider.permission ?? null) !== params.permission
  ) {
    throw brokerError(-32004, "IDE_PROVIDER_NOT_DECLARED", params.providerId)
  }
  if (!IDE_PROVIDER_CATALOG.has(provider.kind)) {
    throw brokerError(-32004, "IDE_PROVIDER_UNCLASSIFIED", provider.kind)
  }
  return provider
}

function collectHostPaths(value: unknown, virtualScheme?: string): string[] {
  const paths = new Set<string>()

  const visit = (entry: unknown, key?: string): void => {
    if (typeof entry === "string") {
      if (key === "uri" && entry.startsWith("file:")) {
        let uri: URL
        try {
          uri = new URL(entry)
        } catch {
          throw brokerError(-32602, "IDE_FILE_URI_INVALID", entry)
        }
        if (uri.protocol !== "file:" || uri.host !== "") {
          throw brokerError(-32602, "IDE_FILE_URI_INVALID", entry)
        }
        paths.add(decodeURIComponent(uri.pathname))
        return
      }
      if (key === "path" || key === "fsPath" || key === "cwd") {
        if (!entry.startsWith("/")) {
          throw brokerError(-32602, "IDE_HOST_PATH_NOT_ABSOLUTE", entry)
        }
        paths.add(entry)
      }
      return
    }
    if (Array.isArray(entry)) {
      entry.forEach((item) => visit(item))
      return
    }
    if (!entry || typeof entry !== "object") return

    const record = entry as Record<string, unknown>
    if (record.scheme === "file" && typeof record.path === "string") {
      if (!record.path.startsWith("/")) {
        throw brokerError(-32602, "IDE_HOST_PATH_NOT_ABSOLUTE", record.path)
      }
      paths.add(record.path)
    }
    for (const [childKey, child] of Object.entries(record)) {
      if (
        virtualScheme &&
        record.scheme === virtualScheme &&
        (childKey === "path" || childKey === "fsPath")
      )
        continue
      visit(child, childKey)
    }
  }

  visit(value)
  return [...paths].sort()
}

async function transformContentHandles(
  value: unknown,
  operations: {
    encode?: (bytes: Uint8Array) => Promise<unknown>
    decode?: (handleId: string) => Promise<Uint8Array>
  },
  seen = new WeakSet<object>()
): Promise<unknown> {
  if (value instanceof Uint8Array) {
    if (!operations.encode) return value
    return operations.encode(value)
  }
  if (!value || typeof value !== "object") return value
  if (operations.decode && (value as { $type?: unknown }).$type === "ContentHandle") {
    const handleId = (value as { id?: unknown }).id
    if (typeof handleId !== "string" || handleId.length === 0) {
      throw brokerError(-32602, "IDE_CONTENT_HANDLE_INVALID")
    }
    return operations.decode(handleId)
  }
  if (seen.has(value)) {
    throw brokerError(-32602, "IDE_PROVIDER_VALUE_CYCLIC")
  }
  seen.add(value)
  if (Array.isArray(value)) {
    return Promise.all(value.map((entry) => transformContentHandles(entry, operations, seen)))
  }
  return Object.fromEntries(
    await Promise.all(
      Object.entries(value).map(async ([key, entry]) => [
        key,
        await transformContentHandles(entry, operations, seen),
      ])
    )
  )
}

class ProviderScheduler {
  private reads = 0
  private readonly readWaiters: Array<() => void> = []
  private readonly writes = new Map<string, Promise<unknown>>()

  constructor(private readonly maxReads: number) {}

  async run<T>(key: string, write: boolean, operation: () => Promise<T>): Promise<T> {
    if (write) {
      const previous = this.writes.get(key) ?? Promise.resolve()
      const current = previous.catch(() => undefined).then(operation)
      this.writes.set(key, current)
      try {
        return await current
      } finally {
        if (this.writes.get(key) === current) this.writes.delete(key)
      }
    }
    if (this.reads >= this.maxReads) {
      await new Promise<void>((resolve) => this.readWaiters.push(resolve))
    }
    this.reads += 1
    try {
      return await operation()
    } finally {
      this.reads -= 1
      this.readWaiters.shift()?.()
    }
  }
}

async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(brokerError(-32008, "IDE_PROVIDER_TIMEOUT", String(timeoutMs))),
          timeoutMs
        )
      }),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason ?? brokerError(-32800, "IDE_PROVIDER_CANCELLED"))
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

async function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason ?? brokerError(-32800, "IDE_REQUEST_CANCELLED"))
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

function isCancellationError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && (error as { code?: unknown }).code === -32800
  )
}

function brokerError(code: number, message: string, data?: unknown): Error {
  return Object.assign(new Error(message), { code, data })
}

function toStructuredError(error: unknown): {
  code: number
  message: string
  data?: unknown
} {
  if (error && typeof error === "object") {
    const value = error as { code?: unknown; message?: unknown; data?: unknown }
    return {
      code: typeof value.code === "number" ? value.code : -32603,
      message: typeof value.message === "string" ? value.message : "Managed IDE provider failed",
      ...(value.data === undefined ? {} : { data: value.data }),
    }
  }
  return { code: -32603, message: String(error) }
}
