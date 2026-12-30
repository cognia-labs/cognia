import { act, renderHook, waitFor } from "@testing-library/react"
import { useLayoutEffect } from "react"

const replace = jest.fn()
let searchParams = new URLSearchParams()
let pathname = "/scheduler"

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: (...args: unknown[]) => replace(...args) }),
  usePathname: () => pathname,
  useSearchParams: () => searchParams,
}))

import {
  consumeScheduledTaskDraft,
  stageScheduledTaskDraft,
} from "@/lib/scheduler/task-draft-handoff"
import { settledDelivery } from "@/lib/scheduler/delivery-status"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { setActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { WebStubTransport } from "@/lib/tauri/transport-web"
import { markSent, retryOutboundJob, sweepTerminalOutboundRows } from "@/lib/db/outbound-jobs"
import { makeOutboundJob } from "@/lib/storybook/fixtures/inbox"
import { makeScheduledTask, makeTaskExecution } from "@/lib/storybook/fixtures/scheduler"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"
import type { TaskExecution } from "@/types/scheduler"
const read = jest.fn()
const readLocal = jest.fn()
const readPage = jest.fn()
let mockHost = "local"
import {
  RECENT_RUN_REFRESH_INTERVAL_MS,
  toUnifiedFromTaskExecution,
} from "./use-unified-recent-runs"
jest.mock("@/lib/scheduler/scheduler-data-source", () => ({
  getSchedulerDataSource: () => ({
    getExecution: read,
    getTaskExecutions: readPage,
    host: mockHost,
  }),
  localDataSource: { getExecution: (id: string) => readLocal(id) },
}))
import {
  useSchedulerSelection,
  useSchedulerHistory,
  useSchedulerDraft,
} from "./use-scheduler-selection"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

function item(kind: UnifiedScheduledItem["kind"], sourceId: string): UnifiedScheduledItem {
  return {
    unifiedId: `${kind}:${sourceId}`,
    kind,
    sourceId,
    name: sourceId,
    status: "active",
    triggerSummary: { type: "cron" },
    origin: { deepLinkHref: "/scheduler" },
    capabilities: { runNow: true, pause: true, edit: true, delete: true },
  }
}

const items = [item("app", "t1"), item("system", "s1")]

beforeEach(() => {
  mockHost = "local"
  replace.mockClear()
  searchParams = new URLSearchParams()
  pathname = "/scheduler"
})

describe("useSchedulerSelection", () => {
  it.each(["/scheduler", "/me/scheduler"])(
    "on %s a late deletion leaves a newer selection alone before and after navigation commits",
    (route) => {
      pathname = route
      searchParams = new URLSearchParams("item=app:t1")
      const { result, rerender } = renderHook(() => useSchedulerSelection(items, true))
      const clearDeleted = result.current.clearIfSelected
      act(() => result.current.selectItem("system:s1"))
      act(() => clearDeleted("app:t1"))
      searchParams = new URLSearchParams("item=app:t1")
      rerender()
      act(() => clearDeleted("app:t1"))
      searchParams = new URLSearchParams("item=system:s1")
      rerender()
      act(() => clearDeleted("app:t1"))
      expect(replace.mock.calls).toEqual([[`${route}?item=system%3As1`]])
    }
  )

  it("clears the deleted selection with the latest filters and closes its run", () => {
    searchParams = new URLSearchParams("item=app:t1&filter=waiting")
    const { result, rerender } = renderHook(() => useSchedulerSelection(items, true))
    const clearDeleted = result.current.clearIfSelected
    searchParams = new URLSearchParams("item=app:t1&run=app:r1&filter=failed")
    rerender()
    act(() => clearDeleted("app:t1"))
    expect(replace.mock.calls).toEqual([["/scheduler?filter=failed"]])
  })

  it("ignores a late deletion after a host change or unmount even for the same task id", () => {
    const initial = useSchedulerStore.getState()
    searchParams = new URLSearchParams("item=app:t1")
    const { result, unmount } = renderHook(() => useSchedulerSelection(items, true))
    const clearDeleted = result.current.clearIfSelected
    try {
      act(() => useSchedulerStore.setState({ hostRevision: initial.hostRevision + 1 }))
      replace.mockClear()
      act(() => clearDeleted("app:t1"))
      const afterSwitch = result.current.clearIfSelected
      unmount()
      act(() => afterSwitch("app:t1"))
      expect(replace).not.toHaveBeenCalled()
    } finally {
      useSchedulerStore.setState(initial)
    }
  })

  it("reads item and run from the address", () => {
    searchParams = new URLSearchParams("item=app:t1&run=app:r1")
    const { result } = renderHook(() => useSchedulerSelection(items, true))
    expect(result.current.itemId).toBe("app:t1")
    expect(result.current.runId).toBe("app:r1")
    expect(replace).not.toHaveBeenCalled()
  })

  it("writes selection with replace on the current pathname", () => {
    pathname = "/me/scheduler"
    const { result } = renderHook(() => useSchedulerSelection(items, true))
    act(() => result.current.selectItem("system:s1"))
    expect(replace).toHaveBeenLastCalledWith("/me/scheduler?item=system%3As1")
    act(() => result.current.openRun("app:r2"))
    expect(replace).toHaveBeenLastCalledWith("/me/scheduler?run=app%3Ar2")
    act(() => result.current.clear())
    expect(replace).toHaveBeenLastCalledWith("/me/scheduler")
  })

  it("selecting an item closes an open run", () => {
    searchParams = new URLSearchParams("run=app:r1")
    const { result } = renderHook(() => useSchedulerSelection(items, true))
    act(() => result.current.selectItem("app:t1"))
    expect(replace).toHaveBeenLastCalledWith("/scheduler?item=app%3At1")
  })

  it("can open a toast's run independently of the task in the current URL", () => {
    searchParams = new URLSearchParams("item=app:t1&filter=waiting")
    const { result } = renderHook(() => useSchedulerSelection(items, true))
    act(() => result.current.openRun("app:from-another-task", null))
    expect(replace).toHaveBeenLastCalledWith(
      "/scheduler?filter=waiting&run=app%3Afrom-another-task"
    )
    act(() => result.current.openRun("app:own"))
    expect(replace).toHaveBeenLastCalledWith(
      "/scheduler?item=app%3At1&filter=waiting&run=app%3Aown"
    )
  })

  it("resolves a legacy id against the items and rewrites the address", () => {
    searchParams = new URLSearchParams("taskId=t1")
    const { result } = renderHook(() => useSchedulerSelection(items, true))
    expect(result.current.itemId).toBe("app:t1")
    expect(replace).toHaveBeenCalledWith("/scheduler?item=app%3At1")
  })

  it("waits for the items before giving up on a legacy id", () => {
    searchParams = new URLSearchParams("systemTaskId=s1")
    const { result, rerender } = renderHook(
      ({ list, ready }: { list: UnifiedScheduledItem[]; ready: boolean }) =>
        useSchedulerSelection(list, ready),
      { initialProps: { list: [] as UnifiedScheduledItem[], ready: false } }
    )
    expect(result.current.itemId).toBeNull()
    expect(result.current.unresolvedLegacy).toBe(false)
    expect(replace).not.toHaveBeenCalled()
    rerender({ list: items, ready: true })
    expect(result.current.itemId).toBe("system:s1")
    expect(replace).toHaveBeenCalledWith("/scheduler?item=system%3As1")
  })

  it.each(["app", "plugin"] as const)(
    "resolves %s even while unrelated connector counts are unavailable",
    (kind) => {
      searchParams = new URLSearchParams("taskId=t1")
      const { result } = renderHook(() => useSchedulerSelection([item(kind, "t1")], { [kind]: 1 }))
      expect(result.current.itemId).toBe(`${kind}:t1`)
      expect(replace).toHaveBeenCalledWith(`/scheduler?item=${kind}%3At1`)
    }
  )

  it("resolves a matching run and connector without waiting for unrelated app data", () => {
    searchParams = new URLSearchParams("taskId=t1&run=connector:r1")
    const { result } = renderHook(() =>
      useSchedulerSelection([item("connector", "t1")], { connector: 1 })
    )
    expect(result.current.itemId).toBe("connector:t1")
    expect(result.current.runId).toBe("connector:r1")
    expect(replace).toHaveBeenCalledWith("/scheduler?run=connector%3Ar1&item=connector%3At1")
  })

  it("waits for the owner named by a run despite an earlier app hit", () => {
    searchParams = new URLSearchParams("taskId=t1&run=connector:r1")
    const { result } = renderHook(() => useSchedulerSelection([item("app", "t1")], { app: 1 }))
    expect(result.current.itemId).toBeNull()
    expect(replace).not.toHaveBeenCalled()
  })

  it("keeps a notification URL until all possible owning sources have replied", () => {
    searchParams = new URLSearchParams("taskId=t1")
    const { result, rerender } = renderHook(
      ({ rows, ready }) => useSchedulerSelection(rows, ready),
      {
        initialProps: {
          rows: [] as UnifiedScheduledItem[],
          ready: { app: 1, plugin: 1, connector: undefined as number | undefined },
        },
      }
    )
    expect(replace).not.toHaveBeenCalled()
    rerender({ rows: [item("connector", "t1")], ready: { app: 1, plugin: 1, connector: 1 } })
    expect(result.current.itemId).toBe("connector:t1")
    expect(replace).toHaveBeenCalledWith("/scheduler?item=connector%3At1")
  })

  it("drops a legacy id nothing matches once the items have loaded", () => {
    searchParams = new URLSearchParams("task=ghost")
    const { result } = renderHook(() => useSchedulerSelection(items, true))
    expect(result.current.itemId).toBeNull()
    expect(result.current.unresolvedLegacy).toBe(true)
    expect(replace).toHaveBeenCalledWith("/scheduler")
  })

  it("waits for the managed task before choosing a same-id local connector", () => {
    searchParams = new URLSearchParams("taskId=t1&run=app:r1")
    const connector = item("connector", "t1")
    const { result, rerender } = renderHook(
      ({ rows, ready }) => useSchedulerSelection(rows, ready),
      {
        initialProps: {
          rows: [connector],
          ready: {
            connector: 1,
            app: undefined as number | undefined,
            plugin: undefined as number | undefined,
          },
        },
      }
    )
    expect(result.current.itemId).toBeNull()
    expect(result.current.runId).toBeNull()
    expect(replace).not.toHaveBeenCalled()
    rerender({ rows: [connector, item("app", "t1")], ready: { connector: 1, app: 2, plugin: 2 } })
    expect(result.current.itemId).toBe("app:t1")
    expect(result.current.runId).toBe("app:r1")
    expect(replace).toHaveBeenLastCalledWith("/scheduler?run=app%3Ar1&item=app%3At1")
  })

  it("keeps a named run closed while its requested item is outside the current scope", () => {
    searchParams = new URLSearchParams("item=app:t2&run=app:r1")
    const { result, rerender } = renderHook((rows) => useSchedulerSelection(rows, true), {
      initialProps: items,
    })
    expect(result.current.runId).toBeNull()
    rerender([...items, item("app", "t2")])
    expect(result.current.runId).toBe("app:r1")
  })

  it("removes a missing legacy owner together with its run", () => {
    searchParams = new URLSearchParams("taskId=missing&run=app:r1")
    const { result } = renderHook(() => useSchedulerSelection(items, true))
    expect(result.current.runId).toBeNull()
    expect(replace).toHaveBeenLastCalledWith("/scheduler")
  })
})

describe("scheduler page history and draft", () => {
  const history = {
    runId: "app:old",
    selectedItem: item("app", "t1"),
    scopedItemIds: new Set(["app:t1"]),
    executions: [makeTaskExecution({ taskId: "other", id: "stale" })],
    scopedRuns: [],
    selectTask: jest.fn(),
  }
  beforeEach(() => {
    jest.clearAllMocks()
    read.mockReset()
    readLocal.mockReset()
    readPage.mockReset()
  })

  const queued = makeTaskExecution({
    id: "old",
    taskId: "t1",
    status: "completed",
    delivery: {
      status: "queued",
      updatedAt: 1,
      eventType: "complete",
      channels: [
        {
          channel: "im",
          eventType: "complete",
          outboundJobId: "job",
          status: "queued",
          attempts: 1,
          attemptedAt: 1,
        },
      ],
    },
  })
  const sent = makeOutboundJob({ id: "job", status: "sent", updatedAt: 2 })
  const settled: TaskExecution = {
    ...queued,
    delivery: settledDelivery(queued.delivery!, new Map([["job", sent]])),
  }
  const deadlettered: TaskExecution = {
    ...queued,
    delivery: settledDelivery(
      queued.delivery!,
      new Map([["job", { ...sent, status: "deadlettered" }]])
    ),
  }

  it.each([true, false])("prepends new paired runs to a ready page with rows=%s", (hasRows) => {
    mockHost = "remote"
    const initial = useSchedulerStore.getState()
    useSchedulerStore.setState({ selectedTaskId: "t1", historyStatus: "ready" })
    const tail = { ...settled, id: "tail", startedAt: new Date(1) }
    const middle = { ...settled, id: "middle", startedAt: new Date(2) }
    const head = { ...settled, id: "r1", startedAt: new Date(3) }
    const newer = { ...settled, id: "r2", startedAt: new Date(3) }
    const newest = { ...settled, id: "latest", startedAt: new Date(4) }
    const executions = hasRows ? [head, tail] : []
    const { result, rerender, unmount } = renderHook(
      (runs: TaskExecution[]) =>
        useSchedulerHistory({
          ...history,
          runId: null,
          executions,
          scopedRuns: runs.map(toUnifiedFromTaskExecution),
        }),
      { initialProps: hasRows ? [head] : [] }
    )
    try {
      rerender([
        head,
        newer,
        newest,
        ...(hasRows ? [middle] : []),
        { ...newest, taskId: "other", id: "other" },
        { ...newest, taskType: "plugin", id: "plugin" },
      ])
      expect(result.current.itemRuns.map((row) => row.unifiedId)).toEqual([
        "app:latest",
        "app:r2",
        "app:r1",
        ...(hasRows ? ["app:tail"] : []),
      ])
      expect(readPage).not.toHaveBeenCalled()
    } finally {
      unmount()
      useSchedulerStore.setState(initial)
    }
  })

  it("follows a deadlettered job in a refreshed snapshot while keeping other targets separate", () => {
    const { result, rerender } = renderHook(
      (live: TaskExecution) =>
        useSchedulerHistory({
          ...history,
          executions: [deadlettered],
          scopedRuns: [toUnifiedFromTaskExecution(live)],
        }),
      { initialProps: deadlettered }
    )
    expect(result.current.selectedRun?.delivery?.status).toBe("failed")
    for (const changed of [
      { outboundJobId: "different" },
      { targetId: "new-recipient" },
      { eventType: "start" },
      { channel: "toast" },
    ] as const) {
      rerender({
        ...queued,
        delivery: {
          ...queued.delivery!,
          channels: [{ ...queued.delivery!.channels[0], ...changed }],
        },
      })
      expect(result.current.selectedRun?.delivery?.status).toBe("failed")
    }
    rerender(queued)
    expect(result.current.selectedRun?.delivery?.status).toBe("queued")
    expect(result.current.itemRuns[0].delivery?.status).toBe("queued")
    rerender(settled)
    expect(result.current.selectedRun?.delivery?.status).toBe("delivered")
  })

  it("retries a failed first page through the store and replaces the partial overview with the full page", async () => {
    const initial = useSchedulerStore.getState()
    const pending = Promise.withResolvers<TaskExecution[]>()
    const retry = Promise.withResolvers<TaskExecution[]>()
    readPage.mockReturnValueOnce(pending.promise).mockReturnValueOnce(retry.promise)
    const overview = [toUnifiedFromTaskExecution(settled)]
    const { result, unmount } = renderHook(() =>
      useSchedulerHistory({
        ...history,
        runId: null,
        scopedRuns: overview,
        executions: useSchedulerStore((state) => state.executions),
        selectTask: useSchedulerStore((state) => state.selectTask),
      })
    )
    try {
      expect(result.current.runsLoading).toBe(true)
      await act(async () => pending.reject(new Error("offline")))
      expect(result.current.runsError).toBe("history")
      expect(result.current.itemRuns).toEqual(overview)
      act(() => result.current.retryHistory())
      expect(result.current.runsLoading).toBe(true)
      expect(result.current.runsError).toBeUndefined()
      await act(async () => retry.resolve([settled, { ...settled, id: "older" }]))
      expect(readPage).toHaveBeenCalledTimes(2)
      expect(result.current.runsLoading).toBe(false)
      expect(result.current.runsError).toBeUndefined()
      expect(result.current.itemRuns.map((run) => run.unifiedId)).toEqual(["app:old", "app:older"])
    } finally {
      unmount()
      useSchedulerStore.setState(initial)
    }
  })

  it("shows the known overview run as partial history and fences retries after a host change", () => {
    const initial = useSchedulerStore.getState()
    const load = jest.fn(async () => {})
    useSchedulerStore.setState({
      selectedTaskId: "t1",
      historyStatus: "error",
      loadTaskExecutions: load,
    })
    const { result, unmount } = renderHook(() =>
      useSchedulerHistory({ ...history, scopedRuns: [toUnifiedFromTaskExecution(settled)] })
    )
    try {
      expect(result.current.runsError).toBe("history")
      expect(result.current.itemRuns.map((row) => row.unifiedId)).toEqual(["app:old"])
      const retry = result.current.retryHistory
      act(() => retry())
      expect(load).toHaveBeenCalledWith("t1")
      act(() => useSchedulerStore.setState({ hostRevision: initial.hostRevision + 1 }))
      act(() => retry())
      expect(load).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
      useSchedulerStore.setState(initial)
    }
  })

  it("keeps the errors of similarly named connector and managed histories separate", () => {
    const initial = useSchedulerStore.getState()
    useSchedulerStore.setState({
      selectedTaskId: "t1",
      selectedTaskSource: "connector",
      historyStatus: "error",
    })
    const { result, unmount } = renderHook(() => useSchedulerHistory({ ...history, runId: null }))
    try {
      expect(result.current.runsError).toBeUndefined()
      expect(result.current.runsLoading).toBe(true)
      act(() =>
        useSchedulerStore.setState({
          selectedTaskSource: undefined,
          historyStatus: "ready",
          historyMoreStatus: "error",
        })
      )
      expect(result.current.runsError).toBe("more")
      expect(result.current.runsLoading).toBe(false)
    } finally {
      unmount()
      useSchedulerStore.setState(initial)
    }
  })

  it("scopes workflow history status and retry to the unified reader", () => {
    const refresh = jest.fn()
    const { result, rerender } = renderHook(
      (failed: boolean) =>
        useSchedulerHistory({
          ...history,
          runId: null,
          selectedItem: item("workflow", "w1"),
          sourceHistory: {
            errors: failed ? { workflow: new Error("offline") } : { plugin: new Error("other") },
            isLoading: true,
            updatedAt: failed ? {} : { workflow: 1 },
            refresh,
          },
        }),
      { initialProps: true }
    )
    expect(result.current.runsError).toBe("history")
    expect(result.current.runsLoading).toBe(false)
    act(() => result.current.retryHistory())
    expect(refresh).toHaveBeenCalledTimes(1)
    rerender(false)
    expect(result.current.runsError).toBeUndefined()
    expect(result.current.runsLoading).toBe(false)
  })

  it.each(["local", "remote"])(
    "keeps the terminal delivery from either side of a %s history refresh",
    (host) => {
      mockHost = host
      const { result, rerender } = renderHook(
        ({ stored, live }) =>
          useSchedulerHistory({
            ...history,
            executions: [stored],
            scopedRuns: [toUnifiedFromTaskExecution(live)],
          }),
        { initialProps: { stored: queued, live: settled } }
      )
      expect(result.current.itemRuns[0].delivery?.status).toBe("delivered")
      expect(result.current.selectedRun?.delivery?.status).toBe("delivered")
      rerender({ stored: settled, live: queued })
      expect(result.current.selectedRun?.delivery?.status).toBe("delivered")
      const resent = { ...queued, delivery: { ...queued.delivery!, resendCount: 1 } }
      rerender({ stored: settled, live: resent })
      expect(result.current.selectedRun?.delivery?.status).toBe("queued")
    }
  )

  it("preserves per-channel progress while another notification is still queued", () => {
    const delivery = queued.delivery!
    const both = {
      ...delivery,
      channels: [
        ...delivery.channels,
        { ...delivery.channels[0], targetId: "b", outboundJobId: "job2" },
      ],
    }
    const partial = settledDelivery(both, new Map([["job", sent]]))
    const { result } = renderHook(() =>
      useSchedulerHistory({
        ...history,
        executions: [{ ...queued, delivery: partial }],
        scopedRuns: [toUnifiedFromTaskExecution({ ...queued, delivery: both })],
      })
    )
    expect(result.current.selectedRun?.delivery?.channels.map((channel) => channel.status)).toEqual(
      ["delivered", "queued"]
    )
  })

  it("reopens the same deep link without flashing the old result during the new read", async () => {
    const pending = Promise.withResolvers<TaskExecution | undefined>()
    read.mockResolvedValueOnce(settled).mockReturnValueOnce(pending.promise)
    const { result, rerender } = renderHook(
      (runId: string | null) => useSchedulerHistory({ ...history, runId }),
      { initialProps: history.runId as string | null }
    )
    await waitFor(() => expect(result.current.selectedRun?.unifiedId).toBe(history.runId))
    rerender(null)
    rerender(history.runId)
    expect(read).toHaveBeenCalledTimes(2)
    expect(result.current.selectedRun).toBeNull()
    await act(async () => pending.resolve(undefined))
    expect(result.current.selectedRun).toBeNull()
  })

  it("stops polling a running deep link that belongs to a different item", async () => {
    jest.useFakeTimers()
    mockHost = "remote"
    read.mockResolvedValue(makeTaskExecution({ id: "old", taskId: "other", status: "running" }))
    const { result, unmount } = renderHook(() => useSchedulerHistory(history))
    try {
      await act(async () => jest.advanceTimersByTimeAsync(RECENT_RUN_REFRESH_INTERVAL_MS))
      expect(result.current.selectedRun).toBeNull()
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
      jest.useRealTimers()
    }
  })

  it("refreshes a deep link outside both history windows after the owner accepts a resend", async () => {
    mockHost = "remote"
    read
      .mockResolvedValueOnce({
        ...queued,
        delivery: settledDelivery(
          queued.delivery!,
          new Map([["job", { ...sent, status: "deadlettered" }]])
        ),
      })
      .mockResolvedValueOnce({ ...settled, delivery: { ...settled.delivery, resendCount: 1 } })
    const { result } = renderHook(() => useSchedulerHistory(history))
    await waitFor(() => expect(result.current.selectedRun?.delivery?.status).toBe("failed"))
    await act(async () => result.current.refreshSelectedRun())
    expect(result.current.selectedRun?.delivery?.status).toBe("delivered")
    expect(result.current.selectedRun?.delivery?.resendCount).toBe(1)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("updates both paired page and detail from the new owner snapshot", async () => {
    mockHost = "remote"
    const row = makeTaskExecution({ id: "old", taskId: "t1", status: "running" })
    const initial = toUnifiedFromTaskExecution(row)
    const settled = toUnifiedFromTaskExecution({
      ...row,
      status: "completed",
      delivery: { status: "delivered", eventType: "complete", channels: [], updatedAt: 100 },
    })
    const { result, rerender } = renderHook(
      ({ snapshot }) =>
        useSchedulerHistory({ ...history, executions: [row], scopedRuns: [snapshot] }),
      { initialProps: { snapshot: initial } }
    )
    expect(result.current.selectedRun?.status).toBe("running")
    rerender({ snapshot: settled })
    expect(result.current.selectedRun?.delivery?.status).toBe("delivered")
    expect(result.current.itemRuns[0].status).toBe("succeeded")
    expect(read).not.toHaveBeenCalled()
  })

  it("refreshes an older paired execution outside the shared snapshot until it settles", async () => {
    jest.useFakeTimers()
    mockHost = "remote"
    const row = makeTaskExecution({ id: "old", taskId: "t1", status: "completed" })
    const queued = {
      ...row,
      delivery: {
        status: "queued" as const,
        eventType: "complete" as const,
        channels: [],
        updatedAt: 1,
      },
    }
    read.mockResolvedValueOnce(queued).mockResolvedValueOnce({
      ...row,
      delivery: { ...queued.delivery, status: "delivered", updatedAt: 2 },
    })
    const { result, unmount } = renderHook(() =>
      useSchedulerHistory({ ...history, executions: [queued] })
    )
    try {
      await act(async () => {})
      expect(result.current.selectedRun?.delivery?.status).toBe("queued")
      await act(async () => {
        await jest.advanceTimersByTimeAsync(RECENT_RUN_REFRESH_INTERVAL_MS)
      })
      expect(result.current.selectedRun?.delivery?.status).toBe("delivered")
      expect(result.current.itemRuns[0].delivery?.status).toBe("delivered")
      await act(async () => {
        await jest.advanceTimersByTimeAsync(RECENT_RUN_REFRESH_INTERVAL_MS)
      })
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      unmount()
      jest.useRealTimers()
    }
  })

  it("drops a deep-linked run on account reactivation before the new read finishes", async () => {
    const pending = Promise.withResolvers<TaskExecution | null>()
    read.mockResolvedValueOnce(settled).mockReturnValue(pending.promise)
    const { result, unmount } = renderHook(() => useSchedulerHistory(history))
    try {
      await waitFor(() => expect(result.current.selectedRun?.delivery?.status).toBe("delivered"))
      act(() => {
        activateAccountDatabase("history-switch")
        clearAccountDatabaseSelection()
      })
      expect(result.current.selectedRun).toBeNull()
      expect(read).toHaveBeenCalledTimes(2)
      await act(async () => pending.resolve(null))
      expect(result.current.selectedRun).toBeNull()
    } finally {
      unmount()
    }
  })

  it("drops the local queued detail when the same run is selected on a different host", async () => {
    const initial = useSchedulerStore.getState()
    const remote = Promise.withResolvers<TaskExecution>()
    read.mockResolvedValue(queued)
    const { result, unmount } = renderHook(() => useSchedulerHistory(history))
    try {
      await waitFor(() => expect(result.current.selectedRun?.delivery?.status).toBe("queued"))
      mockHost = "remote"
      read.mockReturnValue(remote.promise)
      act(() => useSchedulerStore.setState({ hostRevision: initial.hostRevision + 1 }))
      expect(result.current.selectedRun).toBeNull()
      await act(async () => remote.resolve(settled))
      expect(result.current.selectedRun?.delivery?.status).toBe("delivered")
    } finally {
      unmount()
      useSchedulerStore.setState(initial)
    }
  })

  describe("local history outside the recent snapshot", () => {
    const fixture = createDbTestFixture()
    beforeAll(fixture.initialize)
    beforeEach(fixture.restore)
    beforeEach(() => {
      const { localDataSource } = jest.requireActual<
        typeof import("@/lib/scheduler/scheduler-data-source")
      >("@/lib/scheduler/scheduler-data-source")
      read.mockImplementation((id: string) => localDataSource.getExecution(id))
    })
    afterAll(fixture.dispose)

    it("tracks a manually retried local job on an older selected page without polling", async () => {
      await schedulerDb.createTask(makeScheduledTask({ id: queued.taskId }))
      await getDb().outboundQueue.add({ ...sent, status: "deadlettered" })
      await schedulerDb.createExecution(queued)
      const { result, unmount } = renderHook(() =>
        useSchedulerHistory({ ...history, executions: [deadlettered] })
      )
      try {
        await waitFor(() => expect(result.current.selectedRun?.delivery?.status).toBe("failed"))
        await act(async () => {
          await retryOutboundJob("job", "deadlettered")
        })
        await waitFor(() => expect(result.current.selectedRun?.delivery?.status).toBe("queued"))
        expect(result.current.itemRuns[0].delivery?.status).toBe("queued")
        await act(async () => markSent("job"))
        await waitFor(() => expect(result.current.selectedRun?.delivery?.status).toBe("delivered"))
        expect(result.current.itemRuns[0].delivery?.status).toBe("delivered")
      } finally {
        unmount()
      }
    })

    it.each([
      ["sent", "delivered", false],
      ["deadlettered", "failed", true],
    ] as const)("retains %s when the queue is cleaned up", async (status, expected, compact) => {
      const db = getDb()
      await schedulerDb.createTask(makeScheduledTask({ id: queued.taskId }))
      await db.outboundQueue.add({ ...sent, status })
      await schedulerDb.createExecution(queued)
      if (compact) await db.scheduledTaskRuns.delete(queued.id)
      expect((await schedulerDb.getExecution(queued.id))?.delivery?.status).toBe("queued")
      const { result, unmount } = renderHook(() =>
        useSchedulerHistory({ ...history, executions: compact ? [] : [queued] })
      )
      try {
        await waitFor(() => expect(result.current.selectedRun?.delivery?.status).toBe(expected))
        await act(async () => {
          expect(await sweepTerminalOutboundRows({ now: sent.createdAt + 15 * 86400000 })).toBe(1)
        })
        expect((await schedulerDb.getExecution(queued.id))?.delivery?.status).toBe(expected)
        await waitFor(() => expect(result.current.selectedRun?.delivery?.status).toBe(expected))
        if (!compact) expect(result.current.itemRuns[0].delivery?.status).toBe(expected)
      } finally {
        unmount()
      }
    })
  })

  it("reads a deep linked history row by id and never displays a different task's page", async () => {
    read.mockResolvedValueOnce(makeTaskExecution({ id: "old", taskId: "t1" }))
    const { result } = renderHook(() => useSchedulerHistory(history))
    await waitFor(() => expect(result.current.selectedRun?.unifiedId).toBe("app:old"))
    expect(read).toHaveBeenCalledWith("old")
    expect(result.current.itemRuns).toEqual([])
    expect(history.selectTask).toHaveBeenCalledWith("t1")
  })

  it("does not attach an execution from another task to the selected detail", async () => {
    read.mockResolvedValueOnce(makeTaskExecution({ id: "old", taskId: "other" }))
    const { result } = renderHook(() => useSchedulerHistory(history))
    await act(async () => {
      await Promise.resolve()
    })
    expect(read).toHaveBeenCalledWith("old")
    expect(result.current.selectedRun).toBeNull()
  })

  it("reads the synthetic queue's audit stream without issuing any task history query", async () => {
    const queue = item("connector", "outbound:queue")
    const audit = {
      unifiedId: "connector:a",
      kind: "connector" as const,
      itemUnifiedId: queue.unifiedId,
      itemName: "audit",
      status: "failed" as const,
      startedAt: 12,
      origin: { tableName: "connectorAudit", nativeId: "a" },
    }
    const { result } = renderHook(() =>
      useSchedulerHistory({
        ...history,
        selectedItem: queue,
        scopedRuns: [audit],
        scopedItemIds: new Set([queue.unifiedId]),
        runId: audit.unifiedId,
      })
    )
    expect(result.current.itemRuns).toEqual([audit])
    expect(history.selectTask).toHaveBeenCalledWith(null)
    expect(read).not.toHaveBeenCalled()
    expect(readLocal).not.toHaveBeenCalled()
  })

  it.each(["account", "host", "remote round trip"])(
    "retires the open draft before a viewport handoff when ownership changes (%s)",
    async (change) => {
      const initial = useSchedulerStore.getState()
      const { result, rerender, unmount } = renderHook(({ active }) => useSchedulerDraft(active), {
        initialProps: { active: true },
      })
      try {
        await act(async () => result.current.openDraft({ name: "Private" }, "Private summary"))
        expect(result.current.showCreateSheet).toBe(true)
        act(() => {
          if (change === "account") {
            activateAccountDatabase("draft-switch")
            clearAccountDatabaseSelection()
          } else if (change === "remote round trip") {
            setActiveRemoteTransport(new WebStubTransport())
            setActiveRemoteTransport(null)
          } else {
            useSchedulerStore.setState({ hostRevision: initial.hostRevision + 1 })
          }
        })
        expect(result.current.showCreateSheet).toBe(false)
        expect(result.current.createDraft).toBeNull()
        rerender({ active: false })
        expect(consumeScheduledTaskDraft()).toBeNull()
        rerender({ active: true })
        act(() => result.current.setShowCreateSheet(true))
        expect(result.current.showCreateSheet).toBe(true)
        expect(result.current.createDraft).toBeNull()
      } finally {
        unmount()
        useSchedulerStore.setState(initial)
        consumeScheduledTaskDraft()
      }
    }
  )

  it("does not re-stage the old prompt when activation changes during the viewport commit", async () => {
    const { result, rerender, unmount } = renderHook(
      ({ active }) => {
        const draft = useSchedulerDraft(active)
        useLayoutEffect(() => {
          if (!active) activateAccountDatabase("draft-during-handoff")
        }, [active])
        return draft
      },
      { initialProps: { active: true } }
    )
    try {
      await act(async () => result.current.openDraft({ name: "Private" }))
      rerender({ active: false })
      expect(consumeScheduledTaskDraft()).toBeNull()
    } finally {
      unmount()
      clearAccountDatabaseSelection()
    }
  })

  it("does not reopen a draft that the receiving viewport has already closed", async () => {
    stageScheduledTaskDraft({ name: "Composer" })
    const { result, rerender } = renderHook(
      ({ compact }) => ({
        desktop: useSchedulerDraft(!compact),
        mobile: useSchedulerDraft(compact),
      }),
      { initialProps: { compact: false } }
    )
    await waitFor(() => expect(result.current.desktop.createDraft?.input.name).toBe("Composer"))
    rerender({ compact: true })
    await waitFor(() => expect(result.current.mobile.createDraft?.input.name).toBe("Composer"))
    act(() => result.current.mobile.setShowCreateSheet(false))
    rerender({ compact: false })
    expect(result.current.desktop.showCreateSheet).toBe(false)
    expect(result.current.desktop.createDraft).toBeNull()
  })

  it("consumes only on the final viewport and retires the draft on close", async () => {
    stageScheduledTaskDraft({ name: "Composer" })
    const { result, rerender } = renderHook(({ active }) => useSchedulerDraft(active), {
      initialProps: { active: false },
    })
    expect(result.current.showCreateSheet).toBe(false)
    rerender({ active: true })
    await waitFor(() => expect(result.current.createDraft?.input.name).toBe("Composer"))
    rerender({ active: false })
    rerender({ active: true })
    await waitFor(() => expect(result.current.createDraft?.input.name).toBe("Composer"))
    act(() => result.current.setShowCreateSheet(false))
    act(() => result.current.setShowCreateSheet(true))
    expect(result.current.createDraft).toBeNull()
  })
})
