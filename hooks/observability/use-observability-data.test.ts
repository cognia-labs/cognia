import "fake-indexeddb/auto"
import { act, waitFor, renderHook } from "@testing-library/react"

// Real Dexie reads, with both window reads wrapped so a test can make one fail.
jest.mock("@/lib/db/agent-traces", () => {
  const actual = jest.requireActual("@/lib/db/agent-traces")
  return {
    ...actual,
    queryByWindow: jest.fn(actual.queryByWindow),
    countByWindow: jest.fn(actual.countByWindow),
  }
})

import { SPAN_READ_CAP, useObservabilityData } from "./use-observability-data"
import { useObservabilitySeries } from "./use-observability-series"
import {
  __clearAgentTracesForTesting,
  bulkInsertSpans,
  countByWindow,
  queryByWindow,
} from "@/lib/db/agent-traces"
import { __resetDbForTesting, getDb, whenSeeded } from "@/lib/db/schema"
import { customRange } from "@/lib/observability/time-range"
import { makeSpan } from "@/lib/observability/fixtures"

const queryByWindowMock = queryByWindow as jest.MockedFunction<typeof queryByWindow>
const countByWindowMock = countByWindow as jest.MockedFunction<typeof countByWindow>

beforeEach(async () => {
  queryByWindowMock.mockClear()
  countByWindowMock.mockClear()
  await getDb().delete()
  __resetDbForTesting()
  getDb()
  await whenSeeded()
  await __clearAgentTracesForTesting()
})

describe("useObservabilityData", () => {
  it("returns windowed spans and applies filters", async () => {
    await bulkInsertSpans([
      makeSpan({ id: "a", startTime: 100, surface: "chat" }),
      makeSpan({ id: "b", startTime: 200, surface: "workflow" }),
      makeSpan({ id: "c", startTime: 9999, surface: "chat" }),
    ])
    const range = customRange(0, 1000)
    const { result } = renderHook(() => useObservabilityData(range, { surface: ["chat"] }, 0))
    await waitFor(() => expect(result.current.loading).toBe(false))
    // windowSpans = a + b (c is outside window); filtered = a only
    expect(result.current.windowSpans.map((s) => s.id)).toEqual(["a", "b"])
    expect(result.current.spans.map((s) => s.id)).toEqual(["a"])
  })

  it("returns all window spans when filters are empty", async () => {
    await bulkInsertSpans([makeSpan({ id: "a", startTime: 100 })])
    const { result } = renderHook(() => useObservabilityData(customRange(0, 1000), {}, 0))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.spans).toHaveLength(1)
  })

  it("counts the whole window even when the read is capped", async () => {
    await bulkInsertSpans([
      makeSpan({ id: "a", startTime: 100 }),
      makeSpan({ id: "b", startTime: 200 }),
      makeSpan({ id: "c", startTime: 9999 }),
    ])
    const { result } = renderHook(() => useObservabilityData(customRange(0, 1000), {}, 0))
    await waitFor(() => expect(result.current.loading).toBe(false))
    await waitFor(() => expect(result.current.windowSpanCount).toBe(2))
    expect(result.current.spanCount).toBe(2)
    // Nothing was dropped, so the channel must not claim a partial answer.
    expect(result.current.truncated).toBe(false)
  })

  it("reports truncation when the window is bigger than the read cap", async () => {
    await bulkInsertSpans([
      makeSpan({ id: "a", startTime: 100 }),
      makeSpan({ id: "b", startTime: 200 }),
      makeSpan({ id: "c", startTime: 300 }),
    ])
    // The real cap is 20 000 rows; the hook's contract is "newest N, and say
    // so", which is what a tiny cap exercises without seeding 20k spans.
    const { result } = renderHook(() =>
      useObservabilityData(customRange(0, 1000), {}, 0, { limit: 2 })
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    await waitFor(() => expect(result.current.windowSpanCount).toBe(3))
    expect(result.current.spans.map((s) => s.id)).toEqual(["b", "c"])
    expect(result.current.truncated).toBe(true)
  })

  it("reads with the production cap unless told otherwise", async () => {
    const { result } = renderHook(() => useObservabilityData(customRange(0, 1000), {}, 0))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(queryByWindowMock).toHaveBeenCalledWith({ since: 0, until: 1000, limit: SPAN_READ_CAP })
  })

  it("reports a failed window read as error instead of throwing, and retry recovers", async () => {
    await bulkInsertSpans([makeSpan({ id: "a", startTime: 100 })])
    queryByWindowMock.mockRejectedValueOnce(new Error("IDB blocked"))
    const { result } = renderHook(() => useObservabilityData(customRange(0, 1000), {}, 0))
    await waitFor(() => expect(result.current.error?.message).toBe("IDB blocked"))
    // Settled, not "loading forever", and no stale rows.
    expect(result.current.loading).toBe(false)
    expect(result.current.spans).toEqual([])
    expect(result.current.windowSpans).toEqual([])

    act(() => result.current.retry())
    await waitFor(() => expect(result.current.spans.map((s) => s.id)).toEqual(["a"]))
    expect(result.current.error).toBeNull()
    expect(queryByWindowMock).toHaveBeenCalledTimes(2)
  })

  it("reports a failed count as error too", async () => {
    await bulkInsertSpans([makeSpan({ id: "a", startTime: 100 })])
    countByWindowMock.mockRejectedValueOnce(new Error("count failed"))
    const { result } = renderHook(() => useObservabilityData(customRange(0, 1000), {}, 0))
    await waitFor(() => expect(result.current.error?.message).toBe("count failed"))
    expect(result.current.windowSpanCount).toBe(0)

    act(() => result.current.retry())
    await waitFor(() => expect(result.current.error).toBeNull())
    await waitFor(() => expect(result.current.windowSpanCount).toBe(1))
  })

  it("wraps a non-Error rejection in an Error", async () => {
    queryByWindowMock.mockRejectedValueOnce("quota exceeded")
    const { result } = renderHook(() => useObservabilityData(customRange(0, 1000), {}, 0))
    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error))
    expect(result.current.error?.message).toBe("quota exceeded")
  })

  it("keeps a stable retry callback", () => {
    const { result, rerender } = renderHook(() => useObservabilityData(customRange(0, 1000), {}, 0))
    const first = result.current.retry
    rerender()
    expect(result.current.retry).toBe(first)
  })

  // Audit F08: the cap used to bite before the filter, so a filter for an
  // older group was answered from whatever the newest N spans held.
  it("caps the newest MATCHING spans, not the newest spans", async () => {
    await bulkInsertSpans([
      makeSpan({ id: "old-wf", startTime: 100, surface: "workflow" }),
      makeSpan({ id: "new-1", startTime: 200, surface: "chat" }),
      makeSpan({ id: "new-2", startTime: 300, surface: "chat" }),
    ])
    const { result } = renderHook(() =>
      useObservabilityData(customRange(0, 1000), { surface: ["workflow"] }, 0, { limit: 2 })
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.spans.map((s) => s.id)).toEqual(["old-wf"])
    expect(result.current.windowSpanCount).toBe(1)
    expect(result.current.truncated).toBe(false)
  })

  // Audit A10: a filter that kept only a provider mirror used to resurrect its
  // owner's cost and lose the turn its trace belonged to.
  it("attributes over the complete trace before narrowing to the filter", async () => {
    const usage = { inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 }
    await bulkInsertSpans([
      makeSpan({
        id: "root",
        spanId: "root",
        traceId: "t",
        operationName: "invoke_agent",
        startTime: 100,
        usage,
        costUsdEstimate: 0.5,
        metadata: { providerId: "abstract" },
      }),
      makeSpan({
        id: "mirror",
        spanId: "mirror",
        traceId: "t",
        parentSpanId: "root",
        startTime: 120,
        usage,
        costUsdEstimate: 0.5,
        metadata: { accountingParentSpanId: "root", providerId: "provider-b" },
      }),
    ])
    const { result } = renderHook(() =>
      useObservabilityData(customRange(0, 1000), { provider: ["provider-b"] }, 0)
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.spans.map((s) => s.id)).toEqual(["mirror"])
    expect(result.current.spans[0].costUsdEstimate).toBeUndefined()
    expect(result.current.turns.map((turn) => turn.traceId)).toEqual(["t"])
  })

  // Audit A11: while a new window's read was in flight the previous answer was
  // shown under the NEW window, and a KPI of $1 sat above an empty chart.
  it("keeps every render's KPI and chart about the same window while a read is in flight", async () => {
    await bulkInsertSpans([
      makeSpan({ id: "old", startTime: 100, costUsdEstimate: 1 }),
      makeSpan({ id: "new", startTime: 300, costUsdEstimate: 3 }),
    ])
    const first = customRange(0, 200)
    const second = customRange(201, 400)
    const renders: { kpi: number; chart: number; stale: boolean }[] = []
    const { result, rerender } = renderHook(
      ({ range }) => {
        const data = useObservabilityData(range, {}, 0)
        const series = useObservabilitySeries(data.spans, data.range, data.turns)
        const chart = series.cost.points.reduce((sum, point) => sum + (point.costUsd ?? 0), 0)
        renders.push({ kpi: series.kpis.totalCost, chart, stale: data.stale })
        return data
      },
      { initialProps: { range: first } }
    )
    await waitFor(() => expect(result.current.spans.map((s) => s.id)).toEqual(["old"]))
    expect(result.current.range).toEqual(first)
    rerender({ range: second })
    await waitFor(() => expect(result.current.spans.map((s) => s.id)).toEqual(["new"]))
    expect(result.current.range).toEqual(second)
    expect(result.current.stale).toBe(false)
    // The render right after the switch still shows the old answer — marked
    // stale, and charted over the window it was read for.
    expect(renders.some((r) => r.stale && r.kpi === 1)).toBe(true)
    for (const r of renders) expect(r.chart).toBe(r.kpi)
  })
})
