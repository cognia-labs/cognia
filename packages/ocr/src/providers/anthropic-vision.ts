/**
 * Anthropic Claude OCR (vision) provider.
 *
 * Reuses the Anthropic connection from the provider settings instead of asking
 * for a second credential. POSTs to its `/v1/messages` with the page rendered as
 * a base64 image block and a transcription prompt; returns the assistant's
 * Markdown reply.
 */

import { anthropicSdkBaseURL } from "@cognia/provider-types/provider-protocol"
import { bytesToBase64 } from "../image-prep"
import { OcrError } from "../errors"
import { type OcrInput, type OcrProvider, type OcrProviderContext, type OcrResult } from "../types"
import { cloudFetch, parseJson } from "./_http"
import {
  DEFAULT_MAX_IMAGE_DIMENSION,
  DEFAULT_VISION_PROMPT,
  buildVisionResult,
  endpointUnder,
  preparePromptAndImage,
  requireMainProvider,
  type VisionConfig,
} from "./_llm-vision"

const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1"
const DEFAULT_MODEL = "claude-sonnet-5"
const DEFAULT_API_VERSION = "2023-06-01"

export interface AnthropicVisionConfig extends VisionConfig {
  apiVersion?: string
  maxTokens?: number
}

interface AnthropicTextBlock {
  type?: "text"
  text?: string
}
interface AnthropicMessageResponse {
  content?: AnthropicTextBlock[]
  usage?: { input_tokens?: number; output_tokens?: number }
  error?: { type?: string; message?: string }
}

export function buildAnthropicVisionProvider(
  inject: { fetchImpl?: typeof fetch } = {}
): OcrProvider {
  return {
    id: "anthropic-vision",
    label: "Claude (vision)",
    category: "llm-vision",
    shells: { browser: true, tauri: true, capacitor: true },
    credentialKeys: [],
    reusesMainProviderKey: true,
    async extract(input, ctx) {
      return anthropicVisionExtract(input, ctx, inject.fetchImpl)
    },
  }
}

export async function anthropicVisionExtract(
  input: OcrInput,
  ctx: OcrProviderContext,
  fetchImpl?: typeof fetch
): Promise<OcrResult> {
  const { apiKey, baseURL, headers } = await requireMainProvider(
    ctx,
    "anthropic-vision",
    ["anthropic"],
    "Claude vision OCR needs an Anthropic API key. Configure it under Settings → Providers."
  )
  const config = (ctx.config ?? {}) as AnthropicVisionConfig
  const model = config.model || DEFAULT_MODEL
  const apiVersion = config.apiVersion || DEFAULT_API_VERSION
  const maxTokens = config.maxTokens ?? 4096

  const { prompt, mimeType, bytes } = await preparePromptAndImage(input, ctx, {
    model,
    promptTemplate: config.promptTemplate || DEFAULT_VISION_PROMPT,
    maxImageDimension: config.maxImageDimension ?? DEFAULT_MAX_IMAGE_DIMENSION,
  })
  const base64 = bytesToBase64(bytes)

  const start = Date.now()
  const res = await cloudFetch({
    providerId: "anthropic-vision",
    url: endpointUnder(anthropicSdkBaseURL(baseURL) ?? ANTHROPIC_BASE_URL, "messages"),
    headers: {
      ...(apiKey ? { "x-api-key": apiKey } : {}),
      "anthropic-version": apiVersion,
      ...headers,
    },
    body: {
      model,
      max_tokens: maxTokens,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: mimeType, data: base64 },
            },
            { type: "text", text: prompt },
          ],
        },
      ],
    },
    signal: ctx.signal,
    fetchImpl: fetchImpl ?? config.fetchImpl,
  })
  const data = parseJson<AnthropicMessageResponse>("anthropic-vision", res.body)
  if (data.error) {
    const code =
      data.error.type === "rate_limit_error"
        ? "rate_limited"
        : data.error.type === "authentication_error"
          ? "missing_credentials"
          : "provider_failed"
    throw new OcrError(code, "anthropic-vision", data.error.message ?? data.error.type ?? "error")
  }

  const markdown = (data.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n")
    .trim()
  const result = buildVisionResult("anthropic-vision", markdown, input, start)
  if (data.usage) {
    const input_tokens = data.usage.input_tokens ?? 0
    const output_tokens = data.usage.output_tokens ?? 0
    result.costEstimate = {
      unit: "token",
      // Opus 4.8 list pricing: $5/M in + $25/M out (unchanged from 4.7).
      amount: (input_tokens * 5) / 1_000_000 + (output_tokens * 25) / 1_000_000,
      currency: "USD",
    }
  }
  return result
}

export const anthropicVisionProvider = buildAnthropicVisionProvider()
