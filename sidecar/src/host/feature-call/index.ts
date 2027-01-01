/**
 * Stateless feature-call RPC handler for one-off model generation, embeddings, MCP inspection,
 * Bedrock discovery, OpenCode v2 service discovery, protocol adapters, and code-graph search.
 */

import { createCredentialEchoMask, hasNoLeakingPiiDeep } from "@cognia/redact"
import { markMcpUnauthorized } from "@cognia/agent-contracts/mcp-oauth"
import type {
  LanguageModelV2CallOptions,
  LanguageModelV3CallOptions,
  LanguageModelV4CallOptions,
  EmbeddingModelV3CallOptions,
} from "@ai-sdk/provider"
import type { ModelSettings } from "../../providers/protocol-adapters/ai-sdk-adapter.ts"
import type {
  AdapterCredentials,
  NormalizedRequest,
  ProtocolAdapter,
} from "../../providers/protocol-adapters/types.ts"
import type { ProtocolExecChannel } from "../../providers/protocol-adapters/code-adapter.ts"
import type { ToolHostInput, ToolHostOptions } from "../../mcp/servers/tool-host.ts"
import type { CodeSearchRequest, CodeSearchResult } from "../../services/code-graph/code-search.ts"

type ModelCallOptions =
  LanguageModelV2CallOptions | LanguageModelV3CallOptions | LanguageModelV4CallOptions
/** Inbound wire message requesting a single stateless feature operation. */
export interface FeatureCallMessage {
  type?: string
  requestId?: string
  operation: string
  model?: string
  providerId?: string
  credentials?: AdapterCredentials
  options?: Partial<ModelCallOptions> & Partial<EmbeddingModelV3CallOptions>
  remoteExecutionContext?: Record<string, unknown>
  toolHost?: ToolHostInput
  mcpServer?: Parameters<typeof defaultDiscoverMcpServer>[0] & { id?: string; name?: string }
  mcpSandboxNetwork?: "on" | "off" | "allowlist"
  mcpResourceUri?: string
  mcpPromptName?: string
  mcpPromptArgs?: Record<string, string>
  mcpToolName?: string
  mcpToolArgs?: Record<string, unknown>
  protocolAdapterSpec?: unknown
  /** `code-graph-search`: the session's directory, sandbox and query. */
  codeGraphSearch?: CodeSearchRequest
}
/** Minimal language-model interface supporting one-shot generation or streaming. */
export interface FeatureModel {
  doGenerate?(options: Partial<ModelCallOptions>): PromiseLike<unknown>
  doStream?(options: Partial<ModelCallOptions>): PromiseLike<{ stream: ReadableStream<unknown> }>
}
interface EmbeddingModel {
  doEmbed(options: Partial<EmbeddingModelV3CallOptions>): PromiseLike<unknown>
}
interface ServiceDescriptor {
  url: string
  [key: string]: unknown
}
/** Discovery adapter interface for locating a running OpenCode v2 service. */
export interface ServiceDiscovery {
  Service: {
    discover(options: {
      version: (version: unknown) => boolean
    }): Promise<ServiceDescriptor | null | undefined>
    headers(descriptor: ServiceDescriptor): Record<string, string> | undefined
  }
}
/** Dependency injection options for constructing a feature-call handler. */
export interface FeatureCallOptions {
  emit: (message: object) => void
  hostRpc?: ToolHostOptions["hostRpc"]
  buildModel?: (settings: ModelSettings) => Promise<FeatureModel | undefined>
  buildEmbeddingModel?: (message: FeatureCallMessage) => Promise<EmbeddingModel>
  discoverOpenCodeV2?: (options: { signal?: AbortSignal }) => Promise<unknown>
  discoverMcpServer?: typeof defaultDiscoverMcpServer
  readMcpResource?: typeof defaultReadMcpResource
  getMcpPrompt?: typeof defaultGetMcpPrompt
  callMcpTool?: typeof defaultCallMcpTool
  resolveProtocolAdapter?: typeof defaultResolveProtocolAdapter
  /** Omitted: the Code Graph search, loaded on the first `code-graph-search`. */
  searchCode?: (request: CodeSearchRequest, signal?: AbortSignal) => Promise<CodeSearchResult>
}
import { buildModel as defaultBuildModel } from "../../providers/protocol-adapters/ai-sdk-adapter.ts"
import { resolveAdapter as defaultResolveProtocolAdapter } from "../../providers/protocol-adapters/registry.ts"
import { buildBedrockProviderOptions, discoverBedrockModels } from "../../providers/bedrock.ts"
import {
  isMcpHttpUnauthorized,
  discoverMcpServer as defaultDiscoverMcpServer,
  callMcpToolViaClient as defaultCallMcpTool,
  getMcpPromptViaClient as defaultGetMcpPrompt,
  readMcpResourceViaClient as defaultReadMcpResource,
} from "../../mcp/client/discovery.ts"
import { toLanguageModelUsage } from "../../providers/usage-normalize.ts"
import { createToolHostManager } from "../../mcp/servers/tool-host.ts"
import { createAiSdkSettingsHooks } from "../../hooks/ai-sdk-lifecycle.ts"
import { canonicalHookAudit } from "../events/canonical/system.ts"
import type { HooksConfig } from "../../hooks/kernel/types.ts"
import { createWorkspaceTrustGate } from "../../policy/workspace-trust.ts"
import type { ToolHostSettingsHooksFactory } from "../../shared/tool-lifecycle-hooks.ts"

function modelInput(message: FeatureCallMessage): ModelSettings {
  const credentials = message.credentials ?? {}
  return {
    protocol: credentials.protocol ?? "bedrock",
    model: message.model!,
    apiKey: credentials.apiKey,
    baseURL: credentials.baseURL,
    headers: credentials.headers,
    apiFlavor: credentials.apiFlavor,
    providerId: message.providerId ?? "bedrock",
    bedrockAuthMode: credentials.bedrockAuthMode,
    region: credentials.region,
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
    profile: credentials.profile,
    roleArn: credentials.roleArn,
    roleSessionName: credentials.roleSessionName,
  }
}

function bedrockSettings(credentials: Partial<ModelSettings> = {}) {
  return {
    authMode: credentials.bedrockAuthMode ?? (credentials.apiKey ? "api-key" : "default-chain"),
    region: credentials.region,
    apiKey: credentials.apiKey,
    baseURL: credentials.baseURL,
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
    profile: credentials.profile,
    roleArn: credentials.roleArn,
    roleSessionName: credentials.roleSessionName,
  }
}

async function defaultBuildEmbeddingModel(message: FeatureCallMessage) {
  const { createAmazonBedrock } = await import("@ai-sdk/amazon-bedrock")
  const provider = createAmazonBedrock(
    await buildBedrockProviderOptions(bedrockSettings(message.credentials))
  )
  return provider.embedding(message.model!)
}

async function loadOpenCodeService() {
  return import("@opencode/client/service")
}

function isOpenCodeV2Version(version: unknown) {
  return typeof version === "string" && /^2\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)
}

/** Probe for a running OpenCode v2 service and fetch its advertised provider catalog. */
export async function discoverOpenCodeV2Service({
  loadService = loadOpenCodeService,
  fetchImpl = fetch,
  signal,
}: {
  loadService?: () => Promise<ServiceDiscovery>
  fetchImpl?: (
    input: string | URL | Request,
    init: RequestInit
  ) => Promise<Pick<Response, "ok" | "json">>
  signal?: AbortSignal
} = {}) {
  signal?.throwIfAborted()
  const { Service } = await loadService()
  signal?.throwIfAborted()
  // The current service API has no signal option; it bounds its own health probe.
  const discovered = await Service.discover({ version: isOpenCodeV2Version })
  signal?.throwIfAborted()
  if (!discovered) {
    throw new Error(
      "No compatible OpenCode V2 service was discovered. Start one with `opencode service start`."
    )
  }
  const endpoint = new URL(discovered.url)
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    throw new Error("OpenCode V2 discovery returned a non-HTTP endpoint")
  }
  const rawHeaders = Service.headers(discovered)
  const headers = Object.fromEntries(
    Object.entries(rawHeaders ?? {}).filter(
      ([name, value]) => name.trim() && typeof value === "string"
    )
  )
  const statusResponse = await fetchImpl(new URL("/api/info", endpoint), {
    headers,
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(2_000)])
      : AbortSignal.timeout(2_000),
  })
  const rawStatus: unknown = await statusResponse.json().catch(() => undefined)
  const status =
    rawStatus && typeof rawStatus === "object" ? (rawStatus as Record<string, unknown>) : {}
  signal?.throwIfAborted()
  if (!statusResponse.ok) {
    throw new Error("OpenCode V2 discovery health probe failed")
  }
  if (
    !isOpenCodeV2Version(status?.version) ||
    typeof status.pid !== "number" ||
    !Number.isInteger(status.pid) ||
    status.pid <= 0
  ) {
    throw new Error("OpenCode V2 discovery returned an incompatible health contract")
  }
  return {
    endpoint: endpoint.toString().replace(/\/$/, ""),
    version: status.version,
    headers,
  }
}

function scrubError(error: unknown, credentials: Partial<ModelSettings> = {}) {
  const message = error instanceof Error ? error.message : String(error)
  const secrets = new Set<string>()
  for (const key of ["apiKey", "accessKeyId", "secretAccessKey", "sessionToken"]) {
    const secret = credentials[key as keyof ModelSettings]
    if (typeof secret === "string" && secret) secrets.add(secret)
  }
  for (const value of Object.values(credentials.headers ?? {})) {
    if (typeof value !== "string") continue
    secrets.add(value)
    secrets.add(value.replace(/^(?:Bearer|Basic)\s+/i, ""))
  }
  if (credentials.baseURL) {
    try {
      const url = new URL(credentials.baseURL)
      for (const value of [url.username, url.password]) {
        if (value) secrets.add(decodeURIComponent(value))
      }
    } catch {
      return "Invalid provider endpoint"
    }
  }
  return createCredentialEchoMask(secrets).hideText(message)
}

// The alias table this used to carry inline now lives in
// `../../providers/usage-normalize.ts` alongside the snake_case normalizer, so
// a new provider spelling is understood by both dispatch paths instead of only
// one.
const adapterUsageToLanguageModelUsage = toLanguageModelUsage

function languageModelFinishReason(value: unknown) {
  const raw = typeof value === "string" && value ? value : "stop"
  switch (raw) {
    case "stop":
    case "length":
    case "content-filter":
    case "tool-calls":
    case "error":
      return { unified: raw, raw }
    case "content_filter":
      return { unified: "content-filter", raw }
    case "tool_calls":
      return { unified: "tool-calls", raw }
    default:
      return { unified: "other", raw }
  }
}

function adapterRequest(
  message: FeatureCallMessage,
  controller: AbortController
): NormalizedRequest {
  const { prompt = [], ...modelParams } = message.options ?? {}
  return {
    model: message.model!,
    providerId: message.providerId,
    messages: prompt as NormalizedRequest["messages"],
    modelParams,
    credentials: message.credentials ?? {},
    abortSignal: controller.signal,
  }
}

/** Both operations consume the same adapter. Only doGenerate buffers content. */
async function runProtocolAdapter(
  adapter: ProtocolAdapter,
  request: NormalizedRequest,
  emitPart?: (part: Record<string, unknown>) => void
) {
  const result = await adapter.start(request)
  const started = new Set<"text" | "reasoning">()
  const content: { type: "text" | "reasoning"; text: string }[] = []
  let finish: Record<string, unknown> | undefined
  for await (const value of result.fullStream) {
    const chunk = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
    request.abortSignal?.throwIfAborted()
    if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
      const type = chunk.type === "text-delta" ? "text" : "reasoning"
      const delta = chunk.text ?? chunk.textDelta ?? chunk.delta ?? ""
      if (typeof delta !== "string") throw new Error("Invalid protocol adapter text delta")
      if (emitPart) {
        const id = type === "text" ? "0" : "r0"
        if (!started.has(type)) {
          started.add(type)
          emitPart({ type: `${type}-start`, id })
        }
        emitPart({ type: chunk.type, id, delta })
      } else {
        const previous = content.at(-1)
        if (previous?.type === type) previous.text += delta
        else content.push({ type, text: delta })
      }
    } else if (chunk.type === "error") {
      throw chunk.error instanceof Error ? chunk.error : new Error(String(chunk.error))
    } else if (chunk.type === "finish") {
      finish = chunk
    }
  }
  // A renderer code adapter may send protocol_adapter_done with its usage
  // instead of a separate finish chunk.
  request.abortSignal?.throwIfAborted()
  const usage = finish?.usage ?? finish?.totalUsage ?? (await result.usage)
  request.abortSignal?.throwIfAborted()
  const terminal = {
    finishReason: languageModelFinishReason(finish?.finishReason),
    usage: adapterUsageToLanguageModelUsage(usage),
    ...(finish?.providerMetadata ? { providerMetadata: finish.providerMetadata } : {}),
  }
  if (emitPart) {
    if (started.has("reasoning")) emitPart({ type: "reasoning-end", id: "r0" })
    if (started.has("text")) emitPart({ type: "text-end", id: "0" })
    emitPart({ type: "finish", ...terminal })
  }
  return { content, ...terminal, warnings: [] }
}

/** Create a dispatcher for `feature_call` frames that emits matching response or stream frames. */
export function createFeatureCallHandler({
  emit: publish,
  hostRpc,
  buildModel = defaultBuildModel,
  buildEmbeddingModel = defaultBuildEmbeddingModel,
  discoverOpenCodeV2 = discoverOpenCodeV2Service,
  discoverMcpServer = defaultDiscoverMcpServer,
  readMcpResource = defaultReadMcpResource,
  getMcpPrompt = defaultGetMcpPrompt,
  callMcpTool = defaultCallMcpTool,
  resolveProtocolAdapter = defaultResolveProtocolAdapter,
  searchCode = async (request, signal) =>
    (await import("../../services/code-graph/code-search.ts")).searchCode(request, signal),
}: FeatureCallOptions) {
  const active = new Map<
    string,
    {
      controller: AbortController
      pendingProtocolExecs: Map<string, ProtocolExecChannel>
      sessionId: string
    }
  >()
  const toolHosts = createToolHostManager({
    emit: publish,
    hostRpc,
    settingsHooks: toolHostSettingsHooks(hostRpc),
  })

  async function call(message: FeatureCallMessage) {
    const emit: typeof publish = (event) =>
      publish({
        ...event,
        ...(message.remoteExecutionContext
          ? { remoteExecutionContext: message.remoteExecutionContext }
          : {}),
      })
    const { requestId, operation } = message
    if (!requestId || active.has(requestId)) {
      emit({
        type: "feature_call_error",
        requestId: requestId ?? "",
        error: requestId ? "duplicate feature call request id" : "missing feature call request id",
      })
      return
    }
    const controller = new AbortController()
    const pendingProtocolExecs = new Map<string, ProtocolExecChannel>()
    const sessionId = `feature:${requestId}`
    active.set(requestId, { controller, pendingProtocolExecs, sessionId })
    try {
      if (operation.startsWith("tool-host-")) {
        const actions: Record<string, "start" | "stop" | "reply" | undefined> = {
          "tool-host-start": "start",
          "tool-host-stop": "stop",
          "tool-host-reply": "reply",
        }
        const action = actions[operation]
        if (!action) throw new Error(`unsupported feature call operation: ${operation}`)
        const onAbort = () => void toolHosts.stop(message.toolHost!)
        controller.signal.addEventListener("abort", onAbort, { once: true })
        try {
          const result = await toolHosts[action](message.toolHost!)
          controller.signal.throwIfAborted()
          emit({ type: "feature_call_result", requestId, result })
        } finally {
          controller.signal.removeEventListener("abort", onAbort)
        }
        return
      }
      if (operation === "bedrock-discover") {
        const models = await discoverBedrockModels(bedrockSettings(message.credentials))
        emit({ type: "feature_call_result", requestId, result: { models } })
        return
      }

      if (operation === "opencode-v2-discover") {
        const result = await discoverOpenCodeV2({ signal: controller.signal })
        controller.signal.throwIfAborted()
        emit({ type: "feature_call_result", requestId, result })
        return
      }

      const mcpOptions = {
        signal: controller.signal,
        ...(message.mcpSandboxNetwork
          ? { sandboxPolicy: { enabled: true, network: message.mcpSandboxNetwork } }
          : {}),
      }
      if (operation === "mcp-discover") {
        const result = await discoverMcpServer(message.mcpServer!, mcpOptions)
        emit({ type: "feature_call_result", requestId, result })
        return
      }

      if (operation === "mcp-read-resource") {
        const result = await readMcpResource(
          message.mcpServer!,
          message.mcpResourceUri ?? "",
          mcpOptions
        )
        emit({ type: "feature_call_result", requestId, result })
        return
      }

      if (operation === "mcp-get-prompt") {
        const result = await getMcpPrompt(
          message.mcpServer!,
          message.mcpPromptName ?? "",
          message.mcpPromptArgs,
          mcpOptions
        )
        emit({ type: "feature_call_result", requestId, result })
        return
      }

      if (operation === "mcp-call-tool") {
        const result = await callMcpTool(
          message.mcpServer!,
          message.mcpToolName ?? "",
          message.mcpToolArgs,
          mcpOptions
        )
        emit({ type: "feature_call_result", requestId, result })
        return
      }

      if (operation === "code-graph-search") {
        const request = message.codeGraphSearch
        if (
          !request ||
          typeof request.cwd !== "string" ||
          typeof request.query !== "string" ||
          (request.limit !== undefined && typeof request.limit !== "number")
        ) {
          throw new Error("code-graph-search needs { cwd, query, limit? }")
        }
        const result = await searchCode(
          {
            cwd: request.cwd,
            query: request.query,
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
            ...(request.sandbox ? { sandbox: request.sandbox } : {}),
            ...(request.filter ? { filter: request.filter } : {}),
          },
          controller.signal
        )
        controller.signal.throwIfAborted()
        emit({ type: "feature_call_result", requestId, result })
        return
      }

      if (
        (operation === "embedding" ||
          operation === "language-stream" ||
          operation === "language-generate") &&
        !hasNoLeakingPiiDeep(message.options)
      )
        throw new Error("Feature call blocked by PII protection")

      if (operation === "embedding") {
        const model = await buildEmbeddingModel(message)
        controller.signal.throwIfAborted()
        const result = await model.doEmbed({
          ...(message.options ?? {}),
          abortSignal: controller.signal,
        })
        controller.signal.throwIfAborted()
        emit({ type: "feature_call_result", requestId, result })
        return
      }

      if (
        message.protocolAdapterSpec &&
        (operation === "language-stream" || operation === "language-generate")
      ) {
        const adapter = resolveProtocolAdapter(
          message.credentials?.protocol,
          message.protocolAdapterSpec,
          {
            emit,
            sessionId,
            pendingProtocolExecs,
            onCancel: (execId, reason) =>
              emit({ type: "protocol_adapter_cancel", sessionId, execId, reason }),
          }
        )
        if (!adapter) {
          throw new Error(
            `no resolvable protocol adapter for ${message.credentials?.protocol ?? "unknown"}`
          )
        }
        const result = await runProtocolAdapter(
          adapter,
          adapterRequest(message, controller),
          operation === "language-stream"
            ? (part) => emit({ type: "feature_call_stream", requestId, part })
            : undefined
        )
        controller.signal.throwIfAborted()
        if (operation === "language-stream") emit({ type: "feature_call_stream_end", requestId })
        else emit({ type: "feature_call_result", requestId, result })
        return
      }

      const model = await buildModel(modelInput(message))
      controller.signal.throwIfAborted()
      const options = {
        ...(message.options ?? {}),
        abortSignal: controller.signal,
      }
      if (operation === "language-generate") {
        const result = await model!.doGenerate!(options)
        controller.signal.throwIfAborted()
        emit({ type: "feature_call_result", requestId, result })
        return
      }
      if (operation === "language-stream") {
        const result = await model!.doStream!(options)
        await result.stream.pipeTo(
          new WritableStream({
            write(part) {
              controller.signal.throwIfAborted()
              emit({ type: "feature_call_stream", requestId, part })
            },
          }),
          { signal: controller.signal }
        )
        controller.signal.throwIfAborted()
        emit({ type: "feature_call_stream_end", requestId })
        return
      }
      throw new Error(`unsupported feature call operation: ${operation}`)
    } catch (error) {
      if (controller.signal.aborted) {
        emit({ type: "feature_call_aborted", requestId })
      } else {
        const detail = scrubError(error, message.credentials)
        emit({
          type: "feature_call_error",
          requestId,
          // The frame carries text only: mark a refused credential so the
          // Host can retry with a refreshed token without guessing from words.
          error:
            operation.startsWith("mcp-") && isMcpHttpUnauthorized(error)
              ? markMcpUnauthorized(detail)
              : detail,
          ...((error as { notSent?: unknown } | undefined)?.notSent === true
            ? { notSent: true }
            : {}),
        })
      }
    } finally {
      active.delete(requestId)
    }
  }

  function abort(requestId?: string) {
    const entry = active.get(requestId!)
    if (!entry) return false
    entry.controller.abort(new DOMException("Feature call aborted", "AbortError"))
    for (const [execId, channel] of entry.pendingProtocolExecs) {
      entry.pendingProtocolExecs.delete(execId)
      channel.cancel("aborted")
    }
    return true
  }

  function handleProtocolAdapterMessage(message: {
    type?: string
    sessionId?: unknown
    execId?: string
    chunk?: unknown
    usage?: unknown
    error?: unknown
  }) {
    if (typeof message?.sessionId !== "string" || !message.sessionId.startsWith("feature:")) {
      return false
    }
    const requestId = message.sessionId.slice("feature:".length)
    const entry = active.get(requestId!)
    const channel = entry?.pendingProtocolExecs.get(message.execId!)
    if (!channel) return false
    if (message.type === "protocol_adapter_chunk") {
      channel.push(message.chunk)
    } else if (message.type === "protocol_adapter_done") {
      channel.finish(message.usage)
      entry!.pendingProtocolExecs.delete(message.execId!)
    } else if (message.type === "protocol_adapter_error") {
      channel.fail(message.error ?? "protocol adapter error")
      entry!.pendingProtocolExecs.delete(message.execId!)
    } else {
      return false
    }
    return true
  }

  return {
    call,
    abort,
    handleProtocolAdapterMessage,
    activeCount: () => active.size,
    isBusy: () => active.size > 0 || toolHosts.isServing(),
    close: () => toolHosts.close(),
  }
}

/**
 * The settings hooks a tool-host lease's tools pass (ADR-0040, D12): the
 * hooks the Host put on the lease's send options (it replaces whatever the
 * caller sent), run as the AI SDK rail runs them, on behalf of the external
 * agent the lease serves. A folder's hooks stop once its trust is revoked.
 */
export function toolHostSettingsHooks(
  hostRpc: FeatureCallOptions["hostRpc"]
): ToolHostSettingsHooksFactory {
  return ({ hooks, sessionId, cwd, sendOptions, emitAudit }) => {
    const trust = createWorkspaceTrustGate({ hostRpc, sendOptions })
    return createAiSdkSettingsHooks(hooks as HooksConfig | undefined, {
      sdkSessionId: sessionId,
      sessionId,
      ...(cwd ? { cwd } : {}),
      provider: "tool-host",
      agentKind: "external",
      agentRef: sendOptions.agentRef,
      pluginTools: Array.isArray(sendOptions.pluginTools) ? sendOptions.pluginTools : undefined,
      mcpDeclaredBy: sendOptions.mcpDeclaredBy,
      ...(Array.isArray(sendOptions.allowedHttpHookUrls)
        ? { allowedHttpHookUrls: sendOptions.allowedHttpHookUrls }
        : {}),
      emitAudit: emitAudit ? ({ event }) => emitAudit(canonicalHookAudit(event)) : undefined,
      permissionMode: () =>
        typeof sendOptions.permissionMode === "string" ? sendOptions.permissionMode : undefined,
      ...(trust ? { projectContentAllowed: () => trust.projectContentAllowed() } : {}),
    })
  }
}
