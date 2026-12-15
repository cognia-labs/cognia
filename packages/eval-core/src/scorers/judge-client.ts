import type { EvalUsage, Score } from "../domain/eval"

/**
 * The minimum an LLM has to do for a judge or RAG scorer: answer a prompt with
 * text.
 *
 * Declared here rather than imported so the scorers compile inside this
 * zero-`@/` package. The app's `LlmClient` (`lib/twin/distill/llm.ts`) satisfies
 * this structurally, so callers pass exactly what they passed before — the
 * narrower type just records that scoring never needed streaming, usage
 * accounting, or any of the rest of that interface.
 */
export interface EvalJudgeClientCallOptions {
  system?: string
  maxTokens?: number
  temperature?: number
  stopSequences?: string[]
  abortSignal?: AbortSignal
  onUsage?: (usage: EvalUsage) => void
  maxRetries?: number
}

export interface EvalJudgeClient {
  priceUsage?(usage: EvalUsage): number | undefined
  complete(prompt: string, options?: EvalJudgeClientCallOptions): Promise<string>
}

/** One scorer invocation owns its own usage, even when several share a client. */
export async function runJudgedScore(
  client: EvalJudgeClient,
  signal: AbortSignal | undefined,
  evaluate: (client: EvalJudgeClient) => Promise<Score>
): Promise<Score> {
  let called = false
  let tokens: EvalUsage | undefined
  const score = await evaluate({
    complete(prompt, options) {
      signal?.throwIfAborted()
      called = true
      return client.complete(prompt, {
        ...options,
        ...(signal ? { abortSignal: signal } : {}),
        maxRetries: 0,
        onUsage: (usage) => {
          tokens = usage
        },
      })
    },
  })
  if (!called) return score
  const cost =
    tokens && tokens.inputTokens + tokens.outputTokens > 0 ? client.priceUsage?.(tokens) : undefined
  return {
    ...score,
    judgeUsage: {
      ...(tokens ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      }),
      calls: 1,
      costUsd: cost ?? 0,
      costStatus: cost === undefined ? "unavailable" : "estimated",
    },
  }
}
