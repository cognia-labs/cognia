import {
  initialPickerState,
  pickerReducer,
  pressInsideSelection,
  visibleRect,
  type Highlight,
  type PickerAction,
  type PickerState,
} from "./region-picker-machine"

const bounds = { width: 1000, height: 800 }

function run(actions: PickerAction[], state: PickerState = initialPickerState(bounds)) {
  return actions.reduce(pickerReducer, state)
}

const controlHighlight: Highlight = {
  kind: "element",
  rect: { x: 100, y: 100, width: 80, height: 30 },
  label: "Safari · Submit",
  anchor: { x: 120, y: 110 },
}

describe("pickerReducer", () => {
  it("snaps a click to the highlighted control and remembers it as the target", () => {
    const state = run([
      { type: "highlight", highlight: controlHighlight },
      { type: "pointerDown", point: { x: 120, y: 110 }, grip: null },
      { type: "pointerUp", point: { x: 121, y: 111 } },
    ])
    expect(state.phase).toEqual({
      kind: "adjusting",
      selection: {
        rect: controlHighlight.rect,
        target: {
          kind: "element",
          anchor: controlHighlight.anchor,
          expected: controlHighlight.rect,
          label: "Safari · Submit",
        },
      },
      error: null,
      busy: false,
    })
  })

  it("selects the whole display when clicking over the bare desktop", () => {
    const state = run([
      { type: "pointerDown", point: { x: 500, y: 500 }, grip: null },
      { type: "pointerUp", point: { x: 500, y: 500 } },
    ])
    expect(state.phase).toMatchObject({
      kind: "adjusting",
      selection: { rect: { x: 0, y: 0, width: 1000, height: 800 }, target: null },
    })
  })

  it("turns a press into a free drag past the threshold, with no target", () => {
    const state = run([
      { type: "highlight", highlight: controlHighlight },
      { type: "pointerDown", point: { x: 10, y: 10 }, grip: null },
      { type: "pointerMove", point: { x: 12, y: 11 } },
    ])
    expect(state.phase.kind).toBe("pressing")
    const dragged = run(
      [
        { type: "pointerMove", point: { x: 210, y: 110 } },
        { type: "pointerUp", point: { x: 210, y: 110 } },
      ],
      state
    )
    expect(dragged.phase).toMatchObject({
      kind: "adjusting",
      selection: { rect: { x: 10, y: 10, width: 200, height: 100 }, target: null },
    })
  })

  it("drops a drag that ends smaller than the minimum selection", () => {
    const state = run([
      { type: "pointerDown", point: { x: 10, y: 10 }, grip: null },
      { type: "pointerMove", point: { x: 30, y: 12 } },
      { type: "pointerUp", point: { x: 30, y: 12 } },
    ])
    expect(state.phase).toEqual({ kind: "hover", highlight: null })
  })

  it("clamps a drag to the display", () => {
    const state = run([
      { type: "pointerDown", point: { x: 900, y: 700 }, grip: null },
      { type: "pointerMove", point: { x: 5000, y: 5000 } },
    ])
    expect(visibleRect(state.phase)).toEqual({ x: 900, y: 700, width: 100, height: 100 })
  })

  describe("adjusting", () => {
    const snapped = run([
      { type: "highlight", highlight: controlHighlight },
      { type: "pointerDown", point: { x: 120, y: 110 }, grip: null },
      { type: "pointerUp", point: { x: 120, y: 110 } },
    ])

    it("resizes by a handle and drops the target once the rect no longer matches it", () => {
      const state = run(
        [
          { type: "pointerDown", point: { x: 180, y: 115 }, grip: "e" },
          { type: "pointerMove", point: { x: 230, y: 115 } },
          { type: "pointerUp", point: { x: 230, y: 115 } },
        ],
        snapped
      )
      expect(state.phase).toMatchObject({
        kind: "adjusting",
        selection: { rect: { x: 100, y: 100, width: 130, height: 30 }, target: null },
      })
    })

    it("keeps the target when a reshape is undone back onto it", () => {
      const state = run(
        [
          { type: "pointerDown", point: { x: 120, y: 110 }, grip: "move" },
          { type: "pointerMove", point: { x: 160, y: 110 } },
          { type: "pointerMove", point: { x: 120, y: 110 } },
          { type: "pointerUp", point: { x: 120, y: 110 } },
        ],
        snapped
      )
      expect(state.phase).toMatchObject({ kind: "adjusting", selection: { target: { kind: "element" } } })
    })

    it("keeps the last usable rect when the handles collapse it", () => {
      const state = run(
        [
          { type: "pointerDown", point: { x: 180, y: 115 }, grip: "e" },
          { type: "pointerMove", point: { x: 101, y: 115 } },
          { type: "pointerUp", point: { x: 101, y: 115 } },
        ],
        snapped
      )
      expect(state.phase).toMatchObject({
        kind: "adjusting",
        selection: { rect: controlHighlight.rect, target: { kind: "element" } },
      })
    })

    it("drops the selection on a click outside it, and draws a new one on a drag", () => {
      const clicked = run(
        [
          { type: "pointerDown", point: { x: 600, y: 600 }, grip: null },
          { type: "pointerUp", point: { x: 600, y: 600 } },
        ],
        snapped
      )
      expect(clicked.phase).toEqual({ kind: "hover", highlight: null })

      const dragged = run(
        [
          { type: "pointerDown", point: { x: 600, y: 600 }, grip: null },
          { type: "pointerMove", point: { x: 700, y: 650 } },
          { type: "pointerUp", point: { x: 700, y: 650 } },
        ],
        snapped
      )
      expect(dragged.phase).toMatchObject({
        kind: "adjusting",
        selection: { rect: { x: 600, y: 600, width: 100, height: 50 }, target: null },
      })
    })

    it("nudges with the arrow keys and stays on the display", () => {
      const state = run([{ type: "nudge", dx: -1000, dy: 10 }], snapped)
      expect(visibleRect(state.phase)).toEqual({ x: 0, y: 110, width: 80, height: 30 })
    })

    it("locks while a confirmation is in flight and shows a refusal afterwards", () => {
      const busy = run([{ type: "confirmStarted" }], snapped)
      expect(busy.phase).toMatchObject({ kind: "adjusting", busy: true })
      expect(run([{ type: "reselect" }], busy)).toBe(busy)
      expect(run([{ type: "nudge", dx: 1, dy: 0 }], busy)).toBe(busy)
      expect(
        run([{ type: "pointerDown", point: { x: 0, y: 0 }, grip: null }], busy)
      ).toBe(busy)

      const refused = run([{ type: "confirmRefused", code: "targetChanged" }], busy)
      expect(refused.phase).toMatchObject({ kind: "adjusting", busy: false, error: "targetChanged" })
      // Trying again clears the message.
      expect(run([{ type: "confirmStarted" }], refused).phase).toMatchObject({ error: null })
    })

    it("goes back to hovering on reselect", () => {
      expect(run([{ type: "reselect" }], snapped).phase).toEqual({ kind: "hover", highlight: null })
    })
  })

  it("ignores highlights once something is selected", () => {
    const state = run([
      { type: "pointerDown", point: { x: 10, y: 10 }, grip: null },
      { type: "pointerUp", point: { x: 10, y: 10 } },
    ])
    expect(run([{ type: "highlight", highlight: controlHighlight }], state)).toBe(state)
  })

  it("starts over on reset", () => {
    const state = run([{ type: "highlight", highlight: controlHighlight }])
    expect(run([{ type: "reset", bounds: { width: 10, height: 10 } }], state)).toEqual(
      initialPickerState({ width: 10, height: 10 })
    )
  })
})

describe("pressInsideSelection", () => {
  it("is true only inside an adjusting selection", () => {
    const state = run([
      { type: "pointerDown", point: { x: 10, y: 10 }, grip: null },
      { type: "pointerMove", point: { x: 110, y: 110 } },
      { type: "pointerUp", point: { x: 110, y: 110 } },
    ])
    expect(pressInsideSelection(state.phase, { x: 50, y: 50 })).toBe(true)
    expect(pressInsideSelection(state.phase, { x: 500, y: 500 })).toBe(false)
    expect(pressInsideSelection(initialPickerState(bounds).phase, { x: 50, y: 50 })).toBe(false)
  })
})
