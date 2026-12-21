import {
  PET_CARD_COMMAND_ID,
  PET_CONVERSATION_COMMAND_ID,
  PET_WINDOW_ACTION_COMMAND_IDS,
  PET_WINDOW_COMMAND_ID,
} from "./command-ids"

describe("pet command ids", () => {
  it("name the window toggle the global hotkey and tray dispatch to", () => {
    expect(PET_WINDOW_COMMAND_ID).toBe("pet.toggle-window")
  })

  it("list the keyboard-accessible pet figure commands once each", () => {
    expect(PET_WINDOW_ACTION_COMMAND_IDS).toEqual([
      "pet.toggle-click-through",
      "pet.toggle-dnd",
      "pet.reset-position",
      "pet.move-up",
      "pet.move-down",
      "pet.move-left",
      "pet.move-right",
    ])
    expect(new Set(PET_WINDOW_ACTION_COMMAND_IDS).size).toBe(PET_WINDOW_ACTION_COMMAND_IDS.length)
    expect(PET_WINDOW_ACTION_COMMAND_IDS).not.toContain(PET_WINDOW_COMMAND_ID)
  })

  it("name the card toggle apart from the figure's commands", () => {
    expect(PET_CARD_COMMAND_ID).toBe("pet.toggle-card")
    expect(PET_CARD_COMMAND_ID).not.toBe(PET_WINDOW_COMMAND_ID)
    expect(PET_WINDOW_ACTION_COMMAND_IDS).not.toContain(PET_CARD_COMMAND_ID)
  })

  it("keep the conversation command out of the bindable figure commands", () => {
    expect(PET_CONVERSATION_COMMAND_ID).toBe("pet.open-conversation")
    expect(PET_WINDOW_ACTION_COMMAND_IDS).not.toContain(PET_CONVERSATION_COMMAND_ID)
  })
})
