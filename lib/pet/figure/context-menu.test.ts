const popup = jest.fn().mockResolvedValue(undefined)
const close = jest.fn().mockResolvedValue(undefined)
const menuNew = jest.fn(async (_opts: unknown) => ({ popup, close }))
jest.mock("@tauri-apps/api/menu", () => ({ Menu: { new: (opts: unknown) => menuNew(opts) } }))

let tauri = true
jest.mock("@/lib/platform/detect", () => ({ isTauri: () => tauri }))

import {
  buildPetFigureMenuItems,
  showPetFigureMenu,
  type PetFigureMenuActions,
  type PetFigureMenuLabels,
} from "./context-menu"

const labels: PetFigureMenuLabels = {
  card: "Open the pet card",
  dnd: "Do not disturb",
  dndEnd: "End do not disturb",
  dndPresets: { halfHour: "30 min", hour: "1 hour", twoHours: "2 hours", fourHours: "4 hours" },
  hide: "Hide pet",
  settings: "Pet settings…",
}

function actions(): jest.Mocked<PetFigureMenuActions> {
  return {
    openCard: jest.fn(),
    startDnd: jest.fn(),
    endDnd: jest.fn(),
    hide: jest.fn(),
    openSettings: jest.fn(),
  }
}

beforeEach(() => {
  tauri = true
  jest.clearAllMocks()
})

describe("buildPetFigureMenuItems", () => {
  it("opens with the pet card, then the do-not-disturb presets, hiding and settings", () => {
    const a = actions()
    const items = buildPetFigureMenuItems(false, labels, a)
    expect(items.map((item) => ("id" in item ? item.id : item.item))).toEqual([
      "pet.card",
      "Separator",
      "pet.dnd",
      "Separator",
      "pet.hide",
      "pet.settings",
    ])
    const submenu = items[2] as { items: Array<{ text: string; action: () => void }> }
    expect(submenu.items.map((item) => item.text)).toEqual([
      "30 min",
      "1 hour",
      "2 hours",
      "4 hours",
    ])
    submenu.items[3].action()
    expect(a.startDnd).toHaveBeenCalledWith(4 * 3_600_000)
  })

  it("offers to end a running do not disturb instead", () => {
    const a = actions()
    const items = buildPetFigureMenuItems(true, labels, a) as Array<{
      id: string
      action: () => void
    }>
    const end = items[2]
    expect(end.id).toBe("pet.dnd.end")
    end.action()
    expect(a.endDnd).toHaveBeenCalled()
  })

  it("routes the card, hide and settings to their actions", () => {
    const a = actions()
    const items = buildPetFigureMenuItems(false, labels, a) as Array<{ action?: () => void }>
    items[0].action?.()
    items[4].action?.()
    items[5].action?.()
    expect(a.openCard).toHaveBeenCalled()
    expect(a.hide).toHaveBeenCalled()
    expect(a.openSettings).toHaveBeenCalled()
  })
})

describe("showPetFigureMenu", () => {
  it("pops a native menu up and releases the previous one first", async () => {
    await expect(showPetFigureMenu(false, labels, actions())).resolves.toBe(true)
    expect(menuNew).toHaveBeenCalledTimes(1)
    expect(popup).toHaveBeenCalledTimes(1)
    await showPetFigureMenu(true, labels, actions())
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("shows nothing off Tauri", async () => {
    tauri = false
    await expect(showPetFigureMenu(false, labels, actions())).resolves.toBe(false)
    expect(menuNew).not.toHaveBeenCalled()
  })

  it("reports a menu the platform refused to build", async () => {
    menuNew.mockRejectedValueOnce(new Error("denied"))
    await expect(showPetFigureMenu(false, labels, actions())).resolves.toBe(false)
  })
})

it("adds only the supported local gestures without changing the card action", () => {
  const play = jest.fn(),
    other = actions()
  const items = buildPetFigureMenuItems(false, labels, {
    ...other,
    interact: { label: "Interact", choices: [{ id: "runLeft", text: "Run left", action: play }] },
  })
  const menu = items.find((item) => "id" in item && item.id === "pet.interact") as {
    items: Array<{ id: string; action: () => void }>
  }
  expect(menu.items.map((i) => i.id)).toEqual(["pet.interact.runLeft"])
  menu.items[0].action()
  expect(play).toHaveBeenCalledTimes(1)
  expect(other.openCard).not.toHaveBeenCalled()
})
