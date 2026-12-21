/**
 * AI SDK translation behind DecisionProvider. Only the host's redacted request
 * reaches this module; credentials and the platform transport are injected by
 * decisions-http. Consumers and plugin/local providers retain the NOUL contract.
 */
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import type {
  Experimental_DecisionModelV4 as DecisionModel,
  Experimental_DecisionModelV4CallOptions as DecisionCallOptions,
} from "@ai-sdk/provider"
import {
  DECISION_HTTP_PRESETS,
  attributionHeaders,
  getDecisionProbabilityKind,
} from "@/lib/decisions/presets"
import type { ResolvedDecisionEndpoint } from "@/lib/decisions/presets"
import type { PlatformFetch } from "@/lib/network/platform-fetch"
import type {
  DecisionProviderResponse,
  DecisionRequest,
} from "@cognia/plugin-contract/types/decisions/index"

type Endpoint = Extract<ResolvedDecisionEndpoint, { ok: true }>

let fallbackSystemOneSessionId: string | undefined

function resolveSystemOneSessionId(explicit?: string): string {
  if (explicit) return explicit
  if (!fallbackSystemOneSessionId) {
    const id =
      typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    fallbackSystemOneSessionId = `cognia-decisions-${id}`
  }
  return fallbackSystemOneSessionId
}

async function createModel(
  endpoint: Endpoint,
  apiKey: string,
  fetch: PlatformFetch
): Promise<DecisionModel> {
  const adapter = DECISION_HTTP_PRESETS[endpoint.preset].adapter
  const options = { apiKey, baseURL: endpoint.url, fetch }
  // Settings store the full POST URL for native TypeSafe and SystemOne gateways
  // (including OpenRouter's alpha path and `/v1/systemone`). The SDKs append
  // `/systemone` or `/decisions`; keep the user's exact endpoint and, for
  // SystemOne gateways, translate Google's `x-goog-api-key` to Bearer + session.
  const exactEndpoint: { fetch: PlatformFetch } = {
    fetch: (_url, init) => {
      let nextInit = init
      if (adapter === "systemone") {
        const headers = new Headers(init?.headers)
        headers.delete("x-goog-api-key")
        headers.set("authorization", `Bearer ${apiKey}`)
        headers.set("x-aiden-session-id", resolveSystemOneSessionId(endpoint.sessionId))
        nextInit = { ...init, headers }
      }
      return fetch(endpoint.url, nextInit)
    },
  }
  switch (adapter) {
    case "typesafe": {
      const { createTypeSafeAi } = await import("@ai-sdk/typesafe-ai")
      return createTypeSafeAi({
        ...options,
        headers: attributionHeaders(endpoint.url),
        fetch: exactEndpoint.fetch,
      }).decisionModel(endpoint.model)
    }
    case "systemone": {
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google")
      return createGoogleGenerativeAI({
        ...options,
        fetch: exactEndpoint.fetch,
      }).decisionModel(endpoint.model)
    }
    case "openai": {
      const { createOpenAI } = await import("@ai-sdk/openai")
      return createOpenAI(options).decisionModel(endpoint.model)
    }
    case "anthropic": {
      const { createAnthropic } = await import("@ai-sdk/anthropic")
      return createAnthropic(options).decisionModel(endpoint.model)
    }
    case "google": {
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google")
      return createGoogleGenerativeAI(options).decisionModel(endpoint.model)
    }
    case "gateway": {
      const { createGateway } = await import("ai")
      return createGateway(options).decisionModel(endpoint.model)
    }
    case "legacy":
      throw new Error("Custom legacy endpoints do not use the AI SDK adapter")
  }
}

export async function decideWithSdk(
  request: DecisionRequest,
  endpoint: Endpoint,
  apiKey: string,
  fetch: PlatformFetch,
  signal: AbortSignal
): Promise<DecisionProviderResponse> {
  // runDecision performs redaction; fail closed if an internal direct caller
  // ever attempts to bypass that host boundary.
  if (!hasNoLeakingPiiDeep({ state: request.state, questions: request.questions })) {
    return {
      ok: false,
      error: { kind: "pii", message: "the decision request contains personal data" },
    }
  }
  const [{ experimental_decide }, model] = await Promise.all([
    import("ai"),
    createModel(endpoint, apiKey, fetch),
  ])
  const questions: DecisionCallOptions["questions"] = Object.fromEntries(
    Object.entries(request.questions).map(([id, question]) => [
      id,
      question.type === "noul" ? { ...question, type: "boolean" } : question,
    ])
  )
  const result = await experimental_decide({
    model,
    // Host validation/redaction precedes this call; SDK checks JSON recursively.
    state: request.state as DecisionCallOptions["state"],
    questions,
    abortSignal: signal,
    // Preserve the existing one-attempt policy; the host owns the time budget.
    maxRetries: 0,
  })
  const confidence =
    result.providerMetadata?.typesafe?.confidence ?? result.providerMetadata?.google?.confidence
  return {
    ok: true,
    answers: Object.fromEntries(
      Object.entries(result.answers).map(([id, answer]) => {
        const value =
          confidence && typeof confidence === "object" && !Array.isArray(confidence)
            ? (confidence as Record<string, unknown>)[id]
            : undefined
        const confidenceField = typeof value === "number" ? { confidence: value } : {}
        return [
          id,
          answer.type === "boolean"
            ? { type: "noul", noul: answer.probability, ...confidenceField }
            : { ...answer, ...confidenceField },
        ]
      })
    ),
    routing: { model: result.response.modelId },
    usage: result.usage,
    rounding: result.rounding,
    probabilityKind: getDecisionProbabilityKind({ preset: endpoint.preset }),
  }
}
