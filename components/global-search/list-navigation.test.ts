import { isListNavigationKey } from "./list-navigation"

describe("isListNavigationKey", () => {
  it("matches standard arrow/home/end/page keys and ctrl vim chords", () => {
    expect(
      isListNavigationKey({ key: "ArrowDown", ctrlKey: false, metaKey: false, altKey: false })
    ).toBe(true)
    expect(isListNavigationKey({ key: "n", ctrlKey: true, metaKey: false, altKey: false })).toBe(
      true
    )
    expect(isListNavigationKey({ key: "n", ctrlKey: false, metaKey: false, altKey: false })).toBe(
      false
    )
    expect(isListNavigationKey({ key: "n", ctrlKey: true, metaKey: true, altKey: false })).toBe(
      false
    )
  })
})
