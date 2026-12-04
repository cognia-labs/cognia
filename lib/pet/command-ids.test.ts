import {
  PET_INTERACTION_COMMAND_IDS,
  PET_WINDOW_ACTION_COMMAND_IDS,
  PET_WINDOW_COMMAND_ID,
} from "./command-ids"

describe("pet command ids", () => {
  it("name the window toggle the global hotkey and tray dispatch to", () => {
    expect(PET_WINDOW_COMMAND_ID).toBe("pet.toggle-window")
  })

  it("list keyboard-accessible desktop pet control commands (F11, F56, ADR-0058 D18)", () => {
    expect(PET_WINDOW_ACTION_COMMAND_IDS).toEqual([
      "pet.open-popup",
      "pet.toggle-click-through",
      "pet.toggle-focus",
      "pet.reset-position",
      "pet.move-up",
      "pet.move-down",
      "pet.move-left",
      "pet.move-right",
    ])
  })

  it("list the six nurture commands once each, all under the pet namespace", () => {
    expect(PET_INTERACTION_COMMAND_IDS).toEqual([
      "pet.feed",
      "pet.play",
      "pet.pet",
      "pet.sleep",
      "pet.clean",
      "pet.treat",
    ])
    expect(new Set(PET_INTERACTION_COMMAND_IDS).size).toBe(PET_INTERACTION_COMMAND_IDS.length)
    expect(PET_INTERACTION_COMMAND_IDS).not.toContain(PET_WINDOW_COMMAND_ID)
  })
})
