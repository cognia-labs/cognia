/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { DEFAULT_RUN_FILTERS, type RunListFilters } from "@/lib/workflow/runs/run-list-filter"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

/** Each walk over the whole history. */
const scans = jest.fn()
jest.mock("@/lib/db/workflows", () => {
  const actual = jest.requireActual("@/lib/db/workflows")
  return {
    ...actual,
    listFinishedRunEntries: (workflowId: string) => {
      scans("finished")
      return actual.listFinishedRunEntries(workflowId)
    },
    listWorkflowRunIds: (workflowId: string) => {
      scans("ids")
      return actual.listWorkflowRunIds(workflowId)
    },
    queryWorkflowRunListPage: (query: unknown) => {
      scans("counts")
      return actual.queryWorkflowRunListPage(query)
    },
  }
})

import { useRunHistory } from "./use-run-history"

const HOUR = 60 * 60 * 1000
const restoreDb = setupDbTestFixture()

beforeEach(async () => {
  await restoreDb()
  scans.mockClear()
})
afterEach(() => jest.restoreAllMocks())

const seed = (...rows: Partial<WorkflowRunRow>[]) =>
  getDb().workflowRuns.bulkPut(
    rows.map((row) => ({
      workflowId: "wf",
      status: "succeeded",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      ...row,
    })) as WorkflowRunRow[]
  )

const show = (filters: Partial<RunListFilters>, limit = 50) =>
  renderHook(
    (props: { filters: RunListFilters; limit: number }) =>
      useRunHistory("wf", props.filters, props.limit),
    { initialProps: { filters: { ...DEFAULT_RUN_FILTERS, ...filters }, limit } }
  )

const ids = (rows?: readonly { id: string }[]) => rows?.map(({ id }) => id)

it("gives the rows, the numbers and the export one set of runs", async () => {
  await seed(
    { id: "a", startedAt: 1_000, completedAt: 1_100, triggerKind: "trigger.cron" },
    { id: "b", startedAt: 2_000, completedAt: 2_300, status: "failed" },
    { id: "c", startedAt: 3_000, status: "running", triggerKind: "trigger.cron" }
  )
  const { result, rerender } = show({}, 2)
  await waitFor(() => expect(ids(result.current.matched)).toEqual(["c", "b", "a"]))
  await waitFor(() => expect(ids(result.current.visible)).toEqual(["c", "b"]))
  expect(result.current.total).toBe(3)
  expect(result.current.summary).toEqual({
    total: 3,
    succeeded: 1,
    failed: 1,
    successRate: 0.5,
    avgDurationMs: 200,
  })
  expect(result.current.triggerKinds).toEqual(["trigger.cron", "trigger.manual"])

  // No index answers these two: the page comes from the same reading.
  rerender({ filters: { ...DEFAULT_RUN_FILTERS, triggerKind: "trigger.cron" }, limit: 1 })
  await waitFor(() => expect(ids(result.current.visible)).toEqual(["c"]))
  expect(result.current.total).toBe(3)
  expect(result.current.summary?.total).toBe(2)
  expect(result.current.triggerKinds).toEqual(["trigger.cron", "trigger.manual"])
  rerender({ filters: { ...DEFAULT_RUN_FILTERS, query: "B" }, limit: 1 })
  await waitFor(() => expect(ids(result.current.visible)).toEqual(["b"]))
  // Changing what is shown reads none of the history again.
  expect(scans.mock.calls.flat().sort()).toEqual(["finished", "ids"])
})

it("does not read the finished history again while a run is going", async () => {
  await seed(
    { id: "done", startedAt: 1_000, completedAt: 1_100 },
    { id: "busy", startedAt: 2_000, status: "running" }
  )
  const { result } = show({})
  await waitFor(() => expect(ids(result.current.matched)).toEqual(["busy", "done"]))
  await act(async () => {
    await getDb().workflowRuns.update("busy", { status: "waiting" })
  })
  await waitFor(() => expect(result.current.matched?.[0].status).toBe("waiting"))
  expect(scans.mock.calls.flat().sort()).toEqual(["finished", "ids"])

  // Once it has ended it is part of that history, and counted once.
  await act(async () => {
    await getDb().workflowRuns.update("busy", { status: "succeeded", completedAt: 2_500 })
  })
  await waitFor(() => expect(result.current.summary?.succeeded).toBe(2))
  expect(ids(result.current.matched)).toEqual(["busy", "done"])

  // One that starts while the page is open joins it.
  await act(() => seed({ id: "next", startedAt: 3_000, status: "running" }))
  await waitFor(() => expect(ids(result.current.matched)).toEqual(["next", "busy", "done"]))
  await act(() => getDb().workflowRuns.delete("busy"))
  await waitFor(() => expect(ids(result.current.matched)).toEqual(["next", "done"]))
  await waitFor(() => expect(ids(result.current.visible)).toEqual(["next", "done"]))
})

// The window used to be measured from when the page was opened, for good.
it("lets a run leave the time window when it is that old, in all three", async () => {
  const start = Date.now()
  let now = start
  jest.spyOn(Date, "now").mockImplementation(() => now)
  const timers: Array<{ run: () => void; ms: number }> = []
  const realSetTimeout = globalThis.setTimeout
  jest.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => {
    if (ms < HOUR / 2) return realSetTimeout(run, ms)
    timers.push({ run, ms })
    return 0
  }) as typeof setTimeout)
  await seed(
    { id: "leaving", startedAt: start - 23 * HOUR, completedAt: start - 22 * HOUR },
    { id: "fresh", startedAt: start - HOUR, completedAt: start }
  )
  const { result } = show({ window: "24h" })
  await waitFor(() => expect(ids(result.current.matched)).toEqual(["fresh", "leaving"]))
  await waitFor(() => expect(ids(result.current.visible)).toEqual(["fresh", "leaving"]))
  const boundary = timers.at(-1)!
  expect(boundary.ms).toBe(HOUR + 1)

  now = start + boundary.ms
  act(() => boundary.run())
  await waitFor(() => expect(ids(result.current.visible)).toEqual(["fresh"]))
  expect(ids(result.current.matched)).toEqual(["fresh"])
  expect(result.current.summary?.total).toBe(1)

  // A page out of view gets no timer on time; coming back is enough.
  now = start + 30 * HOUR
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await waitFor(() => expect(result.current.matched).toEqual([]))
  await waitFor(() => expect(result.current.visible).toEqual([]))
})

it("keeps the trigger kind that is filtered by in the list when its last run is gone", async () => {
  await seed(
    { id: "a", startedAt: 1_000, completedAt: 1_100, triggerKind: "trigger.cron" },
    { id: "b", startedAt: 2_000, completedAt: 2_100 }
  )
  const { result } = show({ triggerKind: "trigger.cron" })
  await waitFor(() => expect(ids(result.current.matched)).toEqual(["a"]))
  await act(() => getDb().workflowRuns.delete("a"))
  await waitFor(() => expect(result.current.matched).toEqual([]))
  expect(result.current.triggerKinds).toEqual(["trigger.cron", "trigger.manual"])
})

it("measures a window the user picks from that moment", async () => {
  const start = Date.now()
  let now = start
  jest.spyOn(Date, "now").mockImplementation(() => now)
  await seed({ id: "old", startedAt: start - 23 * HOUR, completedAt: start })
  const { result, rerender } = show({})
  await waitFor(() => expect(ids(result.current.matched)).toEqual(["old"]))
  now = start + 2 * HOUR
  act(() => result.current.refreshWindow())
  rerender({ filters: { ...DEFAULT_RUN_FILTERS, window: "24h" }, limit: 50 })
  await waitFor(() => expect(result.current.matched).toEqual([]))
})
