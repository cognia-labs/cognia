/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

import type { HostRunEventsState } from "./use-host-run-events"

let authority: "local" | "host" = "local"
jest.mock("@/lib/workflow/remote/write-authority", () => ({
  workflowWriteAuthority: () => authority,
}))
const useHostRunEvents = jest.fn()
jest.mock("./use-host-run-events", () => ({
  DEFAULT_MAX_HOST_RUN_EVENTS: 3,
  useHostRunEvents: (...args: unknown[]) => useHostRunEvents(...args),
}))

import { RUN_EVENTS_PAGE, useRunRecord } from "./use-run-record"

const IDLE: HostRunEventsState = {
  run: undefined,
  events: [],
  error: null,
  authoritativeMissing: false,
  complete: false,
  truncated: false,
  loading: false,
}

const run = (patch: Partial<WorkflowRunRow> = {}) =>
  ({ id: "r1", workflowId: "w1", status: "succeeded", startedAt: 1, ...patch }) as WorkflowRunRow
const event = (index: number, runId = "r1") =>
  ({
    id: `${runId}-${index}`,
    runId,
    sequence: index + 1,
    // The clock runs backwards: the sequence is the order.
    ts: 100 - index,
    type: "step_stream",
    stepId: "s",
  }) as const

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  authority = "local"
  useHostRunEvents.mockReset().mockReturnValue(IDLE)
})

describe("a run on this device", () => {
  it("reads one page of events, says how many there are, and reads more on demand", async () => {
    await getDb().workflowRuns.put(run())
    await getDb().workflowRunEvents.bulkPut([0, 1, 2, 3, 4].map((index) => event(index)))
    const { result, rerender } = renderHook(({ id }) => useRunRecord(id), {
      initialProps: { id: "r1" },
    })
    expect(result.current.status).toBe("loading")
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.events).toHaveLength(RUN_EVENTS_PAGE)
    expect(result.current.log).toEqual({
      completeness: "truncated",
      source: "local",
      exportedEventCount: 3,
      totalEventCount: 5,
    })
    expect(result.current.canLoadMoreEvents).toBe(true)

    const firstPage = result.current.events!
    act(() => result.current.loadMoreEvents())
    await waitFor(() => expect(result.current.events).toHaveLength(5))
    expect(result.current.events!.map((it) => it.sequence)).toEqual([1, 2, 3, 4, 5])
    // The first page is the one already held, not a second read of it.
    expect(result.current.events![0]).toBe(firstPage[0])
    expect(result.current.log?.completeness).toBe("complete")
    expect(result.current.canLoadMoreEvents).toBe(false)

    // Another run starts from its own first page.
    await getDb().workflowRuns.put(run({ id: "r2" }))
    await getDb().workflowRunEvents.bulkPut([0, 1, 2, 3].map((index) => event(index, "r2")))
    rerender({ id: "r2" })
    await waitFor(() => expect(result.current.log?.totalEventCount).toBe(4))
    expect(result.current.events).toHaveLength(RUN_EVENTS_PAGE)
  })

  it("follows a running log, and starts over when the log got shorter", async () => {
    await getDb().workflowRuns.put(run({ status: "running" }))
    await getDb().workflowRunEvents.put(event(0))
    const { result } = renderHook(() => useRunRecord("r1"))
    await waitFor(() => expect(result.current.events).toHaveLength(1))
    await act(() => getDb().workflowRunEvents.put(event(1)))
    await waitFor(() => expect(result.current.events).toHaveLength(2))
    await act(() =>
      getDb()
        .workflowRunEvents.where("runId")
        .equals("r1")
        .delete()
        .then(() => {})
    )
    await waitFor(() => expect(result.current.events).toHaveLength(0))
  })

  it("tells a run that is gone from one still being read", async () => {
    const { result } = renderHook(() => useRunRecord("absent"))
    expect(result.current.status).toBe("loading")
    await waitFor(() => expect(result.current.status).toBe("missing"))
    expect(result.current.run).toBeUndefined()
  })

  it("says when retention pruned the log", async () => {
    await getDb().workflowRuns.put(run({ prunedAt: 9, prunedEventCount: 40 }))
    const { result } = renderHook(() => useRunRecord("r1"))
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.log).toMatchObject({
      completeness: "pruned",
      prunedAt: 9,
      prunedEventCount: 40,
    })
  })
})

describe("a run on the paired Host", () => {
  const read = async (state: Partial<HostRunEventsState>, mirrored = true) => {
    authority = "host"
    if (mirrored) await getDb().workflowRuns.put(run({ status: "running" }))
    useHostRunEvents.mockReturnValue({ ...IDLE, ...state })
    return renderHook(() => useRunRecord("r1")).result
  }

  it("shows the Host's row and events, not this device's", async () => {
    await getDb().workflowRunEvents.put(event(0))
    const result = await read({ run: run(), events: [event(7)], complete: true })
    expect(result.current).toMatchObject({
      status: "ready",
      run: { status: "succeeded" },
      events: [{ id: "r1-7" }],
      log: { completeness: "complete", source: "host", exportedEventCount: 1 },
    })
  })

  it.each([
    ["truncated", { truncated: true }, true],
    ["partial", { loading: true }, false],
  ] as const)("reports a %s log", async (completeness, state, canLoadMoreEvents) => {
    const result = await read({ run: run(), ...state })
    expect(result.current.log?.completeness).toBe(completeness)
    expect(result.current.canLoadMoreEvents).toBe(canLoadMoreEvents)
  })

  it("believes the Host over a stale mirror when it has no such run", async () => {
    const result = await read({ run: null, authoritativeMissing: true, complete: true })
    await waitFor(() => expect(result.current.status).toBe("missing"))
    expect(result.current.run).toBeUndefined()
  })

  it("falls back to the mirror while the Host cannot be reached, if there is one", async () => {
    const result = await read({ error: "offline" })
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.log).toMatchObject({
      completeness: "offline-snapshot",
      source: "local-cache",
    })
  })

  it("says the Host cannot be reached when nothing is mirrored", async () => {
    const result = await read({ error: "offline" }, false)
    await waitFor(() => expect(result.current.status).toBe("unreachable"))
  })
})
