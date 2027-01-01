import type { ModulePluginApiHost } from "@/types/plugin/module-plugin-api"

const mockChangesets = jest.fn((pluginId: string) => ({ changesets: pluginId }))
const mockSourceControl = jest.fn((pluginId: string) => ({ sourceControl: pluginId }))
const mockClear = jest.fn()
jest.mock("./changesets-api", () => ({
  createChangesetsAPI: (pluginId: string) => mockChangesets(pluginId),
}))
jest.mock("./source-control-api", () => ({
  createSourceControlAPI: (pluginId: string) => mockSourceControl(pluginId),
  clearScmProvidersForPlugin: (pluginId: string) => mockClear(pluginId),
}))

import { pluginApi } from "./plugin-api"

const host: ModulePluginApiHost = {
  registry: {} as ModulePluginApiHost["registry"],
  hooksManager: {} as ModulePluginApiHost["hooksManager"],
  contextOf: () => undefined,
}

describe("scm plugin API", () => {
  it("builds each plugin its own ctx.changesets and ctx.sourceControl", () => {
    expect(pluginApi.namespaces?.changesets?.("acme", host)).toEqual({ changesets: "acme" })
    expect(pluginApi.namespaces?.sourceControl?.("acme", host)).toEqual({ sourceControl: "acme" })
    expect(pluginApi.namespaces?.changesets?.("other", host)).toEqual({ changesets: "other" })
    expect(pluginApi.bridges).toBeUndefined()
  })

  it("takes a plugin's providers away when it unloads", async () => {
    await pluginApi.unload?.("acme", host)
    expect(mockClear).toHaveBeenCalledWith("acme")
  })
})
