// The loader of the modules' built-in seed contributions (ADR-0250 §14
// `builtinSeeds`): registry order, dormancy, validation, and the
// fail-the-whole-load rule the seed fingerprint depends on.

import type { BuiltInSeed, ModuleBuiltinSeedsEntry } from "@/lib/modules/manifest-types"
import { MODULE_BUILTIN_SEEDS } from "@/lib/modules/generated/builtin-seeds"
import {
  BUILT_IN_SEED_PHASES,
  __setModuleBuiltInSeedsForTesting,
  loadModuleBuiltInSeeds,
} from "./module-seeds"

const seed = (id: string, phase: BuiltInSeed["phase"] = "catalog"): BuiltInSeed => ({
  id,
  phase,
  revision: () => `${id}:1`,
  run: async () => {},
})

function entry(
  module: string,
  builtInSeeds: unknown,
  stage: ModuleBuiltinSeedsEntry["stage"] = "stable"
): ModuleBuiltinSeedsEntry {
  return {
    module,
    stage,
    load: async () => ({ builtInSeeds }) as Awaited<ReturnType<ModuleBuiltinSeedsEntry["load"]>>,
  }
}

afterEach(() => __setModuleBuiltInSeedsForTesting(null))

describe("loadModuleBuiltInSeeds", () => {
  it("reads the generated registry, which lists every seeding module", async () => {
    expect(MODULE_BUILTIN_SEEDS.map((e) => e.module)).toEqual(
      expect.arrayContaining(["goal", "presets", "skills", "workflow"])
    )
    const keys = (await loadModuleBuiltInSeeds()).map(({ module, seed }) => `${module}.${seed.id}`)
    expect(keys).toEqual(
      expect.arrayContaining([
        "goal.templates",
        "presets.catalog",
        "skills.catalog",
        "workflow.templates",
        "workflow.publications",
      ])
    )
  })

  it("keeps registry order, then each module's own order", async () => {
    __setModuleBuiltInSeedsForTesting([
      entry("alpha", [seed("b"), seed("a", "reconcile")]),
      entry("beta", [seed("c", "references")]),
    ])
    const loaded = await loadModuleBuiltInSeeds()
    expect(loaded.map(({ module, seed }) => `${module}.${seed.id}`)).toEqual([
      "alpha.b",
      "alpha.a",
      "beta.c",
    ])
  })

  it("leaves an experimental module out without loading it", async () => {
    const load = jest.fn(async () => ({ builtInSeeds: [seed("x")] }))
    __setModuleBuiltInSeedsForTesting([{ module: "dormant", stage: "experimental", load }])
    expect(await loadModuleBuiltInSeeds()).toEqual([])
    expect(load).not.toHaveBeenCalled()
  })

  it("loads each module once and hands back the same list", async () => {
    const load = jest.fn(async () => ({ builtInSeeds: [seed("x")] }))
    __setModuleBuiltInSeedsForTesting([{ module: "alpha", stage: "beta", load }])
    const first = await loadModuleBuiltInSeeds()
    expect(await loadModuleBuiltInSeeds()).toBe(first)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it("fails the whole load when one module fails, and retries on the next call", async () => {
    const load = jest
      .fn<Promise<{ builtInSeeds: readonly BuiltInSeed[] }>, []>()
      .mockRejectedValueOnce(new Error("chunk failed"))
      .mockResolvedValue({ builtInSeeds: [seed("x")] })
    __setModuleBuiltInSeedsForTesting([
      entry("ok", [seed("y")]),
      { module: "flaky", stage: "stable", load },
    ])
    await expect(loadModuleBuiltInSeeds()).rejects.toThrow(
      'built-in seeds of module "flaky" failed to load: Error: chunk failed'
    )
    const loaded = await loadModuleBuiltInSeeds()
    expect(loaded.map(({ module }) => module)).toEqual(["ok", "flaky"])
  })

  it.each([
    ["no list", { not: "a list" }, "export no builtInSeeds list"],
    ["a non-object seed", [null], "a seed is not an object"],
    ["a non-kebab id", [{ ...seed("x"), id: "Bad_Id" }], 'seed id "Bad_Id" is not kebab-case'],
    ["an unknown phase", [{ ...seed("x"), phase: "later" }], 'seed "x" has phase "later"'],
    [
      "a revision that is no function",
      [{ ...seed("x"), revision: "x:1" }],
      "revision that is not a function",
    ],
    ["no run function", [{ id: "x", phase: "catalog" }], 'seed "x" has no run function'],
    ["a seed named twice", [seed("x"), seed("x")], 'name seed "x" twice'],
  ])("rejects a module that exports %s", async (_label, builtInSeeds, message) => {
    __setModuleBuiltInSeedsForTesting([entry("alpha", builtInSeeds)])
    await expect(loadModuleBuiltInSeeds()).rejects.toThrow(message)
  })

  it("accepts a seed without a revision", async () => {
    __setModuleBuiltInSeedsForTesting([
      entry("alpha", [{ id: "sweep", phase: "reconcile", run: async () => {} }]),
    ])
    expect(await loadModuleBuiltInSeeds()).toHaveLength(1)
  })

  it("names the phases in pass order", () => {
    expect(BUILT_IN_SEED_PHASES).toEqual(["catalog", "references", "reconcile"])
  })
})
