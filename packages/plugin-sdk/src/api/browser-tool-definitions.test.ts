import {
  BROWSER_OPEN_BACKENDS,
  BROWSER_TOOL_DEFINITIONS,
  BROWSER_TOOL_LIMITS,
  BROWSER_TOOL_NAMES,
  browserToolDefinition,
} from "./browser-tool-definitions"

const described = (name: Parameters<typeof browserToolDefinition>[0]) =>
  browserToolDefinition(name).description

describe("where a tool works", () => {
  it("ends the description of each limited tool, the shorter way round", () => {
    expect(described("browser_new_page")).toMatch(/Not available on the embedded preview\.$/)
    expect(described("browser_act_at")).toMatch(/Not available on the Cognia browser extension\.$/)
    expect(described("browser_pdf")).toMatch(/Only on local Chromium and the user's Chrome\.$/)
    expect(described("browser_network_rules")).toMatch(/Only on the Cognia browser extension\.$/)
  })

  it("names the choices when only some of a tool's are limited", () => {
    expect(described("browser_screenshot")).toMatch(
      /Scope "fullPage" and "element": not available on the embedded preview\.$/
    )
    expect(described("browser_cookies")).toMatch(
      /Action "list": not available on the embedded preview or the cloud browser\. Action "clear": not available on the user's Chrome or the cloud browser\.$/
    )
  })

  it("is said nowhere else, so the two cannot disagree", () => {
    for (const name of BROWSER_TOOL_NAMES) {
      const said =
        described(name).match(
          /(?:not available|only) on (?:local Chromium|the (?:embedded|cloud|user's|Cognia))/gi
        ) ?? []
      expect([name, said.length]).toEqual([
        name,
        BROWSER_TOOL_LIMITS.filter(({ tool }) => tool === name).length,
      ])
      expect(described(name)).not.toMatch(/Chromium backends? only|your Chrome only/)
    }
  })

  it("names every backend browser_open can choose", () => {
    for (const backend of BROWSER_OPEN_BACKENDS)
      expect(described("browser_open")).toContain(`"${backend}"`)
  })
})

it("keeps each definition under its own name", () => {
  for (const [name, definition] of Object.entries(BROWSER_TOOL_DEFINITIONS))
    expect(definition.name).toBe(name)
  expect(() => browserToolDefinition("browser_nothing" as never)).toThrow(/Unknown browser tool/)
})
