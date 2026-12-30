import {
  fitsTier,
  MENUBAR_CENTRE_MIN_PX,
  menubarFolds,
  navigationFolds,
  TITLE_BAR_TIER_MAX_PX,
  titleBarTierQueries,
} from "./title-bar-density"

test("builds one max-width query per tier below wide, narrowest first", () => {
  expect(titleBarTierQueries()).toEqual([
    ["minimal", `(max-width: ${TITLE_BAR_TIER_MAX_PX.minimal}px)`],
    ["compact", `(max-width: ${TITLE_BAR_TIER_MAX_PX.compact}px)`],
    ["medium", `(max-width: ${TITLE_BAR_TIER_MAX_PX.medium}px)`],
    ["regular", `(max-width: ${TITLE_BAR_TIER_MAX_PX.regular}px)`],
  ])
})

// The bar's contents are sized in rem: a larger root font fills it sooner.
test("the tiers move with the root font size", () => {
  expect(titleBarTierQueries(1.25)[1]).toEqual(["compact", "(max-width: 950px)"])
})

test("a segment's floor names the tier it needs", () => {
  expect(fitsTier(undefined, "compact")).toBe(true)
  expect(fitsTier("lg", "medium")).toBe(false)
  expect(fitsTier("lg", "regular")).toBe(true)
  expect(fitsTier("xl", "regular")).toBe(false)
  expect(fitsTier("xl", "wide")).toBe(true)
})

describe("menubarFolds", () => {
  // Neither the window's width nor a projected column header folds it: the
  // menus used to stay folded at any width while the conversation rail had a
  // header in the bar, an empty one included.
  test("folds only when the full menubar leaves no usable centre", () => {
    expect(menubarFolds({ tier: "wide", centrePx: MENUBAR_CENTRE_MIN_PX - 1 })).toBe(true)
    expect(menubarFolds({ tier: "wide", centrePx: MENUBAR_CENTRE_MIN_PX })).toBe(false)
    expect(menubarFolds({ tier: "compact", centrePx: MENUBAR_CENTRE_MIN_PX })).toBe(false)
  })

  test("asks for a centre that grows with the font", () => {
    const centrePx = MENUBAR_CENTRE_MIN_PX + 40
    expect(menubarFolds({ tier: "wide", centrePx })).toBe(false)
    expect(menubarFolds({ tier: "wide", centrePx, scale: 1.25 })).toBe(true)
  })

  test("goes by the tier until the bar has been measured", () => {
    expect(menubarFolds({ tier: "minimal", centrePx: null })).toBe(true)
    expect(menubarFolds({ tier: "compact", centrePx: null })).toBe(true)
    expect(menubarFolds({ tier: "medium", centrePx: null })).toBe(false)
  })
})

test("navigation beside a projected chat header folds below the lg floor", () => {
  expect(navigationFolds("compact")).toBe(true)
  expect(navigationFolds("medium")).toBe(true)
  expect(navigationFolds("regular")).toBe(false)
  expect(navigationFolds("wide")).toBe(false)
})
