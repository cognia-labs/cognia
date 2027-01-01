import { isRailHidden } from "./rail-hidden"

describe("isRailHidden", () => {
  it("is the user's preference outside focus", () => {
    expect(isRailHidden({ guildRailCollapsed: false, focusMode: null })).toBe(false)
    expect(isRailHidden({ guildRailCollapsed: true, focusMode: null })).toBe(true)
  })

  it("is hidden in focus whatever the preference says", () => {
    expect(
      isRailHidden({ guildRailCollapsed: false, focusMode: { sidebarCollapsed: false } })
    ).toBe(true)
  })
})
