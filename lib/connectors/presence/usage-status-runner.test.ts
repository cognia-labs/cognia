/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

// Dexie clear/reseed in beforeEach can exceed the default 5s hook timeout
// under parallel-worker CPU contention (repo idiom for Dexie suites).
jest.setTimeout(30_000)

import Dexie from "dexie"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { getConnectorDeliveryGateway } from "@/lib/connectors/delivery-gateway"
import { createAdapterInstance, getAdapterInstance } from "@/lib/db/adapter-instances"
import { upsertSessionUsage } from "@/lib/db/session-usage"
import { hasTaskExecutor } from "@/lib/scheduler/task-scheduler"
import { ADAPTER_DISABLED_PRESENCE_TAG } from "@/lib/scheduler/connection-task-orphans"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import {
  PRESENCE_REFRESH_TASK_TYPE,
  installUsagePresenceHandlers,
  resolvePresenceConfig,
  runUsagePresenceRefresh,
  syncUsagePresenceSchedule,
} from "./usage-status-runner"

const mockGetAdapter = jest.fn()
jest.mock("@/lib/connectors/bus", () => ({
  getBus: () => ({ getAdapter: (id: string) => mockGetAdapter(id) }),
}))

// Capture executors as they register so the suite can drive them directly —
// `handlePresenceRefresh` is module-private. `getTaskScheduler` delegates to
// the real `schedulerDb` (no dependency cycle with this module) so the
// self-heal test observes the actual store deletion.
type CapturedPresenceExecutor = (
  task: ScheduledTask,
  execution: Pick<TaskExecution, "id" | "input">,
  signal: AbortSignal
) => unknown
const mockCapturedExecutors = new Map<string, CapturedPresenceExecutor>()
const mockDeletedTaskIds: string[] = []
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  registerTaskExecutor: jest.fn((type: string, fn: CapturedPresenceExecutor) => {
    mockCapturedExecutors.set(type, fn)
  }),
  unregisterTaskExecutor: jest.fn((type: string) => {
    mockCapturedExecutors.delete(type)
  }),
  hasTaskExecutor: (type: string) => mockCapturedExecutors.has(type),
  getTaskScheduler: jest.fn(() => ({
    getTask: (id: string) =>
      jest.requireActual("@/lib/scheduler/scheduler-db").schedulerDb.getTask(id),
    getAllTasks: (type?: ScheduledTask["type"]) =>
      jest.requireActual("@/lib/scheduler/task-scheduler").getTaskScheduler().getAllTasks(type),
    pauseTask: (...args: unknown[]) =>
      jest
        .requireActual("@/lib/scheduler/task-scheduler")
        .getTaskScheduler()
        .pauseTask(...args),
    updateTask: async (id: string, patch: object) => {
      const { schedulerDb } = jest.requireActual("@/lib/scheduler/scheduler-db")
      const task = await schedulerDb.getTask(id)
      await schedulerDb.updateTask({ ...task, ...patch })
    },
    deleteTask: (id: string, options: unknown) => {
      mockDeletedTaskIds.push(id)
      return jest
        .requireActual("@/lib/scheduler/task-scheduler")
        .getTaskScheduler()
        .deleteTask(id, options)
    },
  })),
}))

const NOW = new Date("2026-07-08T10:00:00Z").getTime()

async function seedAdapter(
  presence?: AdapterInstanceRow["presence"],
  presenceState?: AdapterInstanceRow["presenceState"],
  /** Override the platform / transport so capability rules can be exercised. */
  identity?: Partial<Pick<AdapterInstanceRow, "type" | "transportMode" | "settings">>
): Promise<AdapterInstanceRow> {
  const row = await createAdapterInstance({
    id: "ad-1",
    type: "lark",
    displayName: "Lark Bot",
    enabled: true,
    transportMode: "gateway",
    ...identity,
    settings: {},
    credentialsRef: { keyringService: "test", accounts: [] },
    trigger: { mode: "auto" } as unknown as AdapterInstanceRow["trigger"],
    defaultMode: "auto" as AdapterInstanceRow["defaultMode"],
    presence,
    presenceState,
  } as unknown as Parameters<typeof createAdapterInstance>[0])
  await getDb().connectorConversationStates.put({
    conversationKey: "lark:ad-1:oc_chat",
    adapterId: "ad-1",
    activationStatus: "inactive",
    deliveryReadiness: "unknown",
    deliveryTarget: {
      address: {
        conversationKey: "lark:ad-1:oc_chat",
        platform: "lark",
        adapterId: "ad-1",
        scopeKind: "group",
        containerId: "oc_chat",
      },
      conversationRef: { platform: "lark", adapterId: "ad-1", channelId: "oc_chat" },
      refreshedAt: 1,
    },
    createdAt: 1,
    updatedAt: 1,
  })
  return row
}

function fakeAdapter(overrides: Partial<PlatformAdapter> = {}): PlatformAdapter {
  return {
    id: "x",
    meta: {} as PlatformAdapter["meta"],
    start: jest.fn(),
    stop: jest.fn(),
    health: jest.fn(),
    send: jest.fn(),
    a2uiCapability: jest.fn(),
    ...overrides,
  } as unknown as PlatformAdapter
}

beforeEach(async () => {
  mockGetAdapter.mockReset()
  const db = getDb()
  await db.adapterInstances.clear()
  await db.scheduledTasks.clear()
  await db.sessionUsage.clear()
  await db.outboundQueue.clear()
  await upsertSessionUsage({
    messageId: "m1",
    sessionId: "s1",
    at: NOW - 60_000,
    model: "claude-sonnet-5",
    inputTokens: 1_000_000,
    outputTokens: 200_000,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    costUsd: 3.4,
    durationMs: 1000,
  })
})

describe("resolvePresenceConfig", () => {
  it("returns null when missing or disabled", () => {
    expect(resolvePresenceConfig(undefined)).toBeNull()
    expect(
      resolvePresenceConfig({ enabled: false, mode: "badge", intervalMinutes: 5, window: "today" })
    ).toBeNull()
  })

  it("applies defaults and clamps the interval", () => {
    const cfg = resolvePresenceConfig({
      enabled: true,
      mode: "badge",
      intervalMinutes: 0,
      window: "today",
    })
    expect(cfg!.intervalMinutes).toBe(1)
  })
})

describe("runUsagePresenceRefresh", () => {
  it("skips cleanly when presence is disabled", async () => {
    const row = await seedAdapter(undefined)
    const res = await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })
    expect(res).toEqual({ success: true, output: { skipped: "disabled" } })
  })

  it("fails when the adapter row does not exist", async () => {
    const res = await runUsagePresenceRefresh({ adapterId: "nope", now: NOW })
    expect(res.success).toBe(false)
  })

  it("flags a missing adapter row as permanent so the executor can retire the schedule", async () => {
    const res = await runUsagePresenceRefresh({ adapterId: "nope", now: NOW })
    expect(res.adapterMissing).toBe(true)
  })

  it("fails when the adapter is not running", async () => {
    const row = await seedAdapter({
      enabled: true,
      mode: "badge",
      intervalMinutes: 5,
      window: "today",
    })
    mockGetAdapter.mockReturnValue(undefined)
    const res = await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })
    expect(res.success).toBe(false)
    expect(res.error).toContain("not running")
  })

  it("badge mode calls setPresenceStatus with formatted text, expiry, and targets", async () => {
    const row = await seedAdapter({
      enabled: true,
      mode: "badge",
      intervalMinutes: 5,
      window: "today",
      targetUserIds: ["ou_1"],
    })
    const setPresenceStatus = jest.fn().mockResolvedValue(undefined)
    mockGetAdapter.mockReturnValue(fakeAdapter({ setPresenceStatus }))

    const res = await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })
    expect(res.success).toBe(true)
    expect(setPresenceStatus).toHaveBeenCalledWith({
      text: "AI 1.2M $3.4",
      expiresAt: NOW + 10 * 60_000,
      targetUserIds: ["ou_1"],
    })
    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.lastRefreshAt).toBe(NOW)
    expect(updated!.presenceState!.lastError).toBeUndefined()
  })

  it("records badge errors on presenceState without failing the tick", async () => {
    const row = await seedAdapter({
      enabled: true,
      mode: "badge",
      intervalMinutes: 5,
      window: "today",
    })
    mockGetAdapter.mockReturnValue(
      fakeAdapter({ setPresenceStatus: jest.fn().mockRejectedValue(new Error("boom")) })
    )
    const res = await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })
    expect(res.success).toBe(true)
    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.lastError).toContain("boom")
  })

  it("records a config error when the adapter lacks setPresenceStatus", async () => {
    const row = await seedAdapter({
      enabled: true,
      mode: "badge",
      intervalMinutes: 5,
      window: "today",
    })
    mockGetAdapter.mockReturnValue(fakeAdapter())
    await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })
    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.lastError).toContain("setPresenceStatus")
  })

  it("does not attempt a badge the instance cannot serve", async () => {
    // A webhook-mode Discord adapter DOES implement setPresenceStatus; it just
    // throws "gateway not connected" every tick. Asking the method whether the
    // capability exists gets the wrong answer.
    const row = await seedAdapter(
      { enabled: true, mode: "badge", intervalMinutes: 5, window: "today" },
      undefined,
      { type: "discord", transportMode: "webhook" }
    )
    const setPresenceStatus = jest.fn()
    mockGetAdapter.mockReturnValue(fakeAdapter({ setPresenceStatus }))

    const res = await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })

    expect(setPresenceStatus).not.toHaveBeenCalled()
    expect(res.success).toBe(true)
    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.lastError).toContain("transport_unsupported")
  })

  it("does not audit a permanent configuration gap on every tick", async () => {
    // The gap cannot resolve by retrying, so an `adapter.error` row per
    // interval is noise that buries the anomalies the audit exists for.
    const row = await seedAdapter(
      { enabled: true, mode: "badge", intervalMinutes: 5, window: "today" },
      undefined,
      { type: "discord", transportMode: "webhook" }
    )
    mockGetAdapter.mockReturnValue(fakeAdapter({ setPresenceStatus: jest.fn() }))
    // Audit rows survive between tests in this suite (same adapter id), so
    // start from a known-empty table rather than asserting on a total.
    await getDb().connectorAudit.clear()

    await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })

    const audits = await getDb().connectorAudit.where("adapterId").equals(row.id).toArray()
    expect(audits.filter((a) => a.kind === "adapter.error")).toHaveLength(0)
  })

  it("still audits a real runtime failure", async () => {
    const row = await seedAdapter({
      enabled: true,
      mode: "badge",
      intervalMinutes: 5,
      window: "today",
    })
    mockGetAdapter.mockReturnValue(
      fakeAdapter({ setPresenceStatus: jest.fn().mockRejectedValue(new Error("boom")) })
    )
    await getDb().connectorAudit.clear()

    await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })

    const audits = await getDb().connectorAudit.where("adapterId").equals(row.id).toArray()
    expect(audits.filter((a) => a.kind === "adapter.error")).toHaveLength(1)
  })

  it("card mode enqueues a markdown card and records the creating job id", async () => {
    const row = await seedAdapter({
      enabled: true,
      mode: "card",
      intervalMinutes: 5,
      window: "today",
      cardConversationKey: "lark:ad-1:oc_chat",
    })
    mockGetAdapter.mockReturnValue(fakeAdapter())

    const res = await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })
    expect(res.success).toBe(true)

    const jobs = await getDb().outboundQueue.toArray()
    expect(jobs).toHaveLength(1)
    const { admitPersonalCredential } = await import("@/lib/execution/personal-credential")
    const executionRunId = `execution:job:outbound:${jobs[0].id}`
    expect((await getDb().executionRuns.get(executionRunId))?.actingIdentity).toMatchObject({
      trigger: "external-event",
      lane: "service",
    })
    expect(
      await admitPersonalCredential(
        { executionRunId },
        { source: "lark-user", person: { kind: "local-person" } }
      )
    ).toMatchObject({ ok: false, reason: "service-lane" })
    const seg = jobs[0].request.segments[0] as { type: string; md: string }
    expect(seg.type).toBe("markdown")
    expect(seg.md).toContain("Token Usage / 用量统计")
    expect(jobs[0].request.editTargetMessageId).toBeUndefined()

    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.cardJobId).toBe(jobs[0].id)
  })

  it("card mode edits in place and pins once the message id is known", async () => {
    const row = await seedAdapter(
      {
        enabled: true,
        mode: "card",
        intervalMinutes: 5,
        window: "today",
        cardConversationKey: "lark:ad-1:oc_chat",
      },
      { cardMessageId: "om_1" }
    )
    const pinMessage = jest.fn().mockResolvedValue(undefined)
    mockGetAdapter.mockReturnValue(fakeAdapter({ pinMessage }))

    await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })

    const jobs = await getDb().outboundQueue.toArray()
    expect(jobs[0].request.editTargetMessageId).toBe("om_1")
    expect(pinMessage).toHaveBeenCalledWith("lark:ad-1:oc_chat", "om_1")
    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.cardPinned).toBe(true)
  })

  it("clears a dead-lettered creating job and tracks the replacement card job", async () => {
    const row = await seedAdapter(
      {
        enabled: true,
        mode: "card",
        intervalMinutes: 5,
        window: "today",
        cardConversationKey: "lark:ad-1:oc_chat",
      },
      { cardJobId: "job-dead" }
    )
    mockGetAdapter.mockReturnValue(fakeAdapter())
    await getDb().outboundQueue.add({
      id: "job-dead",
      adapterId: row.id,
      conversationKey: "lark:ad-1:oc_chat",
      request: {
        conversationRef: { platform: "lark", adapterId: row.id },
        segments: [],
        metadata: { idempotencyKey: "k-dead" },
      },
      status: "deadlettered",
      attempts: 5,
      createdAt: NOW - 60_000,
      nextAttemptAt: NOW - 60_000,
      idempotencyKey: "k-dead",
      source: "manual",
      lastErrorCode: "max_attempts",
    } as never)

    await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })

    const jobs = await getDb().outboundQueue.toArray()
    const fresh = jobs.find((j) => j.id !== "job-dead")!
    // Numeric Host telemetry is an explicit background service, never a copied run output.
    expect(
      (await getDb().executionRuns.get(`execution:job:outbound:${fresh.id}`))?.actingIdentity?.lane
    ).toBe("service")
    // A new card is created cleanly (no edit target pointing at nothing)…
    expect(fresh.request.editTargetMessageId).toBeUndefined()
    // …and the dangling pointer is REPLACED by the new creating job, so the
    // next tick edits in place instead of minting a card per tick forever.
    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.cardJobId).toBe(fresh.id)
    expect(updated!.presenceState!.cardMessageId).toBeUndefined()
  })

  it("follows a rerouted dead-letter to the sibling's delivery evidence", async () => {
    const row = await seedAdapter(
      {
        enabled: true,
        mode: "card",
        intervalMinutes: 5,
        window: "today",
        cardConversationKey: "lark:ad-1:oc_chat",
      },
      { cardJobId: "job-original" }
    )
    mockGetAdapter.mockReturnValue(fakeAdapter())
    const base = {
      adapterId: row.id,
      conversationKey: "lark:ad-1:oc_chat",
      request: {
        conversationRef: { platform: "lark", adapterId: row.id },
        segments: [],
        metadata: { idempotencyKey: "k-reroute" },
      },
      attempts: 1,
      createdAt: NOW - 60_000,
      nextAttemptAt: NOW - 60_000,
      idempotencyKey: "k-reroute",
      source: "manual",
    }
    await getDb().outboundQueue.bulkAdd([
      {
        ...base,
        id: "job-original",
        status: "deadlettered",
        lastErrorCode: "failover",
        reroutedToJobId: "job-sibling",
        reroutedMechanism: "failover",
      },
      { ...base, id: "job-sibling", status: "sent", platformMessageId: "om_sibling" },
    ] as never)

    await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })

    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.cardMessageId).toBe("om_sibling")
    const jobs = await getDb().outboundQueue.toArray()
    const refresh = jobs.find((j) => j.id !== "job-original" && j.id !== "job-sibling")!
    expect(refresh.request.editTargetMessageId).toBe("om_sibling")
  })

  it("keeps waiting on a still-active creating job (no pointer churn)", async () => {
    const row = await seedAdapter(
      {
        enabled: true,
        mode: "card",
        intervalMinutes: 5,
        window: "today",
        cardConversationKey: "lark:ad-1:oc_chat",
      },
      { cardJobId: "job-pending" }
    )
    mockGetAdapter.mockReturnValue(fakeAdapter())
    await getDb().outboundQueue.add({
      id: "job-pending",
      adapterId: row.id,
      conversationKey: "lark:ad-1:oc_chat",
      request: {
        conversationRef: { platform: "lark", adapterId: row.id },
        segments: [],
        metadata: { idempotencyKey: "k-pending" },
      },
      status: "pending",
      attempts: 0,
      createdAt: NOW - 1_000,
      nextAttemptAt: NOW - 1_000,
      idempotencyKey: "k-pending",
      source: "manual",
    } as never)

    await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })

    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.cardJobId).toBe("job-pending")
    expect(updated!.presenceState!.cardMessageId).toBeUndefined()
  })

  it("resolves the card message id from a delivered creating job", async () => {
    const row = await seedAdapter(
      {
        enabled: true,
        mode: "card",
        intervalMinutes: 5,
        window: "today",
        cardConversationKey: "lark:ad-1:oc_chat",
      },
      { cardJobId: "job-1" }
    )
    mockGetAdapter.mockReturnValue(fakeAdapter())
    await getDb().outboundQueue.add({
      id: "job-1",
      adapterId: row.id,
      conversationKey: "lark:ad-1:oc_chat",
      request: {
        conversationRef: { platform: "lark", adapterId: row.id },
        segments: [],
        metadata: { idempotencyKey: "k" },
      },
      status: "sent",
      platformMessageId: "om_99",
      attempts: 1,
      createdAt: NOW,
      updatedAt: NOW,
    } as never)

    await runUsagePresenceRefresh({ adapterId: row.id, now: NOW })
    const updated = await getAdapterInstance(row.id)
    expect(updated!.presenceState!.cardMessageId).toBe("om_99")
    const jobs = await getDb().outboundQueue.toArray()
    const refresh = jobs.find((j) => j.id !== "job-1")!
    expect(refresh.request.editTargetMessageId).toBe("om_99")
  })
})

describe("installUsagePresenceHandlers", () => {
  it("registers the connection:presence:refresh executor", () => {
    installUsagePresenceHandlers()
    expect(hasTaskExecutor(PRESENCE_REFRESH_TASK_TYPE)).toBe(true)
  })

  it("retires its own schedule when the bound adapter row is gone", async () => {
    installUsagePresenceHandlers()
    const executor = mockCapturedExecutors.get(PRESENCE_REFRESH_TASK_TYPE)
    expect(executor).toBeDefined()

    const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
    const now = new Date()
    await schedulerDb.createTask({
      id: "t-orphan",
      name: "Usage presence · ad-gone",
      type: PRESENCE_REFRESH_TASK_TYPE,
      trigger: { type: "interval", intervalMs: 300_000 },
      payload: { adapterId: "ad-gone" },
      config: { maxRetries: 3 } as never,
      notification: {} as never,
      status: "active",
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      createdAt: now,
      updatedAt: now,
    } as never)

    const result = (await executor!(
      (await schedulerDb.getTask("t-orphan"))!,
      { id: "exec-1" },
      new AbortController().signal
    )) as { success: boolean; output?: Record<string, unknown> }

    expect(result.success).toBe(true)
    expect(result.output?.skipped).toBe("adapter_removed")
    expect(mockDeletedTaskIds).toContain("t-orphan")
    expect(await schedulerDb.getTask("t-orphan")).toBeNull()
  })
})

describe("scheduled adapter presence", () => {
  async function seedPresenceTask(
    status: "active" | "paused" = "active",
    tags: string[] = []
  ): Promise<ScheduledTask> {
    const task: ScheduledTask = {
      id: "presence-lifecycle",
      name: "Presence",
      type: PRESENCE_REFRESH_TASK_TYPE,
      payload: { adapterId: "ad-1" },
      tags: ["usage-presence:ad-1", ...tags],
      trigger: { type: "interval", intervalMs: 300_000 },
      status,
      config: { timeout: 60_000, maxRetries: 0, retryDelay: 0, runMissedOnStartup: false },
      notification: { onStart: false, onComplete: false, onError: true },
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    await schedulerDb.createTask(task)
    return task
  }

  const enabledPresence = {
    enabled: true,
    mode: "badge",
    intervalMinutes: 5,
    window: "today",
  } as const

  const both = {
    ...enabledPresence,
    mode: "both",
    cardConversationKey: "lark:ad-1:oc_chat",
  } as const

  function runScheduled(task: ScheduledTask, controller: AbortController) {
    installUsagePresenceHandlers()
    const executor = mockCapturedExecutors.get(PRESENCE_REFRESH_TASK_TYPE)!
    return executor(task, { id: "exec-interrupted" }, controller.signal)
  }

  function changeAccountEpoch() {
    activateAccountDatabase("presence-away")
    clearAccountDatabaseSelection()
  }

  async function expectStopped(pending: unknown, action: string) {
    if (action === "cancel") {
      await expect(pending).resolves.toMatchObject({
        success: false,
        error: "Presence refresh aborted",
      })
    } else {
      await expect(pending).rejects.toMatchObject({ code: "database_scope_changed" })
    }
  }

  it("stops before looking up a live adapter when the account changes during the read", async () => {
    const row = await seedAdapter(both)
    const read = jest.spyOn(getDb().adapterInstances, "get").mockResolvedValueOnce(row)
    try {
      const pending = runUsagePresenceRefresh({ adapterId: row.id, now: NOW })
      changeAccountEpoch()
      await expect(pending).rejects.toMatchObject({ code: "database_scope_changed" })
      expect(mockGetAdapter).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
  })

  it.each(["switch", "cancel"])("stops on %s during the billing read", async (action) => {
    const row = await seedAdapter(both)
    const task = await seedPresenceTask()
    const setPresenceStatus = jest.fn()
    mockGetAdapter.mockReturnValue(fakeAdapter({ setPresenceStatus }))
    const controller = new AbortController()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const usage = getDb().sessionUsage
    const rows = await usage.toArray()
    const read = jest.spyOn(usage, "toArray").mockImplementationOnce(() => {
      entered.resolve()
      return Dexie.Promise.resolve(release.promise).then(() => rows)
    })
    try {
      const pending = runScheduled(task, controller)
      await entered.promise
      if (action === "switch") changeAccountEpoch()
      else controller.abort()
      release.resolve()
      await expectStopped(pending, action)
      expect(setPresenceStatus).not.toHaveBeenCalled()
      expect(await getDb().outboundQueue.count()).toBe(0)
      expect((await getAdapterInstance(row.id))?.presenceState).toBeUndefined()
    } finally {
      release.resolve()
      read.mockRestore()
    }
  })

  it("stops after a cancelled badge failure without a card, state update or audit", async () => {
    const row = await seedAdapter(both)
    const task = await seedPresenceTask()
    const controller = new AbortController()
    const setPresenceStatus = jest.fn(async () => {
      controller.abort()
      throw new Error("interrupted badge")
    })
    mockGetAdapter.mockReturnValue(fakeAdapter({ setPresenceStatus }))
    await getDb().connectorAudit.clear()
    await expectStopped(runScheduled(task, controller), "cancel")
    expect(setPresenceStatus).toHaveBeenCalledTimes(1)
    expect(await getDb().outboundQueue.count()).toBe(0)
    expect((await getAdapterInstance(row.id))?.presenceState).toBeUndefined()
    expect(await getDb().connectorAudit.count()).toBe(0)
  })

  it.each(["delivery target", "previous job"])(
    "stops on account switch during the %s lookup",
    async (step) => {
      const initialState = step === "previous job" ? { cardJobId: "job-1" } : undefined
      const row = await seedAdapter({ ...both, mode: "card" }, initialState)
      mockGetAdapter.mockReturnValue(fakeAdapter())
      const db = getDb()
      const target = await db.connectorConversationStates.get(both.cardConversationKey)
      const delivery = jest.spyOn(getConnectorDeliveryGateway(), "enqueue")
      const read =
        step === "delivery target"
          ? jest.spyOn(db.connectorConversationStates, "get").mockImplementationOnce(() => {
              changeAccountEpoch()
              return Dexie.Promise.resolve(target)
            })
          : jest.spyOn(db.outboundQueue, "get").mockImplementationOnce(() => {
              changeAccountEpoch()
              return Dexie.Promise.resolve(undefined)
            })
      try {
        const pending = runUsagePresenceRefresh({ adapterId: row.id, now: NOW })
        await expectStopped(pending, "switch")
        expect(read).toHaveBeenCalledTimes(1)
        expect(delivery).not.toHaveBeenCalled()
        expect((await getAdapterInstance(row.id))?.presenceState).toEqual(initialState)
      } finally {
        read.mockRestore()
        delivery.mockRestore()
      }
    }
  )

  it.each(["switch", "cancel", "switch after commit"])(
    "stops on %s at the card queue",
    async (action) => {
      const row = await seedAdapter({ ...both, mode: "card" }, { cardMessageId: "om_1" })
      const task = await seedPresenceTask()
      const pinMessage = jest.fn()
      mockGetAdapter.mockReturnValue(fakeAdapter({ pinMessage }))
      const controller = new AbortController()
      const gateway = getConnectorDeliveryGateway()
      const enqueue = gateway.enqueue.bind(gateway)
      const delivery = jest
        .spyOn(gateway, "enqueue")
        .mockImplementationOnce(async (input, options) => {
          if (action === "switch") changeAccountEpoch()
          if (action === "cancel") controller.abort()
          const job = await enqueue(input, options)
          if (action === "switch after commit") changeAccountEpoch()
          return job
        })
      try {
        await expectStopped(runScheduled(task, controller), action)
        expect(delivery).toHaveBeenCalledTimes(1)
        expect(await getDb().outboundQueue.count()).toBe(action === "switch after commit" ? 1 : 0)
        expect(pinMessage).not.toHaveBeenCalled()
        expect((await getAdapterInstance(row.id))?.presenceState).toEqual({ cardMessageId: "om_1" })
      } finally {
        delivery.mockRestore()
      }
    }
  )

  it.each(["missing", "disabled"])(
    "leaves the %s adapter's schedule alone on cancel",
    async (state) => {
      const task = await seedPresenceTask()
      const controller = new AbortController()
      if (state === "disabled") {
        const row = await seedAdapter(enabledPresence)
        await getDb().adapterInstances.update(row.id, { enabled: false })
      }
      const pending = runScheduled(task, controller)
      controller.abort()
      await expectStopped(pending, "cancel")
      expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "active" })
    }
  )

  it("does not retire a task rebound before an orphaned execution returns", async () => {
    const task = await seedPresenceTask()
    await schedulerDb.mutateTask(task.id, () => ({ payload: { adapterId: "other" } }))
    installUsagePresenceHandlers()
    const executor = mockCapturedExecutors.get(PRESENCE_REFRESH_TASK_TYPE)!
    await executor(task, { id: "exec-old" }, new AbortController().signal)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "active",
      payload: { adapterId: "other" },
    })
  })

  it("does not treat a stale presence tag as authority to remove another binding", async () => {
    const task = await seedPresenceTask()
    await schedulerDb.mutateTask(task.id, () => ({ payload: { adapterId: "other" } }))
    await syncUsagePresenceSchedule("ad-1", undefined)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "active",
      payload: { adapterId: "other" },
    })
  })

  it("uses the latest persisted presence on disable instead of the boot-time config", async () => {
    const bootRow = await seedAdapter()
    await seedPresenceTask()
    await getDb().adapterInstances.update(bootRow.id, { presence: enabledPresence, enabled: false })
    await syncUsagePresenceSchedule(bootRow.id, bootRow.presence, { adapterLifecycle: true })
    expect(await schedulerDb.getTask("presence-lifecycle")).toMatchObject({
      status: "paused",
      tags: expect.arrayContaining([ADAPTER_DISABLED_PRESENCE_TAG]),
    })
  })

  it("reconciles only presence schedules using the task type index", async () => {
    const row = await seedAdapter(enabledPresence)
    await seedPresenceTask()
    const indexed = jest.spyOn(schedulerDb, "getTasksByType")
    const scan = jest.spyOn(schedulerDb, "getAllTasks")
    try {
      await syncUsagePresenceSchedule(row.id, undefined, { adapterLifecycle: true })
      expect(scan).not.toHaveBeenCalled()
      expect(indexed.mock.calls.map(([type, options]) => ({ type, options }))).toEqual([
        { type: PRESENCE_REFRESH_TASK_TYPE, options: undefined },
      ])
    } finally {
      indexed.mockRestore()
      scan.mockRestore()
    }
  })

  it("restores an automatically paused schedule after restart and removes its ownership marker", async () => {
    const row = await seedAdapter({ ...enabledPresence, intervalMinutes: 9 })
    await seedPresenceTask("paused", [ADAPTER_DISABLED_PRESENCE_TAG])
    await syncUsagePresenceSchedule(row.id, undefined, { adapterLifecycle: true })
    expect(await schedulerDb.getTask("presence-lifecycle")).toMatchObject({
      status: "active",
      trigger: { intervalMs: 540_000 },
      tags: ["usage-presence:ad-1"],
    })
  })

  it("preserves manual pauses through disable and boot, while an explicit settings save can resume", async () => {
    const row = await seedAdapter(enabledPresence)
    await seedPresenceTask("paused")
    await getDb().adapterInstances.update(row.id, { enabled: false })
    await syncUsagePresenceSchedule(row.id, undefined, { adapterLifecycle: true })
    await getDb().adapterInstances.update(row.id, { enabled: true })
    await syncUsagePresenceSchedule(row.id, undefined, { adapterLifecycle: true })
    expect(await schedulerDb.getTask("presence-lifecycle")).toMatchObject({
      status: "paused",
      tags: ["usage-presence:ad-1"],
    })
    await syncUsagePresenceSchedule(row.id, enabledPresence)
    expect((await schedulerDb.getTask("presence-lifecycle"))?.status).toBe("active")
  })

  it("marks an executor-triggered disabled pause for lifecycle recovery", async () => {
    const row = await seedAdapter(enabledPresence)
    const task = await seedPresenceTask()
    await getDb().adapterInstances.update(row.id, { enabled: false })
    installUsagePresenceHandlers()
    const executor = mockCapturedExecutors.get(PRESENCE_REFRESH_TASK_TYPE)!
    await executor(task, { id: "exec-disabled" }, new AbortController().signal)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "paused",
      tags: expect.arrayContaining([ADAPTER_DISABLED_PRESENCE_TAG]),
    })
  })

  it("skips before touching the bus when the adapter is disabled", async () => {
    const row = await seedAdapter({
      enabled: true,
      mode: "badge",
      intervalMinutes: 5,
      window: "today",
    })
    await getDb().adapterInstances.update(row.id, { enabled: false })
    mockGetAdapter.mockClear()
    expect(await runUsagePresenceRefresh({ adapterId: row.id })).toEqual({
      success: true,
      output: { skipped: "adapter_disabled" },
    })
    expect(mockGetAdapter).not.toHaveBeenCalled()
  })

  it("pauses the existing schedule on disable and restores it on enable", async () => {
    const row = await seedAdapter({
      enabled: true,
      mode: "badge",
      intervalMinutes: 5,
      window: "today",
    })
    const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
    await schedulerDb.createTask({
      id: "presence-disabled",
      name: "Presence",
      type: PRESENCE_REFRESH_TASK_TYPE,
      payload: { adapterId: row.id },
      tags: [`usage-presence:${row.id}`],
      trigger: { type: "interval", intervalMs: 300_000 },
      status: "active",
      config: {},
      notification: {},
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    await getDb().adapterInstances.update(row.id, { enabled: false })
    await syncUsagePresenceSchedule(row.id, row.presence)
    expect((await schedulerDb.getTask("presence-disabled"))?.status).toBe("paused")
    await getDb().adapterInstances.update(row.id, { enabled: true })
    await syncUsagePresenceSchedule(row.id, row.presence)
    expect((await schedulerDb.getTask("presence-disabled"))?.status).toBe("active")
  })
})
