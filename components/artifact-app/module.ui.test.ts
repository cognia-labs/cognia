import artifactAppUi from "./module.ui"

describe("the artifact-app UI manifest", () => {
  it("fills the artifact panel's action row", () => {
    expect(Object.keys(artifactAppUi.slots ?? {})).toEqual(["artifact.actions"])
  })

  it("adds a desktop-only settings section after Artifacts", () => {
    expect(artifactAppUi.settingsSections).toEqual([
      expect.objectContaining({
        id: "artifact-apps",
        group: "chat",
        after: "artifacts",
        profiles: ["desktop"],
        label: "artifactApp.settingsSection.label",
      }),
    ])
  })

  it("mounts the dialog host as its one effect", () => {
    expect(artifactAppUi.effects?.map((effect) => effect.name)).toEqual(["artifact-app-dialogs"])
  })
})
