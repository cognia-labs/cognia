import teamFilesModule from "./module"

describe("the team-files manifest", () => {
  it("publishes the client, transfers, errors and locations as its api", () => {
    expect(teamFilesModule.api).toEqual([
      "lib/team-files/client.ts",
      "lib/team-files/download.ts",
      "lib/team-files/errors.ts",
      "lib/team-files/location.ts",
      "lib/team-files/upload.ts",
    ])
  })

  it("depends on the collaboration module for a person's grant, and on Files for its location", () => {
    expect(teamFilesModule.dependsOn).toEqual(["collab", "files-library"])
  })

  it("provides the team-files port the Files page and the save entries reach it through", async () => {
    expect(teamFilesModule.provides).toEqual([{ port: "team-files", load: expect.any(Function) }])
    const loaded = (await teamFilesModule.provides![0]!.load()) as { port: unknown }
    expect(loaded.port).toEqual(
      expect.objectContaining({
        Places: expect.any(Function),
        Location: expect.any(Function),
        SaveDialog: expect.any(Function),
        saveHeldBack: expect.any(Function),
      })
    )
  })

  it("is beta, with no runtime, tools, settings or navigation yet", () => {
    expect(teamFilesModule.stage).toBe("beta")
    for (const field of ["runtimes", "tools", "settings", "nav", "settingsSections"]) {
      expect(field in teamFilesModule).toBe(false)
    }
  })
})
