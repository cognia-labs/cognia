/** @jest-environment jsdom */
// The conservation contract: `sessionUsage` is the money and
// `providerCostDaily` is a projection of it. Every test here asserts the two
// agree after a write sequence that used to make them disagree.

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { recordSurfaceUsage, upsertSessionUsage, USAGE_SURFACES } from "@/lib/db/session-usage"
import type { SessionUsageRow } from "@/lib/db/session-usage"

import {
  applyRollupDelta,
  commitUsageRow,
  commitUsageRows,
  contributesToBudget,
  freezeUsageCost,
  rebuildProviderCostDaily,
  retractUsageRows,
  setBudgetMirrorSink,
  setUsagePricingSettingsSource,
  UsageLedgerDatabaseChangedError,
  type UsageCommitDaily,
} from "./usage-ledger"

const NOON = new Date(2026, 5, 5, 12, 0, 0).getTime()
const DAY_MS = 86_400_000

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

/** $1 per 1k input and $2 per 1k output, so the arithmetic stays readable. */
const flatPricing = () => ({ promptPer1M: 1000, completionPer1M: 2000 })

function row(over: Partial<SessionUsageRow> = {}): SessionUsageRow {
  return {
    messageId: "m1",
    sessionId: "s1",
    at: NOON,
    model: "test-model",
    providerId: "acme",
    inputTokens: 1000,
    outputTokens: 500,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    durationMs: 100,
    ...over,
  }
}

async function dailyTotal(providerId = "acme"): Promise<number> {
  const rows = await getDb().providerCostDaily.toArray()
  return rows.filter((r) => r.providerId === providerId).reduce((sum, r) => sum + r.totalCostUsd, 0)
}

async function ledgerTotal(): Promise<number> {
  const rows = await getDb().sessionUsage.toArray()
  return rows
    .filter((r) => r.imported !== true && r.costKnown !== false)
    .reduce((sum, r) => sum + r.costUsd, 0)
}

describe("freezeUsageCost", () => {
  it("prices an unfrozen row once and marks it derived", () => {
    const frozen = freezeUsageCost(row({ costUsd: 0 }), flatPricing)
    expect(frozen.costSource).toBe("derived")
    expect(frozen.costKnown).toBe(true)
    expect(frozen.costUsd).toBeCloseTo(1000 * 1e-3 + 500 * 2e-3, 6)
  })

  it("keeps a provider-reported figure as sdk", () => {
    const frozen = freezeUsageCost(row({ costUsd: 4.2 }), flatPricing)
    expect(frozen.costSource).toBe("sdk")
    expect(frozen.costUsd).toBe(4.2)
  })

  it("never re-prices an already frozen row", () => {
    const already = row({ costUsd: 9, costSource: "sdk", costKnown: true })
    expect(freezeUsageCost(already, flatPricing)).toBe(already)
  })

  it("marks an unpriceable model unknown rather than free", () => {
    const frozen = freezeUsageCost(row({ costUsd: 0 }), () => null)
    expect(frozen.costKnown).toBe(false)
    expect(frozen.costSource).toBe("unknown")
    expect(frozen.costUsd).toBe(0)
  })
})

describe("freezeUsageCost pricing context (F15)", () => {
  it("records the rates a derived cost was frozen against", () => {
    const frozen = freezeUsageCost(row(), flatPricing)
    expect(frozen.priceSnapshot).toEqual({
      promptPer1M: 1000,
      completionPer1M: 2000,
      currency: "USD",
    })
  })

  it("prices against the user's own custom rate when the source is installed", () => {
    const dispose = setUsagePricingSettingsSource(() => ({
      customProviders: [
        {
          id: "acme",
          customModelMetadata: {
            "test-model": { pricing: { promptPer1M: 3000, completionPer1M: 0 } },
          },
        },
      ],
    }))
    try {
      // 1k input at $3/1k: the custom rate, not the catalog's (none here).
      expect(freezeUsageCost(row({ outputTokens: 0 })).costUsd).toBeCloseTo(3, 9)
    } finally {
      dispose()
    }
  })

  it("keeps a turn with an unpriced server tool a lower bound, never a settled price", () => {
    const frozen = freezeUsageCost(
      row({ unitBreakdown: { requests: { web_search: 2 } } }),
      flatPricing
    )
    expect(frozen).toMatchObject({ costKnown: false, costSource: "unknown" })
    // The tokens were priced; the searches were not.
    expect(frozen.costUsd).toBeCloseTo(2, 9)
  })

  it("applies the row's fast-mode and data-residency modifiers", () => {
    const frozen = freezeUsageCost(row({ speed: "fast", inferenceGeo: "us" }), flatPricing)
    expect(frozen.costUsd).toBeCloseTo(2 * 2 * 1.1, 9)
    expect(frozen.priceSnapshot?.rateMultiplier).toBeCloseTo(2.2, 9)
  })

  it("prices a cache write carrying its TTL split exactly once (F04)", () => {
    // $1/1M input: 300 cache writes, 100 at 5m (1.25×) and 200 at 1h (2×).
    const frozen = freezeUsageCost(
      row({
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 300_000,
        cacheCreation5mTokens: 100_000,
        cacheCreation1hTokens: 200_000,
      }),
      () => ({ promptPer1M: 1, completionPer1M: 1 })
    )
    expect(frozen.costUsd).toBeCloseTo(0.125 + 0.4, 9)
  })
})

describe("contributesToBudget", () => {
  it("excludes imported spend", () => {
    expect(contributesToBudget(row({ imported: true }))).toBe(false)
  })

  it("excludes rows with no provider or no model", () => {
    expect(contributesToBudget(row({ providerId: undefined }))).toBe(false)
    expect(contributesToBudget(row({ model: undefined }))).toBe(false)
  })

  it("includes an ordinary local turn", () => {
    expect(contributesToBudget(row())).toBe(true)
  })

  it("treats every external-scan row as out of budget", () => {
    expect(contributesToBudget(row({ sourceId: "codex", imported: true }))).toBe(false)
  })
})

describe("commitUsageRow", () => {
  it("writes the ledger row and the projection in one go", async () => {
    const res = await commitUsageRow(row(), { resolve: flatPricing })
    expect(res?.replaced).toBe(false)
    expect(res?.dailies.map((d) => d.providerTotalUsd)).toEqual([expect.closeTo(2, 6)])
    expect(await ledgerTotal()).toBeCloseTo(await dailyTotal(), 9)
  })

  it("applies a DELTA on overwrite instead of a second increment", async () => {
    await commitUsageRow(row(), { resolve: flatPricing })
    // Same messageId, twice the tokens: a retry that produced a bigger turn.
    const res = await commitUsageRow(row({ inputTokens: 2000, outputTokens: 1000 }), {
      resolve: flatPricing,
    })
    expect(res?.replaced).toBe(true)
    expect(await getDb().sessionUsage.count()).toBe(1)
    const bucket = await getDb().providerCostDaily.toArray()
    expect(bucket).toHaveLength(1)
    expect(bucket[0].requestCount).toBe(1)
    expect(bucket[0].totalCostUsd).toBeCloseTo(4, 6)
    expect(await ledgerTotal()).toBeCloseTo(await dailyTotal(), 9)
  })

  it("retracts the old bucket when a retry switches model", async () => {
    await commitUsageRow(row(), { resolve: flatPricing })
    await commitUsageRow(row({ model: "other-model" }), { resolve: flatPricing })
    const buckets = await getDb().providerCostDaily.toArray()
    // The first model's bucket emptied out and was removed, not left at 0.
    expect(buckets).toHaveLength(1)
    expect(buckets[0].modelId).toBe("other-model")
    expect(await ledgerTotal()).toBeCloseTo(await dailyTotal(), 9)
  })

  it("keeps imported rows out of the projection but in the ledger", async () => {
    await commitUsageRow(row({ messageId: "imported:1", imported: true }), {
      resolve: flatPricing,
    })
    expect(await getDb().sessionUsage.count()).toBe(1)
    expect(await getDb().providerCostDaily.count()).toBe(0)
  })

  it("does not project an unpriceable turn as free spend", async () => {
    await commitUsageRow(row(), { resolve: () => null })
    const buckets = await getDb().providerCostDaily.toArray()
    // Tokens still roll up (volume is real), but no money is claimed.
    expect(buckets[0].totalCostUsd).toBe(0)
    expect(buckets[0].inputTokens).toBe(1000)
  })

  it("reconciles the injected mirror sink to the committed total", async () => {
    const seen: UsageCommitDaily[] = []
    const dispose = setBudgetMirrorSink((c) => seen.push(c))
    try {
      await commitUsageRow(row(), { resolve: flatPricing })
      await commitUsageRow(row({ messageId: "m2" }), { resolve: flatPricing })
    } finally {
      dispose()
    }
    expect(seen.map((s) => s.providerTotalUsd)).toEqual([2, 4])
    expect(seen[1].deltaUsd).toBeCloseTo(2, 6)
  })

  it("survives a throwing mirror sink", async () => {
    const dispose = setBudgetMirrorSink(() => {
      throw new Error("mirror is down")
    })
    try {
      await expect(commitUsageRow(row(), { resolve: flatPricing })).resolves.not.toBeNull()
    } finally {
      dispose()
    }
    expect(await getDb().sessionUsage.count()).toBe(1)
  })

  it("refuses a row with no identity", async () => {
    expect(await commitUsageRow(row({ messageId: "" }))).toBeNull()
    expect(await commitUsageRow(row({ sessionId: "" }))).toBeNull()
  })
})

describe("commitUsageRows (ADR-0253 D07)", () => {
  it("d07 commits a batch through the same projection, retracting what it replaces", async () => {
    // This device booked the turn; the Host's row for it arrives bigger.
    await commitUsageRow(row(), { resolve: flatPricing })
    const seen: UsageCommitDaily[] = []
    const dispose = setBudgetMirrorSink((c) => seen.push(c))
    try {
      await expect(
        commitUsageRows(
          [
            row({ inputTokens: 2000, outputTokens: 1000 }),
            row({ messageId: "m2" }),
            row({ messageId: "", sessionId: "s1" }),
          ],
          { resolve: flatPricing }
        )
      ).resolves.toEqual({ written: 2, removed: 0 })
    } finally {
      dispose()
    }
    const bucket = await getDb().providerCostDaily.toArray()
    expect(bucket).toHaveLength(1)
    expect(bucket[0].requestCount).toBe(2)
    expect(bucket[0].totalCostUsd).toBeCloseTo(6, 6)
    expect(await ledgerTotal()).toBeCloseTo(await dailyTotal(), 9)
    // One push per provider day, carrying the final total and the whole delta.
    expect(seen).toHaveLength(1)
    expect(seen[0].providerTotalUsd).toBeCloseTo(6, 6)
    expect(seen[0].deltaUsd).toBeCloseTo(4, 6)
  })

  it("d07 keeps the last of two rows with one id", async () => {
    await commitUsageRows([row(), row({ inputTokens: 2000, outputTokens: 1000 })], {
      resolve: flatPricing,
    })
    expect(await getDb().sessionUsage.count()).toBe(1)
    expect((await getDb().providerCostDaily.toArray())[0].totalCostUsd).toBeCloseTo(4, 6)
  })

  it("d07 retires a complete source's missing rows and nothing else", async () => {
    const scanned = (messageId: string) =>
      row({ messageId, sourceId: "codex", imported: true, costSource: "unknown" })
    await commitUsageRows([scanned("a"), scanned("b")])
    await commitUsageRow(row({ messageId: "local" }), { resolve: flatPricing })
    await expect(commitUsageRows([scanned("a")], { retireSource: "codex" })).resolves.toEqual({
      written: 1,
      removed: 1,
    })
    expect((await getDb().sessionUsage.toArray()).map((r) => r.messageId).sort()).toEqual([
      "a",
      "local",
    ])
    expect(await ledgerTotal()).toBeCloseTo(await dailyTotal(), 9)
  })

  it("d07 writes nothing when the caller's scope moved on", async () => {
    await expect(
      commitUsageRows([row()], {
        assertCurrent: () => {
          throw new Error("Sync scope changed")
        },
      })
    ).rejects.toThrow("Sync scope changed")
    expect(await getDb().sessionUsage.count()).toBe(0)
  })
})

describe("conservation across every surface", () => {
  it.each(USAGE_SURFACES.filter((s) => s !== "imported"))(
    "keeps ledger and projection equal for the %s surface",
    async (surface) => {
      await recordSurfaceUsage({
        surface,
        operationId: `op-${surface}`,
        usage: {
          inputTokens: 1000,
          outputTokens: 500,
          model: "test-model",
          providerId: "acme",
          costUsd: 1.5,
        },
        at: NOON,
      })
      // Written twice: a retried operation must not double the projection.
      await recordSurfaceUsage({
        surface,
        operationId: `op-${surface}`,
        usage: {
          inputTokens: 1000,
          outputTokens: 500,
          model: "test-model",
          providerId: "acme",
          costUsd: 1.5,
        },
        at: NOON,
      })
      expect(await getDb().sessionUsage.count()).toBe(1)
      expect(await dailyTotal()).toBeCloseTo(1.5, 6)
      expect(await ledgerTotal()).toBeCloseTo(await dailyTotal(), 9)
    }
  )

  it("never lets an imported surface reach the projection", async () => {
    await recordSurfaceUsage({
      surface: "imported",
      operationId: "x",
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        model: "test-model",
        providerId: "acme",
        costUsd: 99,
        imported: true,
      },
      at: NOON,
    })
    expect(await getDb().providerCostDaily.count()).toBe(0)
  })
})

describe("budget mirror after a correction (F06)", () => {
  it("pushes the old provider's lowered total when a correction moves the row", async () => {
    const pushed: UsageCommitDaily[] = []
    const dispose = setBudgetMirrorSink((daily) => pushed.push(daily))
    try {
      await commitUsageRow(row({ providerId: "provider-a" }), { resolve: flatPricing })
      pushed.length = 0
      await commitUsageRow(row({ providerId: "provider-b" }), { resolve: flatPricing })
    } finally {
      dispose()
    }
    expect(pushed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: "provider-b",
          providerTotalUsd: expect.closeTo(2, 6),
        }),
        expect.objectContaining({
          providerId: "provider-a",
          providerTotalUsd: 0,
          deltaUsd: expect.closeTo(-2, 6),
        }),
      ])
    )
  })
})

describe("account database pin (F27)", () => {
  it("refuses a write meant for another account database", async () => {
    await expect(
      commitUsageRow(row(), { resolve: flatPricing, expectDatabase: "some-other-account" })
    ).rejects.toBeInstanceOf(UsageLedgerDatabaseChangedError)
    expect(await getDb().sessionUsage.count()).toBe(0)
    await expect(
      commitUsageRows([row()], { resolve: flatPricing, expectDatabase: "some-other-account" })
    ).rejects.toBeInstanceOf(UsageLedgerDatabaseChangedError)
    expect(await getDb().sessionUsage.count()).toBe(0)
    // The database the write was started for still takes it.
    await commitUsageRow(row(), { resolve: flatPricing, expectDatabase: getDb().name })
    expect(await getDb().sessionUsage.count()).toBe(1)
  })
})

describe("retractUsageRows", () => {
  it("publishes budget changes only when the enclosing mirror reset commits", async () => {
    await commitUsageRow(row(), { resolve: flatPricing })
    const db = getDb()
    const sink = jest.fn()
    const dispose = setBudgetMirrorSink(sink)
    const reset = (fail: boolean) =>
      db.transaction("rw", db.sessionUsage, db.providerCostDaily, async () => {
        await retractUsageRows(["m1"])
        if (fail) throw new Error("mirror reset cancelled")
      })
    try {
      await expect(reset(true)).rejects.toThrow("mirror reset cancelled")
      expect(await dailyTotal()).toBe(2)
      expect(sink).not.toHaveBeenCalled()
      await reset(false)
      expect(await dailyTotal()).toBe(0)
      expect(sink).toHaveBeenCalledTimes(1)
      expect(sink).toHaveBeenCalledWith(expect.objectContaining({ providerTotalUsd: 0 }))
    } finally {
      dispose()
    }
  })
})

describe("applyRollupDelta", () => {
  it("deletes a bucket a retraction empties instead of leaving a zero row", async () => {
    const db = getDb()
    const key = { day: "2026-06-05", providerId: "acme", modelId: "m" }
    await applyRollupDelta(
      db.providerCostDaily,
      key,
      { costUsd: 2, inputTokens: 10, outputTokens: 5, requestCount: 1 },
      NOON
    )
    await applyRollupDelta(
      db.providerCostDaily,
      key,
      { costUsd: -2, inputTokens: -10, outputTokens: -5, requestCount: -1 },
      NOON
    )
    expect(await db.providerCostDaily.count()).toBe(0)
  })

  it("clamps a bucket at zero rather than going negative", async () => {
    const db = getDb()
    const key = { day: "2026-06-05", providerId: "acme", modelId: "m" }
    await applyRollupDelta(
      db.providerCostDaily,
      key,
      { costUsd: -5, inputTokens: 1, outputTokens: 0, requestCount: 0 },
      NOON
    )
    const stored = await db.providerCostDaily.toArray()
    expect(stored[0].totalCostUsd).toBe(0)
  })
})

describe("rebuildProviderCostDaily", () => {
  it("converges a projection that drifted", async () => {
    await commitUsageRow(row(), { resolve: flatPricing })
    // Simulate the pre-ADR-0165 drift: a second, parallel increment.
    const db = getDb()
    const [bucket] = await db.providerCostDaily.toArray()
    await db.providerCostDaily.put({ ...bucket, totalCostUsd: bucket.totalCostUsd * 3 })
    expect(await dailyTotal()).toBeCloseTo(6, 6)

    const result = await rebuildProviderCostDaily(90, { now: NOON, resolve: flatPricing })
    expect(result.rows).toBe(1)
    expect(await dailyTotal()).toBeCloseTo(2, 6)
    expect(await ledgerTotal()).toBeCloseTo(await dailyTotal(), 9)
  })

  it("drops buckets whose ledger rows are gone", async () => {
    await commitUsageRow(row(), { resolve: flatPricing })
    await getDb().sessionUsage.clear()
    await rebuildProviderCostDaily(90, { now: NOON, resolve: flatPricing })
    expect(await getDb().providerCostDaily.count()).toBe(0)
  })

  it("leaves buckets outside the window alone", async () => {
    const db = getDb()
    await db.providerCostDaily.put({
      id: "2000-01-01|acme|old",
      day: "2000-01-01",
      providerId: "acme",
      modelId: "old",
      totalCostUsd: 7,
      requestCount: 1,
      updatedAt: 0,
    })
    await rebuildProviderCostDaily(7, { now: NOON, resolve: flatPricing })
    expect(await db.providerCostDaily.get("2000-01-01|acme|old")).toBeDefined()
  })

  it("rebuilds the window's first day whole, morning included (F07)", async () => {
    const now = new Date(2026, 5, 10, 15, 0, 0).getTime()
    const firstDay = new Date(2026, 5, 3)
    const morning = new Date(firstDay).setHours(9, 0, 0, 0)
    const evening = new Date(firstDay).setHours(20, 0, 0, 0)
    // $2 in the morning, $3 in the evening of the window's first day.
    await commitUsageRow(
      row({ messageId: "am", at: morning, outputTokens: 0, inputTokens: 2000 }),
      {
        resolve: flatPricing,
      }
    )
    await commitUsageRow(
      row({ messageId: "pm", at: evening, outputTokens: 0, inputTokens: 3000 }),
      {
        resolve: flatPricing,
      }
    )
    expect(await dailyTotal()).toBeCloseTo(5, 6)
    await rebuildProviderCostDaily(7, { now, resolve: flatPricing })
    expect(await dailyTotal()).toBeCloseTo(5, 6)
  })

  it("excludes imported rows from the rebuilt projection", async () => {
    await upsertSessionUsage(
      freezeUsageCost(row({ messageId: "i1", imported: true, costUsd: 5 }), flatPricing)
    )
    await upsertSessionUsage(freezeUsageCost(row({ at: NOON - DAY_MS }), flatPricing))
    await rebuildProviderCostDaily(90, { now: NOON, resolve: flatPricing })
    expect(await dailyTotal()).toBeCloseTo(2, 6)
  })
})
