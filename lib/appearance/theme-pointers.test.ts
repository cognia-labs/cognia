import {
  dropTheme,
  pickTheme,
  sameThemeChoice,
  themeChoiceOf,
  themePointersFor,
  type ThemePointerState,
} from "./theme-pointers"

const on = (patch: Partial<ThemePointerState> = {}): ThemePointerState => ({
  colorTheme: "ocean",
  activeCustomThemeId: null,
  activePluginThemeId: null,
  ...patch,
})
const nord = { kind: "preset", id: "nord" } as const
const mine = { kind: "custom", id: "c1" } as const
const plugin = { kind: "plugin", id: "p.one" } as const

describe("themePointersFor", () => {
  it("uses one theme for both modes until dark has its own", () => {
    const state = on({ activeCustomThemeId: "c1" })
    expect(themePointersFor(state, "dark")).toEqual(themePointersFor(state, "light"))
  })

  it("gives dark mode its own, and only dark mode", () => {
    const state = on({ activeCustomThemeId: "c1", darkModeTheme: nord })
    expect(themeChoiceOf(themePointersFor(state, "light"))).toEqual(mine)
    expect(themeChoiceOf(themePointersFor(state, "dark"))).toEqual(nord)
    // No mode yet: the pair's light side, which is what the three fields say.
    expect(themeChoiceOf(themePointersFor(state, null))).toEqual(mine)
  })

  it("keeps the shipped palette under a saved dark theme", () => {
    expect(themePointersFor(on({ darkModeTheme: mine }), "dark")).toEqual({
      colorTheme: "ocean",
      activeCustomThemeId: "c1",
      activePluginThemeId: null,
    })
  })
})

describe("themeChoiceOf", () => {
  it("reads a plugin theme before a saved one before a shipped one", () => {
    expect(themeChoiceOf(on({ activePluginThemeId: "p.one", activeCustomThemeId: "c1" }))).toEqual(
      plugin
    )
    expect(themeChoiceOf(on({ activeCustomThemeId: "c1" }))).toEqual(mine)
    expect(themeChoiceOf(on())).toEqual({ kind: "preset", id: "ocean" })
  })

  it("tells themes of different kinds with one id apart", () => {
    expect(sameThemeChoice({ kind: "custom", id: "x" }, { kind: "plugin", id: "x" })).toBe(false)
    expect(sameThemeChoice(mine, { ...mine })).toBe(true)
  })
})

describe("pickTheme", () => {
  it("picks for both modes and leaves the pair field out when there is none", () => {
    expect(pickTheme(on({ activeCustomThemeId: "c1" }), nord)).toEqual({
      colorTheme: "nord",
      activeCustomThemeId: null,
      activePluginThemeId: null,
      activeThemePackId: null,
    })
  })

  it("ends a pair when one theme is picked for both", () => {
    expect(pickTheme(on({ darkModeTheme: nord }), mine)).toMatchObject({
      activeCustomThemeId: "c1",
      darkModeTheme: null,
    })
  })

  it("leaves light mode alone when picking for dark", () => {
    expect(pickTheme(on(), nord, "dark")).toEqual({ darkModeTheme: nord, activeThemePackId: null })
  })

  it("leaves dark mode what it had when picking for light", () => {
    expect(pickTheme(on({ activeCustomThemeId: "c1" }), nord, "light")).toMatchObject({
      colorTheme: "nord",
      activeCustomThemeId: null,
      darkModeTheme: mine,
    })
    expect(pickTheme(on({ darkModeTheme: plugin }), nord, "light")).toMatchObject({
      colorTheme: "nord",
      darkModeTheme: plugin,
    })
  })
})

describe("dropTheme", () => {
  it("does nothing when the theme was not on", () => {
    expect(dropTheme(on({ darkModeTheme: nord }), mine)).toBeNull()
  })

  it("falls back to the shipped palette only where the theme was on", () => {
    expect(dropTheme(on({ activeCustomThemeId: "c1", darkModeTheme: nord }), mine)).toEqual({
      colorTheme: "ocean",
      activeCustomThemeId: null,
      activePluginThemeId: null,
      activeThemePackId: null,
    })
    expect(dropTheme(on({ activeCustomThemeId: "c2", darkModeTheme: mine }), mine)).toEqual({
      darkModeTheme: { kind: "preset", id: "ocean" },
      activeThemePackId: null,
    })
  })

  it("clears both modes when both used it", () => {
    expect(dropTheme(on({ activeCustomThemeId: "c1", darkModeTheme: mine }), mine)).toEqual({
      colorTheme: "ocean",
      activeCustomThemeId: null,
      activePluginThemeId: null,
      darkModeTheme: { kind: "preset", id: "ocean" },
      activeThemePackId: null,
    })
  })
})
