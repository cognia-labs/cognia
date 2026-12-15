/**
 * Audio adapters for native clients that only expose language/image factories.
 * Keep the SDK V4 boundary so the operation handlers retain gating, cancellation
 * and media type detection. Audio never goes through a chat language model.
 */
import { APICallError, type SpeechModelV4, type TranscriptionModelV4 } from "@ai-sdk/provider"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { z } from "zod"
import type { PlatformFetch } from "@/lib/network/platform-fetch"
import { assertFetchTargetAllowed } from "@/lib/web/fetch-guard"
import { decodeBase64, encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"

type AudioProvider = "qwen" | "deepinfra" | "togetherai"
interface AudioSettings {
  apiKey?: string
  baseURL?: string
  headers?: Record<string, string>
  transport: () => PlatformFetch
}

// DashScope also signs OSS downloads with an HTTP URL. Upgrade the scheme
// without reserializing the signed query string.
const dashScopeSpeech = z.object({
  output: z.object({ audio: z.object({ url: z.url({ protocol: /^https?$/ }) }) }),
})
const qwenLanguages: Record<string, string> = {
  en: "English",
  zh: "Chinese",
  de: "German",
  it: "Italian",
  pt: "Portuguese",
  es: "Spanish",
  ja: "Japanese",
  ko: "Korean",
  fr: "French",
  ru: "Russian",
}
const dashScopeTranscript = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string(),
          annotations: z
            .array(z.object({ type: z.string(), language: z.string().optional() }))
            .nullish(),
        }),
      })
    )
    .nonempty(),
  usage: z.record(z.string(), z.json()).optional(),
})
// Only these fields are shared by the two file APIs. The OpenAI adapter
// additionally requires Whisper-specific token and log-probability fields.
const fileTranscript = z.object({
  text: z.string(),
  language: z.string().nullish(),
  duration: z.number().nullish(),
  segments: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() })).nullish(),
})

const defaultAudioEndpoints = {
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  deepinfra: "https://api.deepinfra.com/v1/openai",
  togetherai: "https://api.together.ai/v1",
}

export function providerAudioFactories(provider: AudioProvider, settings: AudioSettings) {
  let transport: PlatformFetch | undefined
  const send: PlatformFetch = (url, init) => (transport ??= settings.transport())(url, init)
  const base = (settings.baseURL ?? defaultAudioEndpoints[provider]).replace(/\/+$/, "")
  async function post(
    url: string,
    body: FormData | object,
    options: { abortSignal?: AbortSignal; headers?: Record<string, string | undefined> },
    binaryResponse = false
  ) {
    const headers = new Headers(settings.headers)
    if (settings.apiKey && !headers.has("authorization"))
      headers.set("Authorization", `Bearer ${settings.apiKey}`)
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      if (value !== undefined) headers.set(key, value)
    }
    const multipart = body instanceof FormData
    if (multipart) headers.delete("Content-Type")
    else headers.set("Content-Type", "application/json")
    const response = await send(url, {
      binaryResponse,
      method: "POST",
      headers,
      signal: options.abortSignal,
      body: multipart ? body : JSON.stringify(body),
    })
    if (!response.ok)
      throw new APICallError({
        message: `${provider} audio request failed (HTTP ${response.status}).`,
        url,
        requestBodyValues: undefined,
        statusCode: response.status,
        responseHeaders: Object.fromEntries(response.headers),
      })
    return response
  }
  return {
    speechModel(modelId: string): SpeechModelV4 {
      return {
        specificationVersion: "v4",
        provider,
        modelId,
        async doGenerate(options) {
          const { text, voice, speed, outputFormat, instructions, language, abortSignal } = options
          if (!hasNoLeakingPiiDeep({ text, instructions, voice, language }))
            throw new Error("Speech failed the outbound PII gate.")
          const timestamp = new Date()
          let response: Response
          if (provider === "qwen") {
            const root = base.replace(/\/compatible-mode\/v1$/, "")
            const modern = modelId.startsWith("qwen-audio-")
            const path = modern
              ? "audio/tts/SpeechSynthesizer"
              : "aigc/multimodal-generation/generation"
            const input = modern
              ? {
                  text,
                  voice: voice ?? "longanhuan_v3.1",
                  format: outputFormat,
                  rate: speed,
                  instruction: instructions,
                  language_hints: language && language !== "auto" ? [language] : undefined,
                }
              : {
                  text,
                  voice: voice ?? "Vivian",
                  language_type: language ? (qwenLanguages[language] ?? "Auto") : "Auto",
                  instructions,
                }
            const result = await post(
              `${root}/api/v1/services/${path}`,
              { model: modelId, input },
              options
            )
            const { output } = dashScopeSpeech.parse(await result.json())
            // The signed audio download is on a different origin. Never forward vendor headers.
            const url = output.audio.url.replace(/^http:/i, "https:")
            assertFetchTargetAllowed(url)
            response = await send(url, {
              binaryResponse: true,
              blockPrivateHosts: true,
              signal: abortSignal,
              credentials: "omit",
            })
            if (!response.ok)
              throw new Error(`Qwen audio download failed (HTTP ${response.status}).`)
          } else {
            const defaultVoice =
              provider === "togetherai" && modelId === "hexgrad/Kokoro-82M"
                ? "af_heart"
                : provider === "deepinfra" && modelId === "Qwen/Qwen3-TTS"
                  ? "Vivian"
                  : undefined
            response = await post(
              `${base}/audio/speech`,
              {
                model: modelId,
                input: text,
                voice: voice ?? defaultVoice,
                response_format: outputFormat ?? "mp3",
                speed,
                instructions,
              },
              options,
              true
            )
          }
          const audio = new Uint8Array(await response.arrayBuffer())
          if (!audio.length) throw new Error(`${provider} returned no audio.`)
          return {
            audio,
            warnings: [],
            response: { timestamp, modelId, headers: Object.fromEntries(response.headers) },
          }
        },
      }
    },
    transcriptionModel(modelId: string): TranscriptionModelV4 {
      return {
        specificationVersion: "v4",
        provider,
        modelId,
        async doGenerate(options) {
          const response = { timestamp: new Date(), modelId }
          const { audio, mediaType, providerOptions } = options
          const language = providerOptions?.openai?.language
          if (provider === "qwen") {
            const data = typeof audio === "string" ? audio : encodeBase64(audio)
            const result = await post(
              `${base}/chat/completions`,
              {
                model: modelId,
                stream: false,
                messages: [
                  {
                    role: "user",
                    content: [
                      {
                        type: "input_audio",
                        input_audio: { data: `data:${mediaType};base64,${data}` },
                      },
                    ],
                  },
                ],
                asr_options: language ? { language } : undefined,
              },
              options
            )
            const { choices, usage } = dashScopeTranscript.parse(await result.json())
            const message = choices[0].message
            return {
              text: message.content,
              usage,
              language: message.annotations?.find((annotation) => annotation.type === "audio_info")
                ?.language,
              durationInSeconds: undefined,
              segments: [],
              warnings: [],
              response,
            }
          }
          const form = new FormData()
          form.set("model", modelId)
          const data = typeof audio === "string" ? decodeBase64(audio) : audio
          const extension = mediaType === "audio/mpeg" ? "mp3" : mediaType.split("/")[1]
          form.set("file", new Blob([data as BlobPart], { type: mediaType }), `audio.${extension}`)
          if (typeof language === "string") form.set("language", language)
          form.set("response_format", "verbose_json")
          const result = await post(`${base}/audio/transcriptions`, form, options)
          const transcript = fileTranscript.parse(await result.json())
          return {
            text: transcript.text,
            language: transcript.language ?? undefined,
            durationInSeconds: transcript.duration ?? undefined,
            segments: (transcript.segments ?? []).map(({ text, start, end }) => ({
              text,
              startSecond: start,
              endSecond: end,
            })),
            warnings: [],
            response,
          }
        },
      }
    },
  }
}
