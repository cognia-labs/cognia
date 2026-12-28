import { supportsAppSessions } from "./app-sessions"
import type { Capabilities } from "./types"

function caps(patch: Partial<Capabilities>): Capabilities {
  return { hasUia: false, hasA11yTree: false, ...patch } as Capabilities
}

describe("supportsAppSessions", () => {
  it("takes the operations the Host reports over its accessibility tree", () => {
    const operations = { appSessions: false } as Capabilities["operations"]
    expect(supportsAppSessions(caps({ operations, hasA11yTree: true }))).toBe(false)
    expect(supportsAppSessions(caps({ operations: { ...operations!, appSessions: true } }))).toBe(
      true
    )
  })

  it.each([
    [{ hasUia: true }, true],
    [{ hasA11yTree: true }, true],
    [{}, false],
  ])("judges a Host that reports none by its tree: %j", (patch, expected) => {
    expect(supportsAppSessions(caps(patch))).toBe(expected)
  })
})
