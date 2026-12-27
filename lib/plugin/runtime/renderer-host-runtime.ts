/**
 * The ambient host runtime — renderer, Tauri desktop and the Capacitor mobile
 * shell. All three mount the same Zustand settings store and the same provider
 * services, so all three resolve identically and share this one adapter.
 *
 * It owns nothing of its own: search/fetch policy comes from
 * `resolveWebToolDeps()` (the same snapshot the agent's promoted web built-ins
 * use) and model resolution from `lib/ai/background-model`. Keeping it a
 * thin adapter is the point — a second copy of either policy is exactly the
 * drift this whole refactor removes.
 *
 * The CLI deliberately does NOT use this: it has no hydrated store, and several
 * sessions with different credentials run in one process. It registers its own
 * per-session runtimes instead (see `lib/plugin/runtime/host-runtime.ts`).
 */

import type { ModelMessage } from "ai"

import { beginLedgeredGeneration, usageOfResult } from "@/lib/ai/ledgered-model-call"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { partitionPrompt } from "@/lib/ai/prompt-partition"
import { createTextStreamTerminal } from "@/lib/ai/text-stream-terminal"
import { webviewSafeTelemetry } from "@/lib/ai/webview-safe-telemetry"
import { resolveAppDefaultModel } from "@/lib/ai/app-default-model"
import {
  announceBackgroundBilling,
  pickBackgroundModel,
  resolveBackgroundConnection,
  type BackgroundConnection,
} from "@/lib/ai/background-model"
import {
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
} from "@/lib/ai/provider-resolution"
import type { ModelPair } from "@/lib/ai/routing/auto-model-resolution"
import { mayCogniaPickProvider } from "@/lib/ai/routing/data-policy"
import { browserDirectHeaders, getStreamingFetch } from "@/lib/runtime/streaming-fetch"
import {
  isRagEmbeddingProvider,
  type RagEmbeddingProvider,
} from "@cognia/provider-embedding/embedding-catalog"
import { useSettingsStore } from "@/stores/settings/settings-store"
import type {
  AIChatChunk,
  AIChatMessage,
  AIChatOptions,
  AIEmbedOptions,
} from "@cognia/plugin-contract/types/plugin/index"
import type {
  PluginAuthorCallableHostTool,
  PluginWebCloneEnvelope,
} from "@cognia/plugin-contract/types/plugin/plugin-host-tools"
import { isTauri } from "@/lib/platform/detect"

import { getActiveWorkspaceRoot } from "@/lib/plugin/api/workspace-root"
import { capturePluginAccountGuard } from "@/lib/plugin/security/account-runtime-gate"
import { runAuthorCallableHostTool } from "./author-host-tools"
import type { PluginHostRuntime, PluginHostRuntimeRequest } from "./host-runtime"

type PluginAIProviderStructuredError = Error & {
  code: "NO_PROVIDER_AVAILABLE"
  suggestion: string
  details?: unknown
}

/**
 * A built-in provider id, mapped onto the embedding catalog's own id space.
 * Only `bedrock` differs; everything else is the same string.
 *
 * The catalog (`DEFAULT_EMBEDDING_MODELS` in `@cognia/vector/embedding`, built
 * from `RAG_EMBEDDING_PROVIDERS`) is the single source for which model each
 * provider embeds with. This host used to keep a hand-written copy of five of
 * those ids — the CLI runtime imports the catalog, so a model-id bump reached
 * the CLI and not the renderer, and `ctx.ai.embed` produced vectors from a
 * different model depending on the shell.
 */
function embeddingProviderId(providerId: string): RagEmbeddingProvider | null {
  const candidate = providerId === "bedrock" ? "amazon-bedrock" : providerId
  return isRagEmbeddingProvider(candidate) ? candidate : null
}

export function createNoProviderAvailableError(
  reason: string,
  nextAction?: string,
  details?: unknown
): PluginAIProviderStructuredError {
  const suggestion = (() => {
    switch (nextAction) {
      case "add_api_key":
        return "在 Settings -> Providers 中为默认 provider 添加 API key。"
      case "enable_provider":
        return "在 Settings -> Providers 中启用默认 provider。"
      case "configure_base_url":
        return "在 Settings -> Providers 中补全默认 provider 的 base URL。"
      case "select_default_model":
        return "在 Settings -> Providers 中为默认 provider 选择可用模型。"
      case "verify_connection":
        return "在 Settings -> Providers 中验证默认 provider 的连接状态。"
      default:
        return "在 Settings -> Providers 中检查默认 built-in provider 的配置。"
    }
  })()

  return Object.assign(new Error(reason), {
    code: "NO_PROVIDER_AVAILABLE" as const,
    suggestion,
    details,
  })
}

const FEATURE_ID = "plugin-ai-provider-fallback"

/**
 * The model a plugin's chat runs on: the one it asks for, else the app default.
 * A default that cannot run is an error, never another vendor.
 */
function resolveChatConnection(model: string | undefined): BackgroundConnection {
  const connection = resolveBackgroundConnection({
    settings: useSettingsStore.getState().settings,
    featureId: FEATURE_ID,
    override: { model },
  })
  if (connection.kind === "refused") {
    throw createNoProviderAvailableError(connection.message, connection.nextAction, connection)
  }
  announceBackgroundBilling(connection)
  return connection
}

/**
 * The provider plugin embeddings run on: the app default when it has embedding
 * models, else the first connected one that does. Nobody named that one, so the
 * data policy applies.
 */
function resolveEmbeddingProvider(): RagEmbeddingProvider {
  const { settings } = useSettingsStore.getState()
  const appDefault = resolveAppDefaultModel(settings).provider
  const candidates =
    appDefault && embeddingProviderId(appDefault)
      ? [appDefault]
      : Object.keys(settings?.providerSettings ?? {}).filter(embeddingProviderId)
  const resolution = resolveFeatureProvider(
    {
      featureId: FEATURE_ID,
      routeProfile: "embedding",
      selectionMode: "supported-providers",
      supportedProviders: candidates.filter((id) => mayCogniaPickProvider(id, settings)),
      fallbackMode: "none",
      executionMode: "direct-model",
      proxyMode: "preferred",
    },
    createProviderSettingsSnapshot({
      defaultProvider: undefined,
      providerSettings: settings?.providerSettings,
      customProviders: settings?.customProviders,
    })
  )
  if (resolution.kind !== "resolved") {
    throw createNoProviderAvailableError(resolution.reason, resolution.nextAction, resolution)
  }
  return embeddingProviderId(resolution.providerId)!
}

/** What a plugin's chat would run on right now, or `null` when nothing may. */
function defaultChatModel(): ModelPair | null {
  const { settings } = useSettingsStore.getState()
  const pick = settings && pickBackgroundModel({ settings })
  return pick?.kind === "picked" ? pick : null
}

async function* streamBuiltInChat(
  messages: AIChatMessage[],
  options?: AIChatOptions
): AsyncIterable<AIChatChunk> {
  const assertAccount = capturePluginAccountGuard()
  assertAccount()
  const connection = resolveChatConnection(options?.model)
  const [{ streamText }, { createFeatureProviderModel }] = await Promise.all([
    import("ai"),
    import("@/lib/ai/provider-consumption"),
  ])
  assertAccount()
  options?.signal?.throwIfAborted()
  const model = createFeatureProviderModel(connection, {
    fetch: getStreamingFetch(),
    headers: browserDirectHeaders(connection.protocol),
  })
  // Plugin-supplied histories routinely lead with a system turn; AI SDK 7
  // rejects `{ role: "system" }` inside `messages`, so hoist it into the
  // top-level instructions option.
  const terminal = createTextStreamTerminal()
  const streamOptions: Record<string, unknown> = {
    onError: terminal.onError,
    model,
    ...partitionPrompt(messages as ModelMessage[]),
    // A failed or stopped plugin chat must not leak the SDK's tracing promise
    // in the webview (see webview-safe-telemetry).
    telemetry: webviewSafeTelemetry(),
  }
  if (options?.temperature !== undefined) {
    streamOptions.temperature = options.temperature
  }
  if (options?.maxTokens !== undefined) {
    // `AIChatOptions.maxTokens` is the plugin-facing name; the AI SDK option
    // has been `maxOutputTokens` since v5, so the old key was silently
    // dropped and every plugin cap went unenforced.
    streamOptions.maxOutputTokens = options.maxTokens
  }
  if (options?.topP !== undefined) {
    streamOptions.topP = options.topP
  }
  if (options?.stop?.length) {
    streamOptions.stopSequences = options.stop
  }
  if (options?.signal) {
    streamOptions.abortSignal = options.signal
  }

  if (!hasNoLeakingPiiDeep(messages)) throw new Error("Plugin chat blocked by PII gate")
  const lease = await beginLedgeredGeneration({
    binding: {
      surface: "utilityLedger",
      origin: "utility",
      featureId: FEATURE_ID,
      providerId: connection.providerId,
      modelId: connection.model,
      workspaceId: null,
    },
    prompt: messages.map((message) => message.content).join("\n"),
    signal: options?.signal,
    maxOutputTokens: options?.maxTokens,
  })
  try {
    assertAccount()
    options?.signal?.throwIfAborted()
  } catch (error) {
    await lease?.notSent()
    throw error
  }
  // Closing a plugin iterator must also stop an in-flight billable request.
  const cancellation = lease ? new AbortController() : undefined
  if (cancellation)
    streamOptions.abortSignal = options?.signal
      ? AbortSignal.any([options.signal, cancellation.signal])
      : cancellation.signal
  let settled = false
  let received = false
  try {
    const result = streamText({ ...streamOptions, ...lease?.options } as Parameters<
      typeof streamText
    >[0])
    for await (const chunk of result.textStream) {
      received = true
      yield { content: chunk }
    }

    // The terminal event belongs to every successful call, including an
    // unmetered one. Failures reject the iterator instead of emitting "stop".
    const finishReason = await terminal.finish(result, options?.signal)
    const usage = (await Promise.resolve(result.usage).catch(() => undefined)) as
      Record<string, number | undefined> | undefined
    await lease?.succeeded(usageOfResult(usage, await result.providerMetadata))
    settled = true
    const promptTokens = usage?.inputTokens ?? usage?.promptTokens
    const completionTokens = usage?.outputTokens ?? usage?.completionTokens
    yield {
      content: "",
      finishReason,
      ...(typeof promptTokens === "number" && typeof completionTokens === "number"
        ? {
            usage: {
              promptTokens,
              completionTokens,
              totalTokens: usage?.totalTokens ?? promptTokens + completionTokens,
            },
          }
        : {}),
    }
  } catch (error) {
    if (!settled) {
      settled = true
      if (received) await lease?.unknown("stream_interrupted")
      else await lease?.failed(error)
    }
    throw error
  } finally {
    if (!settled) {
      cancellation?.abort()
      await lease?.unknown("stream_abandoned")
    }
  }
}

async function embedWithBuiltInProvider(
  texts: string[],
  options?: AIEmbedOptions
): Promise<number[][]> {
  options?.signal?.throwIfAborted()
  const assertAccount = capturePluginAccountGuard()
  assertAccount()
  const embeddingProvider = resolveEmbeddingProvider()

  // Plugin startup only needs the provider catalog. Load the SDK on first use.
  const { DEFAULT_EMBEDDING_MODELS, embeddingConnection, generateEmbeddings } =
    await import("@cognia/vector/embedding")
  assertAccount()
  options?.signal?.throwIfAborted()
  const defaults = DEFAULT_EMBEDDING_MODELS[embeddingProvider]
  const { apiKey, ...connection } = embeddingConnection(
    embeddingProvider,
    useSettingsStore.getState().settings?.providerSettings ?? {}
  )
  const result = await generateEmbeddings(
    texts,
    {
      provider: embeddingProvider,
      model: defaults.model,
      dimensions: defaults.dimensions,
      abortSignal: options?.signal,
      ...connection,
    },
    apiKey
  )
  return result.embeddings
}

/**
 * Build the ambient runtime for one call. Cheap enough to construct per call —
 * every read below goes to the live store, so caching it would be the thing
 * that goes stale when the user changes providers mid-session.
 */
export function createRendererHostRuntime(_request: PluginHostRuntimeRequest): PluginHostRuntime {
  return {
    runHostTool: async (
      name: PluginAuthorCallableHostTool,
      args: Record<string, unknown>,
      options?: { signal?: AbortSignal }
    ) => {
      const { resolveWebToolDeps } = await import("@/lib/plugin/bridge/agent-tool-dispatch")
      return runAuthorCallableHostTool(name, args, await resolveWebToolDeps(), {
        ...options,
        // The snapshot engine is vendored into the desktop app only.
        ...(isTauri()
          ? {
              native: {
                webCloneSnapshot: async (job) => {
                  const { invoke } = await import("@tauri-apps/api/core")
                  return invoke<{ envelope: PluginWebCloneEnvelope }>("web_clone_snapshot", {
                    job,
                  })
                },
                workspaceRoot: getActiveWorkspaceRoot,
              },
            }
          : {}),
      })
    },
    chat: (messages: AIChatMessage[], options?: AIChatOptions) =>
      streamBuiltInChat(messages, options),
    embed: embedWithBuiltInProvider,
    getDefaultProvider: () => defaultChatModel()?.providerId ?? "",
    getDefaultModel: () => defaultChatModel()?.modelId ?? "",
  }
}
