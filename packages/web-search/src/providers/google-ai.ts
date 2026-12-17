/**
 * Google AI Search Provider (Gemini Grounding with Google Search)
 * Uses Google's Gemini API with grounding capability for real-time web search
 * https://ai.google.dev/gemini-api/docs/google-search
 */

import {
  GOOGLE_AI_DEFAULT_MODEL,
  GOOGLE_AI_GROUNDING_MODELS,
  normalizeGoogleAIModelId,
  supportsGoogleSearchGrounding,
  type SearchOptions,
  type SearchResponse,
  type SearchResult,
} from "../types"
import { generateThroughSeam, type GenerationOverrides } from "../generation-seam"
import { googleAIFetch, ProviderHttpError } from "../proxy-search-fetch"
import { assertProviderOk, clampMaxResults } from "./_shared"

export {
  GOOGLE_AI_DEFAULT_MODEL,
  GOOGLE_AI_GROUNDING_MODELS,
  normalizeGoogleAIModelId,
  supportsGoogleSearchGrounding,
}

const GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta/models"

export interface GoogleAISearchOptions extends SearchOptions {
  /** Model to use for search (default: {@link GOOGLE_AI_DEFAULT_MODEL}) */
  model?: string
}

interface GroundingMetadata {
  webSearchQueries?: string[]
  searchEntryPoint?: { renderedContent: string }
  groundingChunks?: Array<{ web?: { uri: string; title: string } }>
  groundingSupports?: Array<{
    segment: { startIndex: number; endIndex: number; text: string }
    groundingChunkIndices: number[]
  }>
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }>; role?: string }
    finishReason?: string
    groundingMetadata?: GroundingMetadata
  }>
  usageMetadata?: {
    promptTokenCount: number
    candidatesTokenCount: number
    totalTokenCount: number
    /** Prompt tokens served from a context cache (part of `promptTokenCount`). */
    cachedContentTokenCount?: number
    /** Thinking tokens, billed as output but not part of `candidatesTokenCount`. */
    thoughtsTokenCount?: number
  }
  error?: { code: number; message: string; status: string }
}

function buildRequestBody(query: string): Record<string, unknown> {
  return { contents: [{ parts: [{ text: query }] }], tools: [{ google_search: {} }] }
}

function parseGroundingMetadata(metadata: GroundingMetadata | undefined): {
  results: SearchResult[]
  queries: string[]
} {
  if (!metadata) {
    return { results: [], queries: [] }
  }

  const queries = metadata.webSearchQueries || []
  const chunks = metadata.groundingChunks || []
  const supports = metadata.groundingSupports || []

  const chunkScores = new Map<number, number>()
  for (const support of supports) {
    for (const idx of support.groundingChunkIndices) {
      chunkScores.set(idx, (chunkScores.get(idx) || 0) + 1)
    }
  }

  const results: SearchResult[] = []

  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]
    if (!chunk.web) continue

    const supportCount = chunkScores.get(index) || 0
    const maxSupports = Math.max(...Array.from(chunkScores.values()), 1)
    const score = supportCount > 0 ? 0.5 + (supportCount / maxSupports) * 0.5 : 0.3

    const relevantSegments = supports
      .filter((s) => s.groundingChunkIndices.includes(index))
      .map((s) => s.segment.text)
      .join(" ")

    let source: string | undefined
    try {
      source = new URL(chunk.web.uri).hostname
    } catch {
      source = undefined
    }

    results.push({
      title: chunk.web.title || "Web Result",
      url: chunk.web.uri,
      content: relevantSegments || `Source: ${chunk.web.title}`,
      score,
      source,
    })
  }

  return { results, queries }
}

/**
 * Resolve and sanitize the model id before interpolating into the Gemini URL.
 * Rejects unsupported models and unsafe characters (no `models/models/...`
 * double prefix, no path traversal, no query/fragment injection).
 */
function getModelId(options: GoogleAISearchOptions): string {
  const raw = options.model?.trim() || GOOGLE_AI_DEFAULT_MODEL
  if (!supportsGoogleSearchGrounding(raw)) {
    throw new ProviderHttpError(
      "Google AI",
      400,
      `model "${raw}" is not a supported Search-grounding model`
    )
  }
  return normalizeGoogleAIModelId(raw)
}

function withOutputBound(
  body: Record<string, unknown>,
  overrides: GenerationOverrides
): Record<string, unknown> {
  return overrides.maxOutputTokens === undefined
    ? body
    : { ...body, generationConfig: { maxOutputTokens: overrides.maxOutputTokens } }
}

function usageOf(metadata: GeminiResponse["usageMetadata"]): Record<string, number> | undefined {
  if (!metadata) return undefined
  return {
    inputTokens: metadata.promptTokenCount ?? 0,
    outputTokens: (metadata.candidatesTokenCount ?? 0) + (metadata.thoughtsTokenCount ?? 0),
    ...(metadata.cachedContentTokenCount
      ? { cachedInputTokens: metadata.cachedContentTokenCount }
      : {}),
  }
}

/** Safely extract the first candidate's text (handles SAFETY/RECITATION empty parts). */
function answerOf(data: GeminiResponse): string {
  return (
    data.candidates?.[0]?.content?.parts
      ?.map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("") ?? ""
  )
}

async function runGroundedGeneration(
  query: string,
  modelId: string,
  options: GoogleAISearchOptions,
  request: (body: Record<string, unknown>) => Promise<GeminiResponse>
): Promise<GeminiResponse> {
  const body = buildRequestBody(query)
  let data = undefined as GeminiResponse | undefined
  await generateThroughSeam(
    options.generate,
    {
      stage: "web-search.google-ai",
      modelId,
      prompt: query,
      ...(options.signal ? { abortSignal: options.signal } : {}),
    },
    async (overrides) => {
      const answered = await request(withOutputBound(body, overrides))
      data = answered
      return { text: answerOf(answered), usage: usageOf(answered.usageMetadata) }
    }
  )
  if (!data) {
    throw new Error("Google AI generation seam resolved without sending the request")
  }
  return data
}

export async function searchWithGoogleAI(
  query: string,
  apiKey: string,
  options: GoogleAISearchOptions = {}
): Promise<SearchResponse> {
  if (!apiKey) {
    throw new Error("Google AI API key is required")
  }

  const startTime = Date.now()
  const modelId = getModelId(options)

  const data = await runGroundedGeneration(query, modelId, options, async (requestBody) => {
    const response = await googleAIFetch(
      `${GEMINI_API_URL}/${encodeURIComponent(modelId)}:generateContent`,
      {
        method: "POST",
        signal: options.signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(requestBody),
      }
    )
    await assertProviderOk("Google AI", response)

    const answered: GeminiResponse = await response.json()
    if (answered.error) {
      throw new ProviderHttpError(
        "Google AI",
        typeof answered.error.code === "number" && answered.error.code >= 400
          ? answered.error.code
          : 500,
        answered.error.message,
        answered.error.status
      )
    }
    return answered
  })

  const candidate = data.candidates?.[0]
  if (!candidate) {
    throw new Error("No response from Google AI")
  }

  const answer = answerOf(data)
  const { results } = parseGroundingMetadata(candidate.groundingMetadata)
  const maxResults = clampMaxResults(options.maxResults, 10, 100)
  const limitedResults = results.slice(0, maxResults)

  return {
    provider: "google-ai",
    query,
    answer,
    results: limitedResults,
    responseTime: Date.now() - startTime,
    totalResults: results.length,
  }
}

/**
 * A user-initiated key probe: it tests this one key on purpose, so it never
 * takes a generation seam (ADR-0188 D27 diagnostic exemption).
 */
export async function testGoogleAIConnection(apiKey: string, model?: string): Promise<boolean> {
  try {
    await searchWithGoogleAI("test connection", apiKey, {
      maxResults: 1,
      ...(model?.trim() ? { model: model.trim() } : {}),
    })
    return true
  } catch {
    return false
  }
}
