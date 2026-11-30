import type { ModulePluginApiHost } from "@/types/plugin/module-plugin-api"

const mockCreate = jest.fn((pluginId: string) => ({ pluginId }))
jest.mock("./changesets-api", () => ({
  createChangesetsAPI: (pluginId: string) => mockCreate(pluginId),
}))

import { pluginApi } from "./plugin-api"

const host: ModulePluginApiHost = {
  registry: {} as ModulePluginApiHost["registry"],
  hooksManager: {} as ModulePluginApiHost["hooksManager"],
  contextOf: () => undefined,
}

describe("scm plugin API", () => {
  it("builds each plugin its own ctx.changesets", () => {
    expect(pluginApi.namespaces?.changesets?.("acme", host)).toEqual({ pluginId: "acme" })
    expect(pluginApi.namespaces?.changesets?.("other", host)).toEqual({ pluginId: "other" })
    expect(mockCreate.mock.calls).toEqual([["acme"], ["other"]])
  })

  it("registers nothing a plugin's unload would have to drop", () => {
    expect(pluginApi.bridges).toBeUndefined()
    expect(pluginApi.unload).toBeUndefined()
  })
})
