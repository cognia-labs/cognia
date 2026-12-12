jest.mock("@/stores/squads/agent-team-store/store", () => {
  // A real zustand store with only the slice the port reads, so subscribe
  // and the previous-state argument behave as they do in the app.
  const { create } = jest.requireActual<typeof import("zustand")>("zustand")
  return { useAgentTeamStore: create(() => ({ teams: {} as Record<string, unknown> })) }
})

import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { port } from "./squad-directory"

function setTeams(teams: Record<string, { id: string; name: string }>) {
  ;(useAgentTeamStore as unknown as { setState: (s: unknown) => void }).setState({ teams })
}

beforeEach(() => setTeams({}))

describe("squad-directory port", () => {
  it("lists the store's Squads by name, then id", () => {
    setTeams({
      b: { id: "b", name: "Release" },
      a: { id: "a", name: "Docs" },
      c: { id: "c", name: "Docs" },
    })
    expect(port.list()).toEqual([
      { id: "a", name: "Docs" },
      { id: "c", name: "Docs" },
      { id: "b", name: "Release" },
    ])
  })

  it("returns the same array until the Squads change", () => {
    setTeams({ a: { id: "a", name: "Docs" } })
    const first = port.list()
    expect(port.list()).toBe(first)
    setTeams({ a: { id: "a", name: "Docs" }, b: { id: "b", name: "Ops" } })
    const second = port.list()
    expect(second).not.toBe(first)
    expect(second.map((entry) => entry.id)).toEqual(["a", "b"])
  })

  it("notifies when the Squads change and stops after unsubscribe", () => {
    const onChange = jest.fn()
    const unsubscribe = port.subscribe(onChange)
    setTeams({ a: { id: "a", name: "Docs" } })
    expect(onChange).toHaveBeenCalledTimes(1)
    // Another slice changing is not a directory change.
    ;(useAgentTeamStore as unknown as { setState: (s: unknown) => void }).setState({ other: 1 })
    expect(onChange).toHaveBeenCalledTimes(1)
    unsubscribe()
    setTeams({})
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})
