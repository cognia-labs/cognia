import React from "react"
import { act, render } from "@testing-library/react"
import { __fireInput, __resetInk } from "ink"

import { CliI18nProvider } from "../../i18n"
import { QueuedMessagesPanel } from "./QueuedMessagesPanel"

jest.mock("../../input/element-position", () => ({ absoluteTopLeft: jest.fn(() => null) }))

function key(input: string, k?: Record<string, boolean>) {
  act(() => __fireInput(input, k))
}

const messages = ["also update the docs", "and run\n  the linter"]

function wrap(props: Partial<React.ComponentProps<typeof QueuedMessagesPanel>> = {}) {
  const cb = { onEdit: jest.fn(), onRemove: jest.fn(), onClear: jest.fn(), onCancel: jest.fn() }
  const result = render(<QueuedMessagesPanel messages={messages} width={60} {...cb} {...props} />)
  return { ...result, ...cb }
}

describe("QueuedMessagesPanel (G01)", () => {
  beforeEach(() => __resetInk())

  it("lists the queued messages in send order on one line each", () => {
    const text = wrap().container.textContent ?? ""
    expect(text).toContain("Queued messages")
    expect(text).toContain("1. also update the docs")
    expect(text).toContain("2. and run the linter")
    expect(text).toContain("Enter edit")
  })

  it("renders the empty state", () => {
    const text = wrap({ messages: [] }).container.textContent ?? ""
    expect(text).toContain("no queued messages")
  })

  it("edits the highlighted message on Enter, with the text it showed", () => {
    const { onEdit } = wrap()
    key("", { downArrow: true })
    key("", { return: true })
    expect(onEdit).toHaveBeenCalledWith(1, "and run\n  the linter")
  })

  it("deletes the highlighted message on d or backspace and clears all on c", () => {
    const { onRemove, onClear } = wrap()
    key("d")
    expect(onRemove).toHaveBeenLastCalledWith(0, "also update the docs")
    key("", { downArrow: true })
    key("", { backspace: true })
    expect(onRemove).toHaveBeenLastCalledWith(1, "and run\n  the linter")
    key("c")
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it("does not act on an empty queue", () => {
    const { onRemove, onClear, onEdit } = wrap({ messages: [] })
    key("d")
    key("c")
    key("", { return: true })
    expect(onRemove).not.toHaveBeenCalled()
    expect(onClear).not.toHaveBeenCalled()
    expect(onEdit).not.toHaveBeenCalled()
  })

  it("closes on Esc", () => {
    const { onCancel } = wrap()
    key("", { escape: true })
    expect(onCancel).toHaveBeenCalled()
  })

  it("speaks the reader's locale", () => {
    const { container } = render(
      <CliI18nProvider locale="zh-CN">
        <QueuedMessagesPanel
          messages={[]}
          onEdit={jest.fn()}
          onRemove={jest.fn()}
          onClear={jest.fn()}
          onCancel={jest.fn()}
        />
      </CliI18nProvider>
    )
    expect(container.textContent).toContain("排队消息")
    expect(container.textContent).toContain("暂无排队消息")
  })
})
