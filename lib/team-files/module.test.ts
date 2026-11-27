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

  it("depends on the collaboration module for a person's grant", () => {
    expect(teamFilesModule.dependsOn).toEqual(["collab"])
  })

  it("is beta, with no runtime, tools, settings or navigation yet", () => {
    expect(teamFilesModule.stage).toBe("beta")
    for (const field of ["runtimes", "tools", "settings", "nav", "settingsSections"]) {
      expect(field in teamFilesModule).toBe(false)
    }
  })
})
