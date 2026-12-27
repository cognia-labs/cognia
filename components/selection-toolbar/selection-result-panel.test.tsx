/**
 * @jest-environment jsdom
 */
import { createRef } from "react"
import { fireEvent, render, screen } from "@testing-library/react"

import { SelectionResultPanel, type SelectionResultPanelProps } from "./selection-result-panel"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
}))

function panel(overrides: Partial<SelectionResultPanelProps> = {}) {
  const props: SelectionResultPanelProps = {
    geometry: {
      shellRef: createRef<HTMLDivElement>(),
      capsuleRef: createRef<HTMLDivElement>(),
      panelRef: createRef<HTMLElement>(),
      ghostRef: createRef<HTMLDivElement>(),
      placement: "above",
      shown: true,
      remeasure: jest.fn(),
    },
    candidate: {
      text: "Original text",
      sourceApp: "TextEdit",
      origin: "accessibility",
      truncated: false,
    },
    variants: ["Better text"],
    variantIndex: 0,
    onVariantChange: jest.fn(),
    attribution: "Cognia",
    canReplace: false,
    onCopy: jest.fn(),
    onOpen: jest.fn(),
    onReplace: jest.fn(),
    onCancel: jest.fn(),
    onUndo: jest.fn(),
    ...overrides,
  }
  render(<SelectionResultPanel {...props} />)
  return props
}
const button = (name: string) => screen.getByRole("button", { name })

it("shows both texts, whose they are, and what can be done, Copy first", () => {
  const props = panel()
  expect(screen.getByRole("region", { name: "original" })).toHaveTextContent("Original text")
  expect(screen.getByRole("region", { name: "result" })).toHaveTextContent("Better text")
  expect(screen.getByText("attribution:Cognia")).toBeInTheDocument()
  expect(screen.getByText("source:TextEdit")).toBeInTheDocument()
  expect(button("copyResult")).toHaveFocus()
  expect(screen.queryByRole("button", { name: "replace" })).not.toBeInTheDocument()

  fireEvent.click(button("copyResult"))
  fireEvent.click(button("openInCognia"))
  fireEvent.click(button("close"))
  for (const handler of [props.onCopy, props.onOpen, props.onCancel]) {
    expect(handler).toHaveBeenCalledTimes(1)
  }
})

it("keeps the texts scrollable by keyboard and the buttons out of the scrolling part (ST35)", () => {
  panel({ variants: ["word ".repeat(4_000)] })
  for (const name of ["original", "result"]) {
    expect(screen.getByRole("region", { name })).toHaveAttribute("tabindex", "0")
    expect(screen.getByRole("region", { name })).toHaveClass("overflow-auto", "min-h-0")
  }
  expect(button("copyResult").closest("footer")).toHaveClass("shrink-0")
})

it("switches variants by position", () => {
  const props = panel({ variants: ["First", "Second"], variantIndex: 1 })
  expect(screen.getByRole("region", { name: "result" })).toHaveTextContent("Second")
  expect(button("variant:2")).toHaveAttribute("aria-pressed", "true")
  fireEvent.click(button("variant:1"))
  expect(props.onVariantChange).toHaveBeenCalledWith(0)
})

it("says what is uncertain about the text it started from", () => {
  panel({
    candidate: { text: "l0rem", sourceApp: "Preview", origin: "ocr", truncated: true },
    replaceUnavailable: "ocr",
  })
  expect(screen.getByText("sourceWarning.ocr")).toBeInTheDocument()
  expect(screen.getByText("truncated")).toBeInTheDocument()
  expect(screen.getByText("replaceUnavailable.ocr")).toBeInTheDocument()
})

it("offers replacing and undoing only when a build can", () => {
  const props = panel({ canReplace: true, undoAvailable: true })
  fireEvent.click(button("replace"))
  fireEvent.click(button("undo"))
  expect(props.onReplace).toHaveBeenCalledTimes(1)
  expect(props.onUndo).toHaveBeenCalledTimes(1)
})

it("reports what happened to the result without letting go of it", () => {
  panel({ notice: { tone: "error", message: "No window" }, copied: true })
  expect(screen.getByRole("alert")).toHaveTextContent("No window")
  expect(button("copied")).toBeInTheDocument()
  expect(screen.getByRole("region", { name: "result" })).toHaveTextContent("Better text")
})

it("can only be cancelled while it is opening", () => {
  const props = panel({ opening: true, canReplace: true })
  for (const name of ["copyResult", "openInCognia", "replace"]) expect(button(name)).toBeDisabled()
  fireEvent.click(button("cancel"))
  expect(props.onCancel).toHaveBeenCalledTimes(1)
})
