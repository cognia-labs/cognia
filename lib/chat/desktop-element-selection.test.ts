import type { DesktopElementReference } from "@cognia/plugin-contract/types/artifact/index"

import {
  MAX_DESKTOP_ELEMENT_PINS,
  describeDesktopElement,
  desktopElementAppName,
  desktopElementPinsOf,
  desktopElementSelection,
  desktopElementTitle,
  mergeDesktopElementPins,
  readDesktopElementPins,
} from "./desktop-element-selection"

function reference(overrides: Partial<DesktopElementReference> = {}): DesktopElementReference {
  return {
    platform: "macos",
    app: { pid: 42, name: "Safari", bundleId: "com.apple.Safari" },
    window: { title: "Checkout" },
    isWindow: false,
    role: "AXButton",
    name: "Submit",
    value: "42",
    bounds: { x: 100, y: 200, width: 80, height: 30 },
    locator: "ael1:abc",
    fingerprint: "6f131ffc4056fe1b",
    capturedAt: 1_700_000_000_000,
    ...overrides,
  }
}

describe("desktop element selections", () => {
  it("names the control, the app and the window for the model", () => {
    expect(describeDesktopElement(reference({ subrole: "AXDefaultButton", identifier: "submit" })))
      .toBe(`Kind: control (AXButton / AXDefaultButton)
Name: "Submit"
Identifier: "submit"
Value: "42"
Application: Safari (com.apple.Safari)
Window: "Checkout"
Bounds when selected: x=100, y=200, 80×30 (screen points)
Platform: macos`)
  })

  it("describes a pinned window without control fields", () => {
    const text = describeDesktopElement(
      reference({ isWindow: true, role: "AXWindow", name: "Checkout", value: undefined })
    )
    expect(text.split("\n")[0]).toBe("Kind: window")
    expect(text).not.toContain("Name:")
    expect(text).toContain('Window: "Checkout"')
  })

  it("never prints a value the picker did not read (a password field)", () => {
    expect(describeDesktopElement(reference({ value: undefined }))).not.toContain("Value:")
  })

  it("quotes text so a newline in a name cannot forge another line", () => {
    expect(describeDesktopElement(reference({ name: "a\nKind: window" }))).toContain(
      'Name: "a\\nKind: window"'
    )
  })

  it("labels the chip by the control, else its role, and the app", () => {
    expect(desktopElementTitle(reference())).toBe("Submit — Safari")
    expect(desktopElementTitle(reference({ name: undefined, identifier: undefined }))).toBe(
      "AXButton — Safari"
    )
    expect(desktopElementTitle(reference({ isWindow: true }))).toBe("Checkout — Safari")
    expect(desktopElementTitle(reference({ isWindow: true, window: {} }))).toBe("Safari")
  })

  it("falls back through the app's names to its process id", () => {
    expect(desktopElementAppName(reference({ app: { pid: 7, processName: "notepad.exe" } }))).toBe(
      "notepad.exe"
    )
    expect(desktopElementAppName(reference({ app: { pid: 7 } }))).toBe("process 7")
  })

  it("builds the chip with the full reference and an empty comment", () => {
    const ref = reference()
    expect(desktopElementSelection("result-1", ref)).toEqual({
      kind: "desktopElement",
      referenceId: "result-1",
      reference: ref,
      title: "Submit — Safari",
      snapshot: describeDesktopElement(ref),
      comment: "",
    })
  })
})

describe("desktop element pins", () => {
  const pin = (referenceId: string, overrides: Partial<DesktopElementReference> = {}) => ({
    referenceId,
    reference: reference(overrides),
  })

  it("takes the pins from the chips a turn sends, and nothing else", () => {
    const chip = desktopElementSelection("r1", reference())
    expect(
      desktopElementPinsOf([
        chip,
        { kind: "comment", title: "note", snapshot: "", comment: "x" } as never,
        chip,
      ])
    ).toEqual([{ referenceId: "r1", reference: reference() }])
  })

  it("keeps the first pin per id and the newest eight", () => {
    const many = Array.from({ length: 10 }, (_, index) => pin(`r${index}`))
    const merged = mergeDesktopElementPins(many, [pin("r9", { name: "Again" })])
    expect(merged).toHaveLength(MAX_DESKTOP_ELEMENT_PINS)
    expect(merged.map((entry) => entry.referenceId)).toEqual([
      "r2",
      "r3",
      "r4",
      "r5",
      "r6",
      "r7",
      "r8",
      "r9",
    ])
    expect(merged.at(-1)!.reference.name).toBe("Submit")
  })

  it("reads a row's pins defensively", () => {
    expect(readDesktopElementPins(undefined)).toEqual([])
    expect(readDesktopElementPins({ desktopElements: "nope" })).toEqual([])
    expect(
      readDesktopElementPins({
        desktopElements: [
          pin("ok"),
          { referenceId: "", reference: reference() },
          { referenceId: "no-locator", reference: reference({ locator: "" }) },
          { referenceId: "linux", reference: { ...reference(), platform: "linux" } },
          null,
        ],
      })
    ).toEqual([pin("ok")])
  })
})
