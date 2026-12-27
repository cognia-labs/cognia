import {
  addPooledKey,
  hasOnlyRefusedKeys,
  isKeyRefused,
  movePooledKey,
  recordKeyUse,
  recordKeyVerdict,
  removePooledKey,
  selectApiKey,
  type RotationSettings,
} from "./api-key-rotation"

describe("selectApiKey", () => {
  it("returns the single apiKey when rotation is disabled", () => {
    const s: RotationSettings = {
      apiKey: "solo",
      apiKeys: ["a", "b"],
      apiKeyRotationEnabled: false,
    }
    expect(selectApiKey(s)).toMatchObject({ apiKey: "solo", index: undefined, strategy: "single" })
  })

  it("returns the single apiKey when the pool is empty even if rotation is on", () => {
    const s: RotationSettings = { apiKey: "solo", apiKeys: [], apiKeyRotationEnabled: true }
    expect(selectApiKey(s).apiKey).toBe("solo")
    expect(selectApiKey(s).index).toBeUndefined()
  })

  it("round-robin advances from currentKeyIndex and wraps", () => {
    const base: RotationSettings = {
      apiKeys: ["k0", "k1", "k2"],
      apiKeyRotationEnabled: true,
      apiKeyRotationStrategy: "round-robin",
    }
    expect(selectApiKey({ ...base, currentKeyIndex: -1 })).toMatchObject({ apiKey: "k0", index: 0 })
    expect(selectApiKey({ ...base, currentKeyIndex: 0 })).toMatchObject({ apiKey: "k1", index: 1 })
    expect(selectApiKey({ ...base, currentKeyIndex: 2 })).toMatchObject({ apiKey: "k0", index: 0 })
    // No currentKeyIndex → starts at 0.
    expect(selectApiKey(base)).toMatchObject({ apiKey: "k0", index: 0 })
  })

  it("random uses the injected rng", () => {
    const s: RotationSettings = {
      apiKeys: ["k0", "k1", "k2", "k3"],
      apiKeyRotationEnabled: true,
      apiKeyRotationStrategy: "random",
    }
    expect(selectApiKey(s, { random: () => 0.5 })).toMatchObject({ apiKey: "k2", index: 2 })
    expect(selectApiKey(s, { random: () => 0 })).toMatchObject({ index: 0 })
    // r→1 clamps to the last index, never out of range.
    expect(selectApiKey(s, { random: () => 0.999999 })).toMatchObject({ index: 3 })
  })

  it("least-used picks the key with the lowest usage count", () => {
    const s: RotationSettings = {
      apiKeys: ["k0", "k1", "k2"],
      apiKeyRotationEnabled: true,
      apiKeyRotationStrategy: "least-used",
      apiKeyUsageStats: {
        k0: { usageCount: 5, lastUsed: 1, errorCount: 0 },
        k1: { usageCount: 2, lastUsed: 1, errorCount: 0 },
        // k2 has no stats → counts as 0 → least used.
      },
    }
    expect(selectApiKey(s)).toMatchObject({ apiKey: "k2", index: 2 })
  })

  it("trims whitespace and ignores blank keys in the pool", () => {
    const s: RotationSettings = {
      apiKeys: ["  ", "real ", ""],
      apiKeyRotationEnabled: true,
      apiKeyRotationStrategy: "round-robin",
      currentKeyIndex: -1,
    }
    expect(selectApiKey(s)).toMatchObject({ apiKey: "real", index: 0, poolSize: 1 })
  })
})

describe("recordKeyUse", () => {
  const sel = { apiKey: "k1", index: 1, strategy: "round-robin" as const, poolSize: 3 }
  const pool = ["k0", "k1", "k2"]

  it("returns null when no pooled key was selected", () => {
    expect(
      recordKeyUse({}, { apiKey: "x", index: undefined, strategy: "single", poolSize: 0 })
    ).toBeNull()
  })

  it("advances currentKeyIndex and bumps usage count + lastUsed", () => {
    const update = recordKeyUse(
      { apiKeys: pool, apiKeyUsageStats: { k1: { usageCount: 4, lastUsed: 1, errorCount: 0 } } },
      sel,
      { now: 12345 }
    )
    expect(update).not.toBeNull()
    expect(update!.currentKeyIndex).toBe(1)
    expect(update!.apiKeyUsageStats.k1).toEqual({ usageCount: 5, lastUsed: 12345, errorCount: 0 })
  })

  it("records an error and increments errorCount", () => {
    const update = recordKeyUse({ apiKeys: pool }, sel, { now: 9, error: "429 rate limited" })
    expect(update!.apiKeyUsageStats.k1).toMatchObject({
      usageCount: 1,
      errorCount: 1,
      lastError: "429 rate limited",
    })
  })
})

describe("recordKeyUse after the pool was edited", () => {
  const sel = { apiKey: "k1", index: 1, strategy: "round-robin" as const, poolSize: 3 }

  it("points at the key where it is now", () => {
    expect(recordKeyUse({ apiKeys: ["k1", "k2"] }, sel)!.currentKeyIndex).toBe(0)
  })

  it("records nothing for a key that was removed", () => {
    expect(recordKeyUse({ apiKeys: ["k0", "k2"] }, sel)).toBeNull()
  })
})

describe("editing the pool", () => {
  const usage = { usageCount: 1, lastUsed: 1, errorCount: 0 }
  const row: RotationSettings = {
    apiKeys: ["k0", "k1", "k2"],
    apiKeyRotationEnabled: true,
    apiKeyUsageStats: { k0: usage, k1: usage },
    currentKeyIndex: 1,
  }
  const nextKey = (edit: RotationSettings) => selectApiKey({ ...row, ...edit }).apiKey

  it("adds a key once", () => {
    expect(addPooledKey(row, " k3 ").apiKeys).toEqual(["k0", "k1", "k2", "k3"])
    expect(addPooledKey(row, "k1").apiKeys).toEqual(["k0", "k1", "k2"])
    expect(addPooledKey(undefined, "k0").apiKeys).toEqual(["k0"])
  })

  it.each([
    ["the last used one", "k1", "k2"],
    ["one before it", "k0", "k2"],
    ["one after it", "k2", "k0"],
  ])("goes on with the following key after removing %s", (_name, removed, following) => {
    const edit = removePooledKey(row, removed)
    expect(edit.apiKeys).not.toContain(removed)
    expect(edit.apiKeyUsageStats).not.toHaveProperty(removed)
    expect(nextKey(edit)).toBe(following)
  })

  it("starts at the first key after the last used first key is removed", () => {
    const edit = removePooledKey({ ...row, currentKeyIndex: 0 }, "k0")
    expect(selectApiKey({ ...row, ...edit }).apiKey).toBe("k1")
  })

  it("moves a key and keeps the place of the last used one", () => {
    const up = movePooledKey(row, "k2", -1)
    expect(up).toEqual({ apiKeys: ["k0", "k2", "k1"], currentKeyIndex: 2 })
    expect(nextKey(up)).toBe("k0")
    expect(movePooledKey(row, "k0", -1).apiKeys).toEqual(["k0", "k1", "k2"])
    expect(movePooledKey(row, "k0", 9).apiKeys).toEqual(["k1", "k2", "k0"])
  })

  it("leaves the pool alone for a key that is no longer in it", () => {
    expect(removePooledKey(row, "gone")).toEqual({ apiKeys: ["k0", "k1", "k2"] })
    expect(movePooledKey(row, "gone", 1)).toEqual({ apiKeys: ["k0", "k1", "k2"] })
  })
})

describe("refused keys", () => {
  const usage = { usageCount: 2, lastUsed: 5, errorCount: 0 }
  const refused = { ...usage, refusedAt: 9 }

  it("remembers a refusal under the key and forgets it once the key works", () => {
    const row: RotationSettings = { apiKey: "solo" }
    const marked = recordKeyVerdict(row, "solo", { refused: true, error: "invalid key", now: 9 })
    expect(marked).toEqual({
      apiKeyUsageStats: {
        solo: { usageCount: 0, lastUsed: 0, errorCount: 0, lastError: "invalid key", refusedAt: 9 },
      },
    })
    const after = { ...row, ...marked }
    expect(isKeyRefused(after, "solo")).toBe(true)
    expect(hasOnlyRefusedKeys(after)).toBe(true)
    // Another key takes its place without the mark.
    expect(hasOnlyRefusedKeys({ ...after, apiKey: "next" })).toBe(false)

    const cleared = recordKeyVerdict(after, "solo", { refused: false })
    expect(cleared?.apiKeyUsageStats.solo).not.toHaveProperty("refusedAt")
  })

  it("writes nothing for a key that is gone or a verdict already known", () => {
    expect(recordKeyVerdict({ apiKey: "solo" }, "old", { refused: true })).toBeNull()
    expect(recordKeyVerdict({ apiKey: "solo" }, "solo", { refused: false })).toBeNull()
    expect(
      recordKeyVerdict({ apiKey: "solo", apiKeyUsageStats: { solo: refused } }, "solo", {
        refused: true,
      })
    ).toBeNull()
  })

  it.each(["round-robin", "least-used", "random"] as const)(
    "rotates past a refused key under %s",
    (apiKeyRotationStrategy) => {
      const row: RotationSettings = {
        apiKeys: ["k0", "k1", "k2"],
        apiKeyRotationEnabled: true,
        apiKeyRotationStrategy,
        currentKeyIndex: 0,
        apiKeyUsageStats: { k0: usage, k1: refused, k2: usage },
      }
      for (const roll of [0, 0.4, 0.6, 0.99]) {
        expect(selectApiKey(row, { random: () => roll }).apiKey).not.toBe("k1")
      }
      expect(hasOnlyRefusedKeys(row)).toBe(false)
    }
  )

  it("still answers with a key when all of them were refused", () => {
    const row: RotationSettings = {
      apiKeys: ["k0", "k1"],
      apiKeyRotationEnabled: true,
      apiKeyUsageStats: { k0: refused, k1: refused },
    }
    expect(selectApiKey(row).apiKey).toBe("k0")
    expect(hasOnlyRefusedKeys(row)).toBe(true)
  })

  it("keeps the mark when the key is used again before its answer is in", () => {
    const row: RotationSettings = {
      apiKeys: ["k0"],
      apiKeyRotationEnabled: true,
      apiKeyUsageStats: { k0: refused },
    }
    expect(recordKeyUse(row, selectApiKey(row), { now: 20 })?.apiKeyUsageStats.k0).toEqual({
      ...refused,
      usageCount: 3,
      lastUsed: 20,
    })
  })
})
