/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { act, renderHook, waitFor } from "@testing-library/react"

import { getDb } from "@/lib/db/schema"
import type { SessionUsageRow } from "@/lib/db/session-usage"
import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"

import { useModelMeasurements } from "./use-model-measurements"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  useHealthMetricsStore.getState().resetAll()
})

const model = (modelId: string) => ({ key: `openai:${modelId}`, providerId: "openai", modelId })

it("reads the records of each model and follows new ones", async () => {
  const { result, rerender } = renderHook(({ models }) => useModelMeasurements(models), {
    initialProps: { models: [model("a")] },
  })
  expect(result.current?.has("openai:a")).not.toBe(true)
  await waitFor(() => expect(result.current?.get("openai:a")).toEqual({}))

  await act(async () => {
    await getDb().sessionUsage.put({
      messageId: "m1",
      sessionId: "s1",
      model: "a",
      providerId: "openai",
      inputTokens: 10,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
      durationMs: 1_500,
      at: Date.now(),
    } as SessionUsageRow)
  })
  await waitFor(() =>
    expect(result.current?.get("openai:a")?.replyTimeMs).toEqual({ value: 1_500, samples: 1 })
  )

  act(() =>
    useHealthMetricsStore
      .getState()
      .record({ providerId: "openai", modelId: "a", success: true, timestamp: Date.now() })
  )
  await waitFor(() =>
    expect(result.current?.get("openai:a")?.recentRequests).toEqual({ succeeded: 1, total: 1 })
  )

  rerender({ models: [model("a"), model("b")] })
  await waitFor(() => expect(result.current?.get("openai:b")).toEqual({}))
})
