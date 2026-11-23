const mockCatalogSection = jest.fn()

const mockResolveCatalog = jest.fn()

jest.mock("../agent-catalog-prompt", () => ({
  buildAgentA2UICatalogSection: (catalogId: string | undefined) => mockCatalogSection(catalogId),
}))

// The port resolves the catalog the way the renderer does (T09) and hands the
// result to the catalog section; registration itself is runtime-settings'.
jest.mock("../runtime-settings", () => ({
  resolveA2UICatalogId: (surface?: string, configured?: string, agent?: string) =>
    mockResolveCatalog(surface, configured, agent),
}))

import { A2UI_COMPONENT_DESCRIPTORS_TOOL } from "../agent-tools"
import { A2UI_SYSTEM_PROMPT, withInlineA2UIDescriptors } from "../prompts"
import { port } from "./system-prompt"

const withTool = new Set([A2UI_COMPONENT_DESCRIPTORS_TOOL])

describe("a2ui-system-prompt port", () => {
  beforeEach(() => {
    mockCatalogSection.mockReset()
    mockResolveCatalog.mockReset()
    mockResolveCatalog.mockImplementation(
      (_surface?: string, configured?: string, agent?: string) =>
        agent ?? configured ?? "cognia-standard-v1"
    )
  })

  it("is the protocol prompt alone for the standard catalog", () => {
    mockCatalogSection.mockReturnValue(undefined)
    expect(port.systemSection({ offeredTools: withTool })).toBe(A2UI_SYSTEM_PROMPT)
    expect(mockResolveCatalog).toHaveBeenCalledWith(undefined, undefined, undefined)
    expect(mockCatalogSection).toHaveBeenCalledWith("cognia-standard-v1")
  })

  // T03: the section only names the descriptor tool when the turn carries it.
  it("prints the descriptors when the turn does not carry the descriptor tool", () => {
    mockCatalogSection.mockReturnValue(undefined)
    expect(port.systemSection({})).toBe(withInlineA2UIDescriptors())
    expect(port.systemSection({ offeredTools: new Set(["artifact_create"]) })).toBe(
      withInlineA2UIDescriptors()
    )
  })

  it("adds the agent's catalog section under a blank line", () => {
    mockCatalogSection.mockReturnValue("## A2UI catalog\ncustom")
    expect(port.systemSection({ catalogId: "custom", offeredTools: withTool })).toBe(
      `${A2UI_SYSTEM_PROMPT}\n\n## A2UI catalog\ncustom`
    )
    expect(mockCatalogSection).toHaveBeenCalledWith("custom")
  })

  it("passes the agent's catalog ahead of the app default to the resolver", () => {
    mockCatalogSection.mockReturnValue(undefined)
    port.systemSection({ catalogId: "agent-cat", configuredCatalogId: "app-cat" })
    expect(mockResolveCatalog).toHaveBeenCalledWith(undefined, "app-cat", "agent-cat")
    expect(mockCatalogSection).toHaveBeenCalledWith("agent-cat")
  })
})
