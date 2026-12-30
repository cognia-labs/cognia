import "fake-indexeddb/auto"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { createAppSource, createPluginTaskSource } from "@/lib/scheduler/sources/app-source"
import { createConnectorSource } from "@/lib/scheduler/sources/connector-source"
import { makeTaskExecution } from "@/lib/storybook/fixtures/scheduler"

/**
 * Tests for unified recent-run mapping and registry aggregation.
 */

import {
  toUnifiedFromTaskExecution,
  toUnifiedFromWorkflowRun,
  toUnifiedFromBackupHistory,
  toUnifiedFromAudit,
  RECENT_RUN_REFRESH_INTERVAL_MS,
  useUnifiedRecentRuns,
  type UseUnifiedRecentRunsOptions,
} from "./use-unified-recent-runs"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { TaskExecution } from "@/types/scheduler"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import type { BackupHistoryRow } from "@/lib/db/backup-history"
import type { ConnectorAuditRow } from "@/lib/db/connector-types"
import { createSchedulerSourceRegistry } from "@/lib/scheduler/sources/registry"
import type { ScheduledItemSource } from "@/lib/scheduler/sources/types"
import { pairedSchedulerDataSource } from "@/lib/scheduler/scheduler-data-source"

describe("toUnifiedFromTaskExecution", () => {
  const baseExec: TaskExecution = {
    id: "exec-1",
    taskId: "task-1",
    taskName: "Daily summary",
    taskType: "chat",
    status: "completed",
    retryAttempt: 0,
    startedAt: new Date("2026-05-10T09:00:00Z"),
    completedAt: new Date("2026-05-10T09:00:05Z"),
    duration: 5_000,
    input: { prompt: "hi" },
    output: { reply: "ok" },
    logs: [
      {
        id: "l-1",
        timestamp: new Date("2026-05-10T09:00:01Z"),
        level: "info",
        message: "started",
      },
    ],
  }

  it("maps a completed app-kind task execution", () => {
    const run = toUnifiedFromTaskExecution(baseExec)
    expect(run.kind).toBe("app")
    expect(run.unifiedId).toBe("app:exec-1")
    expect(run.itemUnifiedId).toBe("app:task-1")
    expect(run.status).toBe("succeeded")
    expect(run.startedAt).toBe(baseExec.startedAt.getTime())
    expect(run.finishedAt).toBe(baseExec.completedAt!.getTime())
    expect(run.durationMs).toBe(5_000)
    expect(run.logs).toHaveLength(1)
    expect(run.logs![0]).toMatchObject({ level: "info", message: "started" })
  })

  it("carries the execution's trigger provenance through", () => {
    expect(
      toUnifiedFromTaskExecution({ ...baseExec, triggerSource: "backfill" }).triggerSource
    ).toBe("backfill")
    expect(toUnifiedFromTaskExecution(baseExec).triggerSource).toBeUndefined()
  })

  it("routes connection:* task types to the connector kind", () => {
    const run = toUnifiedFromTaskExecution({
      ...baseExec,
      id: "exec-conn",
      taskType: "connection:scheduled:digest",
    })
    expect(run.kind).toBe("connector")
    expect(run.unifiedId).toBe("connector:exec-conn")
    expect(run.itemUnifiedId).toBe("connector:task-1")
  })

  it("collapses pending and running statuses both to 'running'", () => {
    expect(toUnifiedFromTaskExecution({ ...baseExec, status: "pending" }).status).toBe("running")
    expect(toUnifiedFromTaskExecution({ ...baseExec, status: "running" }).status).toBe("running")
  })

  it("emits an error block when the execution failed", () => {
    const run = toUnifiedFromTaskExecution({
      ...baseExec,
      status: "failed",
      error: "boom",
    })
    expect(run.status).toBe("failed")
    expect(run.error).toEqual({ message: "boom" })
  })

  it("leaves finishedAt / durationMs undefined when the run is still in flight", () => {
    const run = toUnifiedFromTaskExecution({
      ...baseExec,
      status: "running",
      completedAt: undefined,
      duration: undefined,
    })
    expect(run.finishedAt).toBeUndefined()
    expect(run.durationMs).toBeUndefined()
  })
})

describe("toUnifiedFromWorkflowRun", () => {
  const baseRow: WorkflowRunRow = {
    id: "wf-run-1",
    workflowId: "wf-1",
    status: "succeeded",
    triggerKind: "trigger.cron",
    triggerPayload: { cron: "0 9 * * *" },
    startedAt: 1_700_000_000_000,
    completedAt: 1_700_000_001_500,
    workflowSnapshot: { id: "wf-1", name: "Test workflow", nodes: [], edges: [] } as never,
  }

  it("maps a succeeded workflow run with computed duration", () => {
    const run = toUnifiedFromWorkflowRun(baseRow)
    expect(run.kind).toBe("workflow")
    expect(run.unifiedId).toBe("workflow:wf-run-1")
    expect(run.itemUnifiedId).toBe("workflow:wf-1")
    expect(run.itemName).toBe("Test workflow")
    expect(run.status).toBe("succeeded")
    expect(run.durationMs).toBe(1_500)
  })

  it("surfaces error block when the run failed", () => {
    const run = toUnifiedFromWorkflowRun({
      ...baseRow,
      status: "failed",
      error: { message: "Step blew up", code: "timeout" },
    })
    expect(run.status).toBe("failed")
    expect(run.error).toMatchObject({ message: "Step blew up", code: "timeout" })
  })

  it("collapses waiting + pending + paused into 'running' for the UI", () => {
    for (const s of ["waiting", "pending", "paused"] as const) {
      expect(toUnifiedFromWorkflowRun({ ...baseRow, status: s }).status).toBe("running")
    }
  })

  it("falls back to the workflowId when the snapshot has no name", () => {
    expect(
      toUnifiedFromWorkflowRun({
        ...baseRow,
        workflowSnapshot: { id: "wf-1", nodes: [], edges: [] } as never,
      }).itemName
    ).toBe("wf-1")
  })
})

describe("toUnifiedFromBackupHistory", () => {
  const baseRow: BackupHistoryRow = {
    id: "bh-1",
    completedAt: 1_700_000_000_000,
    type: "auto",
    success: true,
    encryption: "auto-key",
    sizeBytes: 1234,
    filename: "backup-2026.json",
    schemaVersion: 3,
  }

  it("maps a successful backup row", () => {
    const run = toUnifiedFromBackupHistory(baseRow)
    expect(run.kind).toBe("backup")
    expect(run.unifiedId).toBe("backup:bh-1")
    expect(run.itemUnifiedId).toBe("backup:default")
    expect(run.status).toBe("succeeded")
    expect(run.itemName).toBe("backup-2026.json")
    expect(run.error).toBeUndefined()
  })

  it("emits a failure run with the recorded error message", () => {
    const run = toUnifiedFromBackupHistory({
      ...baseRow,
      success: false,
      errorMessage: "disk full",
    })
    expect(run.status).toBe("failed")
    expect(run.error?.message).toBe("disk full")
  })

  it("falls back to a generic name when the filename is missing", () => {
    expect(toUnifiedFromBackupHistory({ ...baseRow, filename: undefined }).itemName).toBe("Backup")
  })
})

describe("useUnifiedRecentRuns", () => {
  async function readFirstWindow(options: UseUnifiedRecentRunsOptions) {
    const { result, unmount } = renderHook(() => useUnifiedRecentRuns(options))
    try {
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      return result.current
    } finally {
      unmount()
    }
  }

  it("includes runs from a registered source without changing the hook", async () => {
    const registry = createSchedulerSourceRegistry()
    const run = {
      unifiedId: "app:fake-run",
      kind: "app",
      itemUnifiedId: "app:fake-item",
      itemName: "Fake item",
      status: "succeeded",
      startedAt: 100,
      origin: { nativeId: "fake-run" },
    } as const
    const source = {
      kind: "app",
      listRuns: jest.fn().mockResolvedValue([run]),
    } as unknown as ScheduledItemSource
    registry.register(source)

    expect((await readFirstWindow({ registry })).runs).toEqual([run])
    expect(source.listRuns).toHaveBeenCalledWith(20)
  })

  it("keeps healthy source results when another source fails", async () => {
    const registry = createSchedulerSourceRegistry()
    const run = {
      unifiedId: "app:healthy",
      kind: "app",
      itemUnifiedId: "app:item",
      itemName: "Healthy",
      status: "succeeded",
      startedAt: 100,
      origin: { nativeId: "healthy" },
    } as const
    registry.register({
      kind: "app",
      listRuns: async () => [run],
    } as unknown as ScheduledItemSource)
    registry.register({
      kind: "plugin",
      listRuns: async () => Promise.reject(new Error("unavailable")),
    } as unknown as ScheduledItemSource)

    const { runs, errors } = await readFirstWindow({ registry })
    expect(runs).toEqual([run])
    expect(errors.plugin).toEqual(new Error("unavailable"))
  })

  it("keeps the connector history pending until both its task and audit feeds answer", async () => {
    const registry = createSchedulerSourceRegistry()
    const audit = Promise.withResolvers<[]>()
    const sharedTaskRuns = jest.fn().mockResolvedValue([])
    registry.register({
      kind: "app",
      sharedTaskRuns,
      sharedRunsLive: false,
    } as unknown as ScheduledItemSource)
    registry.register({
      kind: "connector",
      sharedTaskRuns,
      sharedRunsLive: false,
      listExtraRuns: () => audit.promise,
    } as unknown as ScheduledItemSource)
    const { result, unmount } = renderHook(() => useUnifiedRecentRuns({ registry }))
    try {
      await waitFor(() => expect(result.current.updatedAt.app).toEqual(expect.any(Number)))
      expect(result.current.isLoading).toBe(true)
      expect(result.current.updatedAt.connector).toBeUndefined()
      await act(async () => audit.resolve([]))
      expect(result.current.updatedAt.connector).toEqual(expect.any(Number))
      expect(result.current.isLoading).toBe(false)
    } finally {
      unmount()
    }
  })

  it("uses one local read for app, plugin and connector tasks while preserving the audit feed", async () => {
    const registry = createSchedulerSourceRegistry()
    const sharedTaskRuns = jest.fn(async () =>
      ["app", "plugin", "connector"].map((kind) => ({
        unifiedId: kind + ":1",
        kind,
        itemUnifiedId: kind + ":t1",
        startedAt: 123,
        status: "succeeded",
      }))
    )
    const listRuns = jest.fn(async () => [])
    const listExtraRuns = jest.fn(async () => [
      { kind: "connector", unifiedId: "connector:audit", startedAt: 120 },
    ])
    for (const kind of ["app", "plugin", "connector"])
      registry.register({
        kind,
        sharedTaskRuns,
        listRuns,
        ...(kind === "connector" ? { listExtraRuns } : {}),
      } as unknown as ScheduledItemSource)
    const { runs: rows } = await readFirstWindow({ registry, limit: 200, coverSince: 100 })
    expect(sharedTaskRuns).toHaveBeenCalledTimes(1)
    expect(sharedTaskRuns).toHaveBeenCalledWith(200, 100)
    expect(listRuns).not.toHaveBeenCalled()
    expect(rows.map((run) => run.unifiedId).sort()).toEqual([
      "app:1",
      "connector:1",
      "connector:audit",
      "plugin:1",
    ])
  })

  it("coalesces slow polls and clears only recovered source errors on retry", async () => {
    jest.useFakeTimers()
    const registry = createSchedulerSourceRegistry()
    let resolve!: (rows: unknown[]) => void
    const slow = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r
          })
      )
      .mockResolvedValue([])
    const flaky = jest.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue([])
    registry.register({ kind: "app", listRuns: slow } as unknown as ScheduledItemSource)
    registry.register({ kind: "plugin", listRuns: flaky } as unknown as ScheduledItemSource)
    const { result, unmount } = renderHook(() => useUnifiedRecentRuns({ registry }))
    try {
      await act(async () => {
        await Promise.resolve()
      })
      expect(result.current.errors.plugin).toBeInstanceOf(Error)
      expect(result.current.isLoading).toBe(true)
      await act(async () => {
        jest.advanceTimersByTime(3 * RECENT_RUN_REFRESH_INTERVAL_MS)
      })
      expect(slow).toHaveBeenCalledTimes(1)
      await act(async () => {
        resolve([])
      })
      expect(result.current.isLoading).toBe(false)
      await act(async () => {
        result.current.refresh()
      })
      expect(result.current.errors.plugin).toBeUndefined()
      expect(result.current.updatedAt.plugin).toEqual(expect.any(Number))
    } finally {
      unmount()
      jest.useRealTimers()
    }
  })

  it("refreshes registered run sources while the scheduler page remains mounted", async () => {
    jest.useFakeTimers()
    const registry = createSchedulerSourceRegistry()
    const listRuns = jest.fn(async () => [])
    registry.register({ kind: "app", listRuns } as unknown as ScheduledItemSource)
    const { unmount } = renderHook(() => useUnifiedRecentRuns({ registry }))

    await act(async () => {
      await Promise.resolve()
    })
    expect(listRuns).toHaveBeenCalledTimes(1)
    await act(async () => {
      jest.advanceTimersByTime(RECENT_RUN_REFRESH_INTERVAL_MS)
      await Promise.resolve()
    })
    expect(listRuns).toHaveBeenCalledTimes(2)
    unmount()
    jest.useRealTimers()
  })

  it("loads every run within a since time window without truncating older failures at 200 rows (WTA-07)", async () => {
    const now = new Date(2026, 11, 10, 12, 0, 0).getTime()
    const windowStart = now - 13 * 24 * 60 * 60 * 1000
    const all = [
      ...Array.from({ length: 205 }, (_, index) => ({
        unifiedId: `workflow:ok-${index}`,
        kind: "workflow" as const,
        itemUnifiedId: "workflow:wf-busy:cron-1",
        itemName: "Busy",
        status: "succeeded" as const,
        startedAt: now - index * 1_000,
        origin: { tableName: "workflowRuns", nativeId: `ok-${index}` },
      })),
      {
        unifiedId: "workflow:older-fail",
        kind: "workflow" as const,
        itemUnifiedId: "workflow:wf-quiet:cron-2",
        itemName: "Quiet",
        status: "failed" as const,
        startedAt: now - 24 * 60 * 60 * 1000,
        origin: { tableName: "workflowRuns", nativeId: "older-fail" },
      },
      {
        unifiedId: "workflow:outside-window",
        kind: "workflow" as const,
        itemUnifiedId: "workflow:wf-quiet:cron-2",
        itemName: "Quiet",
        status: "failed" as const,
        startedAt: windowStart - 1_000,
        origin: { tableName: "workflowRuns", nativeId: "outside-window" },
      },
    ]
    const registry = createSchedulerSourceRegistry()
    registry.register({
      kind: "workflow",
      listRuns: jest.fn(async (_limit, opts?: { since?: number }) =>
        opts?.since !== undefined
          ? all.filter((r) => r.startedAt >= opts.since!)
          : all.slice(0, _limit)
      ),
    } as unknown as ScheduledItemSource)

    const { runs: loaded } = await readFirstWindow({ registry, since: windowStart })
    expect(loaded).toHaveLength(206)
    expect(loaded.some((r) => r.unifiedId === "workflow:older-fail")).toBe(true)
    expect(loaded.some((r) => r.unifiedId === "workflow:outside-window")).toBe(false)

    // With coverSince + limit, every run inside the 14-day window AND older
    // infrequent runs (e.g. a monthly schedule) are preserved together.
    const { runs: covered } = await readFirstWindow({
      registry,
      limit: 200,
      coverSince: windowStart,
    })
    expect(covered).toHaveLength(206)
    const quietRegistry = createSchedulerSourceRegistry()
    quietRegistry.register({
      kind: "workflow",
      listRuns: jest.fn(async (lim, opts?: { since?: number }) =>
        opts?.since !== undefined
          ? all.filter((r) => r.startedAt >= opts.since!)
          : [all.at(-1)!].slice(0, lim)
      ),
    } as unknown as ScheduledItemSource)
    const { runs: coveredWithMonthly } = await readFirstWindow({
      registry: quietRegistry,
      limit: 50,
      coverSince: windowStart,
    })
    expect(coveredWithMonthly.some((r) => r.unifiedId === "workflow:older-fail")).toBe(true)
    expect(coveredWithMonthly.some((r) => r.unifiedId === "workflow:outside-window")).toBe(true)
  })
})

describe("toUnifiedFromAudit", () => {
  const baseRow: ConnectorAuditRow = {
    id: "audit-1",
    adapterId: "adapter-tg",
    kind: "delivery.success",
    at: 1_700_000_000_000,
    conversationKey: "tg:42",
    idempotencyKey: "idem-1",
  }

  it("maps a delivery.success row to a succeeded connector run", () => {
    const run = toUnifiedFromAudit(baseRow)
    expect(run.kind).toBe("connector")
    expect(run.unifiedId).toBe("connector:audit-1")
    expect(run.itemUnifiedId).toBe("connector:outbound:queue")
    expect(run.itemName).toBe("adapter-tg")
    expect(run.status).toBe("succeeded")
    expect(run.error).toBeUndefined()
  })

  it("maps delivery.error + deadlettered to failed with an error block", () => {
    const errRun = toUnifiedFromAudit({
      ...baseRow,
      id: "audit-err",
      kind: "delivery.error",
      reason: "network",
      message: "timeout",
    })
    expect(errRun.status).toBe("failed")
    expect(errRun.error).toMatchObject({ code: "network", message: "timeout" })

    const dlRun = toUnifiedFromAudit({ ...baseRow, id: "audit-dl", kind: "delivery.deadlettered" })
    expect(dlRun.status).toBe("failed")
  })

  it("treats rate_limit + circuit + downgrade events as 'skipped' (non-failures)", () => {
    for (const k of [
      "rate_limit.tripped",
      "circuit.opened",
      "circuit.half_opened",
      "circuit.closed",
      "delivery.downgraded",
    ] as const) {
      expect(toUnifiedFromAudit({ ...baseRow, kind: k }).status).toBe("skipped")
    }
  })

  it("keeps inbound receipt informational in the outbound queue", () => {
    expect(toUnifiedFromAudit({ ...baseRow, kind: "inbound.received" }).status).toBe("skipped")
  })
})

it("polls a paired snapshot once across both kinds and reuses the window when unchanged", async () => {
  jest.useFakeTimers()
  const registry = createSchedulerSourceRegistry()
  const records = [
    ...Array.from({ length: 200 }, (_, i) =>
      makeTaskExecution({ id: "ok-" + i, taskType: "chat" })
    ),
    makeTaskExecution({ id: "older", taskType: "chat", status: "failed" }),
    makeTaskExecution({ id: "plugin", taskType: "plugin" }),
    makeTaskExecution({ id: "other-host", taskType: "connection:scheduled:digest" }),
  ]
  const getRunSnapshot = jest.fn().mockResolvedValue(records)
  const data = Object.assign(Object.create(pairedSchedulerDataSource), {
    getRunSnapshot,
    getRecentExecutionsMatching: jest.fn().mockResolvedValue([]),
    getExecutionsSince: jest.fn().mockResolvedValue([]),
  })
  const deps = { dataSource: () => data }
  registry.register(createAppSource(deps))
  registry.register(createPluginTaskSource(deps))
  const { result, unmount } = renderHook(() =>
    useUnifiedRecentRuns({ registry, limit: 10, coverSince: 0 })
  )
  try {
    await act(async () => {})
    expect(getRunSnapshot).toHaveBeenCalledTimes(1)
    expect(getRunSnapshot).toHaveBeenCalledWith(10, 0)
    expect(data.getExecutionsSince).not.toHaveBeenCalled()
    expect(data.getRecentExecutionsMatching).not.toHaveBeenCalled()
    const initial = result.current.runs
    expect(initial).toHaveLength(202)
    expect(initial.find((x) => x.unifiedId === "app:older")?.status).toBe("failed")
    expect(initial.find((x) => x.unifiedId === "plugin:plugin")).toBeDefined()
    await act(async () => {
      await jest.advanceTimersByTimeAsync(RECENT_RUN_REFRESH_INTERVAL_MS)
    })
    expect(getRunSnapshot).toHaveBeenCalledTimes(2)
    expect(result.current.runs).toBe(initial)
    getRunSnapshot.mockResolvedValueOnce(records.slice(0, 10))
    await act(async () => {
      await jest.advanceTimersByTimeAsync(RECENT_RUN_REFRESH_INTERVAL_MS)
    })
    expect(result.current.runs).toHaveLength(10)
    unmount()
    await jest.advanceTimersByTimeAsync(RECENT_RUN_REFRESH_INTERVAL_MS)
    expect(getRunSnapshot).toHaveBeenCalledTimes(3)
  } finally {
    unmount()
    jest.useRealTimers()
  }
})

it("shares a live Dexie read across all three local task sources and releases it on unmount", async () => {
  await schedulerDb.clearAll()
  const registry = createSchedulerSourceRegistry()
  registry.register(createAppSource())
  registry.register(createPluginTaskSource())
  registry.register(createConnectorSource())
  const read = jest.spyOn(
    Object.getPrototypeOf(schedulerDb) as typeof schedulerDb,
    "getRunSnapshot"
  )
  const { result, unmount } = renderHook(() =>
    useUnifiedRecentRuns({ registry, limit: 10, coverSince: 0 })
  )
  try {
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.errors).toEqual({})
    expect(read).toHaveBeenCalledTimes(1)
    let expected = 0
    for (const taskType of ["chat", "connection:scheduled:digest", "plugin"] as const) {
      await act(async () =>
        schedulerDb.createExecution(makeTaskExecution({ id: taskType, taskType }))
      )
      expected++
      await waitFor(() => expect(result.current.runs).toHaveLength(expected))
      expect(read).toHaveBeenCalledTimes(expected + 1)
    }
    expect(result.current.runs.map((row) => row.kind).sort()).toEqual([
      "app",
      "connector",
      "plugin",
    ])
    unmount()
    await schedulerDb.clearAll()
    expect(read).toHaveBeenCalledTimes(4)
  } finally {
    unmount()
    read.mockRestore()
    await schedulerDb.clearAll()
  }
})

it("marks the current window incomplete immediately after an explicit refresh", async () => {
  const registry = createSchedulerSourceRegistry()
  let finish!: () => void
  const listRuns = jest
    .fn()
    .mockResolvedValueOnce([])
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([])
        })
    )
  registry.register({ kind: "app", listRuns } as unknown as ScheduledItemSource)
  const { result } = renderHook(() => useUnifiedRecentRuns({ registry }))
  await waitFor(() => expect(result.current.isLoading).toBe(false))
  act(() => result.current.refresh())
  expect(result.current.isLoading).toBe(true)
  await act(async () => finish())
  expect(result.current.isLoading).toBe(false)
})
