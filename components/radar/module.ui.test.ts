import radarUi from "./module.ui"

jest.mock("./radar-settings-section", () => ({
  __esModule: true,
  default: function RadarSettingsSection() {
    return null
  },
}))

describe("radar UI manifest", () => {
  it("contributes one Settings section and nothing else", () => {
    expect(radarUi.settingsSections?.map((section) => section.id)).toEqual(["radar"])
    expect("slots" in radarUi).toBe(false)
    expect("effects" in radarUi).toBe(false)
  })

  it("loads the section lazily, as a default export", async () => {
    const loaded = await radarUi.settingsSections![0]!.load()
    expect(typeof loaded.default).toBe("function")
  })
})
