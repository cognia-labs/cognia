import teamFilesUi from "./module.ui"

describe("the team-files UI manifest", () => {
  it("registers the team-files settings section under workspace", async () => {
    expect(teamFilesUi.id).toBe("team-files")
    expect(teamFilesUi.settingsSections).toHaveLength(1)
    const [section] = teamFilesUi.settingsSections!
    expect(section).toMatchObject({
      id: "team-files",
      group: "workspace",
      icon: "Cloud",
      label: "teamFiles.settingsSection.label",
      description: "teamFiles.settingsSection.description",
    })
    const loaded = await section!.load()
    expect(typeof loaded.default).toBe("function")
  })
})
