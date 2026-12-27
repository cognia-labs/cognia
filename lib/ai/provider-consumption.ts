/**
 * Provider-consumption helpers used by the plugin AI surface.
 *
 * The plugin runtime wants to ask "which built-in provider should I use
 * right now?" without leaking the configured user keys. This module
 * mediates: it takes the settings store snapshot, resolves the right
 * provider+model+credentials, and returns a thin client / model handle
 * for the AI SDK. Plugin code never touches `AppSettings.providerSettings`
 * directly.
 *
 * The resolver is deliberately framework-agnostic — it doesn't import
 * any zustand store. Callers pass a `ProviderSettingsSnapshot` they
 * built from `createProviderSettingsSnapshot(...)`. That keeps the
 * resolution logic pure and unit-testable.
 */

import {
  createPlatformFetch,
  instrumentHttpFetch,
  unwrapInstrumentedFetch,
} from "@/lib/network/platform-fetch"
import { providerAudioFactories } from "./provider-audio"
import { createAnthropic } from "@ai-sdk/anthropic"
import { createAzure } from "@ai-sdk/azure"
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock"
import { createCohere } from "@ai-sdk/cohere"
import { createDeepSeek } from "@ai-sdk/deepseek"
import { createGoogle } from "@ai-sdk/google"
import { createMistral } from "@ai-sdk/mistral"
import { createOpenAI } from "@ai-sdk/openai"
import { createAlibaba } from "@ai-sdk/alibaba"
import { createXai } from "@ai-sdk/xai"
import { createTogetherAI } from "@ai-sdk/togetherai"
import { createFireworks } from "@ai-sdk/fireworks"
import { createDeepInfra } from "@ai-sdk/deepinfra"
import type { LanguageModelV4 } from "@ai-sdk/provider"

import { getStreamingFetch } from "@/lib/runtime/streaming-fetch"
import { withProviderTimeouts } from "@/lib/runtime/provider-timeout-fetch"

import { getBuiltInProviderDefaultModel } from "@cognia/provider-types/built-in-provider-catalog"
import { keylessSdkCredential } from "@cognia/provider-types/keyless-credentials"
import { withOpenRouterBody } from "@cognia/provider-types/openrouter-request"
import { createBedrockSidecarLanguageModel } from "@/lib/ai/providers/sidecar-models"
import { protectRawAnalysis } from "@/lib/ai/raw-analysis"
import { createNativeSiwcFetch } from "@/lib/subscription/siwc/native-fetch"
import { withSiwcStreamingGeneration } from "../../sidecar/src/providers/siwc-language-model"
import {
  resolvePerplexityEndpoint,
  withPerplexityAgentFetch,
} from "@cognia/provider-types/perplexity-agent"
import {
  SIWC_PROTOCOL,
  SIWC_RESPONSES_BASE_URL,
  SIWC_SDK_PLACEHOLDER,
} from "../../sidecar/src/providers/siwc-fetch"
import {
  anthropicSdkBaseURL,
  resolveProviderProtocol,
  decideOpenAiEndpointFlavor,
} from "@cognia/provider-types/provider-protocol"
import type { FeatureClientConfig, ResolvedProvider } from "./provider-resolution"

// Keep the original public surface for callers constructing SDK clients.
export * from "./provider-resolution"

// =============================================================================
// AI SDK client / model construction
// =============================================================================

/** The SDK family whose environment fallback a factory call would read. */
function keylessSdkFamily(providerId: string, protocol: string, apiFlavor?: string): string {
  if (providerId === "deepseek" && protocol === "openai" && apiFlavor !== "responses") {
    return "deepseek"
  }
  if (
    protocol === "openai" &&
    ["qwen", "xai", "togetherai", "fireworks", "deepinfra", "perplexity"].includes(providerId)
  ) {
    return providerId
  }
  return protocol
}

function providerFetch(baseFetch: typeof globalThis.fetch) {
  const raw = unwrapInstrumentedFetch(baseFetch)
  return instrumentHttpFetch(
    "network.provider.headers",
    "network.provider.fetch",
    withProviderTimeouts(raw.fetch),
    { buffered: raw.buffered, reportsHeadersTiming: raw.reportsHeadersTiming }
  )
}

export type ProviderSocket = typeof import("@/lib/network/platform-websocket").PlatformSdkWebSocket

export function createFeatureProviderClient(
  config: FeatureClientConfig & { webSocket?: ProviderSocket }
) {
  const {
    providerId,
    protocol,
    apiFlavor,
    apiKey,
    baseURL,
    bedrock,
    fetch: fetchImpl,
    headers,
  } = config
  if (protocol === SIWC_PROTOCOL) {
    if (apiKey || (headers && Object.keys(headers).length)) {
      throw new Error("SIWC cannot use API keys or custom authorization headers")
    }
    const client = createOpenAI({
      apiKey: SIWC_SDK_PLACEHOLDER,
      baseURL: SIWC_RESPONSES_BASE_URL,
      fetch: instrumentHttpFetch(
        "network.provider.headers",
        "network.provider.fetch",
        withProviderTimeouts(createNativeSiwcFetch(baseURL)),
        { buffered: false }
      ),
    })
    const responses = (modelId: string) => withSiwcStreamingGeneration(client.responses(modelId))
    return new Proxy(client, {
      apply: (_target, _thisArg, args: [string]) => responses(args[0]),
      get(target, property, receiver) {
        if (property === "responses" || property === "languageModel") return responses
        if (property === "chat" || property === "completion") {
          return () => {
            throw new Error("SIWC supports only the Responses API")
          }
        }
        return Reflect.get(target, property, receiver)
      },
    })
  }
  const settings: {
    apiKey?: string
    baseURL?: string
    fetch?: typeof globalThis.fetch
    headers?: Record<string, string>
  } = {}
  if (baseURL) settings.baseURL = baseURL
  // `fetch` + `headers` are standard AI SDK `ProviderSettings` fields accepted
  // by every create*() factory below. Whatever fetch performs the request —
  // caller-injected or the streaming default — is bounded by provider
  // timeouts so a stalled request can never hang a turn forever. The
  // caller's fetch still performs the request; the wrapper only bounds it.
  const baseFetch = fetchImpl ?? getStreamingFetch()
  if (baseFetch) settings.fetch = providerFetch(baseFetch)
  if (headers) settings.headers = headers
  // A keyless endpoint (local engine, LAN gateway, header-authenticated
  // relay) must neither throw on a missing `*_API_KEY` variable nor be sent
  // one: outside the vendor's own host the SDK gets a placeholder whose
  // header is stripped before the request leaves.
  const credential = keylessSdkCredential({
    sdk: keylessSdkFamily(providerId, protocol, apiFlavor),
    apiKey,
    baseURL,
    fetch: settings.fetch,
  })
  if (credential.apiKey !== undefined) settings.apiKey = credential.apiKey
  if (credential.fetch) settings.fetch = credential.fetch

  if (providerId === "perplexity" && protocol === "openai" && apiFlavor === "responses") {
    settings.fetch = withPerplexityAgentFetch(settings.fetch)
  }
  if (config.openRouterBody) {
    settings.fetch = withOpenRouterBody(config.openRouterBody, settings.fetch)
  }

  // DeepSeek has a first-party AI SDK adapter that understands its native
  // reasoning_content stream and cache-usage metadata. Keep an explicit
  // Responses override on the OpenAI adapter because DeepSeek's provider only
  // exposes Chat Completions; this preserves configured relay behavior.
  if (providerId === "deepseek" && protocol === "openai" && apiFlavor !== "responses") {
    return createDeepSeek(settings)
  }

  // Audio calls are buffered. On desktop the platform bridge is the only
  // route to the provider under the packaged CSP. Keep chat streaming.
  const audioSettings = {
    apiKey,
    headers,
    baseURL,
    transport: () => providerFetch(fetchImpl ?? createPlatformFetch()),
  }

  if (protocol === "openai")
    switch (providerId) {
      case "qwen":
        return Object.assign(
          createAlibaba(settings),
          providerAudioFactories(providerId, audioSettings)
        )
      case "xai":
        return createXai(settings)
      case "togetherai":
        return Object.assign(
          createTogetherAI(settings),
          providerAudioFactories(providerId, audioSettings)
        )
      case "fireworks":
        return createFireworks(settings)
      case "deepinfra":
        return Object.assign(
          createDeepInfra(settings),
          providerAudioFactories(providerId, audioSettings)
        )
    }

  switch (protocol) {
    case "anthropic":
      // Same root-vs-versioned base translation the sidecar applies.
      return createAnthropic({ ...settings, baseURL: anthropicSdkBaseURL(settings.baseURL) })
    case "google":
      return createGoogle(settings)
    case "cohere":
      return createCohere(settings)
    case "mistral":
      return createMistral(
        config.webSocket ? { ...settings, webSocket: config.webSocket } : settings
      )
    case "azure":
      return createAzure(settings)
    case "bedrock":
      if (bedrock?.authMode === "default-chain") {
        throw new Error("Bedrock default-chain authentication requires the sidecar feature proxy.")
      }
      return createAmazonBedrock({
        ...(bedrock?.authMode === "api-key" || (!bedrock && apiKey)
          ? { apiKey: bedrock?.apiKey ?? apiKey }
          : {}),
        ...(bedrock?.authMode === "iam"
          ? {
              accessKeyId: bedrock.accessKeyId,
              secretAccessKey: bedrock.secretAccessKey,
              ...(bedrock.sessionToken ? { sessionToken: bedrock.sessionToken } : {}),
            }
          : {}),
        ...(bedrock?.region ? { region: bedrock.region } : {}),
        ...(baseURL ? { baseURL } : bedrock?.baseURL ? { baseURL: bedrock.baseURL } : {}),
        ...(settings.fetch ? { fetch: settings.fetch } : {}),
        ...(headers ? { headers } : {}),
      })
    case "openai":
    default:
      return createOpenAI(
        config.webSocket ? { ...settings, webSocket: config.webSocket } : settings
      )
  }
}

/**
 * Build a model handle ready for `streamText` / `generateText`. The
 * resolution must come back from `resolveFeatureProvider` — pass it
 * straight in. `transport` optionally injects a custom `fetch` + extra
 * `headers` (used by the standalone BYOK chat path for streaming + the
 * browser-direct CORS opt-in); omit it for the default global-fetch behavior.
 */
export function createFeatureProviderModel(
  resolved: ResolvedProvider,
  transport?: Pick<FeatureClientConfig, "fetch" | "headers" | "openRouterBody">
) {
  if (resolved.providerId === "perplexity" && resolved.protocol === "openai") {
    const endpoint = resolvePerplexityEndpoint({
      model: resolved.model ?? catalogDefaultModel("openai", "perplexity"),
      baseURL: resolved.baseURL,
      apiFlavor: resolved.apiFlavor,
    })
    resolved = { ...resolved, baseURL: endpoint.baseURL, apiFlavor: endpoint.flavor }
  }
  if (resolved.providerId === "commandcode") {
    resolved = {
      ...resolved,
      protocol: resolveProviderProtocol(
        "commandcode",
        resolved.model
      ) as ResolvedProvider["protocol"],
    }
  }
  if (resolved.protocol === "bedrock" && resolved.bedrock?.authMode === "default-chain") {
    const bedrock = resolved.bedrock
    return protectRawAnalysis(
      createBedrockSidecarLanguageModel({
        modelId: resolved.model ?? catalogDefaultModel("bedrock", resolved.providerId),
        providerId: resolved.providerId,
        credentials: {
          protocol: "bedrock",
          bedrockAuthMode: "default-chain",
          region: bedrock.region,
          baseURL: resolved.baseURL ?? bedrock.baseURL,
          profile: bedrock.profile,
          roleArn: bedrock.roleArn,
          roleSessionName: bedrock.roleSessionName,
        },
      }),
      resolved.model ?? catalogDefaultModel("bedrock", resolved.providerId)
    )
  }
  const client = createFeatureProviderClient({
    providerId: resolved.providerId,
    apiKey: resolved.apiKey,
    baseURL: resolved.baseURL,
    bedrock: resolved.bedrock,
    protocol: resolved.protocol,
    apiFlavor: resolved.apiFlavor,
    isCustomProvider: resolved.isCustomProvider,
    useProxy: resolved.useProxy,
    fetch: transport?.fetch,
    openRouterBody: transport?.openRouterBody,
    // Provider `customHeaders` first, transport-level headers (browser-direct
    // opt-in, relay auth) win on collision.
    headers:
      resolved.headers || transport?.headers
        ? { ...(resolved.headers ?? {}), ...(transport?.headers ?? {}) }
        : undefined,
  })

  const modelId = resolved.model ?? catalogDefaultModel(resolved.protocol, resolved.providerId)
  // Cast through `any` so we can dispatch on either the function-call
  // form (`client(modelId)`) or the namespace form (`client.chat(modelId)`)
  // without TS narrowing the union to `never` after the first branch.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handle = client as any
  if (resolved.protocol === SIWC_PROTOCOL) {
    return protectRawAnalysis(handle.responses(modelId) as LanguageModelV4, modelId)
  }
  if (resolved.protocol === "openai" || resolved.protocol === "azure") {
    const flavor = decideOpenAiEndpointFlavor({
      apiFlavor: resolved.apiFlavor,
      baseURL: resolved.baseURL,
      providerId: resolved.providerId,
    })
    if (flavor === "responses" && typeof handle?.responses === "function") {
      return protectRawAnalysis(handle.responses(modelId) as LanguageModelV4, modelId)
    }
    if (typeof handle?.chat === "function") {
      return protectRawAnalysis(handle.chat(modelId) as LanguageModelV4, modelId)
    }
  }
  if (typeof handle === "function") {
    return protectRawAnalysis(handle(modelId) as LanguageModelV4, modelId)
  }
  if (typeof handle?.chat === "function") {
    return protectRawAnalysis(handle.chat(modelId) as LanguageModelV4, modelId)
  }
  throw new Error(
    `createFeatureProviderModel: client for ${resolved.providerId} has no model entrypoint`
  )
}

const FALLBACK_PROVIDER_BY_PROTOCOL: Partial<Record<ResolvedProvider["protocol"], string>> = {
  anthropic: "anthropic",
  google: "google",
  cohere: "cohere",
  mistral: "mistral",
  azure: "azure",
  bedrock: "bedrock",
  openai: "openai",
}

function catalogDefaultModel(protocol: ResolvedProvider["protocol"], providerId: string): string {
  const model =
    getBuiltInProviderDefaultModel(providerId) ??
    getBuiltInProviderDefaultModel(FALLBACK_PROVIDER_BY_PROTOCOL[protocol] ?? "")
  if (!model) {
    throw new Error(
      `createFeatureProviderModel: no catalog default model for ${providerId} (${protocol})`
    )
  }
  return model
}
