/**
 * Live-voice usage accumulation, quality metrics, and session-usage ledger bridge (PG4).
 *
 * Follows the AI SDK `RealtimeModelV4Usage` contract:
 * - Per-response / per-utterance completion events (`response-done`,
 *   `input-transcription-completed`) report **incremental** token or duration counts.
 * - `session-usage` / `session-closed` / `custom` snapshots report **cumulative**
 *   totals and must never be summed onto earlier snapshots.
 */

import type { Experimental_RealtimeModelV4Usage as RealtimeUsage } from "@ai-sdk/provider"
import type { LiveVoiceCapabilities, LiveVoiceProviderId, LiveVoiceRegion } from "./types"

export interface LiveVoiceUsageSummary {
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  inputAudioTokens: number
  outputAudioTokens: number
  inputTextTokens: number
  outputTextTokens: number
  seconds: number
  hasData: boolean
}

export interface LiveVoiceMetrics {
  connectDurationMs?: number
  /** End-of-utterance to first received audio delta (network + model). */
  lastFirstAudioMs?: number
  /** End-of-utterance to first audible playback frame (includes AudioContext resume). */
  lastAudibleFirstAudioMs?: number
  interruptionCount: number
  falseInterruptionCount: number
  reconnectCount: number
}

export interface LiveVoiceFallbackNotice {
  fromProviders: LiveVoiceProviderId[]
  reasons: string[]
}

export interface LiveVoiceTransparencyInfo {
  provider: LiveVoiceProviderId
  modelOrResource: string
  region: LiveVoiceRegion
  transport: "browser" | "native"
  supportsTools: boolean
  /** It takes no tools: another model works out what it hands over. */
  handsOver?: boolean
  /** It hears and speaks at once, so how to interrupt it is no choice of the app. */
  continuous?: boolean
  supportsContextSeed: boolean
  supportsTextInput: boolean
  supportsPushToTalk?: boolean
  supportsNonInterruptingVad?: boolean
  /** True before the active session has finished connecting (pre-call disclosure, PG4). */
  preCall?: boolean
  toolCount: number
  fallback?: LiveVoiceFallbackNotice
}

/** What a deployment is and can do, as it is shown to the person. */
export function describeLiveVoice({
  capabilities,
  ...where
}: Pick<LiveVoiceTransparencyInfo, "provider" | "modelOrResource" | "region"> & {
  capabilities: LiveVoiceCapabilities
}): Omit<LiveVoiceTransparencyInfo, "preCall" | "toolCount" | "fallback"> {
  return {
    ...where,
    transport: capabilities.transport,
    supportsTools: capabilities.supportsTools,
    handsOver: capabilities.handsOver === true,
    continuous: capabilities.continuous === true,
    supportsContextSeed: capabilities.supportsContextSeed !== false,
    supportsTextInput: capabilities.supportsTextInput !== false,
    supportsPushToTalk: capabilities.supportsPushToTalk !== false,
    supportsNonInterruptingVad: capabilities.supportsNonInterruptingVad === true,
  }
}

export function createEmptyLiveVoiceUsage(): LiveVoiceUsageSummary {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    inputAudioTokens: 0,
    outputAudioTokens: 0,
    inputTextTokens: 0,
    outputTextTokens: 0,
    seconds: 0,
    hasData: false,
  }
}

export function createEmptyLiveVoiceMetrics(): LiveVoiceMetrics {
  return {
    interruptionCount: 0,
    falseInterruptionCount: 0,
    reconnectCount: 0,
  }
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Fold a provider usage payload into the running call summary.
 *
 * Returns the same reference when `incoming` carries no observable numeric fields
 * so `useSyncExternalStore` subscribers do not re-render needlessly.
 */
export function applyLiveVoiceUsage(
  current: LiveVoiceUsageSummary | undefined,
  incoming: RealtimeUsage | { seconds?: number } | undefined,
  mode: "increment" | "snapshot"
): LiveVoiceUsageSummary | undefined {
  if (!incoming || typeof incoming !== "object") return current
  const usage = incoming as RealtimeUsage
  const inputTokens = nonNegative(usage.inputTokens)
  const outputTokens = nonNegative(usage.outputTokens)
  const cachedInputTokens = nonNegative(usage.cachedInputTokens)
  const inputAudioTokens = nonNegative(usage.inputAudioTokens)
  const outputAudioTokens = nonNegative(usage.outputAudioTokens)
  const inputTextTokens = nonNegative(usage.inputTextTokens)
  const outputTextTokens = nonNegative(usage.outputTextTokens)
  const seconds = nonNegative(usage.seconds)

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedInputTokens === undefined &&
    inputAudioTokens === undefined &&
    outputAudioTokens === undefined &&
    inputTextTokens === undefined &&
    outputTextTokens === undefined &&
    seconds === undefined
  ) {
    return current
  }

  const base = current ?? createEmptyLiveVoiceUsage()
  const combine = (prev: number, next: number | undefined): number => {
    if (next === undefined) return prev
    return mode === "snapshot" ? Math.max(prev, next) : prev + next
  }

  return {
    inputTokens: combine(base.inputTokens, inputTokens),
    outputTokens: combine(base.outputTokens, outputTokens),
    cachedInputTokens: combine(base.cachedInputTokens, cachedInputTokens),
    inputAudioTokens: combine(base.inputAudioTokens, inputAudioTokens),
    outputAudioTokens: combine(base.outputAudioTokens, outputAudioTokens),
    inputTextTokens: combine(base.inputTextTokens, inputTextTokens),
    outputTextTokens: combine(base.outputTextTokens, outputTextTokens),
    seconds: combine(base.seconds, seconds),
    hasData: true,
  }
}

export interface RecordLiveVoiceUsageInput {
  callId: string
  operationKey: string
  sessionId?: string
  provider: LiveVoiceProviderId
  model: string
  usage: RealtimeUsage | { seconds?: number }
  recordSurfaceUsage?: typeof import("@/lib/db/session-usage").recordSurfaceUsage
}

/**
 * Persist an idempotent usage row into Cognia's shared usage ledger (`session-usage.ts`).
 *
 * Uses `surface: "tts"` with deterministic `operationId` (`live-voice:${callId}:${operationKey}`)
 * so reconnects or repeated events overwrite cleanly without double-billing.
 * Audio-second-only billing is recorded with `allowEmpty: true` and `costKnown: false`
 * (same pattern as file transcription in `media-extraction.ts`).
 */
export async function recordLiveVoiceUsageLedger(input: RecordLiveVoiceUsageInput): Promise<void> {
  const usage = input.usage as RealtimeUsage
  const inputTokens = nonNegative(usage.inputTokens) ?? 0
  const outputTokens = nonNegative(usage.outputTokens) ?? 0
  const cacheReadTokens = nonNegative(usage.cachedInputTokens) ?? 0
  const seconds = nonNegative(usage.seconds) ?? 0
  const hasTokens = inputTokens + outputTokens + cacheReadTokens > 0
  if (!hasTokens && seconds <= 0) return

  const record =
    input.recordSurfaceUsage ?? (await import("@/lib/db/session-usage")).recordSurfaceUsage

  try {
    await record({
      surface: "tts",
      operationId: `live-voice:${input.callId}:${input.operationKey}`,
      ...(input.sessionId ? { sessionId: input.sessionId } : { scopeId: "live-voice" }),
      usage: {
        providerId: input.provider,
        model: input.model,
        ...(hasTokens
          ? {
              inputTokens,
              outputTokens,
              ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
            }
          : { costUsd: 0, costSource: "unknown" as const, costKnown: false }),
      },
      ...(hasTokens ? {} : { allowEmpty: true }),
    })
  } catch {
    // Usage ledger write failures must never disrupt an active voice conversation.
  }
}
