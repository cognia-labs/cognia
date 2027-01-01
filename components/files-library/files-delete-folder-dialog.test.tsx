/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { LibraryFolder } from "@/lib/db/files-library-types"
import type { FilesFolderRef } from "@/lib/files-library/ops"
import { useFilesLibraryStore } from "@/stores/files-library"
import type { FilesSection } from "@/types/files-library/places"
import { FilesDeleteFolderDialog } from "./files-delete-folder-dialog"

const deleteFolder = jest.fn(async () => true)
const actions = { deleteFolder }
const folders: LibraryFolder[] = [
  { id: "lbf_a", name: "Specs", parentFolderId: "lbf_p", createdAt: 1, updatedAt: 1 },
  { id: "lbf_c", name: "Drafts", parentFolderId: "lbf_a", createdAt: 1, updatedAt: 1 },
]
const specs: FilesFolderRef = { id: "lbf_a", name: "Specs" }
const inFolder = (folderId: string): FilesSection => ({ kind: "folder", folderId })
const place = () => useFilesLibraryStore.getState().section
const confirm = () => userEvent.setup().click(screen.getByRole("button", { name: "Delete folder" }))

beforeEach(() => deleteFolder.mockClear())

it("moves contents up by default and returns to the parent", async () => {
  useFilesLibraryStore.setState({ deleteFolderTarget: specs, section: inFolder("lbf_a") })
  render(<FilesDeleteFolderDialog folders={folders} actions={actions} />)
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Delete “Specs”?")
  await confirm()
  expect(deleteFolder).toHaveBeenCalledWith(specs, "reparent")
  await waitFor(() => expect(place()).toEqual(inFolder("lbf_p")))
  expect(useFilesLibraryStore.getState().deleteFolderTarget).toBeNull()
})

it("cascades when asked, leaving a deleted subfolder in view", async () => {
  useFilesLibraryStore.setState({ deleteFolderTarget: specs, section: inFolder("lbf_c") })
  render(<FilesDeleteFolderDialog folders={folders} actions={actions} />)
  await userEvent.setup().click(screen.getByRole("checkbox"))
  await confirm()
  expect(deleteFolder).toHaveBeenCalledWith(specs, "cascade")
  await waitFor(() => expect(place()).toEqual(inFolder("lbf_p")))
})

it("keeps a surviving subfolder in view when contents move up", async () => {
  useFilesLibraryStore.setState({ deleteFolderTarget: specs, section: inFolder("lbf_c") })
  render(<FilesDeleteFolderDialog folders={folders} actions={actions} />)
  await confirm()
  await act(async () => undefined)
  expect(deleteFolder).toHaveBeenCalledWith(specs, "reparent")
  expect(place()).toEqual(inFolder("lbf_c"))
})

it("stays in the folder when it was not deleted", async () => {
  deleteFolder.mockResolvedValueOnce(false)
  useFilesLibraryStore.setState({ deleteFolderTarget: specs, section: inFolder("lbf_a") })
  render(<FilesDeleteFolderDialog folders={folders} actions={actions} />)
  await confirm()
  await act(async () => undefined)
  expect(place()).toEqual(inFolder("lbf_a"))
})

it("wraps long folder names inside a viewport-bounded confirmation", () => {
  useFilesLibraryStore.setState({
    deleteFolderTarget: { ...specs, name: "folder".repeat(20) },
  })
  render(<FilesDeleteFolderDialog folders={folders} actions={actions} />)
  expect(screen.getByRole("alertdialog")).toHaveClass("max-h-[85vh]", "overflow-y-auto")
  expect(screen.getByRole("heading")).toHaveClass("[overflow-wrap:anywhere]")
})

describe("a team folder (ADR-0262 S5)", () => {
  const row: LibraryFolder = {
    id: "team-folder:ws_a:Docs",
    name: "Docs",
    parentFolderId: "team-folder:ws_a:",
    createdAt: 1,
    updatedAt: 1,
  }
  const docs: FilesFolderRef = {
    id: row.id,
    name: "Docs",
    seen: {
      serverId: "tff_1",
      path: "Docs",
      revision: 4,
      listedSeq: 9,
      restricted: false,
      canAccess: true,
    },
  }

  it("sends the folder and its files to the workspace's Trash and shows its parent", async () => {
    useFilesLibraryStore.setState({
      deleteFolderTarget: docs,
      section: { kind: "team", workspaceId: "ws_a", path: "Docs/Old" },
    })
    render(<FilesDeleteFolderDialog folders={[row]} actions={actions} />)
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "The folder and every file in it go to the workspace’s Trash"
    )
    // No "move contents up": a team folder is a path, its files go with it.
    expect(screen.queryByRole("checkbox")).toBeNull()
    await confirm()
    await waitFor(() => expect(place()).toEqual({ kind: "team", workspaceId: "ws_a", path: "" }))
  })

  it("deletes the folder it was opened on though another has its path by now (F02)", async () => {
    useFilesLibraryStore.setState({
      deleteFolderTarget: docs,
      section: { kind: "team", workspaceId: "ws_a", path: "" },
    })
    const { rerender } = render(<FilesDeleteFolderDialog folders={[row]} actions={actions} />)
    // The list is read again under the open question: Docs is another folder, then gone.
    rerender(<FilesDeleteFolderDialog folders={[{ ...row, updatedAt: 2 }]} actions={actions} />)
    rerender(<FilesDeleteFolderDialog folders={[]} actions={actions} />)
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Delete “Docs”?")
    await confirm()
    expect(deleteFolder).toHaveBeenCalledWith(docs, "reparent")
  })
})
