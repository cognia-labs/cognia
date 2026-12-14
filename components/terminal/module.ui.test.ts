import terminalUi from "./module.ui"

jest.mock("./ssh-workspace/ssh-workspace-open-host", () => ({
  __esModule: true,
  default: function SshWorkspaceOpenHostEffect() {
    return null
  },
}))

describe("terminal UI manifest", () => {
  it("mounts the SSH workspace open flow as an effect, loaded lazily", async () => {
    expect(terminalUi.id).toBe("terminal")
    expect(terminalUi.effects?.map((effect) => effect.name)).toEqual(["ssh-workspace-open"])
    const loaded = await terminalUi.effects![0].load()
    expect(typeof loaded.default).toBe("function")
  })
})
