/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

import { act, renderHook, waitFor } from "@testing-library/react"

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import { usePluginStorageEstimate } from "./use-plugin-storage-estimate"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function telemetryRow(id: string, pluginId: string) {
  return {
    id,
    pluginId,
    hourStart: 0,
    channel: "tool" as const,
    name: "run",
    calls: 1,
    failures: 0,
    totalMs: 1,
    latencyBuckets: [1],
    updatedAt: 1,
  }
}

describe("usePluginStorageEstimate", () => {
  it("estimates the plugin's rows and re-estimates when they change", async () => {
    await getDb().pluginTelemetry.bulkPut([telemetryRow("a", "p"), telemetryRow("b", "q")])
    const { result } = renderHook(() => usePluginStorageEstimate("p"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const rowsIn = (table: string) =>
      result.current.estimate?.tables.find((entry) => entry.table === table)?.rows
    expect(result.current.estimate?.pluginId).toBe("p")
    expect(rowsIn("pluginTelemetry")).toBe(1)

    await act(() => getDb().pluginTelemetry.put(telemetryRow("c", "p")))
    await waitFor(() => expect(rowsIn("pluginTelemetry")).toBe(2))
    expect(result.current.estimate?.totalBytes).toBeGreaterThan(0)
  })

  it("never shows another plugin's estimate while switching", async () => {
    const { result, rerender } = renderHook(({ id }) => usePluginStorageEstimate(id), {
      initialProps: { id: "p" },
    })
    await waitFor(() => expect(result.current.estimate?.pluginId).toBe("p"))
    rerender({ id: "q" })
    expect(result.current.estimate?.pluginId ?? "q").toBe("q")
    await waitFor(() => expect(result.current.estimate?.pluginId).toBe("q"))
  })

  it("is idle without a plugin", () => {
    const { result } = renderHook(() => usePluginStorageEstimate(undefined))
    expect(result.current).toEqual({ estimate: null, loading: false })
  })
})
