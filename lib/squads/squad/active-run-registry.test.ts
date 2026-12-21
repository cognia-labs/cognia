import {
  __resetActiveSquadRunWorkspacesForTesting,
  getActiveSquadRunWorkspace,
  registerActiveSquadRunWorkspace,
} from "./active-run-registry"

describe("active-run-registry", () => {
  beforeEach(() => {
    __resetActiveSquadRunWorkspacesForTesting()
  })

  it("registers, resolves by runId or teamId, and unregisters cleanly", () => {
    const unregister = registerActiveSquadRunWorkspace({
      runId: "run-1",
      teamId: "team-1",
    })
    expect(getActiveSquadRunWorkspace("run-1")).toMatchObject({ runId: "run-1", teamId: "team-1" })
    expect(getActiveSquadRunWorkspace(undefined, "team-1")).toMatchObject({ runId: "run-1" })
    unregister()
    expect(getActiveSquadRunWorkspace("run-1")).toBeUndefined()
    expect(getActiveSquadRunWorkspace(undefined, "team-1")).toBeUndefined()
  })
})
