import {
  headlessBuiltinGlobalSearchProviders,
  registerHeadlessBuiltinGlobalSearchProviders,
} from "./headless"
import { __resetGlobalSearchRegistryForTesting, listGlobalSearchProviders } from "../registry"

beforeEach(() => {
  __resetGlobalSearchRegistryForTesting()
})

describe("headlessBuiltinGlobalSearchProviders", () => {
  it("excludes every shell/UI-only provider kind", () => {
    const kinds = new Set(headlessBuiltinGlobalSearchProviders().map((provider) => provider.kind))
    for (const excluded of [
      "action",
      "navigation",
      "settings",
      "workbench-panel",
      "plugin-action",
      "files-artifact",
      "files-canvas",
      "files-item",
    ]) {
      expect(kinds.has(excluded as never)).toBe(false)
    }
  })

  it("registers the headless entity providers into the global search registry", () => {
    const ids = registerHeadlessBuiltinGlobalSearchProviders()
    expect(ids.length).toBeGreaterThan(15)
    expect(listGlobalSearchProviders().map((p) => p.id)).toEqual(ids)
  })
})
