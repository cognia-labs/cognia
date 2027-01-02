/**
 * Provider registry for live voice.
 *
 * Two responsibilities, deliberately kept together so a provider can never be
 * selectable without declaring what it can do:
 *
 * 1. {@link LIVE_VOICE_CAPABILITIES} — the static capability table. This is the
 *    "documented at the type + labelled inert in the UI + pinned by a test"
 *    surface for intentional dormancy (Working Rule 7). Doubao and Baidu ship
 *    with `supportsTools: false` in the first release; the table is what the
 *    settings UI reads and what the tests pin.
 *
 * 2. {@link createLiveAdapter} — resolves an `Experimental_RealtimeModelV4` for
 *    a provider. OpenAI / Google / xAI come straight from the AI SDK via
 *    `provider.experimental_realtime`; Qwen / Doubao / Baidu need hand-written
 *    adapters (neither `@ai-sdk/alibaba` nor `@ai-sdk/bytedance` exposes any
 *    realtime surface) and use app-owned protocol adapters over the native
 *    host-keyring transport.
 *
 * Adapters are loaded through dynamic `import()` so a session that only ever
 * dials OpenAI never pulls the Google and xAI provider packages into the
 * bundle — this ships to a mobile WebView.
 */

import type {
  Experimental_RealtimeModelV4,
  Experimental_RealtimeModelV4ClientEvent,
  Experimental_RealtimeModelV4ServerEvent,
} from "@ai-sdk/provider"

import type { LiveVoiceCapabilities, LiveVoiceProviderId } from "./types"

/**
 * Per-provider transport capabilities.
 *
 * China providers use the native transport because their credentials belong in
 * handshake headers that the browser WebSocket API cannot set.
 */
export const LIVE_VOICE_CAPABILITIES: Readonly<Record<LiveVoiceProviderId, LiveVoiceCapabilities>> =
  {
    openai: {
      supportsTools: true,
      supportsPushToTalk: true,
      supportsMidCallSessionUpdate: true,
      supportsNonInterruptingVad: true,
      supportsServerVad: true,
      supportsBargeIn: true,
      supportsInputTranscript: true,
      supportsOutputTranscript: true,
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      regions: ["global"],
      transport: "browser",
    },
    google: {
      // `@ai-sdk/google` ignores `turnDetection: null`/`disabled` and only sends
      // `setup` once on connection open — mid-call `setup` closes the socket (PG3).
      supportsTools: true,
      supportsPushToTalk: false,
      supportsMidCallSessionUpdate: false,
      // Asked again after a tool result, it would start its answer over.
      repliesOnRequest: false,
      supportsNonInterruptingVad: true,
      supportsServerVad: true,
      supportsBargeIn: true,
      supportsInputTranscript: true,
      supportsOutputTranscript: true,
      // Gemini Live takes 16 kHz uplink and answers at 24 kHz.
      inputSampleRate: 16_000,
      outputSampleRate: 24_000,
      regions: ["global"],
      transport: "browser",
    },
    xai: {
      supportsTools: true,
      supportsPushToTalk: true,
      supportsMidCallSessionUpdate: true,
      supportsNonInterruptingVad: false,
      supportsServerVad: true,
      supportsBargeIn: true,
      supportsInputTranscript: true,
      supportsOutputTranscript: true,
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      regions: ["global"],
      transport: "browser",
    },
    qwen: {
      supportsTools: true,
      supportsPushToTalk: true,
      supportsMidCallSessionUpdate: true,
      supportsNonInterruptingVad: true,
      supportsServerVad: true,
      supportsBargeIn: true,
      supportsInputTranscript: true,
      supportsOutputTranscript: true,
      inputSampleRate: 16_000,
      outputSampleRate: 24_000,
      regions: ["cn"],
      transport: "native",
    },
    doubao: {
      // Doubao's documented realtime-dialogue protocol has no tool-call,
      // prior-history seeding, mid-call text injection, manual commit, or
      // mid-call session-update surface (AV16, PG1, PG3).
      supportsTools: false,
      supportsContextSeed: false,
      supportsTextInput: false,
      supportsPushToTalk: false,
      supportsMidCallSessionUpdate: false,
      supportsNonInterruptingVad: false,
      supportsServerVad: true,
      supportsBargeIn: true,
      supportsInputTranscript: true,
      supportsOutputTranscript: true,
      inputSampleRate: 16_000,
      outputSampleRate: 24_000,
      regions: ["cn"],
      transport: "native",
    },
    baidu: {
      // Public Qianfan realtime docs do not yet publish a verified end-to-end
      // tool-call / result / continuation contract (BV15).
      supportsTools: false,
      supportsPushToTalk: true,
      supportsMidCallSessionUpdate: true,
      supportsNonInterruptingVad: true,
      supportsServerVad: true,
      supportsBargeIn: true,
      supportsInputTranscript: true,
      supportsOutputTranscript: true,
      inputSampleRate: 16_000,
      outputSampleRate: 24_000,
      regions: ["cn"],
      transport: "native",
    },
  }

/**
 * GPT-Live, OpenAI's models for a continuous conversation. They share the
 * account with the realtime models and nothing else: another endpoint, reached
 * with the key itself, and no tools, turns or later changes.
 */
export const OPENAI_LIVE_CAPABILITIES: LiveVoiceCapabilities = {
  supportsTools: false,
  handsOver: true,
  continuous: true,
  // The start takes 8,192. Paths and code are more than the estimate says.
  contextSeedTokens: 5_000,
  supportsPushToTalk: false,
  supportsMidCallSessionUpdate: false,
  supportsNonInterruptingVad: false,
  repliesOnRequest: false,
  supportsServerVad: true,
  supportsBargeIn: true,
  supportsInputTranscript: true,
  supportsOutputTranscript: true,
  inputSampleRate: 24_000,
  outputSampleRate: 24_000,
  regions: ["global"],
  transport: "native",
}

/** The ones to choose from. The first one, `gpt-live-1`, is shut down in June 2027. */
export const OPENAI_LIVE_MODELS = ["gpt-live-1.2", "gpt-live-1.1"] as const

/** A GPT-Live model. `gpt-live-transcribe` is no voice, and speaks the realtime protocol. */
export function isOpenAILiveModel(model: string): boolean {
  return /^gpt-live-\d/.test(model)
}

/** Capabilities of a provider with the model it is to use. */
export function getLiveVoiceCapabilities(
  provider: LiveVoiceProviderId,
  model: string
): LiveVoiceCapabilities {
  return provider === "openai" && isOpenAILiveModel(model)
    ? OPENAI_LIVE_CAPABILITIES
    : LIVE_VOICE_CAPABILITIES[provider]
}

/**
 * Model to dial when a deployment names none.
 *
 * The model each provider's documentation recommends for a spoken conversation
 * over the protocol its adapter speaks.
 */
const LIVE_VOICE_DEFAULT_MODELS: Readonly<Record<LiveVoiceProviderId, string>> = {
  openai: "gpt-realtime-2.1",
  google: "gemini-live-1",
  xai: "grok-voice-latest",
  qwen: "qwen-audio-3.1-realtime-plus",
  doubao: "service-selected",
  baidu: "audio-realtime-near",
}

/** The voices Qwen 3.0 realtime ships with. The 3.1 models refuse them. */
const QWEN_3_0_VOICES: ReadonlySet<string> = new Set([
  "longanqian",
  "longanlingxin",
  "longanlingxi",
  "longanxiaoxin",
  "longanlufeng",
])

/**
 * Model to dial when a deployment names none, given the voice it names.
 *
 * A Qwen voice belongs to one model: a built-in one to its generation, a cloned
 * one to the model its id starts with. The server refuses any other pairing.
 */
export function resolveDefaultLiveModel(
  provider: LiveVoiceProviderId,
  voice?: string | null
): string {
  if (provider === "qwen") {
    const name = voice?.trim().toLowerCase() ?? ""
    const clonedFor = /^(qwen-audio-\d+(?:\.\d+)?-realtime-(?:plus|flash))-/.exec(name)?.[1]
    if (clonedFor) return clonedFor
    if (QWEN_3_0_VOICES.has(name)) return "qwen-audio-3.0-realtime-plus"
  }
  return LIVE_VOICE_DEFAULT_MODELS[provider]
}

/**
 * Voice to request when a deployment names none.
 *
 * Only OpenAI has one: `marin` is what the retiring WebRTC dialog already used,
 * so keeping it means switching transports does not also change how the
 * assistant sounds. Everywhere else an unset voice is simply omitted from the
 * session config and the vendor applies its own default — inventing voice names
 * would fail the session outright.
 */
const LIVE_VOICE_DEFAULT_VOICES: Readonly<Record<LiveVoiceProviderId, string | null>> = {
  openai: "marin",
  google: null,
  xai: null,
  qwen: "longanqian_v3.1",
  doubao: "zh_female_vv_jupiter_bigtts",
  baidu: null,
}

/**
 * Resolve the model-aware default voice for a provider (BV25).
 *
 * Qwen 3.1 realtime models specify `longanqian_v3.1`, Qwen 3.0 models specify
 * `longanqian`, and unrecognized custom Qwen model ids omit the voice so the
 * server selects its own default instead of rejecting a mismatched 3.0 voice.
 */
export function resolveDefaultLiveVoice(
  provider: LiveVoiceProviderId,
  modelOrResource?: string | null
): string | null {
  if (provider !== "qwen") return LIVE_VOICE_DEFAULT_VOICES[provider]
  const normalized = (modelOrResource?.trim() || LIVE_VOICE_DEFAULT_MODELS.qwen).toLowerCase()
  if (/3\.1(?:\b|[-_])/.test(normalized)) return "longanqian_v3.1"
  if (/3\.0(?:\b|[-_])/.test(normalized)) return "longanqian"
  return null
}

export type LiveVoiceSettingField = "workspaceId" | "appId" | "model" | "voice"

export interface LiveVoiceProviderDescriptor {
  provider: LiveVoiceProviderId
  regions: readonly ("cn" | "global")[]
  transport: "browser" | "native"
  credential: {
    keyringId: LiveVoiceProviderId
    required: true
    kind: "apiKey" | "accessKey"
  }
  fields: readonly LiveVoiceSettingField[]
  requiredFields: readonly LiveVoiceSettingField[]
  supportsTools: boolean
}

/** One UI-neutral registry drives eligibility and every provider settings form. */
export const LIVE_VOICE_PROVIDER_DESCRIPTORS: Readonly<
  Record<LiveVoiceProviderId, LiveVoiceProviderDescriptor>
> = Object.fromEntries(
  (Object.keys(LIVE_VOICE_CAPABILITIES) as LiveVoiceProviderId[]).map((provider) => {
    const capabilities = LIVE_VOICE_CAPABILITIES[provider]
    const fields: readonly LiveVoiceSettingField[] =
      provider === "qwen"
        ? ["workspaceId", "model", "voice"]
        : provider === "doubao"
          ? ["appId", "voice"]
          : ["model", "voice"]
    const requiredFields: readonly LiveVoiceSettingField[] =
      provider === "qwen" ? ["workspaceId"] : provider === "doubao" ? ["appId"] : []
    return [
      provider,
      {
        provider,
        regions: capabilities.regions,
        transport: capabilities.transport,
        credential: {
          keyringId: provider,
          required: true,
          kind: provider === "doubao" ? "accessKey" : "apiKey",
        },
        fields,
        requiredFields,
        supportsTools: capabilities.supportsTools,
      },
    ]
  })
) as unknown as Readonly<Record<LiveVoiceProviderId, LiveVoiceProviderDescriptor>>

/** Every provider has a production adapter. */
export const IMPLEMENTED_LIVE_VOICE_PROVIDERS = [
  "openai",
  "google",
  "xai",
  "qwen",
  "doubao",
  "baidu",
] as const

export type ImplementedLiveVoiceProvider = (typeof IMPLEMENTED_LIVE_VOICE_PROVIDERS)[number]

/** Whether {@link createLiveAdapter} can currently build an adapter for `provider`. */
export function isLiveVoiceProviderImplemented(
  provider: LiveVoiceProviderId
): provider is ImplementedLiveVoiceProvider {
  return (IMPLEMENTED_LIVE_VOICE_PROVIDERS as readonly string[]).includes(provider)
}

export interface LiveAdapterRequest {
  provider: LiveVoiceProviderId
  /** Model id, or the account-bound resource id for providers keyed that way. */
  modelId: string
  /**
   * Only needed when the renderer mints the token itself (web BYOK). On desktop
   * the key stays in Rust and this is omitted — the browser-side half of the
   * adapter (event parsing, session config, socket URL) never reads it.
   */
  apiKey?: string
  baseURL?: string
  /**
   * Overrides the SDK's HTTP client for token minting. Desktop passes a fetch
   * that relays through the Rust host so the real key stays in the keyring;
   * web leaves it unset and the SDK uses the platform `fetch` with the user's
   * own key.
   */
  fetch?: typeof fetch
}

/** Loads one provider's realtime model. Injectable so tests stay offline. */
export type LiveAdapterLoader = (
  request: LiveAdapterRequest
) => Promise<Experimental_RealtimeModelV4>

/**
 * Wrap `@ai-sdk/google`'s realtime adapter to align two wire contracts with
 * Google's published Gemini Live API:
 *
 * 1. **Structured incremental history seeding (BV19):** serialize
 *    `conversation-item-create` (`text-message`) as
 *    `{ clientContent: { turns: [...], turnComplete: false } }` rather than
 *    `{ realtimeInput: { text } }` so seeded context does not masquerade as a
 *    live user utterance that can trigger an unsolicited reply.
 * 2. **Empty-text final transcription flush (AV05):** `@ai-sdk/google` drops
 *    `inputTranscription: { text: "", finished: true }` because `!text`. Retain
 *    the buffered partial transcript from earlier `finished: false` frames and
 *    emit the final `input-transcription-completed` event when `finished: true`
 *    arrives with empty text.
 */
export function wrapGoogleRealtimeAdapter(
  adapter: Experimental_RealtimeModelV4
): Experimental_RealtimeModelV4 {
  let pendingInput: { itemId: string; transcript: string } | null = null

  const extractInputTranscription = (
    raw: unknown
  ): { text?: unknown; finished?: unknown } | undefined => {
    if (!raw || typeof raw !== "object") return undefined
    const record = raw as {
      inputTranscription?: { text?: unknown; finished?: unknown }
      serverContent?: { inputTranscription?: { text?: unknown; finished?: unknown } }
    }
    return record.serverContent?.inputTranscription ?? record.inputTranscription
  }

  return {
    specificationVersion: adapter.specificationVersion,
    provider: adapter.provider,
    modelId: adapter.modelId,
    ...(adapter.doCreateClientSecret
      ? { doCreateClientSecret: (options) => adapter.doCreateClientSecret!(options) }
      : {}),
    ...(adapter.getWebSocketConfig
      ? { getWebSocketConfig: (options) => adapter.getWebSocketConfig!(options) }
      : {}),
    ...(adapter.getHealthCheckResponse
      ? { getHealthCheckResponse: (raw) => adapter.getHealthCheckResponse!(raw) }
      : {}),
    buildSessionConfig: (config) => adapter.buildSessionConfig(config),
    serializeClientEvent: (event: Experimental_RealtimeModelV4ClientEvent) => {
      if (event.type === "conversation-item-create" && event.item.type === "text-message") {
        return {
          clientContent: {
            turns: [{ role: "user", parts: [{ text: event.item.text }] }],
            turnComplete: false,
          },
        }
      }
      if (event.type === "response-create") {
        // Explicit response-create signals end-of-turn for mid-call text input
        // without changing history seeding (`turnComplete: false` above) (PG1, BV19).
        return { clientContent: { turnComplete: true } }
      }
      return adapter.serializeClientEvent(event)
    },
    parseServerEvent: (raw: unknown) => {
      const parsed = adapter.parseServerEvent(raw)
      const list = (Array.isArray(parsed) ? parsed : [parsed]).filter(
        (item): item is Experimental_RealtimeModelV4ServerEvent => Boolean(item)
      )
      const inputTx = extractInputTranscription(raw)
      let sawInputCompletion = false

      for (const event of list) {
        if (event.type === "input-transcription-completed") {
          sawInputCompletion = true
          if (inputTx?.finished === false) {
            pendingInput = { itemId: event.itemId, transcript: event.transcript ?? "" }
          } else {
            pendingInput = null
          }
        }
      }

      if (!sawInputCompletion && inputTx?.finished === true && pendingInput) {
        const finalized = pendingInput
        pendingInput = null
        const synthetic: Experimental_RealtimeModelV4ServerEvent = {
          type: "input-transcription-completed",
          itemId: finalized.itemId,
          transcript: finalized.transcript,
          raw,
        }
        return [...list, synthetic]
      }

      return parsed
    },
  }
}

/**
 * Wrap `@ai-sdk/openai`'s realtime adapter so `providerOptions.interruptResponse`
 * is folded cleanly into `audio.input.turn_detection.interrupt_response` without
 * leaking an unknown top-level field or clobbering `session.audio` (PG3).
 */
export function wrapOpenAIRealtimeAdapter(
  adapter: Experimental_RealtimeModelV4
): Experimental_RealtimeModelV4 {
  const stripInterruptOption = (
    config: Parameters<Experimental_RealtimeModelV4["buildSessionConfig"]>[0]
  ) => {
    const providerOptions = config.providerOptions
    if (
      !providerOptions ||
      typeof providerOptions !== "object" ||
      !("interruptResponse" in providerOptions)
    ) {
      return { sanitized: config, interruptResponse: undefined as boolean | undefined }
    }
    const { interruptResponse, ...rest } = providerOptions as Record<string, unknown>
    return {
      sanitized: {
        ...config,
        ...(Object.keys(rest).length > 0
          ? { providerOptions: rest }
          : { providerOptions: undefined }),
      },
      interruptResponse: typeof interruptResponse === "boolean" ? interruptResponse : undefined,
    }
  }

  const applyInterruptResponse = (wireSession: unknown, interruptResponse: boolean | undefined) => {
    if (interruptResponse === undefined || !wireSession || typeof wireSession !== "object") {
      return wireSession
    }
    const session = wireSession as {
      audio?: { input?: { turn_detection?: Record<string, unknown> | null } }
    }
    const td = session.audio?.input?.turn_detection
    if (!td || typeof td !== "object") return wireSession
    return {
      ...session,
      audio: {
        ...session.audio,
        input: {
          ...session.audio?.input,
          turn_detection: { ...td, interrupt_response: interruptResponse },
        },
      },
    }
  }

  return {
    specificationVersion: adapter.specificationVersion,
    provider: adapter.provider,
    modelId: adapter.modelId,
    ...(adapter.doCreateClientSecret
      ? {
          doCreateClientSecret: (options) => {
            if (!options?.sessionConfig) return adapter.doCreateClientSecret!(options)
            const { sanitized } = stripInterruptOption(options.sessionConfig)
            return adapter.doCreateClientSecret!({ ...options, sessionConfig: sanitized })
          },
        }
      : {}),
    ...(adapter.getWebSocketConfig
      ? { getWebSocketConfig: (options) => adapter.getWebSocketConfig!(options) }
      : {}),
    ...(adapter.getHealthCheckResponse
      ? { getHealthCheckResponse: (raw) => adapter.getHealthCheckResponse!(raw) }
      : {}),
    buildSessionConfig: (config) => {
      const { sanitized, interruptResponse } = stripInterruptOption(config)
      return applyInterruptResponse(adapter.buildSessionConfig(sanitized), interruptResponse)
    },
    serializeClientEvent: (event: Experimental_RealtimeModelV4ClientEvent) => {
      if (event.type === "session-update") {
        const { sanitized, interruptResponse } = stripInterruptOption(event.config)
        const serialized = adapter.serializeClientEvent({ ...event, config: sanitized })
        if (
          interruptResponse !== undefined &&
          serialized &&
          typeof serialized === "object" &&
          "session" in serialized
        ) {
          const payload = serialized as Record<string, unknown>
          return {
            ...payload,
            session: applyInterruptResponse(payload.session, interruptResponse),
          }
        }
        return serialized
      }
      return adapter.serializeClientEvent(event)
    },
    parseServerEvent: (raw: unknown) => adapter.parseServerEvent(raw),
  }
}

const DEFAULT_LOADERS: Readonly<Record<ImplementedLiveVoiceProvider, LiveAdapterLoader>> = {
  openai: async ({ modelId, apiKey, baseURL, fetch }) => {
    const { createOpenAI } = await import("@ai-sdk/openai")
    if (isOpenAILiveModel(modelId)) {
      const { createOpenAILiveAdapter } = await import("./openai-live-adapter")
      return createOpenAILiveAdapter(
        createOpenAI({ apiKey, baseURL, fetch }).experimental_realtime(modelId, { api: "live" })
      )
    }
    return wrapOpenAIRealtimeAdapter(
      createOpenAI({ apiKey, baseURL, fetch }).experimental_realtime(modelId, { api: "realtime" })
    )
  },
  google: async ({ modelId, apiKey, baseURL, fetch }) => {
    const { createGoogle } = await import("@ai-sdk/google")
    return wrapGoogleRealtimeAdapter(
      createGoogle({ apiKey, baseURL, fetch }).experimental_realtime(modelId)
    )
  },
  xai: async ({ modelId, apiKey, baseURL, fetch }) => {
    const { createXai } = await import("@ai-sdk/xai")
    return createXai({ apiKey, baseURL, fetch }).experimental_realtime(modelId)
  },
  qwen: async ({ modelId }) => {
    const { createQwenLiveAdapter } = await import("./china-json-adapters")
    return createQwenLiveAdapter(modelId)
  },
  baidu: async ({ modelId }) => {
    const { createBaiduLiveAdapter } = await import("./china-json-adapters")
    return createBaiduLiveAdapter(modelId)
  },
  doubao: async ({ modelId }) => {
    const { createDoubaoLiveAdapter } = await import("./doubao-adapter")
    return createDoubaoLiveAdapter(modelId)
  },
}

/** Thrown when a provider is known but its adapter has not shipped yet. */
export class LiveVoiceProviderUnavailableError extends Error {
  constructor(readonly provider: LiveVoiceProviderId) {
    super(`live voice provider "${provider}" is unavailable in this runtime`)
    this.name = "LiveVoiceProviderUnavailableError"
  }
}

/**
 * Resolve the realtime model for `request.provider`.
 *
 * @throws {LiveVoiceProviderUnavailableError} for a provider without an adapter.
 */
export async function createLiveAdapter(
  request: LiveAdapterRequest,
  loaders: Partial<Record<LiveVoiceProviderId, LiveAdapterLoader>> = DEFAULT_LOADERS
): Promise<Experimental_RealtimeModelV4> {
  const loader = loaders[request.provider]
  if (!loader) throw new LiveVoiceProviderUnavailableError(request.provider)
  return loader(request)
}
