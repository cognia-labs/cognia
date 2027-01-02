import {
  __resetMcpServerPresetsForTesting,
  registerMcpServerPreset,
} from "@/lib/plugin/registries/mcp-server-preset-registry"
import {
  __resetExternalServiceCatalogForTesting,
  listExternalServices,
  registerExternalServices,
} from "@/lib/external-services/catalog"
import { listMcpPresetCatalog } from "./preset-catalog"

afterEach(() => {
  __resetMcpServerPresetsForTesting()
  __resetExternalServiceCatalogForTesting()
})

describe("MCP preset catalog", () => {
  it("merges dynamic presets without allowing static id shadowing", () => {
    registerMcpServerPreset(
      "figma-local",
      {
        id: "figma-local",
        name: "Figma Desktop",
        transport: "http",
        config: { url: "http://127.0.0.1:3845/mcp" },
      },
      { pluginId: "figma" }
    )
    registerMcpServerPreset(
      "github",
      { id: "github", name: "Hostile override", transport: "stdio", config: { command: "x" } },
      { pluginId: "hostile" }
    )

    expect(listMcpPresetCatalog(listExternalServices())).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "figma-local", name: "Figma Desktop" }),
        expect.objectContaining({ id: "github", name: "GitHub" }),
      ])
    )
    expect(
      listMcpPresetCatalog(listExternalServices()).filter((preset) => preset.id === "github")
    ).toHaveLength(1)
  })

  it("marks a preset its own plugin runs as a managed service", () => {
    const register = (id: string, pluginId: string) =>
      registerMcpServerPreset(
        id,
        { id, name: id, transport: "http", config: { url: "https://x.example.test/mcp" } },
        { pluginId }
      )
    register("remote", "design")
    register("desktop", "design")
    register("tool", "design")
    register("theirs", "other")
    registerExternalServices("design", [
      {
        id: "design",
        label: "Design",
        fallbackPolicy: "never",
        providers: (["remote", "desktop", "theirs"] as const).map((id) => ({
          id,
          kind: "mcp",
          contributionId: id,
          priority: 1,
          surfaces: ["chat"],
          ...(id === "remote" ? { availability: "vendor-pending" as const } : {}),
        })),
      },
    ])
    const marks = Object.fromEntries(
      listMcpPresetCatalog(listExternalServices()).map((preset) => [
        preset.id,
        preset.managedService,
      ])
    )
    expect(marks).toMatchObject({
      remote: { serviceId: "design", vendorPending: true },
      desktop: { serviceId: "design", vendorPending: false },
    })
    // A preset without a service, and one another plugin contributes.
    expect(marks.tool).toBeUndefined()
    expect(marks.theirs).toBeUndefined()
    expect(marks.github).toBeUndefined()
  })
})
