/**
 * What this install has measured of a model, for comparing models side by side.
 *
 * Each figure keeps its own source, because they are not the same quantity: a
 * chat reply includes the time its tools took and depends on what was asked, a
 * speed test sends every model one fixed prompt, and the request window is a
 * few minutes of live traffic. Nothing here estimates a figure that has no
 * record behind it.
 */

import { DEFAULT_HEALTH_METRICS_CONFIG } from "@cognia/provider-types/health-metrics"

import { isLocalSpend } from "@/lib/db/session-usage"
import { getDb } from "@/lib/db/schema"
import {
  comparableSampleKey,
  summarizeProviderDiagnosticSamples,
} from "@/lib/provider-diagnostics/statistics"
import { queryProviderDiagnosticHistory } from "@/lib/provider-diagnostics/store"
import { DAY_MS } from "@/lib/usage/session-analytics"
import { summarizeTurnDistribution } from "@/lib/usage/usage-insights"
import { deploymentKeyFor } from "@/stores/settings/circuit-breaker-store"
import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"

/** How far back a chat or a speed test still describes the model. */
export const MEASUREMENT_WINDOW_DAYS = 30

/** How far back live request results are kept. */
export const REQUEST_WINDOW_MINUTES =
  (DEFAULT_HEALTH_METRICS_CONFIG.bucketDurationMs * DEFAULT_HEALTH_METRICS_CONFIG.bucketCount) /
  60_000

export interface ModelRef {
  providerId: string
  modelId: string
}

/** A median and the number of records behind it. */
export interface Measured {
  value: number
  samples: number
}

export interface SuccessCount {
  succeeded: number
  total: number
}

export interface SpeedTestMeasurement {
  firstTokenMs?: number
  tokensPerSecond?: number
  /** The token count behind the speed was estimated, not reported. */
  tokensEstimated: boolean
  runs: SuccessCount
  /** Two results compare only when both sent the same prompt. */
  promptVersion: string
}

export interface ModelMeasurements {
  /** Whole chat replies, tool time included. */
  replyTimeMs?: Measured
  replyTokensPerSecond?: Measured
  speedTest?: SpeedTestMeasurement
  /** Requests of every kind in the last {@link REQUEST_WINDOW_MINUTES} minutes. */
  recentRequests?: SuccessCount
}

async function measureChats({ providerId, modelId }: ModelRef, since: number) {
  const rows = await getDb()
    .sessionUsage.where("model")
    .equals(modelId)
    .filter(
      (row) =>
        row.providerId === providerId &&
        row.at >= since &&
        (row.surface ?? "chat") === "chat" &&
        isLocalSpend(row)
    )
    .toArray()
  const { latencyMs, outputTokensPerSec } = summarizeTurnDistribution(rows)
  return {
    ...(latencyMs ? { replyTimeMs: { value: latencyMs.p50, samples: latencyMs.count } } : {}),
    ...(outputTokensPerSec
      ? {
          replyTokensPerSecond: {
            value: outputTokensPerSec.p50,
            samples: outputTokensPerSec.count,
          },
        }
      : {}),
  }
}

async function measureSpeedTests(
  { providerId, modelId }: ModelRef,
  since: number
): Promise<SpeedTestMeasurement | undefined> {
  const samples = (
    await queryProviderDiagnosticHistory({ providerId, modelId, from: since })
  ).filter(
    (sample) =>
      sample.capability === "text-generation" &&
      sample.sampleRole === "measured" &&
      (sample.status === "completed" || sample.status === "failed")
  )
  // Newest first. An earlier key or address is not what the model does now.
  const latest = samples[0]
  if (!latest) return undefined
  const key = comparableSampleKey(latest)
  const summary = summarizeProviderDiagnosticSamples(
    samples.filter((sample) => comparableSampleKey(sample) === key)
  )
  return {
    ...(summary.ttftMs ? { firstTokenMs: summary.ttftMs.median } : {}),
    ...(summary.outputTokensPerSecond
      ? { tokensPerSecond: summary.outputTokensPerSecond.median }
      : {}),
    tokensEstimated: summary.outputTokensEstimated === true,
    runs: { succeeded: summary.successfulSamples, total: summary.measuredSamples },
    promptVersion: latest.promptVersion,
  }
}

function countRecentRequests(
  { providerId, modelId }: ModelRef,
  now: number
): SuccessCount | undefined {
  // The store drops an old bucket only when the next request arrives.
  const since = now - REQUEST_WINDOW_MINUTES * 60_000
  const buckets =
    useHealthMetricsStore.getState().buckets[deploymentKeyFor(providerId, { modelId })]
  let succeeded = 0
  let total = 0
  for (const bucket of buckets ?? []) {
    if (bucket.timestamp < since) continue
    succeeded += bucket.successCount
    total += bucket.requestCount
  }
  return total > 0 ? { succeeded, total } : undefined
}

/** Measurements in the order of `models`. A figure without a record is absent. */
export async function measureModels(
  models: readonly ModelRef[],
  now: number = Date.now()
): Promise<ModelMeasurements[]> {
  const since = now - MEASUREMENT_WINDOW_DAYS * DAY_MS
  return Promise.all(
    models.map(async (model) => {
      const [chats, speedTest] = await Promise.all([
        measureChats(model, since),
        measureSpeedTests(model, since),
      ])
      const recentRequests = countRecentRequests(model, now)
      return {
        ...chats,
        ...(speedTest ? { speedTest } : {}),
        ...(recentRequests ? { recentRequests } : {}),
      }
    })
  )
}
