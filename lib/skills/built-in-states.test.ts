import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { getCatalogSkill } from "./built-in-catalog"
import { loadBuiltInSkillStates } from "./built-in-states"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const ID = "skill_builtin_hatch_pet"
const workspace = (id: string, on: boolean) =>
  getDb().projects.put({
    id,
    name: id,
    capabilityOverlay: { skill: { [ID]: on } },
  } as unknown as Project)

describe("loadBuiltInSkillStates", () => {
  const entry = getCatalogSkill("hatch-pet")!

  it("lets one workspace turn on what the library has off, and only that one", async () => {
    await getDb().skills.update(ID, { status: "disabled" })
    await workspace("ws-a", true)
    await workspace("ws-b", false)
    const a = await loadBuiltInSkillStates({ projectId: "ws-a" })
    expect(a.effective["hatch-pet"]).toBe("enabled")
    expect(a.stored(entry)).toBe("disabled")
    const b = await loadBuiltInSkillStates({ projectId: "ws-b" })
    expect(b.effective["hatch-pet"]).toBe("disabled")
  })

  it("lets one workspace turn off what the library has on", async () => {
    await getDb().skills.update(ID, { status: "enabled" })
    await workspace("ws-a", false)
    const { effective } = await loadBuiltInSkillStates({ projectId: "ws-a" })
    expect(effective["hatch-pet"]).toBe("disabled")
  })

  it("falls back to the catalog's default when the row was never seeded", async () => {
    await getDb().skills.delete(ID)
    const { effective, stored } = await loadBuiltInSkillStates()
    expect(stored(entry)).toBe(entry.defaultEnabled ? "enabled" : "disabled")
    expect(effective["hatch-pet"]).toBe(stored(entry))
  })
})
