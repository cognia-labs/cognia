/** @jest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react"

import { useDecisionHold } from "./use-decision-hold"

/** The page's own controls stay, so a test can press beside the prompt. */
function Harness({ id, answered }: { id?: string; answered?: string }) {
  const { held, release, cardRef } = useDecisionHold(id, answered)
  return (
    <>
      <button type="button">beside</button>
      {id === undefined ? null : (
        <div ref={cardRef} tabIndex={-1} data-testid="card">
          <button type="button" onClick={release}>
            review
          </button>
          <button key={id} type="button" disabled={held || answered === id}>
            allow {id}
          </button>
        </div>
      )}
    </>
  )
}

const CARD = { left: 100, top: 100, right: 200, bottom: 200, width: 100, height: 100 } as DOMRect

/** jsdom has no `PointerEvent` coordinates or type. */
function pointer(type: "pointermove" | "pointerdown", x: number, y: number, pointerType = "mouse") {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })
  Object.defineProperty(event, "pointerType", { value: pointerType })
  act(() => void window.dispatchEvent(event))
}

const allow = (id: string) => screen.getByRole("button", { name: `allow ${id}` })

beforeEach(() => {
  jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(CARD)
})
afterEach(() => jest.restoreAllMocks())

/** Answer "a" here, then show whatever comes next. */
function answerThen(next: string | undefined) {
  const view = render(<Harness id="a" />)
  view.rerender(<Harness id="a" answered="a" />)
  view.rerender(<Harness id={next} />)
  return view
}

describe("useDecisionHold", () => {
  it("leaves the first prompt open to an answer", () => {
    render(<Harness id="a" />)
    expect(allow("a")).toBeEnabled()
  })

  it("holds the prompt that takes the place of an answered one until it is looked at", () => {
    answerThen("b")
    expect(allow("b")).toBeDisabled()
    // The rest of the same gesture, however long it takes.
    pointer("pointerdown", 150, 150)
    pointer("pointermove", 152, 151)
    fireEvent.keyDown(window, { key: "Enter" })
    expect(allow("b")).toBeDisabled()

    fireEvent.click(screen.getByRole("button", { name: "review" }))
    expect(allow("b")).toBeEnabled()
  })

  it("lets go when the mouse that answered leaves the prompt", () => {
    answerThen("b")
    pointer("pointermove", 20, 20, "touch")
    expect(allow("b")).toBeDisabled()
    pointer("pointermove", 20, 20)
    expect(allow("b")).toBeEnabled()
  })

  it("lets go the same way when the answer and the next prompt come together", () => {
    const { rerender } = render(<Harness id="a" />)
    rerender(<Harness id="b" answered="a" />)
    expect(allow("b")).toBeDisabled()
    pointer("pointermove", 20, 20)
    expect(allow("b")).toBeEnabled()
  })

  it("keeps holding when the previous prompt was not answered here", () => {
    // Another device answered "a" while the pointer was on its way to it.
    const { rerender } = render(<Harness id="a" />)
    rerender(<Harness id="b" />)
    pointer("pointermove", 20, 20)
    pointer("pointermove", 150, 150)
    expect(allow("b")).toBeDisabled()
  })

  it("remembers an answered prompt while none is open", () => {
    const { rerender } = answerThen(undefined)
    pointer("pointerdown", 150, 150, "touch")
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true }))
    })
    rerender(<Harness id="b" />)
    expect(allow("b")).toBeDisabled()
  })

  it.each<[string, () => void]>([
    ["a press elsewhere", () => pointer("pointerdown", 20, 20, "touch")],
    ["a fresh key press", () => void fireEvent.keyDown(window, { key: "j" })],
    ["the mouse moving away", () => pointer("pointermove", 20, 20)],
  ])("forgets it after %s", (_name, gesture) => {
    const { rerender } = answerThen(undefined)
    gesture()
    rerender(<Harness id="b" />)
    expect(allow("b")).toBeEnabled()
  })

  it("does not hold on to a prompt whose answer has to be sent again", () => {
    const { rerender } = render(<Harness id="a" />)
    rerender(<Harness id="a" answered="a" />)
    rerender(<Harness id="a" />)
    expect(allow("a")).toBeEnabled()
  })

  it("keeps a keyboard user in the prompt, on none of its controls", () => {
    const { rerender } = render(<Harness id="a" />)
    act(() => allow("a").focus())
    rerender(<Harness id="a" answered="a" />)
    rerender(<Harness id="b" />)
    expect(screen.getByTestId("card")).toHaveFocus()
  })

  it("takes no focus from the rest of the page", () => {
    const { rerender } = render(<Harness id="a" />)
    act(() => screen.getByRole("button", { name: "beside" }).focus())
    rerender(<Harness id="b" />)
    expect(screen.getByRole("button", { name: "beside" })).toHaveFocus()
  })

  describe("beside another overlay in the same corner", () => {
    function Both({ first, second }: { first?: string; second?: string }) {
      return (
        <>
          <Harness id={first} answered={first === undefined ? "a" : undefined} />
          <Harness id={second} />
        </>
      )
    }

    it.each<[string, string | undefined]>([
      ["was under the answered prompt all along", "b"],
      ["opens after it", undefined],
    ])("holds a prompt that %s", (_name, under) => {
      const { rerender } = render(<Both first="a" second={under} />)
      rerender(<Both second={under} />)
      rerender(<Both second="b" />)
      // The second half of a double-click on "a".
      pointer("pointerdown", 150, 150)
      expect(allow("b")).toBeDisabled()
      pointer("pointermove", 20, 20)
      expect(allow("b")).toBeEnabled()
    })

    it("forgets the other overlay's prompt after a press elsewhere", () => {
      const { rerender } = render(<Both first="a" />)
      rerender(<Both />)
      pointer("pointerdown", 20, 20, "touch")
      rerender(<Both second="b" />)
      expect(allow("b")).toBeEnabled()
    })

    it("does not hold on to an overlay that is gone", () => {
      const other = render(<Harness id="a" />)
      other.unmount()
      render(<Harness id="b" />)
      expect(allow("b")).toBeEnabled()
    })
  })
})
