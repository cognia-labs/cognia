/** @jest-environment jsdom */
import { render, screen, fireEvent, cleanup } from "@testing-library/react"
import "@testing-library/jest-dom"
import type { UIMessage } from "ai"
import { MessageSearchBar } from "./message-search-bar"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

const textMsg = (id: string, text: string) =>
  ({ id, role: "user", parts: [{ type: "text", text }] }) as unknown as UIMessage

const MESSAGES = [
  textMsg("m0", "deploy the worker"),
  textMsg("m1", "unrelated chatter"),
  textMsg("m2", "deploy again"),
  textMsg("m3", "and once more: deploy"),
]

function renderBar(overrides?: { messages?: UIMessage[] }) {
  const onJump = jest.fn()
  const onActiveHitChange = jest.fn()
  const onClose = jest.fn()
  const view = render(
    <MessageSearchBar
      messages={overrides?.messages ?? MESSAGES}
      onJump={onJump}
      onActiveHitChange={onActiveHitChange}
      onClose={onClose}
    />
  )
  /** The list handing the open bar another set of messages. */
  const receive = (messages: UIMessage[]) =>
    view.rerender(
      <MessageSearchBar
        messages={messages}
        onJump={onJump}
        onActiveHitChange={onActiveHitChange}
        onClose={onClose}
      />
    )
  return { onJump, onActiveHitChange, onClose, view, receive }
}

const input = () => screen.getByRole("textbox", { name: "label" })
const type = (value: string) => fireEvent.change(input(), { target: { value } })
const count = () => screen.getByTestId("message-search-count").textContent

afterEach(() => cleanup())

describe("MessageSearchBar", () => {
  it("focuses the input on open so the shortcut alone is enough", () => {
    renderBar()
    expect(input()).toHaveFocus()
  })

  it("shows no readout until something is typed", () => {
    renderBar()
    expect(count()).toBe("")
  })

  it("reports the hit position and jumps to the first hit as you type", () => {
    const { onJump } = renderBar()
    type("deploy")
    expect(count()).toBe('position:{"current":1,"total":3}')
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ id: "m0", index: 0, offset: 0 }))
  })

  it("Enter advances to the next hit", () => {
    const { onJump } = renderBar()
    type("deploy")
    onJump.mockClear()
    fireEvent.keyDown(input(), { key: "Enter" })
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ id: "m2", index: 2, offset: 0 }))
    expect(count()).toBe('position:{"current":2,"total":3}')
  })

  it("Enter wraps from the last hit back to the first", () => {
    const { onJump } = renderBar()
    type("deploy")
    fireEvent.keyDown(input(), { key: "Enter" })
    fireEvent.keyDown(input(), { key: "Enter" })
    expect(count()).toBe('position:{"current":3,"total":3}')
    onJump.mockClear()
    fireEvent.keyDown(input(), { key: "Enter" })
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ id: "m0", index: 0, offset: 0 }))
    expect(count()).toBe('position:{"current":1,"total":3}')
  })

  it("Shift+Enter steps backwards, wrapping to the last hit", () => {
    const { onJump } = renderBar()
    type("deploy")
    onJump.mockClear()
    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true })
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ id: "m3", index: 3, offset: 15 }))
  })

  it("the next/prev buttons mirror the keyboard", () => {
    const { onJump } = renderBar()
    type("deploy")
    onJump.mockClear()
    fireEvent.click(screen.getByRole("button", { name: "next" }))
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ id: "m2", index: 2, offset: 0 }))
    fireEvent.click(screen.getByRole("button", { name: "previous" }))
    expect(onJump).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "m0", index: 0, offset: 0 })
    )
  })

  it("reports no matches and disables navigation", () => {
    renderBar()
    type("nothing-matches-this")
    expect(count()).toBe("noResults")
    expect(screen.getByRole("button", { name: "next" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "previous" })).toBeDisabled()
  })

  it("publishes the occurrence to highlight", () => {
    const { onActiveHitChange } = renderBar()
    type("deploy")
    expect(onActiveHitChange).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m0" }))
    fireEvent.keyDown(input(), { key: "Enter" })
    expect(onActiveHitChange).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m2" }))
  })

  it("clears the active hit when the query stops matching", () => {
    const { onActiveHitChange } = renderBar()
    type("deploy")
    type("deployzzz")
    expect(onActiveHitChange).toHaveBeenLastCalledWith(null)
  })

  it("clears the highlight on unmount so no stale ring survives", () => {
    const { onActiveHitChange, view } = renderBar()
    type("deploy")
    onActiveHitChange.mockClear()
    view.unmount()
    expect(onActiveHitChange).toHaveBeenCalledWith(null)
  })

  it("stops at every occurrence inside one message", () => {
    const { onJump, onActiveHitChange } = renderBar({
      messages: [textMsg("m0", "deploy, then deploy"), textMsg("m1", "deploy")],
    })
    type("deploy")
    expect(count()).toBe('position:{"current":1,"total":3}')
    fireEvent.keyDown(input(), { key: "Enter" })
    const second = expect.objectContaining({ id: "m0", offset: 13, ordinal: 1 })
    expect(onJump).toHaveBeenLastCalledWith(second)
    expect(onActiveHitChange).toHaveBeenLastCalledWith(second)
    fireEvent.keyDown(input(), { key: "Enter" })
    expect(onJump).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m1" }))
  })

  describe("while the conversation changes around it", () => {
    function standOnSecond() {
      const bar = renderBar()
      type("deploy")
      fireEvent.keyDown(input(), { key: "Enter" })
      expect(count()).toBe('position:{"current":2,"total":3}')
      bar.onJump.mockClear()
      bar.onActiveHitChange.mockClear()
      return bar
    }

    it("stays on its occurrence while a reply streams, and never scrolls", () => {
      const { receive, onJump, onActiveHitChange } = standOnSecond()
      for (const text of ["wri", "writing", "writing a deploy", "writing a deploy and a deploy"]) {
        receive([...MESSAGES, textMsg("reply", text)])
      }
      // The new occurrences are counted, and the reader stays where they are.
      expect(count()).toBe('position:{"current":2,"total":5}')
      expect(onJump).not.toHaveBeenCalled()
      expect(onActiveHitChange).not.toHaveBeenCalled()
      fireEvent.keyDown(input(), { key: "Enter" })
      expect(onJump).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m3" }))
    })

    it("stays on its occurrence when older history arrives above", () => {
      const { receive, onJump } = standOnSecond()
      receive([textMsg("old", "deploy deploy"), ...MESSAGES])
      expect(count()).toBe('position:{"current":4,"total":5}')
      expect(onJump).not.toHaveBeenCalled()
    })

    it("moves to the nearest occurrence when its own goes, without scrolling", () => {
      const { receive, onJump, onActiveHitChange } = standOnSecond()
      receive(MESSAGES.filter(({ id }) => id !== "m2"))
      expect(count()).toBe('position:{"current":2,"total":2}')
      expect(onActiveHitChange).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m3" }))
      expect(onJump).not.toHaveBeenCalled()
    })

    it("does not scroll to the first occurrence a query gets after the fact", () => {
      const { receive, onJump } = renderBar({ messages: [textMsg("m0", "nothing yet")] })
      type("deploy")
      receive([textMsg("m0", "nothing yet"), textMsg("m1", "deploy")])
      expect(count()).toBe('position:{"current":1,"total":1}')
      expect(onJump).not.toHaveBeenCalled()
    })
  })

  it("Escape closes the bar", () => {
    const { onClose } = renderBar()
    fireEvent.keyDown(input(), { key: "Escape" })
    expect(onClose).toHaveBeenCalled()
  })

  it("the close button closes the bar", () => {
    const { onClose } = renderBar()
    fireEvent.click(screen.getByRole("button", { name: "close" }))
    expect(onClose).toHaveBeenCalled()
  })

  it("does not jump on an empty conversation", () => {
    const { onJump } = renderBar({ messages: [] })
    type("deploy")
    expect(onJump).not.toHaveBeenCalled()
    expect(count()).toBe("noResults")
  })
})
