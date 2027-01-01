import { act, fireEvent, render, screen } from "@testing-library/react"
import type { UseChangeListsResult } from "@/hooks/git/use-change-lists"
import { CHANGE_LIST_BOUNDS } from "@/lib/git/change-lists"
import { ChangeListDialog, type ChangeListDialogTarget } from "./change-list-dialog"

function open(target: ChangeListDialogTarget, names = ["Login", "Docs"]) {
  const lists = {
    lists: names.map((name, index) => ({ id: String(index), name, paths: [] })),
    create: jest.fn(),
    rename: jest.fn(),
  } as unknown as jest.Mocked<UseChangeListsResult>
  const onClose = jest.fn()
  render(<ChangeListDialog target={target} lists={lists} onClose={onClose} />)
  return { lists, onClose }
}

const type = (value: string) =>
  fireEvent.change(screen.getByTestId("change-list-name"), { target: { value } })

describe("ChangeListDialog", () => {
  it("creates a list with the files it was opened for", () => {
    const { lists, onClose } = open({ kind: "create", paths: ["a.ts"] })
    expect(screen.getByTestId("change-list-confirm")).toBeDisabled()
    type("  Payments ")
    fireEvent.click(screen.getByTestId("change-list-confirm"))
    expect(lists.create).toHaveBeenCalledWith("Payments", ["a.ts"])
    expect(onClose).toHaveBeenCalled()
  })

  it("refuses the name of another list and accepts its own", async () => {
    const { lists } = open({ kind: "rename", listId: "0" })
    expect(screen.getByTestId("change-list-name")).toHaveValue("Login")
    expect(screen.queryByTestId("change-list-problem")).not.toBeInTheDocument()
    type("Docs")
    expect(screen.getByTestId("change-list-problem")).toBeInTheDocument()
    await act(async () => void fireEvent.submit(screen.getByTestId("change-list-name")))
    expect(lists.rename).not.toHaveBeenCalled()
    type("Sign-in")
    fireEvent.click(screen.getByTestId("change-list-confirm"))
    expect(lists.rename).toHaveBeenCalledWith("0", "Sign-in")
  })

  it("says so when a repository has as many lists as it can", () => {
    open(
      { kind: "create", paths: [] },
      Array.from({ length: CHANGE_LIST_BOUNDS.listMax }, (_, index) => `List ${index}`)
    )
    type("One more")
    expect(screen.getByTestId("change-list-problem")).toHaveTextContent("20")
    expect(screen.getByTestId("change-list-confirm")).toBeDisabled()
  })
})
