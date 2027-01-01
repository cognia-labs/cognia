/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { FilesBackendProvider } from "@/hooks/files-library/files-backend"
import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import {
  createLocalFilesOps,
  FilesBackendError,
  type FilesOps,
  type FilesTrashSummary,
} from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { useFilesLibraryStore } from "@/stores/files-library"
import { FilesFolderDeleteDialog, FilesTrashDialogs } from "./files-trash-dialogs"

function entry(overrides: Partial<FilesEntry> = {}): FilesEntry {
  return {
    key: "artifact:a",
    kind: "artifact",
    sourceId: "a",
    title: "Parser",
    sourceTitle: "Parser",
    subtype: "code",
    projectIds: [],
    sessionIds: ["s1"],
    originAlive: true,
    createdAt: 1,
    updatedAt: Date.UTC(2026, 8, 21),
    ownedByFiles: false,
    hidden: false,
    sharedWithMe: false,
    creator: "user",
    searchText: "",
    ...overrides,
  }
}

function actions(): jest.Mocked<FilesActions> {
  return {
    open: jest.fn(async () => {}),
    preview: jest.fn(),
    toggleFavorite: jest.fn(async () => {}),
    setFavorite: jest.fn(async () => {}),
    moveToFolder: jest.fn(async () => {}),
    trash: jest.fn(async () => {}),
    restore: jest.fn(async () => {}),
    deleteForever: jest.fn(async () => {}),
    rename: jest.fn(async () => true),
    duplicate: jest.fn(async () => {}),
    download: jest.fn(async () => {}),
    exportZip: jest.fn(async () => {}),
    useInChat: jest.fn(async () => {}),
    goToConversation: jest.fn(async () => {}),
    upload: jest.fn(async () => {}),
    newCanvasDocument: jest.fn(),
    moveFolder: jest.fn(async () => {}),
    setFolderStyle: jest.fn(async () => {}),
  } as unknown as jest.Mocked<FilesActions>
}

const trashed = [
  entry({ trashedAt: 1 }),
  entry({ key: "artifact:b", sourceId: "b", title: "Lexer", trashedAt: 2 }),
  entry({ key: "artifact:live", sourceId: "live", title: "Live" }),
]

beforeEach(() =>
  useFilesLibraryStore.setState({ deleteForeverTarget: null, emptyTrashOpen: false })
)

it("confirms deleting one item forever and explains what that means", async () => {
  const a = actions()
  const onDeleted = jest.fn()
  useFilesLibraryStore.setState({ deleteForeverTarget: ["artifact:a"] })
  render(<FilesTrashDialogs entries={trashed} actions={a} onDeleted={onDeleted} />)
  const dialog = screen.getByRole("alertdialog")
  expect(dialog).toHaveTextContent("Delete “Parser” forever?")
  expect(dialog).toHaveTextContent("only leaves Files")
  await userEvent.setup().click(screen.getByRole("button", { name: "Delete forever" }))
  expect(a.deleteForever).toHaveBeenCalledWith([trashed[0]])
  expect(onDeleted).toHaveBeenCalled()
  expect(useFilesLibraryStore.getState().deleteForeverTarget).toBeNull()
})

it("counts several items and never deletes one that left the Trash", async () => {
  const a = actions()
  useFilesLibraryStore.setState({
    deleteForeverTarget: ["artifact:a", "artifact:b", "artifact:live"],
  })
  render(<FilesTrashDialogs entries={trashed} actions={a} />)
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Delete 2 items forever?")
  await userEvent.setup().click(screen.getByRole("button", { name: "Delete forever" }))
  expect(a.deleteForever).toHaveBeenCalledWith([trashed[0], trashed[1]])
})

it("empties the whole Trash", async () => {
  const a = actions()
  useFilesLibraryStore.setState({ emptyTrashOpen: true })
  render(<FilesTrashDialogs entries={trashed} actions={a} />)
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Delete 2 items in the Trash forever?")
  await userEvent.setup().click(screen.getByRole("button", { name: "Empty Trash" }))
  expect(a.deleteForever).toHaveBeenCalledWith([trashed[0], trashed[1]])
  expect(useFilesLibraryStore.getState().emptyTrashOpen).toBe(false)
})

it("cancels without deleting", async () => {
  const a = actions()
  useFilesLibraryStore.setState({ deleteForeverTarget: ["artifact:a"] })
  render(<FilesTrashDialogs entries={trashed} actions={a} />)
  await userEvent.setup().click(screen.getByRole("button", { name: "Cancel" }))
  expect(a.deleteForever).not.toHaveBeenCalled()
  expect(useFilesLibraryStore.getState().deleteForeverTarget).toBeNull()
})

it("deletes the item it asked about, as it was then", async () => {
  const a = actions()
  useFilesLibraryStore.setState({ deleteForeverTarget: ["artifact:a"] })
  const { rerender } = render(<FilesTrashDialogs entries={trashed} actions={a} />)
  // Restored and deleted again under the open question: that is another deletion.
  rerender(<FilesTrashDialogs entries={[entry({ trashedAt: 9 })]} actions={a} />)
  await userEvent.setup().click(screen.getByRole("button", { name: "Delete forever" }))
  expect(a.deleteForever).toHaveBeenCalledWith([trashed[0]])
})

it("says where a team file was and whom its deletion is for", () => {
  const team = (key: string, path: string) =>
    entry({
      key,
      title: path,
      trashedAt: 1,
      team: { workspaceId: "ws_a", entryId: key, path, revision: 2 } as FilesEntry["team"],
    })
  const files = [team("team:ws_a:1", "Docs/a.md"), team("team:ws_a:2", "b.md")]
  useFilesLibraryStore.setState({ deleteForeverTarget: ["team:ws_a:1"] })
  render(<FilesTrashDialogs entries={files} actions={actions()} />)
  expect(screen.getByRole("alertdialog")).toHaveTextContent(
    "“Docs/a.md” is deleted for everyone in the workspace, with every version of it."
  )
  act(() => useFilesLibraryStore.setState({ deleteForeverTarget: files.map((file) => file.key) }))
  expect(screen.getByRole("alertdialog")).toHaveTextContent(
    "These files are deleted for everyone in the workspace, with every version of them."
  )
})

describe("emptying a Trash the library counts (F03)", () => {
  type Count = NonNullable<FilesOps["trashSummary"]>
  function setup(trashSummary: jest.MockedFunction<Count>, loaded: FilesEntry[] = []) {
    const a = { ...actions(), emptyTrash: jest.fn(async () => {}) }
    const backend = {
      source: { entries: loaded, imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
      ops: { ...createLocalFilesOps(), trashSummary },
    }
    render(
      <FilesBackendProvider backend={backend}>
        <FilesTrashDialogs entries={loaded} actions={a} />
      </FilesBackendProvider>
    )
    expect(trashSummary).not.toHaveBeenCalled()
    act(() => useFilesLibraryStore.setState({ emptyTrashOpen: true }))
    return a
  }
  const confirm = () => screen.getByTestId("files-empty-trash-confirm")

  it("counts when it opens and deletes what it counted, not what is loaded", async () => {
    let answer!: (summary: FilesTrashSummary) => void
    const count: jest.MockedFunction<Count> = jest.fn(
      () => new Promise((resolve) => (answer = resolve))
    )
    const a = setup(count, trashed)
    expect(screen.getByTestId("files-empty-trash-counting")).toBeInTheDocument()
    expect(confirm()).toBeDisabled()
    const summary = { files: 250, folders: 3, pinned: 2, asOf: 99 }
    await act(async () => answer(summary))
    expect(screen.getByTestId("files-empty-trash-summary")).toHaveTextContent(
      "248 files and 3 folders in the Trash are deleted for everyone in the workspace"
    )
    expect(screen.getByTestId("files-empty-trash-pinned")).toHaveTextContent("2 files stay")
    await userEvent.setup().click(confirm())
    expect(a.emptyTrash).toHaveBeenCalledWith(summary)
    expect(a.deleteForever).not.toHaveBeenCalled()
    expect(useFilesLibraryStore.getState().emptyTrashOpen).toBe(false)
  })

  it("empties a Trash that holds folders alone, and not one where everything stays", async () => {
    const count: jest.MockedFunction<Count> = jest.fn()
    count.mockResolvedValueOnce({ files: 0, folders: 2, pinned: 0, asOf: 1 })
    setup(count)
    await waitFor(() => expect(confirm()).toBeEnabled())

    count.mockResolvedValueOnce({ files: 1, folders: 0, pinned: 1, asOf: 2 })
    act(() => useFilesLibraryStore.setState({ emptyTrashOpen: false }))
    act(() => useFilesLibraryStore.setState({ emptyTrashOpen: true }))
    // Another opening counts again and never shows the last count.
    expect(screen.getByTestId("files-empty-trash-counting")).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByTestId("files-empty-trash-summary")).toHaveTextContent(
        "There is nothing in the Trash that can be deleted now."
      )
    )
    expect(confirm()).toBeDisabled()
  })

  it("says why it could not count, deletes nothing, and tries again", async () => {
    const count: jest.MockedFunction<Count> = jest.fn()
    count
      .mockRejectedValueOnce(new FilesBackendError("team_files_unavailable"))
      .mockResolvedValueOnce({ files: 3, folders: 0, pinned: 0, asOf: 1 })
    setup(count, trashed)
    expect(await screen.findByTestId("files-empty-trash-failed")).toHaveTextContent(
      "Could not count what is in the Trash: The collaboration server is unavailable."
    )
    expect(screen.queryByTestId("files-empty-trash-confirm")).toBeNull()
    await userEvent.setup().click(screen.getByTestId("files-empty-trash-retry"))
    await waitFor(() => expect(confirm()).toBeEnabled())
  })
})

describe("deleting a trashed folder forever", () => {
  const folder = { id: "f_old", name: "Old plans", path: "Old plans", trashedAt: 1, revision: 3 }

  it("asks by name and says the contents go for everyone", async () => {
    const purgeFolder = jest.fn(async () => {})
    const onClose = jest.fn()
    render(
      <FilesFolderDeleteDialog
        folder={folder}
        facts={{ deleted: "Deleted yesterday", contents: "Holds 3 files" }}
        actions={{ purgeFolder }}
        onClose={onClose}
      />
    )
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveTextContent("Delete folder “Old plans” forever?")
    expect(dialog).toHaveTextContent("Deleted yesterdayHolds 3 files")
    expect(dialog).toHaveTextContent("deleted for everyone in the workspace")
    expect(purgeFolder).not.toHaveBeenCalled()
    await userEvent.setup().click(screen.getByRole("button", { name: "Delete forever" }))
    expect(purgeFolder).toHaveBeenCalledTimes(1)
    expect(purgeFolder).toHaveBeenCalledWith(folder)
    expect(onClose).toHaveBeenCalled()
  })

  it("cancels without deleting, and is closed while nothing is asked", async () => {
    const purgeFolder = jest.fn(async () => {})
    const onClose = jest.fn()
    const { rerender } = render(
      <FilesFolderDeleteDialog folder={folder} actions={{ purgeFolder }} onClose={onClose} />
    )
    await userEvent.setup().click(screen.getByRole("button", { name: "Cancel" }))
    expect(onClose).toHaveBeenCalled()
    expect(purgeFolder).not.toHaveBeenCalled()
    rerender(<FilesFolderDeleteDialog folder={null} actions={{ purgeFolder }} onClose={onClose} />)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })
})
