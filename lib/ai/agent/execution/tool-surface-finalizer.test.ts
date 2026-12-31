import { finalizeToolSurface, surfaceAdmitsPluginTool } from "./tool-surface-finalizer"

describe("finalizeToolSurface", () => {
  it("re-applies an allow filter after late contributors add candidates", () => {
    expect(
      finalizeToolSurface(
        { allowedTools: ["Read", "surface_tool_x"] },
        { mode: "allow", tools: ["Read"] }
      )
    ).toEqual({ allowedTools: ["Read"] })
  })

  it("keeps deny entries authoritative over the allow list", () => {
    expect(
      finalizeToolSurface(
        { allowedTools: ["Bash", "Read"], disallowedTools: ["Bash"] },
        { mode: "all" }
      )
    ).toEqual({ allowedTools: ["Read"], disallowedTools: ["Bash"] })
  })

  it("uses the runtime deny-all contract when a restrictive intersection is empty", () => {
    expect(
      finalizeToolSurface({ allowedTools: ["Bash"] }, { mode: "allow", tools: ["Read"] })
    ).toEqual({ allowedTools: [], toolSurface: "none" })
  })
})

describe("surfaceAdmitsPluginTool", () => {
  const namespaced = "mcp__cognia-plugin-tools__search"

  it("takes both aliases for one tool, and a deny of either one wins", () => {
    expect(surfaceAdmitsPluginTool({}, "search")).toBe(true)
    expect(surfaceAdmitsPluginTool({ allowedTools: [namespaced] }, "search")).toBe(true)
    expect(surfaceAdmitsPluginTool({ allowedTools: ["Read"] }, "search")).toBe(false)
    expect(
      surfaceAdmitsPluginTool(
        { allowedTools: ["search", namespaced], disallowedTools: [namespaced] },
        "search"
      )
    ).toBe(false)
  })

  it("admits nothing on a surface without tools", () => {
    expect(surfaceAdmitsPluginTool({ allowedTools: [] }, "search")).toBe(false)
    expect(surfaceAdmitsPluginTool({ toolSurface: "none" }, "search")).toBe(false)
  })
})
