import { APPEARANCE_NAV, resolveAppearancePanel } from "./nav-config"
import enAppearance from "../../../i18n/messages/en/settings/appearance.json"
import zhAppearance from "../../../i18n/messages/zh-CN/settings/appearance.json"

const IDS = APPEARANCE_NAV.flat().map((item) => item.id)

describe("APPEARANCE_NAV", () => {
  it("lists each panel once", () => {
    expect(new Set(IDS).size).toBe(IDS.length)
    expect(IDS).toHaveLength(11)
  })

  it("names every panel in both locales, and no other", () => {
    for (const messages of [enAppearance, zhAppearance]) {
      expect(Object.keys(messages.nav.items).sort()).toEqual([...IDS].sort())
    }
  })
})

describe("resolveAppearancePanel", () => {
  it("opens every panel by its own id", () => {
    for (const id of IDS) expect(resolveAppearancePanel(id, true)).toBe(id)
  })

  it.each([null, "", "garbage", "toString"])("opens the palette page for %j", (raw) => {
    expect(resolveAppearancePanel(raw, true)).toBe("palette")
  })

  it.each([
    ["theme", "palette"],
    ["auto", "palette"],
    ["custom", "palette"],
    ["import", "palette"],
    ["library", "packs"],
    ["themePack", "packs"],
    ["layout", "typography"],
  ])("sends an old %s link to %s", (raw, expected) => {
    expect(resolveAppearancePanel(raw, true)).toBe(expected)
  })

  it("does not open the plugins panel while nothing contributes to it", () => {
    expect(resolveAppearancePanel("plugins", false)).toBe("palette")
  })
})
