/** @jest-environment jsdom */
import { render, screen, waitFor, fireEvent } from "@testing-library/react"
import mermaid from "mermaid"
import { Mermaid } from "./mermaid"

jest.mock("mermaid", () => ({
  __esModule: true,
  default: { initialize: jest.fn(), render: jest.fn() },
}))
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) =>
    jest.requireActual("../../i18n/messages/en/docsSite.json").diagram?.[key] ?? key,
}))
jest.mock("fumadocs-ui/components/dynamic-codeblock", () => ({ DynamicCodeBlock: () => null }))

it("sanitizes both diagrams and displays errors as text", async () => {
  const mock = mermaid.render as jest.Mock
  mock.mockResolvedValue({ svg: '<svg id="safe"><animate/><text>Hello</text></svg>' })
  const { container, rerender } = render(<Mermaid chart="a" />)
  await screen.findByText("Hello")
  expect(container.querySelector("animate")).toBeNull()
  mock.mockRejectedValueOnce(new Error("<b>bad</b>"))
  rerender(<Mermaid chart="b" />)
  await screen.findByText(/<b>bad<\/b>/)
  expect(container.querySelector("b")).toBeNull()
})

it("uses a modal, owns wheel zoom, preserves browser shortcuts and restores focus", async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
    this.querySelector("button")?.focus()
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
  ;(mermaid.render as jest.Mock).mockResolvedValue({
    svg: '<svg id="chart"><animate/><text>Hello</text></svg>',
  })
  render(<Mermaid chart="a" />)
  const trigger = screen.getByRole("button", { name: "Expand diagram" })
  trigger.focus()
  fireEvent.click(trigger)
  const dialog = await screen.findByRole("dialog")
  await waitFor(() => expect(dialog.querySelector("text")).toBeTruthy())
  expect(dialog.querySelector("animate")).toBeNull()
  expect(dialog.contains(document.activeElement)).toBe(true)
  const zoom = screen.getByRole("button", { name: "Reset zoom to fit" })
  const before = zoom.textContent
  fireEvent.keyDown(zoom, { key: "+", ctrlKey: true })
  expect(zoom.textContent).toBe(before)
  const canvas = dialog.querySelector("text")!.closest("div")!.parentElement!
  expect(fireEvent.wheel(canvas, { deltaY: -1, cancelable: true })).toBe(false)
  expect(zoom.textContent).not.toBe(before)
  fireEvent.click(canvas)
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(trigger).toHaveFocus()
})
