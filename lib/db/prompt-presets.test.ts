// Coverage for the prompt-presets CRUD layer (the built-in seeder's own
// coverage is `lib/presets/seed.test.ts`). Uses
// fake-indexeddb so the real Dexie indexes / transactions / upgrade hook
// run against an in-memory IDB.

import Dexie from "dexie"
import {
  clearDefaultPreset,
  createPreset,
  deletePreset,
  duplicatePreset,
  getDefaultPreset,
  getPreset,
  getPresetsByIds,
  listPresets,
  recordPresetUsage,
  reorderPresets,
  setDefaultPreset,
  togglePresetFavorite,
  updatePreset,
} from "./prompt-presets"
import { BUILT_IN_PRESET_IDS, buildBuiltInPresets } from "@/lib/presets/built-ins"
import { seedBuiltInPresets } from "@/lib/presets/seed"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  // Wipe so each test starts from a clean slate (the seeder still runs
  // automatically; we explicitly clear here for tests that don't want
  // built-ins around).
  await getDb().promptPresets.clear()
})
afterAll(dbFixture.dispose)

describe("createPreset", () => {
  it("inserts a row with sensible defaults", async () => {
    const preset = await createPreset({
      name: "  Summariser  ",
      content: "Summarise.",
    })
    expect(preset.id).toMatch(/^p_/)
    expect(preset.name).toBe("Summariser")
    expect(preset.isBuiltIn).toBe(false)
    expect(preset.isFavorite).toBe(false)
    expect(preset.usageCount).toBe(0)
    expect(preset.sortOrder).toBe(0)
    const fetched = await getPreset(preset.id)
    expect(fetched?.name).toBe("Summariser")
  })

  it("falls back to 'Untitled preset' when name is empty", async () => {
    const preset = await createPreset({ name: "   ", content: "x" })
    expect(preset.name).toBe("Untitled preset")
  })

  it("auto-increments sortOrder", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    const b = await createPreset({ name: "B", content: "y" })
    expect(b.sortOrder).toBe((a.sortOrder ?? 0) + 1)
  })

  it("routes through setDefaultPreset when isDefault is true", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    const b = await createPreset({ name: "B", content: "y", isDefault: true })
    const aFresh = await getPreset(a.id)
    const bFresh = await getPreset(b.id)
    expect(aFresh?.isDefault).toBe(false)
    expect(bFresh?.isDefault).toBe(true)
  })
})

describe("listPresets", () => {
  it("orders by sortOrder asc, then updatedAt desc", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    const b = await createPreset({ name: "B", content: "y" })
    // Tick clock for B to leapfrog A on updatedAt
    await new Promise((r) => setTimeout(r, 5))
    await updatePreset(b.id, { name: "B!" })
    const all = await listPresets()
    expect(all.map((p) => p.id)).toEqual([a.id, b.id])
  })
})

describe("updatePreset", () => {
  it("rejects edits to built-in presets", async () => {
    await seedBuiltInPresets(getDb())
    const builtIn = (await listPresets()).find((p) => p.isBuiltIn)!
    await expect(updatePreset(builtIn.id, { name: "x" })).rejects.toThrow(/Built-in/)
  })

  it("strips fields that aren't editable but persists patch", async () => {
    const preset = await createPreset({ name: "A", content: "x" })
    await updatePreset(preset.id, { description: "new desc" })
    const updated = await getPreset(preset.id)
    expect(updated?.description).toBe("new desc")
    expect(updated?.id).toBe(preset.id)
  })

  it("routes isDefault=true through setDefaultPreset", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    const b = await createPreset({ name: "B", content: "y" })
    await updatePreset(a.id, { isDefault: true })
    await updatePreset(b.id, { isDefault: true })
    const aFresh = await getPreset(a.id)
    const bFresh = await getPreset(b.id)
    expect(aFresh?.isDefault).toBe(false)
    expect(bFresh?.isDefault).toBe(true)
  })

  it("throws if preset is missing", async () => {
    await expect(updatePreset("nope", { name: "x" })).rejects.toThrow(/not found/)
  })
})

describe("deletePreset", () => {
  it("removes a user preset", async () => {
    const preset = await createPreset({ name: "A", content: "x" })
    await deletePreset(preset.id)
    expect(await getPreset(preset.id)).toBeUndefined()
  })

  it("rejects deletion of built-ins", async () => {
    await seedBuiltInPresets(getDb())
    const builtIn = (await listPresets()).find((p) => p.isBuiltIn)!
    await expect(deletePreset(builtIn.id)).rejects.toThrow(/Built-in/)
  })

  it("is a no-op for missing ids", async () => {
    await expect(deletePreset("nope")).resolves.toBeUndefined()
  })
})

describe("duplicatePreset", () => {
  it("clones every field but resets usage / id / built-in flag", async () => {
    await seedBuiltInPresets(getDb())
    const builtIn = (await listPresets()).find((p) => p.isBuiltIn)!
    const copy = await duplicatePreset(builtIn.id)
    expect(copy.id).not.toBe(builtIn.id)
    expect(copy.id).toMatch(/^p_/)
    expect(copy.isBuiltIn).toBe(false)
    expect(copy.isDefault).toBe(false)
    expect(copy.usageCount).toBe(0)
    expect(copy.lastUsedAt).toBeUndefined()
    expect(copy.name).toBe(`${builtIn.name} (Copy)`)
    expect(copy.content).toBe(builtIn.content)
    expect(copy.color).toBe(builtIn.color)
  })

  it("throws when source is missing", async () => {
    await expect(duplicatePreset("nope")).rejects.toThrow(/not found/)
  })
})

describe("setDefaultPreset / clearDefaultPreset", () => {
  it("enforces single-default invariant", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    const b = await createPreset({ name: "B", content: "y" })
    const c = await createPreset({ name: "C", content: "z" })
    await setDefaultPreset(a.id)
    await setDefaultPreset(b.id)
    const all = await listPresets()
    const defaults = all.filter((p) => p.isDefault)
    expect(defaults).toHaveLength(1)
    expect(defaults[0].id).toBe(b.id)
    expect(c.isDefault).toBeFalsy()
  })

  it("clearDefaultPreset wipes the flag", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    await setDefaultPreset(a.id)
    expect((await getDefaultPreset())?.id).toBe(a.id)
    await clearDefaultPreset()
    expect(await getDefaultPreset()).toBeUndefined()
  })

  it("setDefaultPreset throws when target is missing", async () => {
    await expect(setDefaultPreset("nope")).rejects.toThrow(/not found/)
  })

  it("clearDefaultPreset is a no-op when nothing is default", async () => {
    await clearDefaultPreset()
    expect(await getDefaultPreset()).toBeUndefined()
  })
})

describe("getDefaultPreset", () => {
  it("returns undefined when none marked default", async () => {
    await createPreset({ name: "A", content: "x" })
    expect(await getDefaultPreset()).toBeUndefined()
  })
})

describe("togglePresetFavorite", () => {
  it("flips the favorite flag", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    await togglePresetFavorite(a.id)
    expect((await getPreset(a.id))?.isFavorite).toBe(true)
    await togglePresetFavorite(a.id)
    expect((await getPreset(a.id))?.isFavorite).toBe(false)
  })

  it("throws on missing preset", async () => {
    await expect(togglePresetFavorite("nope")).rejects.toThrow(/not found/)
  })
})

describe("reorderPresets", () => {
  it("persists the new sortOrder", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    const b = await createPreset({ name: "B", content: "y" })
    const c = await createPreset({ name: "C", content: "z" })
    await reorderPresets([c.id, a.id, b.id])
    const ordered = await listPresets()
    expect(ordered.map((p) => p.id)).toEqual([c.id, a.id, b.id])
  })

  it("ignores ids missing from the supplied list", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    const b = await createPreset({ name: "B", content: "y" })
    await reorderPresets([b.id])
    const aFresh = await getPreset(a.id)
    const bFresh = await getPreset(b.id)
    expect(bFresh?.sortOrder).toBe(0)
    expect(aFresh?.sortOrder).toBe(a.sortOrder)
  })

  it("is a no-op for an empty list", async () => {
    await expect(reorderPresets([])).resolves.toBeUndefined()
  })
})

describe("recordPresetUsage", () => {
  it("does not update preset usage after the scoped read becomes stale", async () => {
    const db = getDb()
    const preset = await createPreset({ name: "Scoped", content: "Private" })
    let active = true
    const read = jest.spyOn(db.promptPresets, "get").mockImplementationOnce(() => {
      active = false
      return Dexie.Promise.resolve(preset)
    })
    const update = jest.spyOn(db.promptPresets, "update")
    try {
      await expect(
        recordPresetUsage(preset.id, {
          db,
          assertActive: () => {
            if (!active) throw new Error("Scope changed")
          },
        })
      ).rejects.toThrow("Scope changed")
      expect(update).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
      update.mockRestore()
    }
  })

  it("bumps usageCount and stamps lastUsedAt", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    await recordPresetUsage(a.id)
    const fresh = await getPreset(a.id)
    expect(fresh?.usageCount).toBe(1)
    expect(typeof fresh?.lastUsedAt).toBe("number")
  })

  it("is a no-op for missing presets", async () => {
    await expect(recordPresetUsage("nope")).resolves.toBeUndefined()
  })
})

describe("getPresetsByIds", () => {
  it("preserves caller order, drops missing", async () => {
    const a = await createPreset({ name: "A", content: "x" })
    const b = await createPreset({ name: "B", content: "y" })
    const out = await getPresetsByIds([b.id, "nope", a.id])
    expect(out.map((p) => p.id)).toEqual([b.id, a.id])
  })

  it("returns [] for empty input", async () => {
    expect(await getPresetsByIds([])).toEqual([])
  })
})

describe("buildBuiltInPresets / BUILT_IN_PRESET_IDS", () => {
  it("returns 12 distinct rows with the configured timestamp", () => {
    const rows = buildBuiltInPresets(42)
    expect(rows).toHaveLength(12)
    expect(new Set(rows.map((r) => r.id)).size).toBe(12)
    expect(rows.every((r) => r.createdAt === 42 && r.updatedAt === 42)).toBe(true)
  })

  it("BUILT_IN_PRESET_IDS contains every built-in id", () => {
    const rows = buildBuiltInPresets(0)
    for (const r of rows) {
      expect(BUILT_IN_PRESET_IDS.has(r.id)).toBe(true)
    }
  })
})
