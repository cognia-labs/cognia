/**
 * The host seam for a direct AI SDK generation (ADR-0188 D27, WP-L1).
 *
 * Most renderer-side generations go through an `LlmClient`, so one decorator —
 * `ledgerUtilityCalls` in `lib/router-fusion/gate/utility-ledger.ts` — puts
 * them all on the CallLedger at a single seam. A dozen call sites do not: they
 * hold an AI SDK `LanguageModel` and call `generateText` / `streamText` /
 * `generateObject` on it directly, because they need the full SDK result
 * (tool calls, a structured object, a live stream of parts), which an
 * `LlmClient` (text in, text out) cannot carry.
 *
 * This module is the ledger seam for those. It exposes the reservation itself
 * for streams (settled once the last part has been read), and wraps ordinary
 * results with `withLedgeredGeneration`:
 *
 * ```ts
 * const lease = await beginLedgeredGeneration({ binding, prompt, system })
 * try {
 *   const result = streamText({ ...args, ...lease?.options })
 *   for await (const part of result.textStream) consume(part)
 *   await lease?.succeeded(usageOfResult(await result.usage, await result.providerMetadata))
 * } catch (error) {
 *   await lease?.failed(error)
 *   throw error
 * }
 * ```
 *
 * The Agent completion rail (`runCompletionRail` in
 * `lib/ai/agent/agent-executor.ts`) is its caller: every routing attempt is its
 * own lease on `agentsWorkflows`.
 *
 * The contract, matching `ledgerUtilityCalls`:
 *
 *  - **Off, or a tripped surface** — `beginLedgeredGeneration` answers `null`
 *    after one property read, `lease?.options` spreads to nothing, and the call
 *    is byte-for-byte what it was (D37). No Router + Fusion module is loaded.
 *  - **On** — the call is reserved before it leaves (a session-less utility
 *    run), sent with the reservation's output bound and `maxRetries: 0` so the
 *    SDK cannot spend money the ledger never reserved, and settled from the
 *    usage the provider reported.
 *  - **An infrastructure fault** in the ledger answers `null` too: the call
 *    goes out on the original path, unledgered, with the "not ledgered" notice,
 *    and the breaker counts it (D38). That is `runOrdinaryWithFallback`.
 *  - **A refusal** (no budget, no route past the hard filters) is an answer,
 *    not a fault: it is raised as `RouterFusionRefusalError` and the call is
 *    not made.
 *
 * `lib/ai/ledgered-generation-seam.ts` is the sibling for the pure packages,
 * which cannot hold an AI SDK result at all and take a `send` seam instead.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { RawUsage, RoleCallErrorClass } from "@cognia/router-fusion"

import { RouterFusionRefusalError } from "@/lib/router-fusion/gate/faults"
import {
  breakerThresholdOf,
  routerFusionGate,
  type RouterFusionGateSettings,
} from "@/lib/router-fusion/gate/feature-gate"
import { reportLedgerBypass } from "@/lib/router-fusion/gate/bypass-diagnostic"
import { runOrdinaryWithFallback } from "@/lib/router-fusion/gate/guard"
import { loadRouterFusionHost, type RouterFusionHost } from "@/lib/router-fusion/gate/load-engine"
import {
  classifyUtilityFailure,
  rawUsageOf,
  type LedgeredUtilityBinding,
  type UtilityCallHandleLike,
  type UtilityGrant,
} from "@/lib/router-fusion/gate/utility-ledger"
import { readUsageDelta } from "@/lib/twin/distill/llm"

export type { LedgeredUtilityBinding } from "@/lib/router-fusion/gate/utility-ledger"

/**
 * The options fragment a ledgered call must carry, spreadable into
 * `generateText` / `streamText` / `generateObject` arguments.
 *
 * `maxRetries: 0` is not a tuning choice: an SDK retry is a second paid request
 * the ledger never reserved and never sees, so a ledgered call turns them off
 * and lets the ledger's own attempts be the retries.
 */
export interface LedgeredGenerationOptions {
  readonly maxRetries: 0
  /** The output bound the reservation was priced for (or the caller's own, when tighter). */
  readonly maxOutputTokens: number
}

/** A granted reservation, held until the call is settled. */
export interface LedgeredGenerationLease {
  readonly runId: string
  readonly options: LedgeredGenerationOptions
  /** The whole submission was cancelled while reserving its individual calls. */
  notSent(): Promise<void>
  /** The provider answered. `null` usage means it reported none; the estimate stands. */
  succeeded(usage: RawUsage | null): Promise<void>
  /** The call failed. An abort is booked as `unknown`: it had already left. */
  failed(error: unknown, usage?: RawUsage | null): Promise<void>
  /** Sent, no readable answer (a broken stream, a timeout): the money stays held. */
  unknown(reason: string): Promise<void>
}

export interface BeginLedgeredGenerationInput {
  binding: LedgeredUtilityBinding
  signal?: AbortSignal | undefined
  /** Everything the reservation is estimated from. */
  prompt: string
  system?: string | undefined
  /** The caller's own output cap, when it has one. */
  maxOutputTokens?: number | undefined
  /**
   * The settings the gate reads. Omit to read the current host's — the
   * hydrated settings store when there is one, else the account's Dexie row.
   */
  settings?: RouterFusionGateSettings | null | undefined
  /** Test seams. */
  loadHost?: () => Promise<RouterFusionHost>
  readSettings?: () => Promise<RouterFusionGateSettings | null>
}

/**
 * The settings a gate check reads on this host. An unreadable switch is read as
 * off — it must never be the thing that turns Router + Fusion on.
 */
async function gateSettings(input: BeginLedgeredGenerationInput) {
  if (input.settings !== undefined) return input.settings
  try {
    if (input.readSettings) return await input.readSettings()
    const { currentRouterFusionGateSettings } =
      await import("@/lib/router-fusion/gate/current-settings")
    return await currentRouterFusionGateSettings()
  } catch (error) {
    console.warn("[router-fusion] settings unreadable; treating the surface as off", error)
    return null
  }
}

/** A settle that failed has already lost the race with the provider's bill: never throw it at the caller. */
async function bookOutcome(book: () => Promise<void>): Promise<void> {
  try {
    await book()
  } catch (error) {
    console.error("[router-fusion] a ledgered generation could not be booked", error)
  }
}

function leaseOf(
  handle: UtilityCallHandleLike,
  callerCap: number | undefined
): LedgeredGenerationLease {
  return {
    runId: handle.runId,
    options: {
      maxRetries: 0,
      maxOutputTokens: Math.min(callerCap ?? Infinity, handle.maxOutputTokens),
    },
    notSent: () => bookOutcome(() => handle.failed("not_sent", null)),
    succeeded: (usage) => bookOutcome(() => handle.succeeded(usage)),
    failed: (error, usage) => {
      const errorClass: RoleCallErrorClass = classifyUtilityFailure(error)
      return bookOutcome(() =>
        // An aborted call had already left, so its bill is unknowable.
        errorClass === "cancelled"
          ? handle.unknown("aborted_before_answer")
          : handle.failed(errorClass, usage ?? null)
      )
    },
    unknown: (reason) => bookOutcome(() => handle.unknown(reason)),
  }
}

/**
 * Reserve one direct AI SDK generation, or answer `null` when it is not
 * ledgered — the surface is off, its breaker is open, or the ledger itself
 * faulted and the call falls back to the original path (D38).
 *
 * @throws RouterFusionRefusalError when the ledger refuses the call. A refusal
 * is an answer: the call must not be made.
 */
export async function beginLedgeredGeneration(
  input: BeginLedgeredGenerationInput
): Promise<LedgeredGenerationLease | null> {
  input.signal?.throwIfAborted()
  const settings = await gateSettings(input)
  input.signal?.throwIfAborted()
  if (routerFusionGate(settings, input.binding.surface) !== "on") return null
  const load = input.loadHost ?? loadRouterFusionHost

  const grant = await runOrdinaryWithFallback<UtilityGrant | null>({
    surface: input.binding.surface,
    threshold: breakerThresholdOf(settings),
    fusion: async () =>
      (await load()).beginLedgeredUtilityCall({
        ...input.binding,
        prompt: input.prompt,
        system: input.system,
        maxOutputTokens: input.maxOutputTokens,
        // The settings the gate just read, so the host does not re-read them
        // from a store a headless brain never loads.
        ...(settings ? { appSettings: settings as AppSettings } : {}),
      }),
    // No message to badge: the bypass is a diagnostic, deduplicated per surface.
    onBypass: (notice) =>
      reportLedgerBypass({
        surface: notice.surface,
        featureId: input.binding.featureId,
        fault: notice.fault,
      }),
    // Bypassed: the call still happens, it is simply not booked.
    original: async () => null,
  })

  if (input.signal?.aborted) {
    if (grant?.kind === "granted") await bookOutcome(() => grant.handle.failed("not_sent"))
    input.signal.throwIfAborted()
  }
  if (!grant) return null
  if (grant.kind === "refused") {
    throw new RouterFusionRefusalError(
      grant.code,
      `Router + Fusion refused a ${input.binding.featureId} call: ${grant.code}`,
      {
        featureId: input.binding.featureId,
        ...(grant.reasons ? { reasons: grant.reasons } : {}),
      }
    )
  }
  return leaseOf(grant.handle, input.maxOutputTokens)
}

/**
 * One AI SDK result's usage in the ledger's shape, or `null` when the provider
 * reported nothing — which is "unknown", not "free": the reservation stands as
 * the estimate.
 *
 * `readUsageDelta` is the repo's one normalizer for an AI SDK usage object, so
 * a ledgered direct call and a ledgered `LlmClient` call bill one provider bill
 * the same way.
 */
export function usageOfResult(usage: unknown, providerMetadata?: unknown): RawUsage | null {
  return rawUsageOf(
    readUsageDelta(
      usage as Record<string, unknown> | undefined,
      providerMetadata as Record<string, unknown> | undefined
    )
  )
}

/** Reserve one non-streaming generation and preserve the SDK result or error unchanged. */
export async function withLedgeredGeneration<
  T extends { usage?: unknown; providerMetadata?: unknown; finishReason?: string },
>(
  input: BeginLedgeredGenerationInput,
  send: (options: LedgeredGenerationOptions | undefined) => Promise<T>
): Promise<T> {
  const lease = await beginLedgeredGeneration(input)
  if (!lease) return send(undefined)
  try {
    const result = await send(lease.options)
    const usage = usageOfResult(result.usage, result.providerMetadata)
    if (result.finishReason === "error" || result.finishReason === "content-filter") {
      await lease.failed(new Error(result.finishReason), usage)
    } else {
      await lease.succeeded(usage)
    }
    return result
  } catch (error) {
    // A schema failure can still carry provider usage for the completed request.
    const usage =
      error && typeof error === "object" && "usage" in error ? usageOfResult(error.usage) : null
    await lease.failed(error, usage)
    throw error
  }
}

/** Normalize the JSON response bodies shared by probes and batch result files. */
export function usageOfWire(usage: Record<string, unknown> | undefined): RawUsage | null {
  if (!usage) return null
  const input = usage.prompt_tokens ?? usage.promptTokenCount ?? usage.input_tokens
  const output = usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount
  if (![input, output].every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0))
    return null
  const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0)
  const details = (usage.prompt_tokens_details ?? usage.input_tokens_details) as
    { cached_tokens?: unknown } | undefined
  // Anthropic counts uncached input separately, OpenAI includes the cache in its total.
  return usageOfResult({
    inputTokens:
      usage.prompt_tokens ??
      usage.promptTokenCount ??
      count(usage.input_tokens) +
        count(usage.cache_read_input_tokens) +
        count(usage.cache_creation_input_tokens),
    outputTokens:
      usage.completion_tokens ??
      usage.output_tokens ??
      count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount),
    cachedInputTokens:
      details?.cached_tokens ?? usage.cache_read_input_tokens ?? usage.cachedContentTokenCount,
    cacheCreationInputTokens: usage.cache_creation_input_tokens,
  })
}
