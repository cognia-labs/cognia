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
jest.mock("./pet-conversation-publisher", () => ({
  __esModule: true,
  default: function PetConversationPublisher() {
    return null
  },
}))

describe("pet UI manifest", () => {
  it("puts the Pet section after Discover in Appearance", () => {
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
    expect(section.keywords).toEqual(
      expect.arrayContaining(["mascot", "桌宠", "勿扰", "skin", "conversation", "对话"])
    )
    // Nurture is gone (ADR-0273 §2): search no longer offers its words.
    for (const retired of ["feed", "shop", "achievements", "宠物", "喂养", "图鉴"]) {
      expect(section.keywords).not.toContain(retired)
    }
  })

  it("offers it off the desktop only through a paired host that serves the pet", () => {
    // ADR-0273 §12: a phone or browser shows the desktop's pet from here.
    const [section] = petUi.settingsSections
    expect(section.hostOperation).toBe("pet_get")
    expect("profiles" in section).toBe(false)
  })

  it("mounts the pet controller and the pet.status and pet.conversation publishers", async () => {
    expect(petUi.effects.map((effect) => effect.name)).toEqual([
      "pet-mount",
      "pet-status",
      "pet-conversation",
    ])
    for (const effect of petUi.effects) {
      const loaded = await effect.load()
      expect(typeof loaded.default).toBe("function")
    }
  })

  it("offers the hatched pet's import under a conversation (`$hatch-pet`)", async () => {
    expect(Object.keys(petUi.slots ?? {})).toEqual(["chat.footer"])
    const loaded = await petUi.slots!["chat.footer"]!()
    expect(typeof loaded.default).toBe("function")
  })

  it("loads the settings section lazily, as a default export", async () => {
    const loaded = await petUi.settingsSections[0].load()
    expect(typeof loaded.default).toBe("function")
  })
})
