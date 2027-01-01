import { fireEvent, render, screen } from "@testing-library/react"
import type { GitDiscardTarget } from "@cognia/plugin-contract/types/git/index"
import { DISCARD_LIST_LIMIT, DiscardConfirmDialog } from "./discard-confirm-dialog"

const tracked = (path: string): GitDiscardTarget => ({ path, tracked: true, stamp: "s" })
const props = { open: true, onOpenChange: () => {}, onConfirm: () => {} }

describe("DiscardConfirmDialog", () => {
  it("renders nothing while closed", () => {
    render(<DiscardConfirmDialog {...props} open={false} targets={null} />)
    expect(screen.queryByTestId("discard-confirm")).not.toBeInTheDocument()
  })

  it("names the file when discarding a single file, without a list of one", () => {
    render(
      <DiscardConfirmDialog {...props} fileName="src/app.ts" targets={[tracked("src/app.ts")]} />
    )
    expect(screen.getByText(/src\/app\.ts goes back/)).toBeInTheDocument()
    expect(screen.queryByTestId("discard-confirm-files")).not.toBeInTheDocument()
  })

  it("says an untracked file leaves the disk", () => {
    render(
      <DiscardConfirmDialog
        {...props}
        fileName="notes.md"
        targets={[{ path: "notes.md", tracked: false, stamp: "s" }]}
      />
    )
    expect(screen.getByText(/notes\.md is not tracked by Git and is removed/)).toBeInTheDocument()
  })

  it("lists both sides of a rename", () => {
    render(
      <DiscardConfirmDialog
        {...props}
        fileName="new.ts"
        targets={[tracked("old.ts"), { path: "new.ts", tracked: false, stamp: "s" }]}
      />
    )
    expect(screen.getByTestId("discard-confirm-files")).toHaveTextContent("old.ts")
  })

  it("counts what a very long list leaves out", () => {
    render(
      <DiscardConfirmDialog
        {...props}
        targets={Array.from({ length: DISCARD_LIST_LIMIT + 3 }, (_, i) => tracked(`f${i}.ts`))}
      />
    )
    expect(screen.getByText("and 3 more")).toBeInTheDocument()
  })

  it("stays open on confirm, for the answer to come in", () => {
    const onConfirm = jest.fn()
    const onOpenChange = jest.fn()
    render(
      <DiscardConfirmDialog
        {...props}
        targets={[tracked("a.ts")]}
        onConfirm={onConfirm}
        onOpenChange={onOpenChange}
      />
    )
    fireEvent.click(screen.getByTestId("discard-confirm-action"))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it("cannot be confirmed before the list is there, and can always be cancelled", () => {
    const onOpenChange = jest.fn()
    render(<DiscardConfirmDialog {...props} targets={null} onOpenChange={onOpenChange} />)
    expect(screen.getByTestId("discard-confirm-action")).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: /cancel/i }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
