// The built-in skills' seed contribution (ADR-0250 §14 `builtinSeeds`): what
// the boot seeder runs, its fingerprint revision, and the read-merge that keeps
// a person's status. Uses fake-indexeddb through the shared database fixture.

import {
  getSkill,
  listSkills,
  renderSkillsCatalog,
  setSkillStatus,
  updateSkill,
} from "@/lib/db/skills"
import { listResourcesForSkill } from "@/lib/db/skill-resources"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { BUILT_IN_SKILL_CATALOG } from "./built-in-catalog"
import { builtInSeeds, seedBuiltInSkills } from "./builtin-seed"
import { inferBuiltInSkillIntents } from "./intent-resolver"
import { resolveSkillDelivery } from "./delivery"
import {
  createSkillLoadContext,
  loadSkillForSession,
  loadSkillResourceForSession,
  releaseSkillLoadContext,
} from "./runtime-loader"
import skillsModule from "./module"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().skills.clear()
  await getDb().skillResources.clear()
})
afterAll(dbFixture.dispose)

describe("skills builtInSeeds", () => {
  it("is what the skills manifest names", async () => {
    expect((await skillsModule.builtinSeeds!.load()).builtInSeeds).toBe(builtInSeeds)
  })

  it("contributes one catalog seed that seeds every built-in skill", async () => {
    expect(builtInSeeds).toHaveLength(1)
    expect(builtInSeeds[0]).toMatchObject({ id: "catalog", phase: "catalog" })
    await builtInSeeds[0].run(getDb())
    const builtIns = (await listSkills()).filter((s) => s.isBuiltIn)
    expect(builtIns).toHaveLength(5 + BUILT_IN_SKILL_CATALOG.length)
  })

  it("names every built-in by id, canonical id, delivery and resource count", () => {
    const revision = builtInSeeds[0].revision!()
    // Byte-identical to the part the data layer's seeder used to compute itself.
    expect(revision).toBe(
      `skills:${BUILT_IN_SKILL_CATALOG.map(
        (s) => `${s.id}:${s.canonicalId}:${s.delivery}:${s.resourceManifest?.length ?? 0}`
      ).join(",")}`
    )
    const entries = revision.slice("skills:".length).split(",")
    expect(entries).toHaveLength(BUILT_IN_SKILL_CATALOG.length)
  })
})

describe("seedBuiltInSkills", () => {
  it("seeds generic and catalog built-ins idempotently and preserves status", async () => {
    await seedBuiltInSkills()
    const all = await listSkills()
    const builtIns = all.filter((s) => s.isBuiltIn)
    expect(builtIns.length).toBe(5 + BUILT_IN_SKILL_CATALOG.length)
    // Disable one, then reseed; status must be preserved.
    await setSkillStatus(builtIns[0].id, "disabled")
    await seedBuiltInSkills()
    expect((await getSkill(builtIns[0].id))?.status).toBe("disabled")
    // No duplicates introduced.
    const after = await listSkills()
    expect(after.filter((s) => s.isBuiltIn).length).toBe(5 + BUILT_IN_SKILL_CATALOG.length)
  })

  it("seeds contextual catalog skills enabled by default, keyed by canonical id", async () => {
    await seedBuiltInSkills()
    const im = await getSkill("skill_builtin_im_auto_reply")
    expect(im).toBeDefined()
    expect(im?.isBuiltIn).toBe(true)
    expect(im?.status).toBe("enabled")
    expect(im?.canonicalId).toBe("builtin:im-auto-reply")
    expect(im?.content.length).toBeGreaterThan(0)
    expect((await getSkill("skill_builtin_plugin_authoring"))?.status).toBe("disabled")
    // The generic style skills stay enabled.
    expect((await getSkill("skill_builtin_concise"))?.status).toBe("enabled")
  })

  it("makes the hatch assistant and its resources available on demand and respects a disabled skill", async () => {
    const id = "skill_builtin_hatch_pet"
    await seedBuiltInSkills()
    const row = await getSkill(id)
    expect(row).toMatchObject({
      slug: "hatch-pet",
      isBuiltIn: true,
      canonicalId: "builtin:hatch-pet",
      status: "enabled",
    })
    const intents = inferBuiltInSkillIntents("用 $hatch-pet 创建桌宠")
    const delivery = resolveSkillDelivery({ intents })
    expect(delivery.catalog.map((skill) => skill.storageId)).toEqual([id])
    expect(delivery.injected).toEqual([])
    expect(resolveSkillDelivery({ intents, surfaceSkillsEnabled: false }).catalog).toEqual([])
    const sessionId = "pet-studio"
    createSkillLoadContext({ sessionId, allowedSkillIds: delivery.resourceSkillIds })
    try {
      const result = await loadSkillForSession(sessionId, "builtin:hatch-pet")
      expect(result).toMatchObject({ ok: true, skill: { id } })
      if (!result.ok) throw new Error(result.error)
      expect(result.baseDir).toBeUndefined()
      for (const path of ["references/animation.md", "scripts/pet_atlas.py"]) {
        const payload = await loadSkillResourceForSession(sessionId, "hatch-pet", path)
        expect(payload).toMatchObject({ ok: true, binary: false, content: expect.any(String) })
        expect(result.content).toContain(path)
      }
      await setSkillStatus(id, "disabled")
      await seedBuiltInSkills()
      expect((await getSkill(id))?.status).toBe("disabled")
      expect(await loadSkillForSession(sessionId, id)).toMatchObject({
        ok: false,
        code: "out_of_scope",
      })
    } finally {
      releaseSkillLoadContext(sessionId)
    }
  })

  it("enables diagram design by default while preserving a user disable", async () => {
    await seedBuiltInSkills()
    const diagram = await getSkill("skill_builtin_diagram_design")
    expect(diagram?.status).toBe("enabled")

    const implicitCatalog = renderSkillsCatalog([diagram!])
    expect(implicitCatalog).toContain("Diagram Design")
    expect(implicitCatalog).toContain("full instructions are NOT loaded")
    expect(implicitCatalog).not.toContain("Required output contract")

    await setSkillStatus(diagram!.id, "disabled")
    await seedBuiltInSkills()
    expect((await getSkill(diagram!.id))?.status).toBe("disabled")
  })

  it("serves curated diagram resources from the read-only overlay without seeding Dexie", async () => {
    await seedBuiltInSkills()
    const resources = await listResourcesForSkill("skill_builtin_diagram_design")
    expect(
      resources.filter((resource) => resource.path.startsWith("references/type-"))
    ).toHaveLength(27)
    expect(
      resources.filter((resource) => /^assets\/example-.*\.html$/.test(resource.path))
    ).toHaveLength(27)
    expect(resources.some((resource) => resource.path === "assets/template.html")).toBe(true)
    expect(
      await getDb().skillResources.where("skillId").equals("skill_builtin_diagram_design").count()
    ).toBe(0)
  })

  it("serves each functional skill's resources deterministically across reseeds", async () => {
    await seedBuiltInSkills()
    const refs = await listResourcesForSkill("skill_builtin_im_auto_reply")
    expect(refs.length).toBeGreaterThan(0)
    expect(refs.every((r) => r.kind === "reference")).toBe(true)
    expect(refs.some((r) => r.path.startsWith("references/"))).toBe(true)
    // Reseeding must not duplicate resources (idempotent guard).
    await seedBuiltInSkills()
    const after = await listResourcesForSkill("skill_builtin_im_auto_reply")
    expect(after.length).toBe(refs.length)
  })

  it("skips redundant row writes on an unchanged reseed", async () => {
    await seedBuiltInSkills()
    const db = getDb()
    const putSpy = jest.spyOn(db.skills, "put")
    await seedBuiltInSkills()
    expect(putSpy).not.toHaveBeenCalled()
    putSpy.mockRestore()
  })

  it("rewrites a row whose content drifted from the catalog", async () => {
    await seedBuiltInSkills()
    const target = (await listSkills()).find((s) => s.isBuiltIn)!
    const fresh = target.content
    await updateSkill(target.id, { content: "stale drifted body" })
    const db = getDb()
    const putSpy = jest.spyOn(db.skills, "put")
    await seedBuiltInSkills()
    expect(putSpy).toHaveBeenCalled()
    // Reseed restores the catalog content for the drifted row.
    expect((await getSkill(target.id))?.content).toBe(fresh)
    putSpy.mockRestore()
  })
})
