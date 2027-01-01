import { Component, createElement, memo } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { bindPluginCallbacks } from "@/lib/plugin/core/invocation-identity"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import {
  __resetConfigComponentBridgeForTesting,
  invalidateConfigComponentForPlugin,
  loadConfigComponent,
  peekConfigComponent,
} from "./config-component-bridge"

const manifest = (entry = "dist/config.js"): PluginManifest =>
  ({
    id: "config-plugin",
    name: "Config plugin",
    version: "1.0.0",
    description: "Config plugin",
    type: "frontend",
    capabilities: ["configuration"],
    main: "dist/index.js",
    configComponent: { entry, export: "Config" },
  }) as PluginManifest

describe("config-component-bridge", () => {
  beforeEach(() => __resetConfigComponentBridgeForTesting())

  it("loads, caches, and invalidates a contained component", async () => {
    const Config = () => null
    const importer = jest.fn(async () => ({ Config }))
    const loaded = await loadConfigComponent(manifest(), "/plugins/config", { importer })
    expect(loaded).toEqual(expect.any(Function))
    expect(await loadConfigComponent(manifest(), "/plugins/config", { importer })).toBe(loaded)
    expect(importer).toHaveBeenCalledTimes(1)
    expect(importer).toHaveBeenCalledWith("/plugins/config/dist/config.js")

    invalidateConfigComponentForPlugin("config-plugin")
    expect(peekConfigComponent("config-plugin")).toBeUndefined()
  })

  it.each([
    [
      "class",
      class Config extends Component {
        render() {
          return createElement("p", null, "settings")
        }
      },
    ],
    [
      "memo",
      memo(function Config() {
        return createElement("p", null, "settings")
      }),
    ],
  ])("draws a %s export as the plugin manager imports it", async (_form, Config) => {
    const Loaded = await loadConfigComponent(manifest(), "/plugins/config", {
      importer: async () => bindPluginCallbacks("config-plugin", { Config }),
    })
    const props = { config: {}, onSave: async () => {}, pluginId: "config-plugin" }
    expect(renderToStaticMarkup(createElement(Loaded!, props))).toBe("<p>settings</p>")
  })

  it("rejects traversal before invoking the importer", async () => {
    const importer = jest.fn()
    await expect(
      loadConfigComponent(manifest("..\\outside.js"), "/plugins/config", { importer })
    ).resolves.toBeNull()
    expect(importer).not.toHaveBeenCalled()
    expect(peekConfigComponent("config-plugin")?.error).toMatch(/traversal/)
  })

  it("returns null for missing declarations and exports", async () => {
    const withoutConfig = { ...manifest(), configComponent: undefined }
    await expect(loadConfigComponent(withoutConfig, "/plugins/config")).resolves.toBeNull()
    await expect(
      loadConfigComponent(manifest(), "/plugins/config", { importer: async () => ({}) })
    ).resolves.toBeNull()
  })
})
