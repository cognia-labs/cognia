import type { ModuleBridgeContext } from "@/lib/plugin/contracts/module-bridge-map"
import type { ModulePluginApiHost } from "@/types/plugin/module-plugin-api"

const createThemeAPI = jest.fn((pluginId: string) => ({ pluginId }))
const clearCustomThemesForPluginContext = jest.fn()
const registerPluginThemes = jest.fn()
const unregisterPluginThemes = jest.fn()
const registerPluginThemePacks = jest.fn()
const unregisterPluginThemePacks = jest.fn()
const warn = jest.fn()

jest.mock("./theme-api", () => ({
  createThemeAPI: (pluginId: string) => createThemeAPI(pluginId),
  clearCustomThemesForPluginContext: (pluginId: string) =>
    clearCustomThemesForPluginContext(pluginId),
}))
jest.mock("./themes-bridge", () => ({
  getPluginThemesBridge: () => ({
    registerPluginThemes: (...args: unknown[]) => registerPluginThemes(...args),
    unregisterPluginThemes: (pluginId: string) => unregisterPluginThemes(pluginId),
    registerPluginThemePacks: (...args: unknown[]) => registerPluginThemePacks(...args),
    unregisterPluginThemePacks: (pluginId: string) => unregisterPluginThemePacks(pluginId),
  }),
}))
jest.mock("@/lib/plugin/core/logger", () => ({
  loggers: { manager: { warn: (...args: unknown[]) => warn(...args) } },
}))

import { pluginApi } from "./plugin-api"

function bridgeContext(manifest: Record<string, unknown>): ModuleBridgeContext {
  return {
    pluginId: "p1",
    manifest: { id: "p1", name: "Plugin One", ...manifest },
    installRoot: "/plugins/p1",
  } as unknown as ModuleBridgeContext
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe("appearance plugin API", () => {
  it("builds ctx.theme for the plugin", () => {
    const api = pluginApi.namespaces?.theme?.("p1", {} as ModulePluginApiHost)
    expect(createThemeAPI).toHaveBeenCalledWith("p1")
    expect(api).toEqual({ pluginId: "p1" })
  })

  it("answers exactly the themes and theme-pack bridges and drops nothing on unload", () => {
    expect(Object.keys(pluginApi.bridges ?? {})).toEqual(["themes", "theme-pack"])
    // Teardown goes through the bridges, which the host drops on every
    // disable, so nothing depends on this file having loaded first.
    expect(pluginApi.unload).toBeUndefined()
  })

  it("registers a plugin's manifest themes from its install root", async () => {
    registerPluginThemes.mockResolvedValueOnce({ registered: 2, errors: [] })
    const ctx = bridgeContext({ themes: [{ id: "a" }, { id: "b" }] })
    await pluginApi.bridges?.themes.register(ctx)
    expect(registerPluginThemes).toHaveBeenCalledWith(
      "p1",
      "Plugin One",
      ctx.manifest,
      "/plugins/p1"
    )
    expect(warn).not.toHaveBeenCalled()
  })

  it("logs failed theme contributions without throwing", async () => {
    registerPluginThemes.mockResolvedValueOnce({
      registered: 1,
      errors: [{ pluginId: "p1", contributionId: "bad", message: "Invalid JSON" }],
    })
    await expect(
      pluginApi.bridges?.themes.register(bridgeContext({ themes: [{ id: "a" }, { id: "bad" }] }))
    ).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith("[plugin:p1] 1 theme contribution(s) failed; 1 registered.")
  })

  it("drops the plugin's manifest themes and the custom themes it created", async () => {
    await pluginApi.bridges?.themes.unregister("p1")
    expect(unregisterPluginThemes).toHaveBeenCalledWith("p1")
    expect(clearCustomThemesForPluginContext).toHaveBeenCalledWith("p1")
  })

  it("registers and drops a plugin's theme packs", async () => {
    const ctx = bridgeContext({ themePacks: [{ id: "pack", name: "Pack", applies: {} }] })
    await pluginApi.bridges?.["theme-pack"].register(ctx)
    expect(registerPluginThemePacks).toHaveBeenCalledWith(
      "p1",
      "Plugin One",
      ctx.manifest,
      "/plugins/p1"
    )
    await pluginApi.bridges?.["theme-pack"].unregister("p1")
    expect(unregisterPluginThemePacks).toHaveBeenCalledWith("p1")
    expect(clearCustomThemesForPluginContext).not.toHaveBeenCalled()
  })
})
