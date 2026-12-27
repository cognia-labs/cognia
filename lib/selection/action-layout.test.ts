import {
  isSelectionActionEnabled,
  pluginActionIsEligible,
  resolveSelectionActionSlots,
  SELECTION_PIN_CAPACITY,
  type SelectionHostActionDescriptor,
} from "./action-layout"

const plugin = (id: string): SelectionHostActionDescriptor => ({
  id,
  title: id,
  attribution: "Plug",
  input: "metadata",
  output: "status",
})

const EVERYDAY = ["copy", "explain", "translate", "ask", "remember", "speak"].map(
  (id, priority) => ({ id, priority })
)
const plug = (id: string) => ({ id, priority: 50 })
const contextual = (id: string) => ({ id, priority: 100, contextual: true })
const NO_LAYOUT = { ordered: [], hidden: [], pinned: [] }

describe("resolveSelectionActionSlots", () => {
  it("shows everything without a More menu while it fits", () => {
    expect(resolveSelectionActionSlots({ actions: EVERYDAY, layout: NO_LAYOUT })).toEqual({
      primaryIds: EVERYDAY.map((action) => action.id),
      overflowIds: [],
    })
  })

  it("keeps a slot for More as soon as one action does not fit", () => {
    expect(
      resolveSelectionActionSlots({ actions: [...EVERYDAY, plug("plug:a")], layout: NO_LAYOUT })
    ).toEqual({
      primaryIds: ["copy", "explain", "translate", "ask", "remember"],
      overflowIds: ["speak", "plug:a"],
    })
  })

  it("moves everyday actions to More for contextual ones instead of dropping them", () => {
    const actions = [...EVERYDAY, contextual("convertUnit"), contextual("searchWeb")]
    expect(resolveSelectionActionSlots({ actions, layout: NO_LAYOUT })).toEqual({
      primaryIds: ["copy", "explain", "translate", "convertUnit", "searchWeb"],
      overflowIds: ["ask", "remember", "speak"],
    })
  })

  it("gives the room of disabled contextual actions back to the user's pins", () => {
    expect(
      resolveSelectionActionSlots({
        actions: [...EVERYDAY, contextual("convertUnit"), contextual("searchWeb")],
        layout: {
          ordered: [],
          hidden: ["convertUnit", "searchWeb"],
          pinned: ["remember", "speak"],
        },
      })
    ).toEqual({ primaryIds: EVERYDAY.map((action) => action.id), overflowIds: [] })
  })

  it("keeps every pin that fits, whichever was in the row already", () => {
    const actions = [...EVERYDAY, plug("plug:a"), plug("plug:b")]
    expect(
      resolveSelectionActionSlots({
        actions,
        layout: { ordered: [], hidden: [], pinned: ["speak", "plug:a"] },
      })
    ).toEqual({
      primaryIds: ["copy", "explain", "translate", "speak", "plug:a"],
      overflowIds: ["ask", "remember", "plug:b"],
    })
  })

  it("prefers pins in the user's order when there are more than fit", () => {
    const pinned = ["plug:a", "speak", "ask", "remember", "translate"]
    expect(pinned.length).toBeGreaterThan(SELECTION_PIN_CAPACITY)
    expect(
      resolveSelectionActionSlots({
        actions: [...EVERYDAY, plug("plug:a")],
        layout: {
          ordered: ["translate", "ask", "speak", "remember", "plug:a"],
          hidden: [],
          pinned,
        },
      })
    ).toEqual({
      primaryIds: ["copy", "translate", "ask", "speak", "remember"],
      overflowIds: ["plug:a", "explain"],
    })
  })

  it("draws the row in the user's order with Copy first, even if a saved layout says otherwise", () => {
    expect(
      resolveSelectionActionSlots({
        actions: [...EVERYDAY.slice(0, 3), plug("plug:a")],
        layout: {
          ordered: ["plug:a", "translate", "copy", "missing-plugin:retained", "explain"],
          hidden: ["copy"],
          pinned: [],
        },
      })
    ).toEqual({ primaryIds: ["copy", "plug:a", "translate", "explain"], overflowIds: [] })
  })

  it("resolves thousands of actions without repeating any", () => {
    const many = Array.from({ length: 5_000 }, (_, index) => plug(`plug:${index}`))
    const { primaryIds, overflowIds } = resolveSelectionActionSlots({
      actions: [...EVERYDAY, ...many, ...many],
      layout: NO_LAYOUT,
    })
    expect(new Set([...primaryIds, ...overflowIds]).size).toBe(5_006)
    expect(primaryIds.length + overflowIds.length).toBe(5_006)
  })
})

it("treats every action but Copy as switchable", () => {
  const layout = { ordered: [], hidden: ["remember", "copy"], pinned: [] }
  expect(isSelectionActionEnabled(layout, "remember")).toBe(false)
  expect(isSelectionActionEnabled(layout, "explain")).toBe(true)
  expect(isSelectionActionEnabled(layout, "copy")).toBe(true)
})

it("filters plugin eligibility by origin, classification, and character limit", () => {
  const action: SelectionHostActionDescriptor = {
    ...plugin("plug:code"),
    origins: ["accessibility"],
    contentTypes: ["code"],
    maxChars: 20,
  }
  expect(
    pluginActionIsEligible(action, {
      origin: "accessibility",
      contentTypes: ["code"],
      chars: 20,
    })
  ).toBe(true)
  expect(pluginActionIsEligible(action, { origin: "ocr", contentTypes: ["code"], chars: 20 })).toBe(
    false
  )
  expect(
    pluginActionIsEligible(action, {
      origin: "accessibility",
      contentTypes: ["term"],
      chars: 20,
    })
  ).toBe(false)
  expect(
    pluginActionIsEligible(action, {
      origin: "accessibility",
      contentTypes: ["code"],
      chars: 21,
    })
  ).toBe(false)
})
