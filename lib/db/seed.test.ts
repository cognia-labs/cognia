/** @jest-environment jsdom */
// Coverage for the first-run seeder — verifies that all built-in surfaces are
// populated, re-invoking is idempotent, steady-state restarts skip the full
// seed + publication-reconciliation scan via `storageLayout`, and invalidation
// or `force: true` re-runs seeding.

import "fake-indexeddb/auto"
import {
  SEED_STATE_MARKER_ID,
  computeBuiltInSeedFingerprint,
  invalidateBuiltInSeedState,
  seedBuiltIns,
} from "./seed"
import { CURRENT_SCHEMA_VERSION, __resetDbForTesting, getDb, whenSeeded } from "./schema"

beforeEach(async () => {
  await getDb().delete()
  __resetDbForTesting()
  getDb()
  await whenSeeded()
})

describe("seedBuiltIns", () => {
  it("populates every built-in surface and records the skip marker", async () => {
    const db = getDb()
    const characters = (await db.characters.toArray()).filter((c) => c.isBuiltIn)
    const skills = (await db.skills.toArray()).filter((s) => s.isBuiltIn)
    const presets = (await db.promptPresets.toArray()).filter((p) => p.isBuiltIn)
    const teams = (await db.teams.toArray()).filter((t) => t.isBuiltIn)
    expect(characters.length).toBeGreaterThanOrEqual(5)
    expect(skills.length).toBeGreaterThanOrEqual(5)
    expect(presets.length).toBeGreaterThanOrEqual(12)
    expect(teams.length).toBeGreaterThanOrEqual(1)

    const marker = await db.table("storageLayout").get(SEED_STATE_MARKER_ID)
    expect(marker).toMatchObject({
      id: SEED_STATE_MARKER_ID,
      fingerprint: computeBuiltInSeedFingerprint(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    })
  })

  it("skips table scans on steady-state restarts when the fingerprint matches", async () => {
    const db = getDb()
    const wfSpy = jest.spyOn(db.workflows, "toArray")
    const skillSpy = jest.spyOn(db.skills, "toArray")
    const verSpy = jest.spyOn(db.workflowVersions, "toArray")
    const depSpy = jest.spyOn(db.workflowDeployments, "toArray")

    await seedBuiltIns()

    expect(wfSpy).not.toHaveBeenCalled()
    expect(skillSpy).not.toHaveBeenCalled()
    expect(verSpy).not.toHaveBeenCalled()
    expect(depSpy).not.toHaveBeenCalled()
    wfSpy.mockRestore()
    skillSpy.mockRestore()
    verSpy.mockRestore()
    depSpy.mockRestore()
  })

  it("re-runs idempotently when forced or after marker invalidation (no duplicates)", async () => {
    const db = getDb()
    const wfSpy = jest.spyOn(db.workflows, "toArray")
    await seedBuiltIns({ force: true })
    expect(wfSpy).toHaveBeenCalled()
    wfSpy.mockClear()

    await invalidateBuiltInSeedState(db)
    await seedBuiltIns()
    expect(wfSpy).toHaveBeenCalled()
    wfSpy.mockRestore()

    const presets = (await db.promptPresets.toArray()).filter((p) => p.isBuiltIn)
    const characters = (await db.characters.toArray()).filter((c) => c.isBuiltIn)
    const teams = (await db.teams.toArray()).filter((t) => t.isBuiltIn)
    // Each builtin id is unique — repeat seeds upsert in place.
    expect(new Set(presets.map((p) => p.id)).size).toBe(presets.length)
    expect(new Set(characters.map((c) => c.id)).size).toBe(characters.length)
    expect(new Set(teams.map((t) => t.id)).size).toBe(teams.length)
  })

  it("teams seed references existing built-in characters", async () => {
    const db = getDb()
    const teams = (await db.teams.toArray()).filter((t) => t.isBuiltIn)
    const characterIds = new Set((await db.characters.toArray()).map((c) => c.id))
    for (const team of teams) {
      for (const member of team.members) {
        expect(characterIds.has(member.characterId)).toBe(true)
      }
    }
  })
})
