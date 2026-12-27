/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

import type { ProviderDiagnosticSample } from "@cognia/provider-types"

import { getDb } from "@/lib/db/schema"
import type { SessionUsageRow } from "@/lib/db/session-usage"
import { recordProviderDiagnosticSample } from "@/lib/provider-diagnostics/store"
import { DAY_MS } from "@/lib/usage/session-analytics"
import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"

import { MEASUREMENT_WINDOW_DAYS, measureModels } from "./model-measurements"

const NOW = Date.UTC(2026, 11, 24, 12)
const GPT = { providerId: "openai", modelId: "gpt-5" }

let sequence = 0
const usage = (patch: Partial<SessionUsageRow>) =>
  getDb().sessionUsage.put({
    messageId: `m${sequence++}`,
    sessionId: "s1",
    model: "gpt-5",
    providerId: "openai",
    surface: "chat",
    inputTokens: 100,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0.01,
    durationMs: 2_000,
    at: NOW - DAY_MS,
    ...patch,
  } as SessionUsageRow)

const speedTest = (patch: Partial<ProviderDiagnosticSample>) =>
  recordProviderDiagnosticSample({
    id: `d${sequence++}`,
    jobId: "job",
    targetId: "openai:gpt-5",
    providerId: "openai",
    modelId: "gpt-5",
    credentialFingerprint: "key-1",
    endpoint: "https://api.openai.com/v1",
    capability: "text-generation",
    promptVersion: "text-v1",
    sampleRole: "measured",
    status: "completed",
    startedAt: NOW - DAY_MS,
    metrics: { ttftMs: 300, totalDurationMs: 2_000, outputTokensPerSecond: 60 },
    ...patch,
  })

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  useHealthMetricsStore.getState().resetAll()
})

describe("measureModels", () => {
  it("reports nothing for a model without a record", async () => {
    expect(await measureModels([GPT], NOW)).toEqual([{}])
  })

  it("takes medians over this provider's own chat replies in the window", async () => {
    await usage({ durationMs: 1_000 })
    await usage({ durationMs: 2_000, surface: undefined })
    await usage({ durationMs: 10_000 })
    // None of these describes a chat reply of openai's gpt-5 on this install.
    await usage({ durationMs: 90_000, providerId: "relay" })
    await usage({ durationMs: 90_000, providerId: undefined })
    await usage({ durationMs: 90_000, surface: "workflow" })
    await usage({ durationMs: 90_000, imported: true })
    await usage({ durationMs: 90_000, at: NOW - (MEASUREMENT_WINDOW_DAYS + 1) * DAY_MS })

    expect(await measureModels([GPT], NOW)).toEqual([
      {
        replyTimeMs: { value: 2_000, samples: 3 },
        replyTokensPerSecond: { value: 50, samples: 3 },
      },
    ])
  })

  it("leaves the speed out when replies were not timed", async () => {
    await usage({ durationMs: 0 })
    expect(await measureModels([GPT], NOW)).toEqual([{}])
  })

  it("summarizes the newest speed test and counts its failed runs", async () => {
    await speedTest({})
    await speedTest({
      metrics: { ttftMs: 500, totalDurationMs: 2_000, outputTokensPerSecond: 80 },
    })
    await speedTest({ status: "failed", metrics: undefined })
    // Stopped by the user, warming up, checking the address: not a result.
    await speedTest({ status: "cancelled", metrics: undefined })
    await speedTest({ sampleRole: "warmup" })
    await speedTest({ capability: "probe" })
    // The address and key in use before the newest run.
    await speedTest({
      endpoint: "https://relay.example/v1",
      startedAt: NOW - 2 * DAY_MS,
      metrics: { ttftMs: 9_000, totalDurationMs: 9_000 },
    })

    expect(await measureModels([GPT], NOW)).toEqual([
      {
        speedTest: {
          firstTokenMs: 400,
          tokensPerSecond: 70,
          tokensEstimated: false,
          runs: { succeeded: 2, total: 3 },
          promptVersion: "text-v1",
        },
      },
    ])
  })

  it("counts only live requests that are still in the window", async () => {
    const { record } = useHealthMetricsStore.getState()
    record({ ...GPT, success: true, timestamp: NOW - 60_000 })
    record({ ...GPT, success: false, timestamp: NOW - 30_000 })
    record({ providerId: "openai", modelId: "gpt-5-mini", success: false, timestamp: NOW })

    expect(await measureModels([GPT], NOW)).toEqual([
      { recentRequests: { succeeded: 1, total: 2 } },
    ])
    // No request came after them, so the store itself still holds both.
    expect(await measureModels([GPT], NOW + 10 * 60_000)).toEqual([{}])
  })

  it("answers in the order asked", async () => {
    await usage({ model: "gpt-5-mini", durationMs: 500 })
    const [mini, gpt] = await measureModels(
      [{ providerId: "openai", modelId: "gpt-5-mini" }, GPT],
      NOW
    )
    expect(mini.replyTimeMs?.value).toBe(500)
    expect(gpt).toEqual({})
  })
})
