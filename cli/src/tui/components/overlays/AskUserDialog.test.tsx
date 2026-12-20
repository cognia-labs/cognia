import React from "react"
import { render, act } from "@testing-library/react"
import { __fireInput as fireRaw, __firePaste, __resetInk } from "ink"

/** Drive a key through the registered `useInput` handler, flushing the
 * resulting state update before the next fire so multi-step sequences see
 * committed state (RTL requires updates to settle inside `act`). */
const __fireInput = (input: string, key: Record<string, boolean> = {}) =>
  act(() => fireRaw(input, key))

import {
  AskUserDialog,
  askUserRowCount,
  isTextRow,
  canSubmitAsk,
  toggleOption,
  moveCursor,
  buildAnswer,
  type AskUserDraft,
} from "./AskUserDialog"
import type { AskUserRequest } from "@/lib/ai/agent/execution/ask-user-tool"

const choice = (over: Partial<AskUserRequest> = {}): AskUserRequest => ({
  question: "Pick one",
  options: [
    { value: "a", label: "Apple" },
    { value: "b", label: "Banana" },
  ],
  multiSelect: false,
  allowText: false,
  ...over,
})

const draft = (over: Partial<AskUserDraft> = {}): AskUserDraft => ({
  selected: [],
  text: "",
  cursor: 0,
  ...over,
})

describe("AskUserDialog pure helpers", () => {
  it("counts rows including the free-text row only when allowed", () => {
    expect(askUserRowCount(choice())).toBe(2)
    expect(askUserRowCount(choice({ allowText: true }))).toBe(3)
    expect(askUserRowCount(choice({ options: [], allowText: true }))).toBe(1)
  })

  it("identifies the free-text row as the one after the options", () => {
    const req = choice({ allowText: true })
    expect(isTextRow(req, 1)).toBe(false)
    expect(isTextRow(req, 2)).toBe(true)
    expect(isTextRow(choice(), 2)).toBe(false) // allowText off → no text row
  })

  it("gates submission on a selection or non-blank text", () => {
    expect(canSubmitAsk(choice(), draft())).toBe(false)
    expect(canSubmitAsk(choice(), draft({ selected: ["a"] }))).toBe(true)
    expect(canSubmitAsk(choice({ allowText: true }), draft({ text: "  " }))).toBe(false)
    expect(canSubmitAsk(choice({ allowText: true }), draft({ text: "hi" }))).toBe(true)
  })

  it("toggles single-select as replace-or-clear and multi-select as membership", () => {
    const single = choice()
    expect(toggleOption(single, draft(), "a").selected).toEqual(["a"])
    expect(toggleOption(single, draft({ selected: ["a"] }), "b").selected).toEqual(["b"])
    expect(toggleOption(single, draft({ selected: ["a"] }), "a").selected).toEqual([])

    const multi = choice({ multiSelect: true })
    expect(toggleOption(multi, draft({ selected: ["a"] }), "b").selected).toEqual(["a", "b"])
    expect(toggleOption(multi, draft({ selected: ["a", "b"] }), "a").selected).toEqual(["b"])
  })

  it("clamps the cursor within the row range", () => {
    const req = choice({ allowText: true }) // 3 rows
    expect(moveCursor(req, draft({ cursor: 0 }), -1).cursor).toBe(0)
    expect(moveCursor(req, draft({ cursor: 2 }), 1).cursor).toBe(2)
    expect(moveCursor(req, draft({ cursor: 0 }), 1).cursor).toBe(1)
    // A single-row prompt has nothing to move to.
    expect(moveCursor(choice({ options: [], allowText: true }), draft(), 1).cursor).toBe(0)
  })

  it("builds a non-cancelled answer from the draft", () => {
    expect(buildAnswer(draft({ selected: ["a"], text: "x" }))).toEqual({
      selected: ["a"],
      text: "x",
      cancelled: false,
    })
  })
})

describe("AskUserDialog component", () => {
  beforeEach(() => __resetInk())

  it("renders the question and options", () => {
    const { container } = render(<AskUserDialog request={choice()} onResolve={() => {}} />)
    const text = container.textContent ?? ""
    expect(text).toContain("Pick one")
    expect(text).toContain("Apple")
    expect(text).toContain("Banana")
  })

  it("single-select Enter on the focused option resolves with that value", () => {
    const onResolve = jest.fn()
    render(<AskUserDialog request={choice()} onResolve={onResolve} />)
    __fireInput("", { downArrow: true }) // focus Banana
    __fireInput("", { return: true })
    expect(onResolve).toHaveBeenCalledWith({ selected: ["b"], text: "", cancelled: false })
  })

  it("multi-select Space toggles and Enter submits all", () => {
    const onResolve = jest.fn()
    render(<AskUserDialog request={choice({ multiSelect: true })} onResolve={onResolve} />)
    __fireInput(" ") // check Apple
    __fireInput("", { downArrow: true })
    __fireInput(" ") // check Banana
    __fireInput("", { return: true })
    expect(onResolve).toHaveBeenCalledWith({ selected: ["a", "b"], text: "", cancelled: false })
  })

  it("captures free text on the text row and submits it", () => {
    const onResolve = jest.fn()
    render(
      <AskUserDialog request={choice({ options: [], allowText: true })} onResolve={onResolve} />
    )
    __fireInput("h")
    __fireInput("i")
    __fireInput("", { backspace: true })
    __fireInput("y")
    __fireInput("", { return: true })
    expect(onResolve).toHaveBeenCalledWith({ selected: [], text: "hy", cancelled: false })
  })

  it("ignores a paste on option rows and pastes into the free-text row (A01)", () => {
    const onResolve = jest.fn()
    render(<AskUserDialog request={choice({ allowText: true })} onResolve={onResolve} />)
    for (const text of ["1", " ", "\r"]) act(() => __firePaste(text))
    expect(onResolve).not.toHaveBeenCalled()
    __fireInput("", { tab: true })
    act(() => __firePaste("from the\nclipboard\n"))
    __fireInput("", { return: true })
    expect(onResolve).toHaveBeenCalledWith({
      selected: [],
      text: "from the clipboard",
      cancelled: false,
    })
  })

  it("does not submit an empty answer on Enter", () => {
    const onResolve = jest.fn()
    render(
      <AskUserDialog request={choice({ options: [], allowText: true })} onResolve={onResolve} />
    )
    __fireInput("", { return: true })
    expect(onResolve).not.toHaveBeenCalled()
  })

  it("Esc cancels with a dismissed answer", () => {
    const onResolve = jest.fn()
    render(<AskUserDialog request={choice()} onResolve={onResolve} />)
    __fireInput("", { escape: true })
    expect(onResolve).toHaveBeenCalledWith({ selected: [], text: "", cancelled: true })
  })

  it("ignores mouse sequences in the text field", () => {
    const onResolve = jest.fn()
    render(
      <AskUserDialog request={choice({ options: [], allowText: true })} onResolve={onResolve} />
    )
    __fireInput("\x1b[<0;1;1M") // SGR mouse report
    __fireInput("", { return: true })
    expect(onResolve).not.toHaveBeenCalled() // text stayed empty
  })

  it("keeps the focused choice visible in a bounded window", () => {
    const request = choice({
      options: Array.from({ length: 8 }, (_, index) => ({
        value: String(index),
        label: `Option ${index}`,
      })),
    })
    const { container } = render(
      <AskUserDialog request={request} maxRows={8} onResolve={() => {}} />
    )

    for (let index = 0; index < 6; index += 1) __fireInput("", { downArrow: true })

    expect(container.textContent).toContain("Option 6")
    expect(container.textContent).not.toContain("Option 0")
    expect(container.textContent).toContain("more")
  })

  it("renders header, step, context, visual, recommended, description, preview, and supports 1-9 quick pick (P46)", () => {
    const onResolve = jest.fn()
    const request = choice({
      header: "Database",
      step: { current: 2, total: 4 },
      context: "Choose the primary storage engine.",
      visual: {
        kind: "table",
        title: "Comparison",
        columns: [{ name: "engine", label: "Engine" }],
        rows: [{ engine: "SQLite" }],
      },
      options: [
        {
          value: "sqlite",
          label: "SQLite",
          description: "Zero-config embedded file",
          recommended: true,
          preview: "file: ./data.sqlite",
        },
        { value: "pg", label: "Postgres", description: "Client-server RDBMS" },
      ],
    })
    const { container } = render(
      <AskUserDialog request={request} maxRows={24} columns={100} onResolve={onResolve} />
    )
    expect(container.textContent).toContain("[Database]")
    expect(container.textContent).toContain("Step 2/4")
    expect(container.textContent).toContain("Choose the primary storage engine.")
    expect(container.textContent).toContain("Comparison:")
    expect(container.textContent).toContain("Recommended")
    expect(container.textContent).toContain("Zero-config embedded file")
    expect(container.textContent).toContain("file: ./data.sqlite")

    __fireInput("2")
    expect(onResolve).toHaveBeenCalledWith({ selected: ["pg"], text: "", cancelled: false })
  })

  it("windows multi-line described options by their wrapped row heights", () => {
    const request = choice({
      options: Array.from({ length: 5 }, (_, index) => ({
        value: `v${index}`,
        label: `Choice ${index}`,
        description: `Detailed explanation for option ${index}`,
      })),
    })
    const { container } = render(
      <AskUserDialog request={request} maxRows={9} columns={80} onResolve={() => {}} />
    )
    expect(container.textContent).toContain("Choice 0")
    expect(container.textContent).not.toContain("Choice 4")
    expect(container.textContent).toContain("more")

    for (let i = 0; i < 4; i += 1) __fireInput("", { downArrow: true })
    expect(container.textContent).toContain("Choice 4")
    expect(container.textContent).not.toContain("Choice 0")
  })

  it("sets flexShrink=0 on its root box so long transcripts above a docked prompt never compress it", () => {
    const { container } = render(
      <AskUserDialog request={choice()} maxRows={9} columns={80} onResolve={() => {}} />
    )
    expect(container.firstElementChild).toHaveAttribute("data-flex-shrink", "0")
  })
})
