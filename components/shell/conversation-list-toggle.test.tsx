/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import { ConversationListToggle } from "./conversation-list-toggle"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))
jest.mock("@/hooks/shortcuts/use-app-shortcut-label", () => ({
  useAppShortcutLabel: () => ({ label: "⌘B", aria: "Meta+B" }),
}))

it("says what it will do, with the chord that does the same", () => {
  const onToggle = jest.fn()
  render(<ConversationListToggle action="collapse" side="left" onToggle={onToggle} testId="x" />)
  const button = screen.getByRole("button", { name: "collapseSidebar" })
  expect(button).toHaveAttribute("aria-expanded", "true")
  expect(button).toHaveAttribute("aria-controls", "conversation-sidebar")
  expect(button).toHaveAttribute("aria-keyshortcuts", "Meta+B")
  expect(button).toHaveAttribute("title", "shortcutHint:collapseSidebar,⌘B")
  fireEvent.click(button)
  expect(onToggle).toHaveBeenCalledTimes(1)
})

it("draws the edge the list is on", () => {
  const { container, rerender } = render(
    <ConversationListToggle action="expand" side="left" onToggle={jest.fn()} testId="x" />
  )
  expect(screen.getByTestId("x")).toHaveAttribute("aria-expanded", "false")
  const left = container.querySelector("svg")?.getAttribute("class")
  rerender(<ConversationListToggle action="expand" side="right" onToggle={jest.fn()} testId="x" />)
  expect(container.querySelector("svg")?.getAttribute("class")).not.toBe(left)
})
