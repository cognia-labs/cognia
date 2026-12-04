import petUi from "./module.ui"

jest.mock("@/components/settings/pet/pet-section", () => ({
  __esModule: true,
  default: function PetSection() {
    return null
  },
}))
jest.mock("./pet-mount", () => ({
  __esModule: true,
  default: function PetMount() {
    return null
  },
}))

describe("pet UI manifest", () => {
  it("puts the Pet section, which is the whole console, after Discover in Appearance", () => {
    const [section] = petUi.settingsSections
    expect(section).toMatchObject({
      id: "pet",
      group: "appearance",
      icon: "PawPrint",
      label: "pet.settingsSection.label",
      description: "pet.settingsSection.description",
      after: "discover",
      layout: "fill",
    })
    expect(section.keywords).toEqual(expect.arrayContaining(["mascot", "桌宠", "shop", "图鉴"]))
  })

  it("offers it off the desktop only through a paired host that serves the pet", () => {
    // ADR-0219: a phone or browser cares for the desktop's pet from here.
    const [section] = petUi.settingsSections
    expect(section.hostOperation).toBe("pet_get")
    expect("profiles" in section).toBe(false)
  })

  it("mounts the pet controller and the pet.status publisher", async () => {
    expect(petUi.effects.map((effect) => effect.name)).toEqual(["pet-mount", "pet-status"])
    for (const effect of petUi.effects) {
      const loaded = await effect.load()
      expect(typeof loaded.default).toBe("function")
    }
  })

  it("offers the hatched pet's import under a conversation (ADR-0058 D21)", async () => {
    expect(Object.keys(petUi.slots ?? {})).toEqual(["chat.footer"])
    const loaded = await petUi.slots!["chat.footer"]!()
    expect(typeof loaded.default).toBe("function")
  })

  it("loads the settings section lazily, as a default export", async () => {
    const loaded = await petUi.settingsSections[0].load()
    expect(typeof loaded.default).toBe("function")
  })
})
