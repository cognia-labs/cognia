// The built-in presets' seed contribution (ADR-0250 §14 `builtinSeeds`):
// what the boot seeder runs, its fingerprint revision, and the section's
// reset. Uses fake-indexeddb through the shared database fixture.

import {
  createPreset,
  getPreset,
  listPresets,
  recordPresetUsage,
  setDefaultPreset,
  togglePresetFavorite,
} from "@/lib/db/prompt-presets"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import presetsModule from "./module"
import { BUILT_IN_PRESET_IDS, buildBuiltInPresets, isBuiltInPreset } from "./built-ins"
import { builtInSeeds, resetPresetsToBuiltIns, seedBuiltInPresets } from "./seed"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().promptPresets.clear()
})
afterAll(dbFixture.dispose)

describe("presets builtInSeeds", () => {
  it("is what the presets manifest names", async () => {
    const loaded = await presetsModule.builtinSeeds!.load()
    expect(loaded.builtInSeeds).toBe(builtInSeeds)
  })

  it("contributes one catalog seed whose revision holds the shipped text", () => {
    expect(builtInSeeds).toHaveLength(1)
    const [seed] = builtInSeeds
    expect(seed.id).toBe("catalog")
    expect(seed.phase).toBe("catalog")
    const revision = seed.revision!()
    for (const { id, content } of buildBuiltInPresets(1)) {
      expect(revision).toContain(id)
      expect(revision).toContain(JSON.stringify(content))
    }
    // No clock: the next boot has to find the same revision.
    expect(seed.revision!()).toBe(revision)
    expect(seed.run).toBe(seedBuiltInPresets)
  })

  it("seeds the canonical 12 built-ins when run", async () => {
    await builtInSeeds[0].run(getDb())
    const all = await listPresets()
    expect(all.filter((p) => p.isBuiltIn)).toHaveLength(12)
    for (const id of BUILT_IN_PRESET_IDS) expect(all.find((p) => p.id === id)).toBeDefined()
  })
})

describe("seedBuiltInPresets / resetPresetsToBuiltIns", () => {
  it("re-seeding is idempotent and refreshes seed data", async () => {
    await seedBuiltInPresets(getDb())
    const before = await listPresets()
    // Mutate a built-in directly via Dexie (simulates older seed data).
    const target = before[0]
    await getDb().promptPresets.update(target.id, { description: "stale" })
    await seedBuiltInPresets(getDb())
    const after = await getPreset(target.id)
    // bulkPut overwrites — built-in seed payload is canonical.
    expect(after?.description).not.toBe("stale")
    expect((await listPresets()).filter((p) => p.isBuiltIn)).toHaveLength(12)
  })

  it("keeps the favorite, the default and the usage a person gave a built-in", async () => {
    await seedBuiltInPresets(getDb())
    const { id } = (await listPresets())[0]
    await togglePresetFavorite(id)
    await setDefaultPreset(id)
    await recordPresetUsage(id)
    const chosen = await getPreset(id)
    await getDb().promptPresets.update(id, { description: "stale" })
    await seedBuiltInPresets(getDb())
    const after = await getPreset(id)
    expect(after).toMatchObject({
      isFavorite: true,
      isDefault: true,
      usageCount: 1,
      lastUsedAt: chosen!.lastUsedAt,
      createdAt: chosen!.createdAt,
    })
    expect(after!.description).toBe(chosen!.description)
  })

  it("never touches a person's own rows", async () => {
    const user = await createPreset({ name: "Mine", content: "x" })
    await seedBuiltInPresets(getDb())
    expect(await getPreset(user.id)).toMatchObject({ name: "Mine", content: "x" })
  })

  it("resetPresetsToBuiltIns wipes user rows and reseeds", async () => {
    await seedBuiltInPresets(getDb())
    const user = await createPreset({ name: "Mine", content: "x" })
    await resetPresetsToBuiltIns(getDb())
    expect(await getPreset(user.id)).toBeUndefined()
    expect((await listPresets()).filter((p) => p.isBuiltIn)).toHaveLength(12)
  })

  it("seeded rows read as built-ins and a person's do not", async () => {
    await seedBuiltInPresets(getDb())
    const user = await createPreset({ name: "Mine", content: "x" })
    const rows = await listPresets()
    expect(
      rows
        .filter((p) => isBuiltInPreset(p))
        .map((p) => p.id)
        .sort()
    ).toEqual([...BUILT_IN_PRESET_IDS].sort())
    expect(isBuiltInPreset(user)).toBe(false)
  })
})
