import teamFilesModule from "./module"

describe("the team-files manifest", () => {
  it("publishes the client, transfers, errors and locations as its api", () => {
    expect(teamFilesModule.api).toEqual([
      "lib/team-files/client.ts",
      "lib/team-files/download.ts",
      "lib/team-files/errors.ts",
      "lib/team-files/folders.ts",
      "lib/team-files/location.ts",
      "lib/team-files/upload.ts",
    ])
  })

  it("depends on the collaboration module for a person's grant, on the data module, and on Files for its location", () => {
    expect(teamFilesModule.dependsOn).toEqual(["collab", "data", "files-library"])
  })

  it("provides the team-files port the Files page, the save entries and the composer reach it through", async () => {
    expect(teamFilesModule.provides).toEqual([
      { port: "team-files", load: expect.any(Function) },
      { port: "team-file-run-inputs", load: expect.any(Function) },
      { port: "team-files-queries", load: expect.any(Function) },
    ])
    const loaded = (await teamFilesModule.provides![0]!.load()) as { port: unknown }
    expect(loaded.port).toEqual(
      expect.objectContaining({
        Places: expect.any(Function),
        Location: expect.any(Function),
        SaveDialog: expect.any(Function),
        PickInputsDialog: expect.any(Function),
        saveHeldBack: expect.any(Function),
      })
    )
  })

  it("provides the run inputs port the chat send path asks before the agent starts (S6)", async () => {
    const loaded = (await teamFilesModule.provides![1]!.load()) as { port: { prepare: unknown } }
    expect(loaded.port.prepare).toEqual(expect.any(Function))
  })

  it("provides the queries port for modules that only read team files (X05)", async () => {
    const loaded = (await teamFilesModule.provides![2]!.load()) as { port: unknown }
    expect(loaded.port).toEqual(
      expect.objectContaining({ get: expect.any(Function), subscribe: expect.any(Function) })
    )
  })

  it("declares the agent's tools: reads allowed and over the network, a download a write, changes outbound and asked", async () => {
    expect(teamFilesModule.tools?.declare).toEqual({
      team_files_list: { consent: "allow", effect: "read", network: true },
      team_files_read: { consent: "allow", effect: "read", network: true },
      team_files_versions: { consent: "allow", effect: "read", network: true },
      team_files_download: { consent: "allow", effect: "write" },
      team_files_upload: { consent: "ask", effect: "outbound" },
      team_files_move: { consent: "ask", effect: "outbound", cancellable: false },
      team_files_trash: { consent: "ask", effect: "outbound", cancellable: false },
    })
    expect(teamFilesModule.tools?.when).toEqual({
      hosts: ["desktop", "web", "mobile", "brain"],
      requires: ["session"],
    })
    const loaded = (await teamFilesModule.tools!.load()) as { toolFamily: unknown }
    expect(loaded.toolFamily).toEqual(
      expect.objectContaining({ surface: expect.any(Function), run: expect.any(Function) })
    )
  })

  it("contributes the org-wide team files global search provider (F10a)", async () => {
    expect(teamFilesModule.searchProviders).toEqual(expect.any(Function))
    const { searchProviders } = await teamFilesModule.searchProviders!()
    expect(searchProviders.map((provider) => provider.id)).toEqual(["builtin.team-files"])
  })

  it("is beta, with no runtime, settings or navigation yet", () => {
    expect(teamFilesModule.stage).toBe("beta")
    for (const field of ["runtimes", "settings", "nav", "settingsSections"]) {
      expect(field in teamFilesModule).toBe(false)
    }
  })
})
