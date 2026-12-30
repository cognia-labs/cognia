/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"

jest.mock("@/lib/db/settings", () => ({
  getSettings: jest.fn(async () => ({ providerSettings: {} })),
}))
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  registerTaskExecutor: jest.fn(),
  getTaskScheduler: jest.fn(),
}))

const mockAuthedRequest = jest.fn()
jest.mock("@/lib/subscription/core/transport", () => ({
  ...jest.requireActual("@/lib/subscription/core/transport"),
  authedRequest: (...args: unknown[]) => mockAuthedRequest(...args),
}))
const mockProxyFetch = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  proxyFetch: (...args: unknown[]) => mockProxyFetch(...args),
}))

import type { ProviderDiagnosticsRefreshState } from "@cognia/provider-types"

import {
  installProviderDiagnosticsRefreshSchedule,
  ensureProviderDiagnosticsRefreshStates,
  resumeProviderReachabilityRefresh,
  resumeProviderBalanceRefresh,
  nextProviderDiagnosticsRefreshState,
  providerDiagnosticsNotificationTransition,
  registerProviderDiagnosticsRefreshExecutor,
  runProviderDiagnosticsRefreshClock,
} from "./refresh"

const refreshTask = {
  type: "provider-diagnostics-refresh",
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  updatedAt: new Date("2026-12-01T02:00:00.000Z"),
  definitionRevision: "refresh-schedule",
}

const STATE: ProviderDiagnosticsRefreshState = {
  sourceId: "provider-balance:stepfun:primary",
  providerId: "stepfun",
  status: "running",
  nextDueAt: 0,
  consecutiveFailures: 0,
}

it.each(["paused-auth", "scheduled"] as const)(
  "preserves %s state, backoff and notification cooldown across boot",
  async (status) => {
    const table = getDb().providerDiagnosticsRefreshState
    await table.clear()
    jest.mocked(getSettings).mockResolvedValue({
      providerSettings: { stepfun: { enabled: true } },
    } as never)
    const paused: ProviderDiagnosticsRefreshState = {
      ...STATE,
      sourceId: "provider-reachability:stepfun",
      status,
      nextDueAt: status === "paused-auth" ? Number.MAX_SAFE_INTEGER : Date.now() + 7_200_000,
      retryAfterMs: 7_200_000,
      consecutiveFailures: 4,
      lastNotificationAt: 100,
      lastNotifiedReason: "authentication",
    }
    await table.put(paused)
    await ensureProviderDiagnosticsRefreshStates()
    await ensureProviderDiagnosticsRefreshStates()
    expect(await table.get(paused.sourceId)).toEqual(paused)
    jest.mocked(getSettings).mockResolvedValue({ providerSettings: {} } as never)
    await table.clear()
  }
)

describe("provider diagnostics refresh clock", () => {
  it("resumes only a manually verified balance credential, retaining other authentication pauses", async () => {
    const table = getDb().providerDiagnosticsRefreshState
    await table.clear()
    await table.bulkPut([
      { ...STATE, status: "paused-auth", nextDueAt: Number.MAX_SAFE_INTEGER },
      {
        ...STATE,
        sourceId: "provider-reachability:stepfun",
        status: "paused-auth",
        nextDueAt: Number.MAX_SAFE_INTEGER,
      },
    ])
    await resumeProviderBalanceRefresh({
      id: "stepfun:other:adapter",
      providerId: "stepfun",
      credentialId: "other",
      kind: "official",
    } as never)
    expect((await table.get(STATE.sourceId))?.status).toBe("paused-auth")
    await resumeProviderBalanceRefresh({
      id: "stepfun:primary:adapter",
      providerId: "stepfun",
      credentialId: "primary",
      kind: "official",
    } as never)
    expect(await table.get(STATE.sourceId)).toMatchObject({
      status: "scheduled",
      lastOutcome: "succeeded",
      consecutiveFailures: 0,
    })
    expect((await table.get("provider-reachability:stepfun"))?.status).toBe("paused-auth")
    await table.clear()
  })
  it("keeps the primary balance schedule paused when the verified source is a provider login", async () => {
    const table = getDb().providerDiagnosticsRefreshState
    await table.clear()
    await table.put({ ...STATE, status: "paused-auth", nextDueAt: Number.MAX_SAFE_INTEGER })
    await resumeProviderBalanceRefresh({
      id: "stepfun:login-1:adapter",
      providerId: "stepfun",
      credentialId: "primary",
      accountId: "login-1",
      kind: "official",
    } as never)
    expect((await table.get(STATE.sourceId))?.status).toBe("paused-auth")
    await table.clear()
  })
  it("reports source outcomes separately from orchestration attempts and ignores observer errors", async () => {
    const putState = jest.fn(async () => undefined)
    const outcomes = [
      {},
      { code: "capability-unsupported" },
      { code: "authentication" },
      { code: "network" },
    ]
    const result = await runProviderDiagnosticsRefreshClock({
      now: () => 1000,
      isOnline: () => true,
      isVaultAvailable: () => true,
      listDueStates: async () => outcomes.map((_, i) => ({ ...STATE, sourceId: `s${i}` })),
      putState,
      runFreeSource: jest.fn(async () => outcomes.shift() as never),
      getThreshold: async () => undefined,
      notifyTransition: async () => {
        throw new Error("observer failed")
      },
    })
    expect(result).toMatchObject({
      attempted: 4,
      succeeded: 1,
      refreshed: 1,
      skipped: 1,
      blocked: 1,
      failed: 1,
    })
    expect(putState).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: "s0", lastSuccessAt: 1000, lastOutcome: "succeeded" })
    )
    expect(putState).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: "s1", lastOutcome: "skipped" })
    )
    expect(putState).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: "s2", lastOutcome: "blocked" })
    )
  })
  it("honors Retry-After and exponential backoff capped at 24 hours", () => {
    expect(
      nextProviderDiagnosticsRefreshState(STATE, {
        kind: "failure",
        now: 1_000,
        intervalMs: 30 * 60_000,
        retryAfterMs: 7_200_000,
      }).nextDueAt
    ).toBe(7_201_000)

    const backedOff = nextProviderDiagnosticsRefreshState(
      { ...STATE, consecutiveFailures: 20 },
      { kind: "failure", now: 1_000, intervalMs: 30 * 60_000 }
    )
    expect(backedOff.nextDueAt).toBe(1_000 + 24 * 60 * 60_000)
  })

  it("pauses authentication failures until manual retry or credential change", () => {
    expect(
      nextProviderDiagnosticsRefreshState(STATE, {
        kind: "authentication",
        now: 1_000,
        intervalMs: 30 * 60_000,
      })
    ).toEqual(
      expect.objectContaining({ status: "paused-auth", nextDueAt: Number.MAX_SAFE_INTEGER })
    )
  })

  it("pauses all due sources offline and never invokes a paid benchmark", async () => {
    const states = [{ ...STATE, nextDueAt: 0 }]
    const putState = jest.fn(async () => undefined)
    const runFreeSource = jest.fn()

    const result = await runProviderDiagnosticsRefreshClock({
      now: () => 1_000,
      isOnline: () => false,
      isVaultAvailable: () => true,
      listDueStates: async () => states,
      putState,
      runFreeSource,
    })

    expect(result).toMatchObject({
      scanned: 1,
      refreshed: 0,
      paused: 1,
      attempted: 0,
      succeeded: 0,
      failed: 0,
      blocked: 1,
      skipped: 0,
    })
    expect(putState).toHaveBeenCalledWith(expect.objectContaining({ status: "paused-offline" }))
    expect(runFreeSource).not.toHaveBeenCalled()
  })

  it("uses a resumable vault pause instead of classifying a lock as bad authentication", async () => {
    const putState = jest.fn(async () => undefined)
    await runProviderDiagnosticsRefreshClock({
      now: () => 1_000,
      isOnline: () => true,
      isVaultAvailable: () => false,
      listDueStates: async () => [{ ...STATE, nextDueAt: 0 }],
      putState,
      runFreeSource: jest.fn(),
    })
    expect(putState).toHaveBeenCalledWith(expect.objectContaining({ status: "paused-vault" }))
  })

  it("refreshes due sources once and maps authentication outcomes", async () => {
    const putState = jest.fn(async () => undefined)
    const runFreeSource = jest.fn(async () => ({ code: "authentication" as const }))
    const result = await runProviderDiagnosticsRefreshClock({
      now: () => 1_000,
      isOnline: () => true,
      isVaultAvailable: () => true,
      listDueStates: async () => [{ ...STATE, nextDueAt: 0 }],
      putState,
      runFreeSource,
    })

    expect(result).toMatchObject({
      attempted: 1,
      refreshed: 0,
      succeeded: 0,
      failed: 0,
      blocked: 1,
      skipped: 0,
    })
    expect(putState).toHaveBeenLastCalledWith(expect.objectContaining({ status: "paused-auth" }))
  })

  it("notifies only on authentication, repeat-failure, zero, and threshold transitions", () => {
    expect(
      providerDiagnosticsNotificationTransition({
        state: STATE,
        now: 1_000,
        failureCode: "authentication",
      })
    ).toBe("authentication")
    expect(
      providerDiagnosticsNotificationTransition({
        state: { ...STATE, lastObservedRemaining: 11 },
        now: 1_000,
        remaining: 9,
        threshold: 10,
      })
    ).toBe("low-balance")
    expect(
      providerDiagnosticsNotificationTransition({
        state: { ...STATE, lastObservedRemaining: 0, lastNotificationAt: 900 },
        now: 1_000,
        remaining: 0,
      })
    ).toBeUndefined()
  })

  it("persists notification cooldown state after a balance transition", async () => {
    const putState = jest.fn(async () => undefined)
    const notifyTransition = jest.fn(async () => undefined)
    await runProviderDiagnosticsRefreshClock({
      now: () => 1_000,
      isOnline: () => true,
      isVaultAvailable: () => true,
      listDueStates: async () => [{ ...STATE, lastObservedRemaining: 5 }],
      putState,
      runFreeSource: async () => ({ remaining: 0, balanceSourceId: "source-1" }),
      getThreshold: async () => undefined,
      notifyTransition,
    })

    expect(notifyTransition).toHaveBeenCalledWith(
      "zero-balance",
      expect.objectContaining({ lastNotificationAt: 1_000, lastObservedRemaining: 0 })
    )
  })
})

describe("refresh executor registration", () => {
  it("registers the refresh clock under the task type without touching the schedule", async () => {
    const { getTaskScheduler, registerTaskExecutor } =
      await import("@/lib/scheduler/task-scheduler")
    jest.mocked(registerTaskExecutor).mockClear()
    jest.mocked(getTaskScheduler).mockClear()

    registerProviderDiagnosticsRefreshExecutor()

    expect(registerTaskExecutor).toHaveBeenCalledTimes(1)
    expect(registerTaskExecutor).toHaveBeenCalledWith(
      "provider-diagnostics-refresh",
      expect.any(Function)
    )
    // The on-demand path (`lib/scheduler/executor-owners.ts`) must not seed or
    // migrate rows: only the boot install owns the schedule.
    expect(getTaskScheduler).not.toHaveBeenCalled()
  })

  it("registers the executor at install before reading the schedule", async () => {
    const { getTaskScheduler, registerTaskExecutor } =
      await import("@/lib/scheduler/task-scheduler")
    const order: string[] = []
    jest.mocked(registerTaskExecutor).mockImplementationOnce(() => {
      order.push("register")
    })
    jest.mocked(getTaskScheduler).mockReturnValue({
      getAllTasks: async () => {
        order.push("read-schedule")
        return [{ ...refreshTask, id: "existing", notification: {} }]
      },
      updateTask: jest.fn().mockResolvedValue(undefined),
    } as never)

    await installProviderDiagnosticsRefreshSchedule()

    expect(order).toEqual(["register", "read-schedule"])
  })
})

describe("diagnostics maintenance cancellation", () => {
  const { DEFAULTS } = jest.requireActual<typeof import("@/lib/db/settings")>("@/lib/db/settings")
  const settings = {
    ...DEFAULTS,
    providerSettings: { stepfun: { providerId: "stepfun", enabled: true, defaultModel: "test" } },
  }
  const getAllTasks = jest.fn<Promise<never[]>, []>()
  const createTask = jest.fn()

  beforeEach(async () => {
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    await getDb().providerDiagnosticsRefreshState.clear()
    jest.mocked(getSettings).mockResolvedValue(settings)
    getAllTasks.mockResolvedValue([])
    jest.mocked(getTaskScheduler).mockReturnValue({ getAllTasks, createTask } as never)
  })

  afterEach(async () => {
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    jest.restoreAllMocks()
    jest.mocked(getSettings).mockResolvedValue({ ...DEFAULTS, providerSettings: {} })
    jest.mocked(getTaskScheduler).mockReset()
    await getDb().providerDiagnosticsRefreshState.clear()
  })

  it("skips schedule creation and settings reads if ownership changes during lookup", async () => {
    let current = true
    getAllTasks.mockImplementationOnce(async () => {
      current = false
      return []
    })

    await installProviderDiagnosticsRefreshSchedule(() => current)

    expect(getAllTasks).toHaveBeenCalledTimes(1)
    expect(createTask).not.toHaveBeenCalled()
    expect(getSettings).not.toHaveBeenCalled()
  })

  it("skips the state lookup if ownership changes while reading settings", async () => {
    const table = getDb().providerDiagnosticsRefreshState
    const read = jest.spyOn(table, "bulkGet")
    let current = true
    jest.mocked(getSettings).mockImplementationOnce(async () => {
      current = false
      return settings
    })

    await installProviderDiagnosticsRefreshSchedule(() => current)

    expect(getSettings).toHaveBeenCalledTimes(1)
    expect(read).not.toHaveBeenCalled()
    expect(await table.count()).toBe(0)
  })

  it("leaves missing states for the next owner when cancelled during the Dexie lookup", async () => {
    const table = getDb().providerDiagnosticsRefreshState
    const bulkGet = table.bulkGet.bind(table)
    let current = true
    const read = jest.spyOn(table, "bulkGet").mockImplementationOnce((keys) => {
      const pending = bulkGet(keys)
      current = false
      return pending
    })

    await installProviderDiagnosticsRefreshSchedule(() => current)

    expect(read).toHaveBeenCalledWith(["provider-reachability:stepfun"])
    expect(await table.count()).toBe(0)
    await installProviderDiagnosticsRefreshSchedule(() => true)
    expect(await table.get("provider-reachability:stepfun")).toMatchObject({
      providerId: "stepfun",
      status: "scheduled",
    })
  })
})

describe("diagnostics schedule reminders", () => {
  it("disables due reminders for new internal tasks", async () => {
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const createTask = jest.fn().mockResolvedValue(undefined)
    jest
      .mocked(getTaskScheduler)
      .mockReturnValue({ getAllTasks: async () => [], createTask } as never)
    await installProviderDiagnosticsRefreshSchedule()
    expect(createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        notification: expect.objectContaining({ dueReminder: false, onError: false }),
      })
    )
  })

  it("migrates an unspecified reminder while keeping explicit desktop failure preferences", async () => {
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const updateTask = jest.fn().mockResolvedValue(undefined)
    jest.mocked(getTaskScheduler).mockReturnValue({
      getAllTasks: async () => [
        {
          ...refreshTask,
          id: "legacy",
          notification: { channels: ["desktop"], onError: true },
        },
      ],
      updateTask,
    } as never)
    await installProviderDiagnosticsRefreshSchedule()
    expect(updateTask).toHaveBeenCalledTimes(1)
    expect(updateTask).toHaveBeenCalledWith(
      "legacy",
      { notification: { dueReminder: false } },
      {
        expectedCreatedAt: refreshTask.createdAt.toISOString(),
        expectedUpdatedAt: refreshTask.updatedAt.toISOString(),
        expectedDefinitionRevision: refreshTask.definitionRevision,
      }
    )
  })

  it("keeps an explicit due reminder opt-in", async () => {
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const updateTask = jest.fn().mockResolvedValue(undefined)
    jest.mocked(getTaskScheduler).mockReturnValue({
      getAllTasks: async () => [
        {
          ...refreshTask,
          id: "opted-in",
          notification: { channels: ["desktop"], onError: true, dueReminder: true },
        },
      ],
      updateTask,
    } as never)
    await installProviderDiagnosticsRefreshSchedule()
    expect(updateTask).not.toHaveBeenCalled()
  })
})

it("resumes only the manually verified reachability source without resetting balance pauses", async () => {
  const table = getDb().providerDiagnosticsRefreshState
  await table.clear()
  const reachability = {
    ...STATE,
    sourceId: "provider-reachability:stepfun",
    status: "paused-auth" as const,
    nextDueAt: Number.MAX_SAFE_INTEGER,
  }
  const balance = { ...STATE, status: "paused-auth" as const, nextDueAt: Number.MAX_SAFE_INTEGER }
  await table.bulkPut([reachability, balance])
  await resumeProviderReachabilityRefresh("stepfun")
  expect(await table.get(reachability.sourceId)).toMatchObject({
    status: "scheduled",
    consecutiveFailures: 0,
  })
  expect(await table.get(balance.sourceId)).toEqual(balance)
  await table.clear()
})

describe("what the clock asks a provider", () => {
  const runClock = async (state: Partial<ProviderDiagnosticsRefreshState>) => {
    const written: ProviderDiagnosticsRefreshState[] = []
    const result = await runProviderDiagnosticsRefreshClock({
      now: () => 1_000,
      isOnline: () => true,
      isVaultAvailable: () => true,
      listDueStates: async () => [{ ...STATE, ...state }],
      putState: async (next) => written.push(next),
      getThreshold: async () => undefined,
    })
    return { result, last: written.at(-1)! }
  }
  const withRow = (providerId: string, row: Record<string, unknown>) =>
    jest.mocked(getSettings).mockResolvedValue({
      providerSettings: { [providerId]: { providerId, enabled: true, ...row } },
    } as never)

  beforeEach(() => {
    mockAuthedRequest.mockReset()
    mockProxyFetch.mockReset()
  })
  afterEach(() => {
    jest.mocked(getSettings).mockResolvedValue({ providerSettings: {} } as never)
  })

  it("skips a provider that has nothing to test instead of counting a failure", async () => {
    withRow("openai", {})
    const { result, last } = await runClock({
      sourceId: "provider-reachability:openai",
      providerId: "openai",
      consecutiveFailures: 0,
    })
    expect(result).toMatchObject({ skipped: 1, failed: 0, blocked: 0 })
    expect(last).toMatchObject({ status: "scheduled", lastOutcome: "skipped" })
    expect(last.consecutiveFailures).toBe(0)
    expect(mockProxyFetch).not.toHaveBeenCalled()
  })

  it("probes with the key and address a chat uses", async () => {
    withRow("openai", { apiKey: "sk-own", baseURL: "https://relay.example/v1" })
    mockProxyFetch.mockResolvedValue(new Response("{}", { status: 200 }))
    const { result } = await runClock({
      sourceId: "provider-reachability:openai",
      providerId: "openai",
    })
    expect(result).toMatchObject({ succeeded: 1 })
    const [url, init] = mockProxyFetch.mock.calls[0]
    expect(url).toBe("https://relay.example/v1/models")
    expect(init.headers.Authorization).toBe("Bearer sk-own")
  })

  it("reads a balance at the provider's own address when the address field is blank", async () => {
    withRow("stepfun", { apiKey: "sk-step", baseURL: "" })
    mockAuthedRequest.mockResolvedValue({ status: 200, headers: [], body: '{"balance":8}' })
    const { result, last } = await runClock({})
    expect(result).toMatchObject({ succeeded: 1, blocked: 0 })
    expect(last.lastObservedRemaining).toBe(8)
    expect(mockAuthedRequest).toHaveBeenCalledWith(
      expect.objectContaining({ url: expect.stringMatching(/^https:\/\/api\.stepfun\.com\//) })
    )
  })
})
