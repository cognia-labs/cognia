import {
  __resetQuotaProtectionLedgerForTesting,
  recordQuotaWindows,
} from "@/lib/subscription/limits/quota-protection"
import type { AppSettings } from "@cognia/agent-config-types"
import type { CostBudgetSpend, CostBudgetVerdict } from "./cost-budget"

const readSpendMock = jest.fn<
  Promise<CostBudgetSpend>,
  [number | undefined, readonly string[] | undefined]
>()
const notifyThresholdMock = jest.fn<Promise<void>, [CostBudgetVerdict, number | undefined]>()
const requestOverrideMock = jest.fn<
  Promise<{ approved: boolean; scopeKey: string }>,
  [CostBudgetVerdict, unknown]
>()
const requestUncheckedMock = jest.fn<Promise<{ approved: boolean; scopeKey: string }>, [unknown]>()
const mockHydratedSettings: Partial<AppSettings> = {}
let mockSettingsLoadFailed = false
let mockSettingsGetStateThrows = false
let mockProviderLimitRows: Array<{
  provider: string
  accountId: string
  fetchedAt: number
  error?: string
  meters: Array<{
    id: string
    label: string
    kind: "window"
    usedPct: number
    resetAt: number | null
    status: "ok" | "warn" | "crit"
  }>
}> = []
let mockAnthropicSnaps: Array<Record<string, unknown>> = []

jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    providerLimits: {
      where: () => ({
        equals: ([provider, accountId]: [string, string]) => ({
          toArray: async () =>
            mockProviderLimitRows.filter(
              (r) => r.provider === provider && r.accountId === accountId
            ),
        }),
      }),
    },
    subscriptionUsage: {
      orderBy: () => ({
        reverse: () => ({
          filter: (keep: (row: Record<string, unknown>) => boolean) => ({
            first: async () =>
              [...mockAnthropicSnaps]
                .sort((a, b) => Number(b.fetchedAt) - Number(a.fetchedAt))
                .find(keep),
          }),
        }),
      }),
    },
  }),
}))

jest.mock("./cost-budget-runtime", () => ({
  readCostBudgetSpend: (now?: number, projectIds?: readonly string[]) =>
    readSpendMock(now, projectIds),
  notifyCostBudgetThreshold: (verdict: CostBudgetVerdict, now?: number) =>
    notifyThresholdMock(verdict, now),
  requestCostBudgetOverride: (verdict: CostBudgetVerdict, options: unknown) =>
    requestOverrideMock(verdict, options),
  requestUncheckedBudgetApproval: (options: unknown) => requestUncheckedMock(options),
}))

jest.mock("@/stores/settings", () => ({
  useSettingsStore: {
    getState: () => {
      if (mockSettingsGetStateThrows) throw new Error("settings store crashed")
      return { settings: mockHydratedSettings, loadFailed: mockSettingsLoadFailed }
    },
  },
}))

import {
  budgetInputOf,
  budgetRejectionCode,
  budgetRejectionMeta,
  checkCostBudgetExhaustedReason,
  enforceCostBudget,
  enforceOfficialQuotaProtection,
  isApiKeyAuth,
  isCostBudgetConfigured,
  isCostBudgetExhausted,
  resolveQuotaProtectionProvider,
  __resetCostBudgetGateForTesting,
} from "./cost-budget-gate"
import { COST_BUDGET_HOLD_TTL_MS, releaseCostBudgetHolds } from "./cost-budget-holds"

function settings(costBudget?: AppSettings["costBudget"]): () => Promise<AppSettings> {
  return async () => ({ id: "singleton", ...(costBudget ? { costBudget } : {}) }) as AppSettings
}

beforeEach(() => {
  __resetCostBudgetGateForTesting()
  readSpendMock.mockReset().mockResolvedValue({ dayUsd: 0, monthUsd: 0 })
  notifyThresholdMock.mockReset().mockResolvedValue(undefined)
  requestOverrideMock.mockReset().mockResolvedValue({ approved: false, scopeKey: "day:*" })
  requestUncheckedMock.mockReset().mockResolvedValue({ approved: false, scopeKey: "unchecked" })
  delete mockHydratedSettings.costBudget
  delete mockHydratedSettings.codexSubscriptionSettings
  delete mockHydratedSettings.subscriptionSettings
  mockSettingsLoadFailed = false
  mockSettingsGetStateThrows = false
  mockProviderLimitRows = []
  mockAnthropicSnaps = []
})

/** Let pending promise chains run without advancing time. */
const flush = () => new Promise((resolve) => setImmediate(resolve))

describe("enforceCostBudget — nothing configured", () => {
  it("allows without even reading the rollup", async () => {
    await expect(enforceCostBudget({ loadSettings: settings() })).resolves.toEqual({
      allowed: true,
      verdict: null,
      blockedBy: [],
    })
    expect(readSpendMock).not.toHaveBeenCalled()
  })

  it("treats an all-zero policy as no ceiling", async () => {
    await expect(
      enforceCostBudget({
        loadSettings: settings({ dailyUsd: 0, perProviderDailyUsd: { anthropic: 0 } }),
      })
    ).resolves.toMatchObject({ allowed: true })
    expect(readSpendMock).not.toHaveBeenCalled()
  })
})

describe("enforceCostBudget — under the ceiling", () => {
  it("allows and reports the worst scope", async () => {
    readSpendMock.mockResolvedValue({ dayUsd: 5, monthUsd: 5 })
    const result = await enforceCostBudget({ loadSettings: settings({ dailyUsd: 10 }) })
    expect(result.allowed).toBe(true)
    expect(result.verdict).toMatchObject({ scopeKey: "day:*", ratio: 0.5, level: "ok" })
    expect(requestOverrideMock).not.toHaveBeenCalled()
  })

  it("announces a crossed threshold exactly once", async () => {
    readSpendMock.mockResolvedValue({ dayUsd: 8.5, monthUsd: 8.5 })
    const load = settings({ dailyUsd: 10 })
    await enforceCostBudget({ loadSettings: load })
    await enforceCostBudget({ loadSettings: load })
    // The same warning on every turn of a long session is noise.
    expect(notifyThresholdMock).toHaveBeenCalledTimes(1)
    expect(notifyThresholdMock.mock.calls[0][0]).toMatchObject({ level: "warning" })
  })

  it("re-arms a scope that fell back to ok", async () => {
    const load = settings({ dailyUsd: 10 })
    readSpendMock.mockResolvedValue({ dayUsd: 8.5, monthUsd: 8.5 })
    await enforceCostBudget({ loadSettings: load })
    // A new day resets the window.
    readSpendMock.mockResolvedValue({ dayUsd: 0, monthUsd: 0 })
    await enforceCostBudget({ loadSettings: load })
    readSpendMock.mockResolvedValue({ dayUsd: 8.5, monthUsd: 8.5 })
    await enforceCostBudget({ loadSettings: load })
    expect(notifyThresholdMock).toHaveBeenCalledTimes(2)
  })

  it("does not let a failed notification block the send", async () => {
    notifyThresholdMock.mockRejectedValue(new Error("notification centre down"))
    readSpendMock.mockResolvedValue({ dayUsd: 9.9, monthUsd: 9.9 })
    await expect(
      enforceCostBudget({ loadSettings: settings({ dailyUsd: 10 }) })
    ).resolves.toMatchObject({ allowed: true })
  })
})

describe("enforceCostBudget — at the ceiling", () => {
  it("blocks when the override is declined", async () => {
    readSpendMock.mockResolvedValue({ dayUsd: 12, monthUsd: 12 })
    const result = await enforceCostBudget({ loadSettings: settings({ dailyUsd: 10 }) })
    expect(result.allowed).toBe(false)
    expect(result.blockedBy.map((v) => v.scopeKey)).toEqual(["day:*"])
    expect(requestOverrideMock).toHaveBeenCalledTimes(1)
  })

  it("allows once when the override is approved", async () => {
    requestOverrideMock.mockResolvedValue({ approved: true, scopeKey: "day:*" })
    readSpendMock.mockResolvedValue({ dayUsd: 12, monthUsd: 12 })
    await expect(
      enforceCostBudget({ loadSettings: settings({ dailyUsd: 10 }) })
    ).resolves.toMatchObject({ allowed: true, blockedBy: [] })
  })

  it("asks separately for every blocking scope", async () => {
    requestOverrideMock.mockResolvedValue({ approved: true, scopeKey: "x" })
    readSpendMock.mockResolvedValue({ dayUsd: 12, monthUsd: 12 })
    await enforceCostBudget({ loadSettings: settings({ dailyUsd: 10, monthlyUsd: 10 }) })
    // Approving the daily overrun does not authorise the monthly one.
    expect(requestOverrideMock).toHaveBeenCalledTimes(2)
  })

  it("stops asking as soon as one scope is declined", async () => {
    requestOverrideMock.mockResolvedValue({ approved: false, scopeKey: "day:*" })
    readSpendMock.mockResolvedValue({ dayUsd: 12, monthUsd: 12 })
    const result = await enforceCostBudget({
      loadSettings: settings({ dailyUsd: 10, monthlyUsd: 10 }),
    })
    expect(requestOverrideMock).toHaveBeenCalledTimes(1)
    expect(result.allowed).toBe(false)
  })

  it("only blocks on the provider actually being charged", async () => {
    readSpendMock.mockResolvedValue({
      dayUsd: 0,
      monthUsd: 0,
      byProviderDayUsd: { anthropic: 12 },
    })
    const load = settings({ perProviderDailyUsd: { anthropic: 10, openai: 10 } })
    await expect(
      enforceCostBudget({ loadSettings: load, providerId: "openai" })
    ).resolves.toMatchObject({ allowed: true })
    await expect(
      enforceCostBudget({ loadSettings: load, providerId: "anthropic" })
    ).resolves.toMatchObject({ allowed: false })
  })

  it("forwards the run id and abort signal to the gate", async () => {
    const controller = new AbortController()
    readSpendMock.mockResolvedValue({ dayUsd: 12, monthUsd: 12 })
    await enforceCostBudget({
      loadSettings: settings({ dailyUsd: 10 }),
      runId: "run-9",
      signal: controller.signal,
    })
    expect(requestOverrideMock.mock.calls[0][1]).toMatchObject({
      runId: "run-9",
      signal: controller.signal,
    })
  })
})

describe("enforceCostBudget — a send that may go to someone else", () => {
  it("refuses over the ceiling without asking, and holds nothing", async () => {
    readSpendMock.mockResolvedValue({ dayUsd: 10, monthUsd: 10 })
    const load = settings({ dailyUsd: 10 })
    await expect(
      enforceCostBudget({ loadSettings: load, runId: "run-1", ask: false })
    ).resolves.toMatchObject({ allowed: false, blockedBy: [{ scopeKey: "day:*" }] })
    expect(requestOverrideMock).not.toHaveBeenCalled()
    // Another run is judged at once instead of waiting for run-1.
    await expect(
      enforceCostBudget({ loadSettings: load, runId: "run-2", ask: false })
    ).resolves.toMatchObject({ allowed: false })
  })

  it("refuses what it cannot check", async () => {
    readSpendMock.mockRejectedValue(new Error("dexie is gone"))
    await expect(
      enforceCostBudget({ loadSettings: settings({ dailyUsd: 10 }), ask: false })
    ).resolves.toMatchObject({ allowed: false })
    expect(requestUncheckedMock).not.toHaveBeenCalled()
  })
})

describe("enforceCostBudget — failure modes", () => {
  const brokenSettings = async (): Promise<AppSettings> => {
    throw new Error("dexie is gone")
  }

  it("allows when settings cannot be read and no ceiling is known", async () => {
    await expect(enforceCostBudget({ loadSettings: brokenSettings })).resolves.toMatchObject({
      allowed: true,
    })
    expect(requestUncheckedMock).not.toHaveBeenCalled()
  })

  it("asks a person when a known ceiling's settings cannot be read (F08)", async () => {
    mockHydratedSettings.costBudget = { dailyUsd: 10 }
    await expect(
      enforceCostBudget({ loadSettings: brokenSettings, runId: "run-1" })
    ).resolves.toMatchObject({ allowed: false })
    expect(requestUncheckedMock).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-1" }))
    requestUncheckedMock.mockResolvedValue({ approved: true, scopeKey: "unchecked" })
    await expect(enforceCostBudget({ loadSettings: brokenSettings })).resolves.toMatchObject({
      allowed: true,
    })
  })

  it("asks a person instead of letting an unread spend through (F08)", async () => {
    readSpendMock.mockRejectedValue(new Error("dexie is gone"))
    await expect(
      enforceCostBudget({ loadSettings: settings({ dailyUsd: 10 }) })
    ).resolves.toMatchObject({ allowed: false })
    expect(requestUncheckedMock).toHaveBeenCalledTimes(1)
    expect(requestOverrideMock).not.toHaveBeenCalled()
  })
})

describe("enforceCostBudget — requests in flight near a ceiling (F08)", () => {
  afterEach(() => jest.useRealTimers())

  it("lets one request at a time past the warning level, judged on what the last booked", async () => {
    const load = settings({ dailyUsd: 10 })
    readSpendMock.mockResolvedValue({ dayUsd: 9, monthUsd: 9 })
    await expect(
      enforceCostBudget({ loadSettings: load, runId: "run-a", sessionId: "s-a" })
    ).resolves.toMatchObject({ allowed: true })
    let second: Awaited<ReturnType<typeof enforceCostBudget>> | undefined
    void enforceCostBudget({ loadSettings: load, runId: "run-b" }).then((r) => (second = r))
    await flush()
    // The second request waits: run-a's spend is not booked yet.
    expect(second).toBeUndefined()
    // run-a books $2 and its turn settles; run-b is judged on $11.
    readSpendMock.mockResolvedValue({ dayUsd: 11, monthUsd: 11 })
    releaseCostBudgetHolds({ sessionId: "s-a" })
    await flush()
    await flush()
    expect(second).toMatchObject({ allowed: false })
    expect(requestOverrideMock).toHaveBeenCalledTimes(1)
  })

  it("never holds a scope far from its ceiling", async () => {
    readSpendMock.mockResolvedValue({ dayUsd: 1, monthUsd: 1 })
    const load = settings({ dailyUsd: 10 })
    await enforceCostBudget({ loadSettings: load, runId: "run-a" })
    await expect(enforceCostBudget({ loadSettings: load, runId: "run-b" })).resolves.toMatchObject({
      allowed: true,
    })
  })

  it("frees the scope when the holder is declined, and stops waiting on abort", async () => {
    readSpendMock.mockResolvedValue({ dayUsd: 12, monthUsd: 12 })
    const load = settings({ dailyUsd: 10 })
    // Declined: its hold goes with it, so the next request asks on its own.
    await enforceCostBudget({ loadSettings: load, runId: "run-a" })
    await enforceCostBudget({ loadSettings: load, runId: "run-b" })
    expect(requestOverrideMock).toHaveBeenCalledTimes(2)

    requestOverrideMock.mockResolvedValue({ approved: true, scopeKey: "day:*" })
    await enforceCostBudget({ loadSettings: load, runId: "run-c" })
    const controller = new AbortController()
    const waiting = enforceCostBudget({
      loadSettings: load,
      runId: "run-d",
      signal: controller.signal,
    })
    await flush()
    controller.abort()
    await expect(waiting).resolves.toMatchObject({ allowed: false })
  })

  it("stops serializing on a hold whose settle never arrives", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate"] })
    readSpendMock.mockResolvedValue({ dayUsd: 9, monthUsd: 9 })
    const load = settings({ dailyUsd: 10 })
    await enforceCostBudget({ loadSettings: load, runId: "run-lost" })
    let second: Awaited<ReturnType<typeof enforceCostBudget>> | undefined
    void enforceCostBudget({ loadSettings: load, runId: "run-next" }).then((r) => (second = r))
    await flush()
    expect(second).toBeUndefined()
    jest.advanceTimersByTime(COST_BUDGET_HOLD_TTL_MS)
    await flush()
    await flush()
    expect(second).toMatchObject({ allowed: true })
  })
})

describe("enforceCostBudget — per-project ceilings", () => {
  it("reads and judges the sending project's spend", async () => {
    readSpendMock.mockResolvedValue({
      dayUsd: 3,
      monthUsd: 3,
      byProjectDayUsd: { alpha: 3 },
      byProjectMonthUsd: { alpha: 3 },
    })
    requestOverrideMock.mockResolvedValue({ approved: false, scopeKey: "day:project:alpha" })
    const result = await enforceCostBudget({
      projectId: "alpha",
      loadSettings: settings({ perProjectDailyUsd: { alpha: 3 } }),
    })
    expect(readSpendMock).toHaveBeenCalledWith(undefined, ["alpha"])
    expect(result.allowed).toBe(false)
    expect(result.blockedBy.map((v) => v.scopeKey)).toEqual(["day:project:alpha"])
  })

  it("does not read project spend for a project without its own ceiling", async () => {
    readSpendMock.mockResolvedValue({ dayUsd: 1, monthUsd: 1 })
    const result = await enforceCostBudget({
      projectId: "other",
      loadSettings: settings({ perProjectDailyUsd: { alpha: 3 } }),
    })
    expect(readSpendMock).toHaveBeenCalledWith(undefined, [])
    expect(result).toEqual({ allowed: true, verdict: null, blockedBy: [] })
  })
})

describe("isCostBudgetExhausted", () => {
  it("answers without asking anyone or announcing a threshold", async () => {
    readSpendMock.mockResolvedValue({ dayUsd: 12, monthUsd: 12 })
    await expect(isCostBudgetExhausted({ loadSettings: settings({ dailyUsd: 10 }) })).resolves.toBe(
      true
    )
    expect(requestOverrideMock).not.toHaveBeenCalled()
    expect(notifyThresholdMock).not.toHaveBeenCalled()
  })

  it("is false under the ceiling and with nothing configured", async () => {
    readSpendMock.mockResolvedValue({ dayUsd: 2, monthUsd: 2 })
    await expect(isCostBudgetExhausted({ loadSettings: settings({ dailyUsd: 10 }) })).resolves.toBe(
      false
    )
    await expect(isCostBudgetExhausted({ loadSettings: settings() })).resolves.toBe(false)
  })

  it("counts a configured ceiling it cannot read as exhausted (F08)", async () => {
    readSpendMock.mockRejectedValue(new Error("dexie"))
    await expect(isCostBudgetExhausted({ loadSettings: settings({ dailyUsd: 10 }) })).resolves.toBe(
      true
    )
    const broken = async (): Promise<AppSettings> => {
      throw new Error("dexie")
    }
    await expect(isCostBudgetExhausted({ loadSettings: broken })).resolves.toBe(false)
    mockHydratedSettings.costBudget = { dailyUsd: 10 }
    await expect(isCostBudgetExhausted({ loadSettings: broken })).resolves.toBe(true)
  })
})

describe("official quota soft-brake in enforceCostBudget", () => {
  beforeEach(() => {
    __resetQuotaProtectionLedgerForTesting()
  })

  it("pauses official Codex sends at threshold while exempting free codex-auto-review", async () => {
    const now = 1_765_000_000_000
    recordQuotaWindows(
      "codex",
      "acc-1",
      [{ windowId: "five_hour", utilizationPct: 97, resetAt: now + 3_600_000 }],
      now
    )
    const load = async () =>
      ({
        codexSubscriptionSettings: {
          autoRefreshNearExpiry: true,
          probeEnabled: false,
          visibleIntervalMs: 300_000,
          idleIntervalMs: 1_800_000,
          warnThresholdPct: 90,
          quotaProtectionEnabled: true,
          quotaProtection5hPct: 95,
          quotaProtection7dPct: 98,
        },
      }) as AppSettings

    const blocked = await enforceCostBudget({
      providerId: "codex",
      providerAccountId: "acc-1",
      modelId: "gpt-6.2-sol",
      loadSettings: load,
      now,
    })
    expect(blocked.allowed).toBe(false)
    expect(blocked.quotaProtection?.code).toBe("official_quota_protection")

    const exempt = await enforceCostBudget({
      providerId: "codex",
      providerAccountId: "acc-1",
      modelId: "codex-auto-review",
      loadSettings: load,
      now,
    })
    expect(exempt.allowed).toBe(true)
    expect(budgetRejectionCode(blocked)).toBe("official_quota_protection")
    expect(budgetRejectionMeta(blocked)).toMatchObject({
      quotaWindow: "five_hour",
      utilizationPct: 97,
      thresholdPct: 95,
    })
    expect(budgetRejectionCode({ quotaProtection: undefined })).toBe("cost_budget_exceeded")
  })

  it("hydrates prior good Dexie providerLimits after restart + failed poll and reflects in isCostBudgetExhausted", async () => {
    const now = 1_765_000_000_000
    const resetAt = now + 3_600_000
    mockProviderLimitRows = [
      {
        provider: "codex",
        accountId: "real-vault-acc",
        fetchedAt: now - 120_000,
        meters: [
          { id: "session", label: "5h", kind: "window", usedPct: 98, resetAt, status: "crit" },
        ],
      },
      {
        provider: "codex",
        accountId: "real-vault-acc",
        fetchedAt: now - 10_000,
        error: "network error",
        meters: [],
      },
    ]
    const load = async () =>
      ({
        codexSubscriptionSettings: {
          autoRefreshNearExpiry: true,
          probeEnabled: false,
          visibleIntervalMs: 300_000,
          idleIntervalMs: 1_800_000,
          warnThresholdPct: 90,
          quotaProtectionEnabled: true,
          quotaProtection5hPct: 95,
          quotaProtection7dPct: 98,
        },
      }) as AppSettings

    await expect(
      isCostBudgetExhausted({
        providerId: "codex",
        providerAccountId: "real-vault-acc",
        modelId: "gpt-6.2-sol",
        loadSettings: load,
        now,
      })
    ).resolves.toBe(true)

    // And when loadSettings fails, hydrated settings still enforce quota protection.
    mockHydratedSettings.codexSubscriptionSettings = (await load()).codexSubscriptionSettings
    const brokenLoad = async () => {
      throw new Error("dexie settings offline")
    }
    const fallbackDecision = await enforceCostBudget({
      providerId: "codex",
      providerAccountId: "real-vault-acc",
      modelId: "gpt-6.2-sol",
      loadSettings: brokenLoad,
      now,
    })
    expect(fallbackDecision.allowed).toBe(false)
    expect(fallbackDecision.quotaProtection?.code).toBe("official_quota_protection")
  })

  it("enforces Anthropic quota protection from persisted subscriptionUsage snapshot", async () => {
    const now = 1_765_000_000_000
    mockAnthropicSnaps = [
      {
        accountId: "acc-anth",
        fetchedAt: now - 5_000,
        source: "probe",
        status: "allowed_warning",
        representativeClaim: "seven_day",
        fiveHour: { utilization: 0.4, resetAt: now + 3_600_000, status: "ok" },
        sevenDay: { utilization: 0.99, resetAt: now + 86_400_000, status: "crit" },
        fallbackPercentage: null,
        overageDisabledReason: null,
        rawHeaders: {},
      },
    ]
    const load = async () =>
      ({
        subscriptionSettings: {
          quotaProtectionEnabled: true,
          quotaProtection5hPct: 95,
          quotaProtection7dPct: 98,
        },
      }) as unknown as AppSettings

    const decision = await enforceCostBudget({
      providerId: "anthropic",
      providerAccountId: "acc-anth",
      modelId: "claude-sonnet-5-5",
      loadSettings: load,
      now,
    })
    expect(decision.allowed).toBe(false)
    expect(decision.quotaProtection).toMatchObject({
      code: "official_quota_protection",
      windowId: "seven_day",
      utilizationPct: 99,
      thresholdPct: 98,
    })
  })

  it("R01: maps external Codex/Claude-Code agent presets and respects per-session providerAccountId", async () => {
    expect(resolveQuotaProtectionProvider("cognia:external-agent:codex")).toBe("codex")
    expect(resolveQuotaProtectionProvider("cognia:external-agent:codex-app-server")).toBe("codex")
    expect(resolveQuotaProtectionProvider("cognia:external-agent:claude-code")).toBe("anthropic")
    expect(resolveQuotaProtectionProvider("cognia:external-agent", "codex-acp")).toBe("codex")
    expect(resolveQuotaProtectionProvider("openai")).toBeNull()

    const now = 1_765_000_000_000
    const resetAt = now + 3_600_000
    mockProviderLimitRows = [
      {
        provider: "codex",
        accountId: "acc-a",
        fetchedAt: now - 10_000,
        meters: [
          { id: "session", label: "5h", kind: "window", usedPct: 99, resetAt, status: "crit" },
        ],
      },
      {
        provider: "codex",
        accountId: "acc-b",
        fetchedAt: now - 10_000,
        meters: [
          { id: "session", label: "5h", kind: "window", usedPct: 20, resetAt, status: "ok" },
        ],
      },
    ]
    const load = async () =>
      ({
        codexSubscriptionSettings: {
          autoRefreshNearExpiry: true,
          probeEnabled: false,
          visibleIntervalMs: 300_000,
          idleIntervalMs: 1_800_000,
          warnThresholdPct: 90,
          quotaProtectionEnabled: true,
          quotaProtection5hPct: 95,
          quotaProtection7dPct: 98,
        },
      }) as AppSettings

    // External codex-app-server turn bound to acc-a is paused.
    const blocked = await enforceCostBudget({
      providerId: "cognia:external-agent:codex-app-server",
      providerAccountId: "acc-a",
      modelId: "gpt-6.2-sol",
      loadSettings: load,
      now,
    })
    expect(blocked.allowed).toBe(false)
    expect(blocked.quotaProtection?.code).toBe("official_quota_protection")

    // External codex turn bound to secondary acc-b (at 20%) is allowed.
    const allowed = await enforceCostBudget({
      providerId: "cognia:external-agent",
      externalAgentPreset: "codex",
      providerAccountId: "acc-b",
      modelId: "gpt-6.2-sol",
      loadSettings: load,
      now,
    })
    expect(allowed.allowed).toBe(true)
  })

  it("R02: enforceOfficialQuotaProtection enforces soft-brake on Router+Fusion turns without touching USD ceilings", async () => {
    const now = 1_765_000_000_000
    readSpendMock.mockResolvedValue({ dayUsd: 999, monthUsd: 999 })
    recordQuotaWindows(
      "codex",
      "acc-rf",
      [{ windowId: "five_hour", utilizationPct: 96, resetAt: now + 3_600_000 }],
      now
    )
    const load = async () =>
      ({
        costBudget: { dailyUsd: 1 },
        codexSubscriptionSettings: {
          autoRefreshNearExpiry: true,
          probeEnabled: false,
          visibleIntervalMs: 300_000,
          idleIntervalMs: 1_800_000,
          warnThresholdPct: 90,
          quotaProtectionEnabled: true,
          quotaProtection5hPct: 95,
          quotaProtection7dPct: 98,
        },
      }) as AppSettings

    // Non-official provider skips immediately without reading USD spend.
    await expect(
      enforceOfficialQuotaProtection({ providerId: "openai", loadSettings: load, now })
    ).resolves.toMatchObject({ allowed: true })
    expect(readSpendMock).not.toHaveBeenCalled()

    // Official Codex turn is paused even under Router+Fusion.
    const paused = await enforceOfficialQuotaProtection({
      providerId: "codex",
      providerAccountId: "acc-rf",
      modelId: "gpt-6.2-sol",
      loadSettings: load,
      now,
    })
    expect(paused.allowed).toBe(false)
    expect(paused.quotaProtection?.code).toBe("official_quota_protection")
    expect(readSpendMock).not.toHaveBeenCalled()
  })

  it("R03: Anthropic prefers newer subscriptionUsage headers over stale providerLimits while keeping per-model meters", async () => {
    const now = 1_765_000_000_000
    const reset5h = now + 3_600_000
    const reset7d = now + 86_400_000
    // Stale endpoint poll (1h ago) reports 40% session and 99% weekly_opus.
    mockProviderLimitRows = [
      {
        provider: "anthropic",
        accountId: "acc-anth",
        fetchedAt: now - 3_600_000,
        meters: [
          {
            id: "session",
            label: "5h",
            kind: "window",
            usedPct: 40,
            resetAt: reset5h,
            status: "ok",
          },
          {
            id: "weekly_opus",
            label: "Opus",
            kind: "window",
            usedPct: 99,
            resetAt: reset7d,
            status: "crit",
          },
        ],
      },
    ]
    // Live response header (5s ago) reports 97% 5h session!
    mockAnthropicSnaps = [
      {
        accountId: "acc-anth",
        fetchedAt: now - 5_000,
        source: "headers",
        status: "allowed_warning",
        representativeClaim: "five_hour",
        fiveHour: { utilization: 0.97, resetAt: reset5h, status: "crit" },
        sevenDay: { utilization: 0.5, resetAt: reset7d, status: "ok" },
        fallbackPercentage: null,
        overageDisabledReason: null,
        rawHeaders: {},
      },
    ]
    const load = async () =>
      ({
        subscriptionSettings: {
          quotaProtectionEnabled: true,
          quotaProtection5hPct: 95,
          quotaProtection7dPct: 98,
        },
      }) as unknown as AppSettings

    const sonnet = await enforceCostBudget({
      providerId: "anthropic",
      providerAccountId: "acc-anth",
      modelId: "claude-sonnet-5-5",
      loadSettings: load,
      now,
    })
    expect(sonnet.allowed).toBe(false)
    expect(sonnet.quotaProtection).toMatchObject({
      windowId: "five_hour",
      utilizationPct: 97,
    })
  })

  describe("a reading only counts for the account it names", () => {
    const now = 1_765_000_000_000
    const resetAt = now + 3_600_000
    const load = async () =>
      ({ subscriptionSettings: { quotaProtectionEnabled: true } }) as unknown as AppSettings
    const poll = (accountId: string, usedPct: number) => ({
      provider: "anthropic",
      accountId,
      fetchedAt: now - 60_000,
      meters: [
        {
          id: "session",
          label: "5h",
          kind: "window" as const,
          usedPct,
          resetAt,
          status: "ok" as const,
        },
      ],
    })
    const headers = (accountId: string | undefined, utilization: number) => ({
      ...(accountId ? { accountId } : {}),
      fetchedAt: now - 1_000,
      fiveHour: { utilization, resetAt, status: "" },
      sevenDay: null,
    })
    const send = (providerAccountId?: string) =>
      enforceCostBudget({
        providerId: "anthropic",
        ...(providerAccountId ? { providerAccountId } : {}),
        loadSettings: load,
        now,
      })

    it.each([
      ["no account", undefined],
      ["another account", "acc-a"],
    ])("a newer 99%% reading of %s does not pause an account at 5%%", async (_name, owner) => {
      mockProviderLimitRows = [poll("acc-b", 5)]
      mockAnthropicSnaps = [headers(owner, 0.99)]
      expect((await send("acc-b")).allowed).toBe(true)
    })

    it.each([
      ["no account", undefined],
      ["another account", "acc-a"],
    ])(
      "a newer 5%% reading of %s does not let an account at 99%% through",
      async (_name, owner) => {
        mockProviderLimitRows = [poll("acc-b", 99)]
        mockAnthropicSnaps = [headers(owner, 0.05)]
        expect((await send("acc-b")).quotaProtection).toMatchObject({ utilizationPct: 99 })
      }
    )

    it("borrows nobody's reading when no account is known", async () => {
      mockProviderLimitRows = [poll("acc-a", 99)]
      mockAnthropicSnaps = [headers("acc-a", 0.99), headers(undefined, 0.99)]
      expect((await send()).allowed).toBe(true)
    })
  })

  it("describes a resolved send by its provider, model and what pays", () => {
    expect(
      budgetInputOf({
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        env: { ANTHROPIC_API_KEY: "sk-ant-api03-test" },
      })
    ).toEqual({ providerId: "anthropic", modelId: "claude-sonnet-5-5", usesApiKeyAuth: true })
    expect(budgetInputOf({})).toEqual({})
  })

  it("R06: detects pay-as-you-go Anthropic API-key auth and skips OAuth subscription soft-brake", async () => {
    expect(isApiKeyAuth({ env: { ANTHROPIC_API_KEY: "sk-ant-api03-test" } })).toBe(true)
    expect(
      isApiKeyAuth({
        env: { ANTHROPIC_API_KEY: "sk-ant-api03-test", CLAUDE_CODE_OAUTH_TOKEN: "oauth-tok" },
      })
    ).toBe(false)
    expect(
      isApiKeyAuth({
        providerCredentials: { apiKey: "sk-ant-api03-test", protocol: "anthropic" } as never,
      })
    ).toBe(true)
    // Cognia's own loop cannot use a Claude sign-in: the saved key pays beside it.
    const ownLoop = { runtimeAdapter: "ai-sdk" } as never
    expect(
      isApiKeyAuth({ env: { CLAUDE_CODE_OAUTH_TOKEN: "oauth-tok" }, execution: ownLoop })
    ).toBe(true)
    expect(
      isApiKeyAuth({ providerCredentials: { apiKey: "chatgpt", plan: true }, execution: ownLoop })
    ).toBe(false)

    const now = 1_765_000_000_000
    recordQuotaWindows(
      "anthropic",
      "acc-anth",
      [{ windowId: "five_hour", utilizationPct: 99, resetAt: now + 3_600_000 }],
      now
    )
    const load = async () =>
      ({
        subscriptionSettings: {
          quotaProtectionEnabled: true,
          quotaProtection5hPct: 95,
          quotaProtection7dPct: 98,
        },
      }) as unknown as AppSettings

    const apiKeyTurn = await enforceCostBudget({
      providerId: "anthropic",
      providerAccountId: "acc-anth",
      modelId: "claude-sonnet-5-5",
      usesApiKeyAuth: true,
      loadSettings: load,
      now,
    })
    expect(apiKeyTurn.allowed).toBe(true)
    expect(
      await checkCostBudgetExhaustedReason({
        providerId: "anthropic",
        providerAccountId: "acc-anth",
        modelId: "claude-sonnet-5-5",
        loadSettings: load,
        now,
      })
    ).toBe("official_quota_protection")
  })
})

describe("settings store failure — fail-closed hardening", () => {
  it("treats an unreadable or loadFailed settings store as configured so async enforcement runs", () => {
    expect(isCostBudgetConfigured()).toBe(false)

    mockSettingsLoadFailed = true
    expect(isCostBudgetConfigured()).toBe(true)

    mockSettingsLoadFailed = false
    mockSettingsGetStateThrows = true
    expect(isCostBudgetConfigured()).toBe(true)
  })

  it("asks for unchecked approval instead of failing open when both Dexie and the hydrated store fail", async () => {
    mockSettingsGetStateThrows = true
    const failingLoad = async () => {
      throw new Error("dexie unavailable")
    }
    requestUncheckedMock.mockResolvedValueOnce({ approved: false, scopeKey: "unchecked" })
    const decision = await enforceCostBudget({ loadSettings: failingLoad })
    expect(requestUncheckedMock).toHaveBeenCalledTimes(1)
    expect(decision.allowed).toBe(false)

    const reason = await checkCostBudgetExhaustedReason({ loadSettings: failingLoad })
    expect(reason).toBe("cost_budget_exceeded")
  })
})
