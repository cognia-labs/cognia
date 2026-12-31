/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { HoldToTalkButton } from "./hold-to-talk-button"

const space = { code: "Space", key: " " }

function setup(props: { disabled?: boolean } = {}) {
  const onPushToTalk = jest.fn()
  const tree = (over: { disabled?: boolean } = {}) => (
    <>
      <HoldToTalkButton
        active={false}
        onPushToTalk={onPushToTalk}
        t={(key) => key}
        {...props}
        {...over}
      />
      <input aria-label="message" />
      <button type="button">other</button>
    </>
  )
  const view = render(tree())
  return {
    ...view,
    update: (over: { disabled?: boolean }) => view.rerender(tree(over)),
    button: screen.getByRole("button", { name: "turnControl.holdToTalk" }),
    actions: () => onPushToTalk.mock.calls.map(([action]) => action),
  }
}

describe("HoldToTalkButton", () => {
  it("talks while the pointer is down and sends when it is let go", () => {
    const { button, actions } = setup()
    fireEvent.pointerDown(button, { button: 0 })
    fireEvent.pointerLeave(button)
    expect(actions()).toEqual(["begin"])
    fireEvent.pointerUp(button)
    fireEvent.lostPointerCapture(button)
    expect(actions()).toEqual(["begin", "end"])
  })

  it("ignores the other mouse buttons", () => {
    const { button, actions } = setup()
    fireEvent.pointerDown(button, { button: 2 })
    expect(actions()).toEqual([])
  })

  it("sends nothing when the pointer is taken away", () => {
    const { button, actions } = setup()
    fireEvent.pointerDown(button)
    fireEvent.pointerCancel(button)
    fireEvent.pointerUp(button)
    fireEvent.pointerDown(button)
    fireEvent.lostPointerCapture(button)
    expect(actions()).toEqual(["begin", "cancel", "begin", "cancel"])
  })

  it("talks with the space bar from anywhere in the window but a text field", () => {
    const { actions, button } = setup()
    fireEvent.keyDown(screen.getByLabelText("message"), space)
    fireEvent.keyUp(screen.getByLabelText("message"), space)
    fireEvent.keyDown(document.body, { ...space, metaKey: true })
    expect(actions()).toEqual([])

    for (const target of [document.body, button]) {
      fireEvent.keyDown(target, space)
      fireEvent.keyUp(target, space)
    }
    expect(actions()).toEqual(["begin", "end", "begin", "end"])
  })

  it("leaves the space bar to another control that has the focus", () => {
    const { actions } = setup()
    const other = screen.getByRole("button", { name: "other" })
    // Not prevented, so the browser presses that button.
    expect(fireEvent.keyDown(other, space)).toBe(true)
    expect(fireEvent.keyUp(other, space)).toBe(true)
    expect(actions()).toEqual([])
  })

  it("hears the release after the focus moved into a text field, and types no spaces there", () => {
    const { actions } = setup()
    fireEvent.keyDown(document.body, space)
    const field = screen.getByLabelText("message")
    // `fireEvent` returns false when the default was prevented.
    expect(fireEvent.keyDown(field, { ...space, repeat: true })).toBe(false)
    expect(fireEvent.keyUp(field, space)).toBe(false)
    expect(actions()).toEqual(["begin", "end"])
  })

  it("cancels when the window loses the focus or is hidden, and the late release does nothing", () => {
    const { actions } = setup()
    fireEvent.keyDown(document.body, space)
    fireEvent.blur(window)
    fireEvent.keyUp(document.body, space)
    expect(actions()).toEqual(["begin", "cancel"])

    const visibility = jest.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    fireEvent.keyDown(document.body, space)
    fireEvent(document, new Event("visibilitychange"))
    visibility.mockRestore()
    expect(actions()).toEqual(["begin", "cancel", "begin", "cancel"])
  })

  it("only ends with the release of what began it", () => {
    const { button, actions } = setup()
    fireEvent.pointerDown(button)
    fireEvent.keyDown(document.body, space)
    fireEvent.keyUp(document.body, space)
    expect(actions()).toEqual(["begin"])
    fireEvent.pointerUp(button)
    expect(actions()).toEqual(["begin", "end"])
  })

  it("cancels when it is disabled or removed mid-hold", () => {
    const { actions, update, unmount } = setup()
    fireEvent.keyDown(document.body, space)
    update({ disabled: true })
    expect(actions()).toEqual(["begin", "cancel"])
    fireEvent.keyUp(document.body, space)
    fireEvent.keyDown(document.body, space)
    expect(actions()).toEqual(["begin", "cancel"])

    update({ disabled: false })
    fireEvent.keyDown(document.body, space)
    unmount()
    expect(actions()).toEqual(["begin", "cancel", "begin", "cancel"])
  })
})
