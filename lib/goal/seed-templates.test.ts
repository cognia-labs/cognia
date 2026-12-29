/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { __resetDbForTesting, getDb, whenSeeded } from "@/lib/db/schema"
import goalModule from "./module"
import { BUILTIN_GOAL_TEMPLATES, builtInSeeds, seedGoalTemplates } from "./seed-templates"

beforeEach(async () => {
  await getDb().delete()
  __resetDbForTesting()
  getDb()
  await whenSeeded() // runs seedBuiltIns → seedGoalTemplates
})

describe("seedGoalTemplates", () => {
  it("seeds all built-in templates on first run (via whenSeeded)", async () => {
    const rows = await getDb().goalTemplates.toArray()
    const builtins = rows.filter((r) => r.builtin)
    expect(builtins).toHaveLength(BUILTIN_GOAL_TEMPLATES.length)
    expect(builtins.every((r) => r.builtin && !r.isFavorite)).toBe(true)
  })

  it("is idempotent — re-running adds no duplicates", async () => {
    await seedGoalTemplates()
    await seedGoalTemplates()
    const builtins = (await getDb().goalTemplates.toArray()).filter((r) => r.builtin)
    expect(builtins).toHaveLength(BUILTIN_GOAL_TEMPLATES.length)
  })

  it("refreshes the text an older build shipped and keeps the favourite", async () => {
    const { id, title } = BUILTIN_GOAL_TEMPLATES[0]!
    const existing = (await getDb().goalTemplates.get(id))!
    await getDb().goalTemplates.put({
      ...existing,
      title: "Older wording",
      isFavorite: true,
      createdAt: 1,
    })
    await seedGoalTemplates()
    expect(await getDb().goalTemplates.get(id)).toMatchObject({
      title,
      isFavorite: true,
      createdAt: 1,
    })
  })

  it("leaves the person's own templates alone", async () => {
    const own = {
      ...(await getDb().goalTemplates.get(BUILTIN_GOAL_TEMPLATES[0]!.id))!,
      id: "gtpl_mine",
      title: "Mine",
      builtin: false,
    }
    await getDb().goalTemplates.put(own)
    await seedGoalTemplates()
    expect(await getDb().goalTemplates.get("gtpl_mine")).toEqual(own)
  })
})

describe("goal builtInSeeds", () => {
  it("is what the goal manifest names", async () => {
    expect((await goalModule.builtinSeeds!.load()).builtInSeeds).toBe(builtInSeeds)
  })

  it("contributes the templates as a catalog seed whose revision holds their text", () => {
    expect(builtInSeeds).toHaveLength(1)
    const [seed] = builtInSeeds
    expect(seed).toMatchObject({ id: "templates", phase: "catalog" })
    for (const { id, objectiveText } of BUILTIN_GOAL_TEMPLATES) {
      expect(seed.revision?.()).toContain(id)
      expect(seed.revision?.()).toContain(JSON.stringify(objectiveText))
    }
  })

  it("seeds every built-in template when run", async () => {
    await getDb().goalTemplates.clear()
    await builtInSeeds[0].run(getDb())
    const ids = (await getDb().goalTemplates.toArray()).map((r) => r.id).sort()
    expect(ids).toEqual(BUILTIN_GOAL_TEMPLATES.map((t) => t.id).sort())
  })
})
