import type {
  EmbeddingModelV3,
  EmbeddingModelV3CallOptions,
  EmbeddingModelV3Result,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import {
  isFeatureCallEvent,
  type ClaudeEvent,
  type FeatureCallCredentials,
  type FeatureCallEvent,
  type FeatureCallRequest,
  type ToolHostControl,
} from "@cognia/agent-config-types"

import { isHeadlessHost } from "@/lib/platform/detect"
import { transport } from "@/lib/tauri"

const SIDECAR_EVENT = "claude://message"

interface FeatureCallDependencies {
  call: (command: string, args?: Record<string, unknown>) => Promise<unknown>
  /**
   * Returns the unsubscribe handle, synchronously or not: the real
   * `transport.subscribe` is sync (`() => void`, see `lib/tauri/transport-types.ts`)
   * while the tests inject an async one. `ensureListener` awaits the result
   * either way, so both are correct — the union is what makes the declared
   * contract match reality.
   */
  subscribe: (
    event: string,
    handler: (event: ClaudeEvent) => void
  ) => (() => void) | Promise<() => void>
  randomUUID: () => string
}

export interface SidecarLanguageModelConfig {
  modelId: string
  providerId?: string
  credentials: FeatureCallCredentials
  protocolAdapterSpec?: FeatureCallRequest["protocolAdapterSpec"]
}

export type SidecarEmbeddingModelConfig = SidecarLanguageModelConfig

interface PendingResult {
  kind: "result"
  resolve: (result: unknown) => void
  reject: (error: Error) => void
}

interface PendingStream {
  kind: "stream"
  controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  detach: () => void
}

type Pending = PendingResult | PendingStream

function serializableOptions(options: LanguageModelV3CallOptions): Record<string, unknown> {
  const { abortSignal: _abortSignal, ...rest } = options
  return rest as Record<string, unknown>
}

function abortError(): DOMException {
  return new DOMException("Feature call aborted", "AbortError")
}

export function createSidecarFeatureCallClient(deps: FeatureCallDependencies) {
  const pending = new Map<string, Pending>()
  let listener: (() => void) | Promise<() => void> | undefined
  let disposed: Error | undefined

  function release(requestId: string) {
    const entry = pending.get(requestId)
    pending.delete(requestId)
    if (entry?.kind === "stream") entry.detach()
    return entry
  }

  function settle(event: FeatureCallEvent) {
    const entry = pending.get(event.requestId)
    if (!entry) return
    if (event.type === "feature_call_stream" && entry.kind === "stream") {
      entry.controller.enqueue(event.part as LanguageModelV3StreamPart)
      return
    }
    release(event.requestId)
    if (event.type === "feature_call_result" && entry.kind === "result") {
      entry.resolve(event.result as LanguageModelV3GenerateResult)
      return
    }
    if (entry.kind === "stream") {
      if (event.type === "feature_call_stream_end") entry.controller.close()
      else if (event.type === "feature_call_aborted") entry.controller.error(abortError())
      else if (event.type === "feature_call_error") entry.controller.error(new Error(event.error))
      return
    }
    if (event.type === "feature_call_aborted") entry.reject(abortError())
    else if (event.type === "feature_call_error")
      entry.reject(
        Object.assign(new Error(event.error), event.notSent ? { notSent: true } : undefined)
      )
  }

  async function ensureListener() {
    if (disposed) throw disposed
    listener ??= deps.subscribe(SIDECAR_EVENT, (event) => {
      if (isFeatureCallEvent(event)) settle(event)
    })
    await listener
    if (disposed) throw disposed
  }

  async function sendAbort(requestId: string) {
    await deps.call("claude_feature_abort", { requestId })
  }

  function cancel(requestId: string) {
    if (!pending.has(requestId)) return
    settle({ type: "feature_call_aborted", requestId })
    // Local cancellation is final even if the Host has disconnected.
    void sendAbort(requestId).catch(() => undefined)
  }

  async function requestResult(
    request: Omit<FeatureCallRequest, "requestId">,
    abortSignal?: AbortSignal
  ): Promise<unknown> {
    if (abortSignal?.aborted) throw abortError()
    await ensureListener()
    if (abortSignal?.aborted) throw abortError()
    const requestId = deps.randomUUID()
    const result = new Promise<unknown>((resolve, reject) => {
      pending.set(requestId, { kind: "result", resolve, reject })
    })
    const onAbort = () => cancel(requestId)
    abortSignal?.addEventListener("abort", onAbort, { once: true })
    try {
      const [, value] = await Promise.all([
        deps.call("claude_feature_call", { request: { ...request, requestId } }),
        result,
      ])
      return value
    } catch (error) {
      pending.delete(requestId)
      throw error
    } finally {
      abortSignal?.removeEventListener("abort", onAbort)
    }
  }

  function languageModel(config: SidecarLanguageModelConfig): LanguageModelV3 {
    const base = {
      specificationVersion: "v3" as const,
      provider: "amazon-bedrock.sidecar",
      modelId: config.modelId,
      supportedUrls: {},
    }

    return {
      ...base,
      async doGenerate(options) {
        const request: Omit<FeatureCallRequest, "requestId"> = {
          operation: "language-generate",
          providerId: config.providerId ?? "bedrock",
          model: config.modelId,
          credentials: config.credentials,
          ...(config.protocolAdapterSpec
            ? { protocolAdapterSpec: config.protocolAdapterSpec }
            : {}),
          options: serializableOptions(options),
        }
        return (await requestResult(request, options.abortSignal)) as LanguageModelV3GenerateResult
      },
      async doStream(options) {
        if (options.abortSignal?.aborted) throw abortError()
        await ensureListener()
        if (options.abortSignal?.aborted) throw abortError()
        const requestId = deps.randomUUID()
        const onAbort = () => cancel(requestId)
        const stream = new ReadableStream<LanguageModelV3StreamPart>({
          start(controller) {
            pending.set(requestId, {
              kind: "stream",
              controller,
              detach: () => options.abortSignal?.removeEventListener("abort", onAbort),
            })
            options.abortSignal?.addEventListener("abort", onAbort, { once: true })
          },
          cancel() {
            if (release(requestId)) return sendAbort(requestId)
          },
        })
        const request: FeatureCallRequest = {
          requestId,
          operation: "language-stream",
          providerId: config.providerId ?? "bedrock",
          model: config.modelId,
          credentials: config.credentials,
          ...(config.protocolAdapterSpec
            ? { protocolAdapterSpec: config.protocolAdapterSpec }
            : {}),
          options: serializableOptions(options),
        }
        try {
          await deps.call("claude_feature_call", { request })
        } catch (error) {
          const entry = release(requestId)
          if (entry?.kind === "stream") entry.controller.error(error)
          throw error
        }
        return { stream }
      },
    }
  }

  function embeddingModel(config: SidecarEmbeddingModelConfig): EmbeddingModelV3 {
    return {
      specificationVersion: "v3",
      provider: "amazon-bedrock.sidecar",
      modelId: config.modelId,
      maxEmbeddingsPerCall: undefined,
      supportsParallelCalls: true,
      async doEmbed(options: EmbeddingModelV3CallOptions): Promise<EmbeddingModelV3Result> {
        const { abortSignal, ...wireOptions } = options
        return (await requestResult(
          {
            operation: "embedding",
            providerId: config.providerId ?? "bedrock",
            model: config.modelId,
            credentials: config.credentials,
            options: wireOptions,
          },
          abortSignal
        )) as EmbeddingModelV3Result
      },
    }
  }

  function dispose(error = new Error("Feature call Host disconnected")) {
    if (disposed) return
    disposed = error
    for (const [requestId, entry] of pending) {
      release(requestId)
      if (entry.kind === "result") entry.reject(error)
      else entry.controller.error(error)
    }
    if (listener)
      void Promise.resolve(listener)
        .then((off) => off())
        .catch(() => undefined)
  }

  return { languageModel, embeddingModel, requestResult, dispose }
}

/** A server Host's runtime owns no sidecar: it asks the Host's, over the service plane. */
const SERVER_HOST_COMMANDS: Readonly<Record<string, string>> = {
  claude_feature_call: "agent_host_feature_call",
  claude_feature_abort: "agent_host_feature_abort",
}

/**
 * The process-wide feature-call client. Model adapters, discovery calls and
 * tool-host control share its one correlated listener.
 */
export const defaultClient = createSidecarFeatureCallClient({
  call: (command, args) =>
    transport.call(isHeadlessHost() ? SERVER_HOST_COMMANDS[command]! : command, args),
  subscribe: (event, handler) => transport.subscribe(event, handler),
  randomUUID: () => crypto.randomUUID(),
})

/** Reuse the existing trusted feature IPC for session-owned external tool hosts. */
export function callSidecarToolHost(
  operation: "tool-host-start" | "tool-host-stop" | "tool-host-reply",
  toolHost: ToolHostControl,
  requestResult = defaultClient.requestResult
): Promise<unknown> {
  return requestResult({ operation, credentials: {}, toolHost })
}
