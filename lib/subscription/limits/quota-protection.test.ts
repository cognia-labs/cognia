import {
  __resetQuotaProtectionLedgerForTesting,
  evaluateOfficialQuotaProtection,
  windowsFromAnthropicSnapshot,
  windowsFromProviderLimits,
} from "./quota-protection"

beforeEach(() => {
  __resetQuotaProtectionLedgerForTesting()
})

describe("evaluateOfficialQuotaProtection", () => {
  const NOW = 1_765_000_000_000
  const RESET_5H = NOW + 2 * 3600 * 1000
  const RESET_7D = NOW + 3 * 86400 * 1000

  it("allows requests when protection is disabled", () => {
    const decision = evaluateOfficialQuotaProtection({
      provider: "codex",
      providerAccountId: "acc-1",
      modelId: "gpt-6.2-sol",
      config: { enabled: false, fiveHourPct: 95, sevenDayPct: 98 },
      windows: [{ windowId: "five_hour", utilizationPct: 99, resetAt: RESET_5H }],
      now: NOW,
    })
    expect(decision.blocked).toBe(false)
  })

  it("blocks once 5h or 7d reaches threshold and stays monotonic on stale lower readings", () => {
    const first = evaluateOfficialQuotaProtection({
      provider: "codex",
      providerAccountId: "acc-1",
      modelId: "gpt-6.2-sol",
      config: { enabled: true, fiveHourPct: 95, sevenDayPct: 98 },
      windows: [{ windowId: "five_hour", utilizationPct: 96, resetAt: RESET_5H }],
      now: NOW,
    })
    expect(first).toMatchObject({
      blocked: true,
      code: "official_quota_protection",
      windowId: "five_hour",
      utilizationPct: 96,
      thresholdPct: 95,
    })

    // A stale concurrent response reporting 91% in the SAME reset window must not lift the pause.
    const stale = evaluateOfficialQuotaProtection({
      provider: "codex",
      providerAccountId: "acc-1",
      modelId: "gpt-6.2-sol",
      config: { enabled: true, fiveHourPct: 95, sevenDayPct: 98 },
      windows: [{ windowId: "five_hour", utilizationPct: 91, resetAt: RESET_5H }],
      now: NOW + 1_000,
    })
    expect(stale.blocked).toBe(true)
    expect(stale.utilizationPct).toBe(96)
  })

  it("retains the brake on lookup failure and lifts once the window resets", () => {
    evaluateOfficialQuotaProtection({
      provider: "anthropic",
      providerAccountId: "acc-a",
      modelId: "claude-sonnet-5-5",
      config: { enabled: true, fiveHourPct: 95, sevenDayPct: 98 },
      windows: [{ windowId: "seven_day", utilizationPct: 99, resetAt: RESET_7D }],
      now: NOW,
    })

    const failedLookup = evaluateOfficialQuotaProtection({
      provider: "anthropic",
      providerAccountId: "acc-a",
      modelId: "claude-sonnet-5-5",
      config: { enabled: true, fiveHourPct: 95, sevenDayPct: 98 },
      lookupFailed: true,
      now: NOW + 60_000,
    })
    expect(failedLookup.blocked).toBe(true)

    const afterReset = evaluateOfficialQuotaProtection({
      provider: "anthropic",
      providerAccountId: "acc-a",
      modelId: "claude-sonnet-5-5",
      config: { enabled: true, fiveHourPct: 95, sevenDayPct: 98 },
      lookupFailed: true,
      now: RESET_7D + 1,
    })
    expect(afterReset.blocked).toBe(false)
  })

  it("isolates per-model limits and always exempts free models like codex-auto-review", () => {
    const windows = windowsFromProviderLimits({
      provider: "anthropic",
      accountId: "acc-a",
      sourceId: "anthropic",
      fetchedAt: NOW,
      meters: [
        {
          id: "weekly_opus",
          label: "Opus 7d",
          kind: "window",
          usedPct: 99,
          resetAt: RESET_7D,
          status: "warn",
        },
      ],
    })

    expect(
      evaluateOfficialQuotaProtection({
        provider: "anthropic",
        providerAccountId: "acc-a",
        modelId: "claude-opus-5-5",
        config: { enabled: true, sevenDayPct: 98 },
        windows,
        now: NOW,
      }).blocked
    ).toBe(true)

    // Sonnet is unaffected by a weekly_opus limit.
    expect(
      evaluateOfficialQuotaProtection({
        provider: "anthropic",
        providerAccountId: "acc-a",
        modelId: "claude-sonnet-5-5",
        config: { enabled: true, sevenDayPct: 98 },
        now: NOW,
      }).blocked
    ).toBe(false)

    // Free official codex-auto-review is always admitted even when account 5h is 100%.
    expect(
      evaluateOfficialQuotaProtection({
        provider: "codex",
        providerAccountId: "acc-1",
        modelId: "codex-auto-review",
        config: { enabled: true, fiveHourPct: 95 },
        windows: [{ windowId: "five_hour", utilizationPct: 100, resetAt: RESET_5H }],
        now: NOW,
      }).blocked
    ).toBe(false)
  })

  it("uses a bounded fallback TTL when resetAt is null so monotonicity holds without permanent lock", () => {
    const first = evaluateOfficialQuotaProtection({
      provider: "codex",
      providerAccountId: "acc-null-reset",
      modelId: "gpt-6.2-sol",
      config: { enabled: true, fiveHourPct: 95, sevenDayPct: 98 },
      windows: [{ windowId: "five_hour", utilizationPct: 97, resetAt: null }],
      now: NOW,
    })
    expect(first.blocked).toBe(true)

    // Still monotonic within the 5h fallback TTL on a lower reading or lookup failure.
    const withinTtl = evaluateOfficialQuotaProtection({
      provider: "codex",
      providerAccountId: "acc-null-reset",
      modelId: "gpt-6.2-sol",
      config: { enabled: true, fiveHourPct: 95, sevenDayPct: 98 },
      windows: [{ windowId: "five_hour", utilizationPct: 60, resetAt: null }],
      now: NOW + 60_000,
    })
    expect(withinTtl.blocked).toBe(true)
    expect(withinTtl.utilizationPct).toBe(97)

    // Once the 5h fallback TTL elapses, stale state expires instead of locking forever.
    const afterTtl = evaluateOfficialQuotaProtection({
      provider: "codex",
      providerAccountId: "acc-null-reset",
      modelId: "gpt-6.2-sol",
      config: { enabled: true, fiveHourPct: 95, sevenDayPct: 98 },
      lookupFailed: true,
      now: NOW + 5 * 3600 * 1000 + 1,
    })
    expect(afterTtl.blocked).toBe(false)
  })

  it("ignores errored ProviderLimits snapshots and maps all known window IDs", () => {
    expect(
      windowsFromProviderLimits({
        provider: "codex",
        accountId: "acc-1",
        sourceId: "codex",
        fetchedAt: NOW,
        error: "HTTP 503",
        meters: [
          {
            id: "session",
            label: "5h",
            kind: "window",
            usedPct: 99,
            resetAt: RESET_5H,
            status: "crit",
          },
        ],
      })
    ).toEqual([])

    const mapped = windowsFromProviderLimits({
      provider: "anthropic",
      accountId: "acc-a",
      sourceId: "anthropic",
      fetchedAt: NOW,
      meters: [
        {
          id: "session",
          label: "5h",
          kind: "window",
          usedPct: 40,
          resetAt: RESET_5H,
          status: "ok",
        },
        { id: "weekly", label: "7d", kind: "window", usedPct: 55, resetAt: RESET_7D, status: "ok" },
        {
          id: "weekly_opus",
          label: "Opus",
          kind: "window",
          usedPct: 70,
          resetAt: RESET_7D,
          status: "ok",
        },
        {
          id: "weekly_sonnet",
          label: "Sonnet",
          kind: "window",
          usedPct: 80,
          resetAt: RESET_7D,
          status: "ok",
        },
      ],
    })
    expect(mapped).toEqual([
      {
        windowId: "five_hour",
        modelScope: undefined,
        utilizationPct: 40,
        resetAt: RESET_5H,
        observedAt: NOW,
      },
      { windowId: "seven_day", utilizationPct: 55, resetAt: RESET_7D, observedAt: NOW },
      {
        windowId: "seven_day",
        modelScope: "opus",
        utilizationPct: 70,
        resetAt: RESET_7D,
        observedAt: NOW,
      },
      {
        windowId: "seven_day",
        modelScope: "sonnet",
        utilizationPct: 80,
        resetAt: RESET_7D,
        observedAt: NOW,
      },
    ])
  })

  it("never re-arms an expired untimed persisted snapshot (TLC UntimedMustExpire regression)", () => {
    const persisted = windowsFromProviderLimits({
      provider: "codex",
      accountId: "acc-persisted",
      sourceId: "codex",
      fetchedAt: NOW,
      meters: [
        { id: "session", label: "5h", kind: "window", usedPct: 97, resetAt: null, status: "crit" },
      ],
    })

    // Within 5h TTL (e.g. 1h later after app restart), the persisted row still blocks.
    expect(
      evaluateOfficialQuotaProtection({
        provider: "codex",
        providerAccountId: "acc-persisted",
        modelId: "gpt-6.2-sol",
        config: { enabled: true, fiveHourPct: 95 },
        windows: persisted,
        now: NOW + 3600 * 1000,
      }).blocked
    ).toBe(true)

    // Once 5h TTL elapses from the original fetchedAt, re-reading the same stale
    // persisted row must NOT re-stamp recordedAt = now or lock permanently.
    expect(
      evaluateOfficialQuotaProtection({
        provider: "codex",
        providerAccountId: "acc-persisted",
        modelId: "gpt-6.2-sol",
        config: { enabled: true, fiveHourPct: 95 },
        windows: persisted,
        now: NOW + 5 * 3600 * 1000 + 1,
      }).blocked
    ).toBe(false)
  })

  it("maps Anthropic UsageSnapshot fractions into percentage windows", () => {
    const windows = windowsFromAnthropicSnapshot({
      fetchedAt: NOW,
      source: "probe",
      status: "allowed_warning",
      representativeClaim: "five_hour",
      fiveHour: { utilization: 0.96, resetAt: RESET_5H, status: "warn" },
      sevenDay: { utilization: 0.42, resetAt: RESET_7D, status: "ok" },
      fallbackPercentage: null,
      overageDisabledReason: null,
      rawHeaders: {},
    })
    expect(windows).toEqual([
      { windowId: "five_hour", utilizationPct: 96, resetAt: RESET_5H, observedAt: NOW },
      { windowId: "seven_day", utilizationPct: 42, resetAt: RESET_7D, observedAt: NOW },
    ])
  })
})
