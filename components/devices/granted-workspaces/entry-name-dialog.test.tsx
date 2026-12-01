import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { EntryNameDialog, isValidEntryName } from "./entry-name-dialog"

describe("isValidEntryName", () => {
  it("takes one path segment and nothing that climbs or nests", () => {
    expect(isValidEntryName("notes.md")).toBe(true)
    expect(isValidEntryName("  spaced name  ")).toBe(true)
    for (const name of ["", "  ", ".", "..", "a/b", "a\\b"]) {
      expect(isValidEntryName(name)).toBe(false)
    }
  })
})

describe("EntryNameDialog", () => {
  it("submits the trimmed name and closes", async () => {
    const onSubmit = jest.fn(async () => {})
    const onOpenChange = jest.fn()
    render(
      <EntryNameDialog
        open
        title="New file"
        submitLabel="Create"
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />
    )
    await userEvent.type(screen.getByTestId("granted-entry-name-input"), "  draft.md ")
    await userEvent.click(screen.getByTestId("granted-entry-name-submit"))
    expect(onSubmit).toHaveBeenCalledWith("draft.md")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("refuses a name with a slash and says why", async () => {
    const onSubmit = jest.fn(async () => {})
    render(
      <EntryNameDialog
        open
        title="New file"
        submitLabel="Create"
        onOpenChange={jest.fn()}
        onSubmit={onSubmit}
      />
    )
    await userEvent.type(screen.getByTestId("granted-entry-name-input"), "a/b")
    await userEvent.tab()
    expect(screen.getByTestId("granted-entry-name-invalid")).toBeInTheDocument()
    expect(screen.getByTestId("granted-entry-name-submit")).toBeDisabled()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("stays open when the Host refuses, so the name can be changed", async () => {
    const onOpenChange = jest.fn()
    render(
      <EntryNameDialog
        open
        title="Rename a.ts"
        submitLabel="Rename"
        initialName="a.ts"
        onOpenChange={onOpenChange}
        onSubmit={jest.fn(async () => {
          throw new Error("exists")
        })}
      />
    )
    expect(screen.getByTestId("granted-entry-name-input")).toHaveValue("a.ts")
    await userEvent.click(screen.getByTestId("granted-entry-name-submit"))
    await waitFor(() => expect(screen.getByTestId("granted-entry-name-submit")).toBeEnabled())
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })
})
