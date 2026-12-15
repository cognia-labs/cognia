/** Shared contract for local, paired and distillation utility model calls. */
export interface LlmClientCallOptions {
  /** System / role-priming prompt. Defaults to a generic distiller voice. */
  system?: string
  /** Maximum tokens in the response. */
  maxTokens?: number
  /** Sampling temperature. Defaults to 0 for distill calls. */
  temperature?: number
  /** Stop sequences passed verbatim to the provider. */
  stopSequences?: string[]
  /** Abort the in-flight call (forwarded to the AI SDK). */
  abortSignal?: AbortSignal
  /**
   * Transport retries the AI SDK may make on its own. Left unset, the SDK's
   * own default (2) applies exactly as before — a ledgered call sets 0, so its
   * retries become attempts the ledger reserves and books instead of hidden
   * ones (ADR-0188 D27).
   */
  maxRetries?: number
  /**
   * Called once with THIS call's own tokens when the provider answered. A
   * client that honours it says so with `reportsCallUsage`. The cumulative
   * snapshot cannot attribute tokens to one call when several run on the same
   * client at once; this can, which is what a per-call ledger settlement needs
   * (ADR-0188 D27).
   */
  onUsage?: (usage: UsageDelta) => void
}

/**
 * Cumulative token-usage snapshot maintained by `createLlmClient`.
 *
 * The orchestrator reads this after the run via `getUsageSnapshot()` so
 * we can persist a single `llmTokensUsed` figure on the parent
 * `twinJobs` row. Mocks may omit `getUsageSnapshot` — callers must guard.
 */
export interface LlmUsageSnapshot {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /**
   * Prompt-cache READ tokens (billed at a discount). Optional so existing
   * `{ inputTokens, outputTokens, totalTokens }` literals stay valid; absent
   * means "provider reported none". Additive to `inputTokens`, matching the
   * sidecar convention in `sidecar/dispatch/event-adapter.mjs`.
   */
  cacheReadTokens?: number
  /** Prompt-cache WRITE/creation tokens (billed at a premium). */
  cacheCreationTokens?: number
}

/** Normalized token delta pulled from one AI SDK result. */
export interface UsageDelta {
  /** SDK v7 reports inputTokens as a total including cache reads and writes. */
  noCacheTokens?: number
  /** Missing token counts are zero-filled for counters only, never billing. */
  incomplete?: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

/**
 * Normalize one AI SDK `result.usage` (+ `result.providerMetadata`) into our
 * additive token convention — the same one `sidecar/dispatch/event-adapter.mjs`
 * uses so workflow/distill costs reconcile with the chat path:
 *   • input/output taken as reported (no subtraction),
 *   • cache-read from AI SDK v6 `cachedInputTokens` (+ openai/deepseek aliases),
 *     else `ai@7`'s nested `usage.inputTokenDetails.cacheReadTokens`,
 *   • cache-write from Anthropic `providerMetadata.anthropic.cacheCreationInputTokens`,
 *     else the flat v6 field, else `ai@7`'s `inputTokenDetails.cacheWriteTokens`.
 * Every field coalesces to 0; never throws.
 *
 * The nested branch is not cosmetic. `ai@7` moved the cache counts off
 * `LanguageModelUsage` and into `inputTokenDetails`, so a reader that knows
 * only the v6 flat names books every cached token as 0 — which silently
 * under-reports the cost of every ledgered call that hits a prompt cache, the
 * calls where the discount is the whole point. The v6 names keep precedence so
 * a provider that still reports both (or a recorded v6 fixture) is unchanged.
 */
export function readUsageDelta(
  usage: Record<string, unknown> | undefined,
  providerMetadata?: Record<string, unknown>
): UsageDelta {
  const validCount = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0
  const n = (v: unknown) => (validCount(v) ? v : 0)
  const anthropic = providerMetadata?.anthropic as Record<string, unknown> | undefined
  const inputDetails = usage?.inputTokenDetails as Record<string, unknown> | undefined
  const input = usage?.inputTokens ?? usage?.promptTokens
  const output = usage?.outputTokens ?? usage?.completionTokens
  return {
    inputTokens: n(input),
    outputTokens: n(output),
    ...(!validCount(input) || !validCount(output) ? { incomplete: true } : {}),
    ...(validCount(inputDetails?.noCacheTokens)
      ? { noCacheTokens: inputDetails.noCacheTokens }
      : {}),
    cacheReadTokens: n(
      usage?.cachedInputTokens ??
        usage?.cacheReadInputTokens ??
        usage?.promptCacheHitTokens ??
        inputDetails?.cacheReadTokens
    ),
    cacheCreationTokens: n(
      anthropic?.cacheCreationInputTokens ??
        usage?.cacheCreationInputTokens ??
        inputDetails?.cacheWriteTokens
    ),
  }
}

export interface LlmClient {
  /**
   * Ask the LLM with a free-form prompt; return the raw text response.
   * The agent layer is responsible for parsing JSON out of the response —
   * doing the parse here would force the same JSON-extract logic on every
   * caller.
   */
  complete(prompt: string, options?: LlmClientCallOptions): Promise<string>
  /**
   * Streaming variant — yields text deltas as the provider produces them.
   * Usage accumulates into the same snapshot once the stream settles.
   * Optional so existing mocks stay valid; production clients implement it.
   */
  stream?(prompt: string, options?: LlmClientCallOptions): AsyncIterable<string>
  /**
   * Cumulative tokens consumed by this client since construction. Optional
   * so test mocks can ignore it; production clients (`createLlmClient`)
   * always implement it.
   */
  getUsageSnapshot?(): LlmUsageSnapshot
  /**
   * The part of {@link getUsageSnapshot} a ledger booked as its own usage rows
   * (Router + Fusion's ledgered utility calls). A caller that writes its own
   * row from the snapshot books only the rest, or the same tokens are counted
   * twice. Absent means nothing was booked elsewhere.
   */
  getLedgerBookedUsage?(): LlmUsageSnapshot
  /**
   * True when `complete()` and `stream()` call `options.onUsage` with each
   * call's own usage once the provider answered. Absent means the client only
   * keeps the cumulative snapshot, and a caller that needs one call's tokens
   * must not run another call on the client until it has read the snapshot.
   */
  readonly reportsCallUsage?: boolean
  /**
   * Which provider/model this client actually resolved to.
   *
   * Optional so mocks stay valid. Present on production clients so a caller that
   * persists model-derived output (memory's `Memory.extractor`) can record what
   * produced it — without that, output from a prompt or model later found to be
   * bad is indistinguishable from good rows and cannot be re-derived in bulk.
   */
  readonly provider?: string
  readonly model?: string
}
