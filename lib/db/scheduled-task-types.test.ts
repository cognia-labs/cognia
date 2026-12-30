/** @jest-environment jsdom */
/**
 * The scheduler's stored row shapes.
 *
 * The check that earns its keep here is index-vs-shape. Dexie silently ignores
 * an index whose keyPath is never present on a row, and the query that needed
 * it then returns nothing rather than erroring, so a schema index without a
 * matching field is a lookup that quietly answers "none". Both of this table's
 * denormalized discriminators exist precisely to be indexed, which makes that
 * failure mode the likely one.
 */

import "fake-indexeddb/auto"
import { CogniaDB } from "./schema"
import type { DBScheduledTask, DBTaskExecution } from "./scheduled-task-types"

const db = new CogniaDB("scheduler-row-shapes")
afterAll(() => db.delete())

function task(overrides: Partial<DBScheduledTask> = {}): DBScheduledTask {
  return {
    id: "task-1",
    name: "Morning digest",
    type: "chat",
    trigger: JSON.stringify({ type: "cron", cronExpression: "0 9 * * *" }),
    eventType: "",
    config: JSON.stringify({}),
    notification: JSON.stringify({}),
    createdBySource: "user",
    status: "active",
    nextRunAt: "2026-09-05T09:00:00.000Z",
    projectId: "proj-1",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  }
}

function execution(overrides: Partial<DBTaskExecution> = {}): DBTaskExecution {
  return {
    id: "run-1",
    taskId: "task-1",
    taskName: "Morning digest",
    taskType: "chat",
    status: "completed",
    retryAttempt: 0,
    scheduledFor: "2026-09-02T09:00:00.000Z",
    startedAt: "2026-09-02T09:00:00.000Z",
    logs: "[]",
    ...overrides,
  }
}

function indexedFields(table: "scheduledTasks" | "scheduledTaskRuns") {
  const { primKey, indexes } = db[table].schema
  return [primKey, ...indexes].flatMap((index) => index.keyPath ?? [])
}

describe("DBScheduledTask", () => {
  it("persists the task revision and missed run summary without new indexes", async () => {
    const state = {
      definitionRevision: "definition-2",
      expiredFromRevision: "definition-1",
      pluginSuspension: "definition-2",
      pluginRegistration: { id: "activation-b", previous: "activation-a" },
      monitorRevision: "monitor-3",
      intervalAnchorMs: Date.parse("2026-09-01T09:00:00Z"),
      consumedDependencies: { upstream: "run-4" },
      pendingManualCharges: ["runtime:admission-1"],
      missedSummary: {
        at: Date.parse("2026-09-04T09:30:00Z"),
        policy: "latest",
        missedCount: 3,
        missedCountIsLowerBound: true,
        replayedCount: 1,
        expiredCount: 0,
        skippedCount: 2,
        reason: "missed-run-coalesced",
      },
    } satisfies Partial<DBScheduledTask>
    const row = task(state)
    await db.scheduledTasks.put(row)
    expect(await db.scheduledTasks.get(row.id)).toMatchObject(state)
    for (const key of Object.keys(state)) expect(indexedFields("scheduledTasks")).not.toContain(key)
  })

  it("keeps a take-back watermark on a task without adding an index", () => {
    const takeBackLedger = {
      operationId: "take-1",
      nextRunAtMs: 1_925_123_400_000,
      runCount: 4,
      successCount: 3,
      failureCount: 1,
    }
    expect(JSON.parse(JSON.stringify(task({ takeBackLedger })))).toMatchObject({ takeBackLedger })
    expect(indexedFields("scheduledTasks")).not.toContain("takeBackLedger")
  })

  it("distinguishes explicit global placement from legacy unresolved rows without another index", () => {
    const resolved = task({ projectId: undefined, workspaceResolved: true })
    expect(JSON.parse(JSON.stringify(resolved))).toMatchObject({ workspaceResolved: true })
    expect(task({ projectId: undefined }).workspaceResolved).toBeUndefined()
    expect(indexedFields("scheduledTasks")).not.toContain("workspaceResolved")
  })

  it("carries every field the schema declares an index on", () => {
    const sample = task()
    for (const field of indexedFields("scheduledTasks")) {
      expect(sample).toHaveProperty(field, expect.anything())
    }
  })

  it("keeps both denormalized discriminators, because their sources are encrypted", () => {
    const indexed = indexedFields("scheduledTasks")
    // `trigger` and `createdBy` are JSON blobs inside the encrypted payload
    // after schema v219. Without these two columns an event lookup and a
    // per-source quota would each mean decrypting every row.
    expect(indexed).toContain("eventType")
    expect(indexed).toContain("createdBySource")
    expect(Object.keys(task())).toContain("eventType")
    expect(Object.keys(task())).toContain("createdBySource")
  })

  it("stores dates as ISO strings, so lexicographic order matches chronological", () => {
    // `[status+nextRunAt]` is range-queried by the overdue sweep, and that only
    // works because the values are fixed-width ISO-8601 rather than epoch
    // numbers or locale strings.
    const sample = task()
    for (const value of [sample.createdAt, sample.updatedAt, sample.nextRunAt]) {
      expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    }
  })
})

describe("DBTaskExecution", () => {
  it("keeps the admission and lease through a scheduled slot lookup", async () => {
    const state = {
      admissionId: "runtime:admission-1",
      runRevision: "attempt-2",
      originRunRevision: "attempt-1",
      leaseUntil: Date.parse("2026-09-02T09:01:00Z"),
      startNotificationClaimed: true,
      monitorRevision: "monitor-3",
      backfillBatchId: "batch-2",
      parked: true,
    } satisfies Partial<DBTaskExecution>
    const row = execution({ ...state, status: "running" })
    await db.scheduledTaskRuns.put(row)
    const stored = await db.scheduledTaskRuns
      .where("[taskId+scheduledFor]")
      .equals([row.taskId, row.scheduledFor!])
      .first()
    expect(stored).toMatchObject(state)
    for (const key of Object.keys(state))
      expect(indexedFields("scheduledTaskRuns")).not.toContain(key)
  })

  it("carries every field the schema declares an index on", () => {
    const sample = execution()
    for (const field of indexedFields("scheduledTaskRuns")) {
      expect(sample).toHaveProperty(field, expect.anything())
    }
  })

  it("keeps the terminal reason optional but present in the shape", () => {
    // It is what distinguishes "the host cannot run this" from "the executor
    // failed", and the run detail sheet has nothing else to show for a task
    // that never actually ran.
    expect(execution({ terminalReason: "unsupported-on-host" }).terminalReason).toBe(
      "unsupported-on-host"
    )
  })
})
