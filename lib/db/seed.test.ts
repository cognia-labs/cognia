/** @jest-environment jsdom */
// Coverage for the first-run seeder — verifies that all built-in surfaces are
// populated, re-invoking is idempotent, steady-state restarts skip the full
// seed + publication-reconciliation scan via `storageLayout`, invalidation or
// `force: true` re-runs seeding, the module contributions (ADR-0250 §14
// `builtinSeeds`) run phase by phase, and the fingerprint stays byte-identical
// to the one the seeder computed before the catalogs moved into their modules.

import "fake-indexeddb/auto"
import type { BuiltInSeed, ModuleBuiltinSeedsEntry } from "@/lib/modules/manifest-types"
import { BUILTIN_GOAL_TEMPLATES } from "@/lib/goal/seed-templates"
import { BUILT_IN_PRESET_IDS } from "@/lib/presets/built-ins"
import { BUILT_IN_SKILL_CATALOG } from "@/lib/skills/built-in-catalog"
import { buildBuiltInWorkflowTemplates } from "@/lib/workflow/definition/seed"
import { getBuiltinCharacterPack } from "./builtin-character-pack"
import { __setModuleBuiltInSeedsForTesting } from "./module-seeds"
import {
  SEED_STATE_MARKER_ID,
  computeBuiltInSeedFingerprint,
  invalidateBuiltInSeedState,
  seedBuiltIns,
} from "./seed"
import { CURRENT_SCHEMA_VERSION, __resetDbForTesting, getDb, whenSeeded } from "./schema"

beforeEach(async () => {
  __setModuleBuiltInSeedsForTesting(null)
  await getDb().delete()
  __resetDbForTesting()
  getDb()
  await whenSeeded()
})

afterAll(() => __setModuleBuiltInSeedsForTesting(null))

function entry(
  module: string,
  builtInSeeds: readonly BuiltInSeed[],
  stage: ModuleBuiltinSeedsEntry["stage"] = "stable"
): ModuleBuiltinSeedsEntry {
  return { module, stage, load: async () => ({ builtInSeeds }) }
}

async function marker() {
  return getDb().table("storageLayout").get(SEED_STATE_MARKER_ID)
}

describe("seedBuiltIns", () => {
  it("populates every built-in surface and records the skip marker", async () => {
    const db = getDb()
    const characters = (await db.characters.toArray()).filter((c) => c.isBuiltIn)
    const skills = (await db.skills.toArray()).filter((s) => s.isBuiltIn)
    const presets = (await db.promptPresets.toArray()).filter((p) => p.isBuiltIn)
    const teams = (await db.teams.toArray()).filter((t) => t.isBuiltIn)
    const workflows = (await db.workflows.toArray()).filter((w) => w.isBuiltIn)
    const goals = (await db.goalTemplates.toArray()).filter((g) => g.builtin)
    expect(characters.length).toBeGreaterThanOrEqual(5)
    expect(skills).toHaveLength(5 + BUILT_IN_SKILL_CATALOG.length)
    expect(presets).toHaveLength(BUILT_IN_PRESET_IDS.size)
    expect(teams.length).toBeGreaterThanOrEqual(1)
    expect(workflows).toHaveLength(buildBuiltInWorkflowTemplates().length)
    expect(goals).toHaveLength(BUILTIN_GOAL_TEMPLATES.length)

    expect(await marker()).toMatchObject({
      id: SEED_STATE_MARKER_ID,
      fingerprint: await computeBuiltInSeedFingerprint(),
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
    const skills = (await db.skills.toArray()).filter((s) => s.isBuiltIn)
    // Each builtin id is unique — repeat seeds upsert in place.
    expect(new Set(presets.map((p) => p.id)).size).toBe(presets.length)
    expect(new Set(characters.map((c) => c.id)).size).toBe(characters.length)
    expect(new Set(teams.map((t) => t.id)).size).toBe(teams.length)
    expect(new Set(skills.map((s) => s.id)).size).toBe(skills.length)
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

describe("module seed contributions", () => {
  it("runs the catalogs concurrently, then the references, then the reconciliations", async () => {
    const order: string[] = []
    let releaseFirst!: () => void
    const firstMayFinish = new Promise<void>((resolve) => (releaseFirst = resolve))
    __setModuleBuiltInSeedsForTesting([
      entry("alpha", [
        {
          id: "late",
          phase: "reconcile",
          run: async () => void order.push("alpha.late"),
        },
        {
          // Waits for a catalog seed of another module: only a concurrent
          // catalog phase lets both finish.
          id: "first",
          phase: "catalog",
          revision: () => "alpha:first",
          run: async () => {
            await firstMayFinish
            order.push("alpha.first")
          },
        },
      ]),
      entry("beta", [
        {
          id: "second",
          phase: "catalog",
          revision: () => "beta:second",
          run: async () => {
            order.push("beta.second")
            releaseFirst()
          },
        },
        {
          id: "pointer",
          phase: "references",
          run: async (db) => {
            // The pass hands each seed the database it opened.
            expect(db).toBe(getDb())
            order.push("beta.pointer")
          },
        },
      ]),
    ])

    await seedBuiltIns({ force: true })

    expect(order).toEqual(["beta.second", "alpha.first", "beta.pointer", "alpha.late"])
  })

  it("leaves an experimental module's seeds out", async () => {
    const run = jest.fn(async () => {})
    __setModuleBuiltInSeedsForTesting([
      entry("dormant", [{ id: "catalog", phase: "catalog", run }], "experimental"),
    ])
    await seedBuiltIns({ force: true })
    expect(run).not.toHaveBeenCalled()
  })

  it("fails the pass and records no marker when a contribution fails to load", async () => {
    await invalidateBuiltInSeedState()
    const run = jest.fn(async () => {})
    __setModuleBuiltInSeedsForTesting([
      entry("ok", [{ id: "catalog", phase: "catalog", revision: () => "ok:1", run }]),
      {
        module: "broken",
        stage: "stable",
        load: async () => {
          throw new Error("chunk failed")
        },
      },
    ])

    await expect(seedBuiltIns()).rejects.toThrow(/module "broken" failed to load/)
    expect(run).not.toHaveBeenCalled()
    expect(await marker()).toBeUndefined()
  })

  it("fails the pass before the marker when a seed throws, and retries on the next call", async () => {
    await invalidateBuiltInSeedState()
    const run = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error("quota"))
      .mockResolvedValue(undefined)
    __setModuleBuiltInSeedsForTesting([
      entry("flaky", [{ id: "catalog", phase: "catalog", revision: () => "flaky:1", run }]),
    ])

    await expect(seedBuiltIns()).rejects.toThrow("quota")
    expect(await marker()).toBeUndefined()

    await seedBuiltIns()
    expect(run).toHaveBeenCalledTimes(2)
    expect((await marker())?.fingerprint).toBe(await computeBuiltInSeedFingerprint())
  })
})

describe("computeBuiltInSeedFingerprint", () => {
  // The seeder's hash, as it was before the catalogs moved into their modules.
  function fnv1a32(input: string): string {
    let hash = 0x811c9dc5
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193)
    }
    return (hash >>> 0).toString(16).padStart(8, "0")
  }

  it("is byte-identical to the fingerprint the seeder computed before contributions", async () => {
    const pack = getBuiltinCharacterPack()
    const parts = [
      `schema:${CURRENT_SCHEMA_VERSION}`,
      pack
        ? `chars:${pack.version}:${pack.characters.map((c) => `${c.localId}:${c.name}`).join(",")}`
        : "chars:none",
      `skills:${BUILT_IN_SKILL_CATALOG.map(
        (s) => `${s.id}:${s.canonicalId}:${s.delivery}:${s.resourceManifest?.length ?? 0}`
      ).join(",")}`,
      `presets:${[...BUILT_IN_PRESET_IDS].join(",")}`,
      `workflows:${buildBuiltInWorkflowTemplates()
        .map((w) => `${w.id}:${w.updatedAt}:${w.nodes.length}`)
        .join(",")}`,
      `goals:${BUILTIN_GOAL_TEMPLATES.map((g) => g.id).join(",")}`,
      "teams-v1:brainstorm,research_squad,doc_polishers,code_review_pair",
    ]
    expect(await computeBuiltInSeedFingerprint()).toBe(
      `v1:${fnv1a32(parts.join("|"))}:${parts.length}`
    )
  })

  it("changes when a contributed revision changes or a seed joins, and ignores reconciliations", async () => {
    const seed = (revision: string): BuiltInSeed => ({
      id: "catalog",
      phase: "catalog",
      revision: () => revision,
      run: async () => {},
    })
    const reconcile: BuiltInSeed = { id: "sweep", phase: "reconcile", run: async () => {} }

    __setModuleBuiltInSeedsForTesting([entry("alpha", [seed("alpha:1")])])
    const base = await computeBuiltInSeedFingerprint()
    __setModuleBuiltInSeedsForTesting([entry("alpha", [seed("alpha:2")])])
    const revised = await computeBuiltInSeedFingerprint()
    __setModuleBuiltInSeedsForTesting([
      entry("alpha", [seed("alpha:1")]),
      entry("beta", [seed("beta:1")]),
    ])
    const joined = await computeBuiltInSeedFingerprint()
    __setModuleBuiltInSeedsForTesting([entry("alpha", [seed("alpha:1"), reconcile])])
    const withReconcile = await computeBuiltInSeedFingerprint()

    expect(revised).not.toBe(base)
    expect(joined).not.toBe(base)
    expect(joined).not.toBe(revised)
    expect(withReconcile).toBe(base)
  })
})
