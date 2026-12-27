import { offeredModelIds } from "@cognia/provider-routing/provider-model-catalog"
import type { UserProviderSettings } from "@cognia/provider-types/provider"

import {
  addModelPatch,
  autoUsePatch,
  modelSelectionMode,
  removeAddedModelPatch,
  removeModelsPatch,
  selectionModePatch,
  switchedOnModels,
  switchModelsPatch,
} from "./model-selection"

const LISTED = ["a", "b", "c"]
const discovered = (ids: readonly string[]) => ids.map((id) => ({ id }))

/** A row whose provider lists a, b and c, edited like the settings store does. */
const row = (fields: Partial<UserProviderSettings> = {}): UserProviderSettings => ({
  providerId: "gateway",
  enabled: true,
  defaultModel: "",
  discoveredModels: discovered(LISTED),
  ...fields,
})
const edit = (current: UserProviderSettings, patch: Partial<UserProviderSettings> | null) => ({
  ...current,
  ...patch,
})
const offered = (current: UserProviderSettings) => offeredModelIds("gateway", current)

describe("the three states", () => {
  it("are told apart, and agree with what the provider then offers", () => {
    for (const [fields, mode, on] of [
      [{}, "all", LISTED],
      [{ enabledModels: [] }, "all", LISTED],
      [{ enabledModels: ["b"] }, "chosen", ["b"]],
      [{ enabledModels: ["b"], defaultModel: "a" }, "chosen", ["b", "a"]],
      [{ allModelsDisabled: true, enabledModels: ["b"], defaultModel: "a" }, "none", []],
    ] as const) {
      const current = row(fields as Partial<UserProviderSettings>)
      expect(modelSelectionMode(current)).toBe(mode)
      expect([...switchedOnModels(current, LISTED)]).toEqual(on)
      expect(offered(current)).toEqual(on)
    }
  })

  it("offers a model the provider adds later only while every model is on", () => {
    const later = { discoveredModels: discovered([...LISTED, "new"]) }
    expect(offered(edit(row(), later))).toContain("new")
    const chosen = edit(row(), selectionModePatch(row(), "chosen", LISTED))
    expect(offered(edit(chosen, later))).toEqual(LISTED)
  })

  it("switches between all, chosen and none", () => {
    const all = row({ defaultModel: "b" })
    const none = edit(all, selectionModePatch(all, "none", LISTED))
    expect(offered(none)).toEqual([])
    const chosen = edit(none, selectionModePatch(none, "chosen", LISTED))
    expect(offered(chosen)).toEqual(["b"])
    expect(offered(edit(none, selectionModePatch(none, "all", LISTED)))).toEqual(["b", "a", "c"])
    expect(selectionModePatch(all, "all", LISTED)).toBeNull()
  })

  it("brings the chosen list back after a visit to none", () => {
    const chosen = row({ enabledModels: ["a", "c"] })
    const none = edit(chosen, selectionModePatch(chosen, "none", LISTED))
    expect(offered(none)).toEqual([])
    expect(offered(edit(none, selectionModePatch(none, "chosen", LISTED)))).toEqual(["a", "c"])
  })
})

describe("switchModelsPatch", () => {
  it("turns one off out of every model and keeps the rest", () => {
    expect(offered(edit(row(), switchModelsPatch(row(), ["b"], false, LISTED)))).toEqual(["a", "c"])
  })

  it("offers nothing once the last model is off", () => {
    const last = row({ enabledModels: ["b"] })
    const off = edit(last, switchModelsPatch(last, ["b"], false, LISTED))
    expect(modelSelectionMode(off)).toBe("none")
    expect(offered(off)).toEqual([])
    // And the first one back on starts a new list.
    expect(offered(edit(off, switchModelsPatch(off, ["c"], true, LISTED)))).toEqual(["c"])
  })

  it("leaves the default model on, which the provider offers anyway", () => {
    const current = row({ defaultModel: "a" })
    expect(switchModelsPatch(current, ["a"], false, LISTED)).toBeNull()
    const off = edit(current, switchModelsPatch(current, LISTED, false, LISTED))
    expect(offered(off)).toEqual(["a"])
    expect(modelSelectionMode(off)).toBe("chosen")
  })

  it("does not write the default model into a list the user chose without it", () => {
    const current = row({ defaultModel: "a", enabledModels: ["b"] })
    expect(switchModelsPatch(current, ["c"], true, LISTED)).toMatchObject({
      enabledModels: ["b", "c"],
    })
  })

  it("writes the default model down when it is switched on itself", () => {
    const current = row({ defaultModel: "new", enabledModels: ["a"] })
    expect(switchModelsPatch(current, ["new"], true, LISTED)).toMatchObject({
      enabledModels: ["a", "new"],
    })
  })

  it("adds a model the provider does not list", () => {
    expect(offered(edit(row(), switchModelsPatch(row(), ["public"], true, LISTED)))).toEqual([
      ...LISTED,
      "public",
    ])
  })

  it("writes nothing when nothing changes", () => {
    expect(switchModelsPatch(row(), ["a"], true, LISTED)).toBeNull()
    expect(switchModelsPatch(row({ enabledModels: ["b"] }), ["a"], false, LISTED)).toBeNull()
  })
})

describe("autoUsePatch", () => {
  it("keeps a model from Auto and gives it back, without a trace", () => {
    const out = edit(row(), autoUsePatch(row(), "a", false))
    expect(out.autoExcludedModels).toEqual(["a"])
    expect(offered(out)).toEqual(LISTED)
    expect(autoUsePatch(out, "a", false)).toBeNull()
    expect(autoUsePatch(out, "a", true)).toEqual({ autoExcludedModels: undefined })
    expect(autoUsePatch(row(), "a", true)).toBeNull()
  })
})

describe("models the provider no longer has", () => {
  const without = (current: UserProviderSettings, ids: string[]) =>
    edit(current, removeModelsPatch(current, ids))

  it("leave a chosen list, whose last one leaves the default model or nothing", () => {
    expect(offered(without(row({ enabledModels: ["a", "b"] }), ["b"]))).toEqual(["a"])
    expect(offered(without(row({ enabledModels: ["b"], defaultModel: "a" }), ["b"]))).toEqual(["a"])
    expect(offered(without(row({ enabledModels: ["b"] }), ["b"]))).toEqual([])
  })

  it("change nothing about a provider that offers every model", () => {
    expect(removeModelsPatch(row(), ["b"])).toEqual({})
    expect(removeModelsPatch(undefined, ["b"])).toEqual({})
  })

  it("leave a list that is kept while everything is off", () => {
    const off = without(row({ allModelsDisabled: true, enabledModels: ["a", "b"] }), ["b"])
    expect(off).toMatchObject({ allModelsDisabled: true, enabledModels: ["a"] })
    expect(without(row({ allModelsDisabled: true, enabledModels: ["b"] }), ["b"])).toMatchObject({
      allModelsDisabled: true,
      enabledModels: undefined,
    })
  })

  it("leave the ones Auto may not use", () => {
    expect(without(row({ autoExcludedModels: ["a", "b"] }), ["b"]).autoExcludedModels).toEqual([
      "a",
    ])
    expect(without(row({ autoExcludedModels: ["b"] }), ["b"]).autoExcludedModels).toBeUndefined()
  })
})

describe("a model added by its id", () => {
  const add = (current: UserProviderSettings, id: string) =>
    edit(current, addModelPatch(current, id, LISTED))
  const remove = (current: UserProviderSettings, id: string) =>
    edit(current, removeAddedModelPatch(current, id))

  it.each([
    ["all", {}, [...LISTED, "mine"]],
    ["chosen", { enabledModels: ["b"] }, ["b", "mine"]],
    ["none", { allModelsDisabled: true }, ["mine"]],
  ] as const)("is offered with %s models on, and gone again when removed", (mode, fields, on) => {
    const before = row(fields as Partial<UserProviderSettings>)
    const added = add(before, "mine")
    expect(new Set(offered(added))).toEqual(new Set(on))
    expect(offered(remove(added, "mine"))).toEqual(offered(before))
    // Adding one says nothing about the others.
    if (mode === "all") expect(modelSelectionMode(added)).toBe("all")
  })

  it("keeps every model on when the provider lists more later", () => {
    const later = { discoveredModels: discovered([...LISTED, "new"]) }
    expect(offered(edit(add(row(), "mine"), later))).toEqual(
      expect.arrayContaining(["mine", "new"])
    )
  })

  it("is kept once, and leaves no empty list behind", () => {
    const added = add(row(), "mine")
    expect(addModelPatch(added, "mine", LISTED)).toBeNull()
    expect(add(added, "other").customModels).toEqual(["mine", "other"])
    expect(remove(added, "mine").customModels).toBeUndefined()
    expect(remove(add(added, "other"), "mine").customModels).toEqual(["other"])
  })
})
