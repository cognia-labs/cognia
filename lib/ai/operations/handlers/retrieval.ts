/**
 * `embeddings.create` and `rerank.create`, in the contract shapes. Embeddings
 * always go through the vendor's AI SDK embedding model. Rerank uses the SDK
 * reranking model when the vendor client has one and otherwise the
 * `POST /rerank` wire shared by the OpenAI-compatible rerank vendors
 * (`{model, query, documents, top_n}` in, `{results: [{index,
 * relevance_score}]}` out). AI SDK 7 forwards top-level `dimensions`.
 */

import type { z } from "zod"
import type {
  embeddingsCreateInput,
  embeddingsCreateOutput,
  rerankCreateInput,
  rerankCreateOutput,
} from "@cognia/provider-types"

import { ProviderOperationFailureError } from "../failure"
import type { ProviderOperationHandlerRegistration } from "../registry"
import { embedManyGated, rerankGated, type EmbedManyArgs, type RerankArgs } from "./ai-sdk-surface"
import { providerRequest } from "./http"
import { providerSdkClient, requireModelFactory, requireModelId } from "./sdk-client"

export type EmbeddingsCreateInput = z.infer<typeof embeddingsCreateInput>
export type EmbeddingsCreateOutput = z.infer<typeof embeddingsCreateOutput>
export type RerankCreateInput = z.infer<typeof rerankCreateInput>
export type RerankCreateOutput = z.infer<typeof rerankCreateOutput>

function providerOptionsOf(extra: Record<string, unknown> | undefined) {
  const options = extra?.providerOptions
  return options && typeof options === "object"
    ? (options as NonNullable<EmbedManyArgs["providerOptions"]>)
    : undefined
}

export const embeddingsCreateHandler: ProviderOperationHandlerRegistration<
  EmbeddingsCreateInput,
  EmbeddingsCreateOutput
> = {
  operationId: "embeddings.create",
  providerMatch: { kind: "any" },
  support: "native",
  async handler({ provider, request, signal }) {
    const client = providerSdkClient(provider)
    const make = requireModelFactory<EmbedManyArgs["model"]>(
      client,
      provider,
      ["embeddingModel", "textEmbeddingModel"],
      "embedding"
    )
    const providerOptions = providerOptionsOf(request.input.extra)
    const { dimensions } = request.input
    const result = await embedManyGated({
      model: make(requireModelId(provider, request.input.model)),
      values: request.input.input,
      ...(dimensions !== undefined ? { dimensions } : {}),
      ...(providerOptions ? { providerOptions } : {}),
      ...(signal ? { abortSignal: signal } : {}),
    })
    if (
      result.embeddings.length !== request.input.input.length ||
      (dimensions !== undefined && result.embeddings.some((row) => row.length !== dimensions))
    ) {
      throw new ProviderOperationFailureError({
        code: "schema",
        retryable: false,
        message: "Embedding count or dimensions do not match the request",
      })
    }
    return {
      embeddings: result.embeddings.map((embedding) => [...embedding]),
      usage: { totalTokens: result.usage?.tokens ?? 0 },
    }
  },
}

interface RerankWire {
  results?: Array<{ index: number; relevance_score?: number; score?: number }>
  usage?: { total_tokens?: number }
}

function rankingRow(index: number, score: number | undefined, size: number) {
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= size ||
    typeof score !== "number" ||
    !Number.isFinite(score)
  ) {
    throw new ProviderOperationFailureError({
      code: "schema",
      retryable: false,
      message: "Rerank returned an invalid document index or score",
    })
  }
  return { index, score }
}

export const rerankCreateHandler: ProviderOperationHandlerRegistration<
  RerankCreateInput,
  RerankCreateOutput
> = {
  operationId: "rerank.create",
  providerMatch: { kind: "any" },
  support: "native",
  async handler({ provider, request, signal }) {
    const model = requireModelId(provider, request.input.model)
    const client = providerSdkClient(provider)
    if (typeof client.rerankingModel === "function") {
      const result = await rerankGated({
        model: client.rerankingModel(model) as RerankArgs["model"],
        query: request.input.query,
        documents: request.input.documents,
        ...(request.input.topN !== undefined ? { topN: request.input.topN } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      })
      return {
        ranking: result.ranking.map((row) =>
          rankingRow(row.originalIndex, row.score, request.input.documents.length)
        ),
      }
    }
    const { json } = await providerRequest<RerankWire>(provider, {
      path: "rerank",
      body: {
        model,
        query: request.input.query,
        documents: request.input.documents,
        ...(request.input.topN !== undefined ? { top_n: request.input.topN } : {}),
      },
      signal,
    })
    if (!Array.isArray(json.results)) {
      throw new ProviderOperationFailureError({
        code: "schema",
        retryable: false,
        message: "Rerank response has no results array",
      })
    }
    return {
      ranking: json.results.map((row) =>
        rankingRow(row?.index, row?.relevance_score ?? row?.score, request.input.documents.length)
      ),
      ...(json.usage?.total_tokens !== undefined
        ? { usage: { totalTokens: json.usage.total_tokens } }
        : {}),
    }
  },
}

export const RETRIEVAL_HANDLERS = [embeddingsCreateHandler, rerankCreateHandler]
