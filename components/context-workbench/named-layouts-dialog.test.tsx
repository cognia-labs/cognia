import { fireEvent, render, screen } from "@testing-library/react"

import type { NamedWorkbenchLayout } from "@/stores/context-workbench/context-workbench-store"
import { NamedLayoutsDialog } from "./named-layouts-dialog"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}${JSON.stringify(values)}` : key,
}))

const review: NamedWorkbenchLayout = {
  id: "l-1",
  name: "Review",
  resourceKind: "session",
  mode: "wide",
  activePanelId: "workspace",
  splitPanelId: "sidechat",
  splitRatio: 50,
  savedAt: 1,
}

function renderDialog(overrides: Partial<Parameters<typeof NamedLayoutsDialog>[0]> = {}) {
  const props = {
    open: true,
    onOpenChange: jest.fn(),
    layouts: [review],
    onSave: jest.fn(() => true),
    onDelete: jest.fn(),
    describe: (layout: NamedWorkbenchLayout) => `${layout.activePanelId} summary`,
    ...overrides,
  }
  render(<NamedLayoutsDialog {...props} />)
  return props
}

describe("NamedLayoutsDialog", () => {
  it("saves the trimmed name and clears the field", () => {
    const props = renderDialog()
    const input = screen.getByLabelText("nameLabel")
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled()

    fireEvent.change(input, { target: { value: "  Debug  " } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))

    expect(props.onSave).toHaveBeenCalledWith("Debug")
    expect(input).toHaveValue("")
  })

  it("keeps the name when saving fails", () => {
    renderDialog({ onSave: jest.fn(() => false) })
    const input = screen.getByLabelText("nameLabel")
    fireEvent.change(input, { target: { value: "Debug" } })
    fireEvent.submit(input.closest("form")!)
    expect(input).toHaveValue("Debug")
  })

  it("says a save will replace a layout of the same name", () => {
    renderDialog()
    fireEvent.change(screen.getByLabelText("nameLabel"), { target: { value: "review" } })
    expect(screen.getByRole("button", { name: "replace" })).toBeEnabled()
    expect(screen.getByRole("status")).toHaveTextContent('replaceHint{"name":"review"}')
  })

  it("lists saved layouts with what they arrange, and deletes one", () => {
    const props = renderDialog()
    const list = screen.getByRole("list", { name: "savedList" })
    expect(list).toHaveTextContent("Review")
    expect(list).toHaveTextContent("workspace summary")

    fireEvent.click(screen.getByRole("button", { name: 'delete{"name":"Review"}' }))
    expect(props.onDelete).toHaveBeenCalledWith(review)
  })

  it("says when nothing is saved yet", () => {
    renderDialog({ layouts: [] })
    expect(screen.getByText("empty")).toBeInTheDocument()
  })
})
