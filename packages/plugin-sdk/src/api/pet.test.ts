import type { PluginPetAPI, PluginPetEvent, PluginPetView } from "./pet"
import * as sdk from "./pet"

describe("plugin-sdk: api/pet", () => {
  it("publishes types only: the nurture helpers, limits and errors are gone (ADR-0273)", () => {
    expect(Object.keys(sdk)).toEqual([])
  })

  it("types a plugin that reads the pet and follows its changes", async () => {
    const view: PluginPetView = { enabled: true, figureVisible: false, doNotDisturb: true }
    const seen: PluginPetEvent[] = []
    const api: PluginPetAPI = {
      getAvailability: async () => ({ available: false, reason: "secondary-window" }),
      getView: async () => view,
      onEvent: (cb) => {
        cb({ kind: "changed", view, at: 1 })
        return () => {}
      },
      deliver: async ({ text }) =>
        text ? { delivered: true } : { delivered: false, reason: "empty" },
    }
    await expect(api.getView()).resolves.toEqual(view)
    await expect(api.getAvailability()).resolves.toEqual({
      available: false,
      reason: "secondary-window",
    })
    await expect(api.deliver({ text: "" })).resolves.toEqual({ delivered: false, reason: "empty" })
    const dispose = api.onEvent((event) => seen.push(event))
    dispose()
    expect(seen).toEqual([{ kind: "changed", view, at: 1 }])
  })
})
