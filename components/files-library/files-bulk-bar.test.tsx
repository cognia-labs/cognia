/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import type { FilesEntry } from "@/lib/files-library/types"
import { useFilesLibraryStore } from "@/stores/files-library"
import { FilesBackendProvider } from "@/hooks/files-library/files-backend"
import { createLocalFilesOps } from "@/lib/files-library/ops"
import { createRemoteFilesOps } from "@/lib/files-library/remote/remote-ops"
import { FilesBulkBar } from "./files-bulk-bar"

function pairedWrapper() {
  const backend = {
    source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
    ops: createRemoteFilesOps({ client: {} as never, imageLimit: () => 60, onChanged: () => {} }),
  }
  return function Paired({ children }: { children: React.ReactNode }) {
    return <FilesBackendProvider backend={backend}>{children}</FilesBackendProvider>
  }
}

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

const confirmPartialExport = jest.fn(async () => true)

beforeEach(() => useFilesLibraryStore.setState({ moveTarget: null, deleteForeverTarget: null }))

const two = () => [entry(), entry({ key: "artifact:b", sourceId: "b", favoritedAt: 1 })]

it("renders nothing without a selection", () => {
  render(
    <FilesBulkBar
      selected={[]}
      folders={[]}
      trash={false}
      actions={actions()}
      confirmPartialExport={confirmPartialExport}
      onClear={jest.fn()}
    />
  )
  expect(screen.queryByRole("toolbar")).toBeNull()
})

it("favorites, moves, exports, shares and trashes the whole selection", async () => {
  const a = actions()
  const onClear = jest.fn()
  const selected = two()
  render(
    <FilesBulkBar
      selected={selected}
      folders={[]}
      trash={false}
      actions={a}
      confirmPartialExport={confirmPartialExport}
      onClear={onClear}
    />
  )
  expect(screen.getByRole("toolbar", { name: "Selected items" })).toHaveTextContent("2 selected")
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "Add to favorites" }))
  expect(a.setFavorite).toHaveBeenCalledWith(selected, true)
  await user.click(screen.getByRole("button", { name: "Move to folder…" }))
  expect(useFilesLibraryStore.getState().moveTarget).toEqual(["artifact:a", "artifact:b"])
  await user.click(screen.getByRole("button", { name: "Download as zip" }))
  expect(a.exportZip).toHaveBeenCalledWith(selected, [], confirmPartialExport)
  await user.click(screen.getByRole("button", { name: "Share…" }))
  expect(useFilesLibraryStore.getState().shareTarget).toEqual(["artifact:a", "artifact:b"])
  await user.click(screen.getByRole("button", { name: "Move to Trash" }))
  expect(a.trash).toHaveBeenCalledWith(selected)
  expect(onClear).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole("button", { name: "Clear selection" }))
  expect(onClear).toHaveBeenCalledTimes(2)
})

it("unfavorites when every selected item is a favorite", async () => {
  const a = actions()
  const selected = [entry({ favoritedAt: 1 })]
  render(
    <FilesBulkBar
      selected={selected}
      folders={[]}
      trash={false}
      actions={a}
      confirmPartialExport={confirmPartialExport}
      onClear={jest.fn()}
    />
  )
  await userEvent.setup().click(screen.getByRole("button", { name: "Remove from favorites" }))
  expect(a.setFavorite).toHaveBeenCalledWith(selected, false)
})

it("restores or deletes forever in the Trash", async () => {
  const a = actions()
  const onClear = jest.fn()
  const selected = two()
  render(
    <FilesBulkBar
      selected={selected}
      folders={[]}
      trash
      actions={a}
      confirmPartialExport={confirmPartialExport}
      onClear={onClear}
    />
  )
  expect(screen.queryByRole("button", { name: "Move to Trash" })).toBeNull()
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "Delete forever" }))
  expect(useFilesLibraryStore.getState().deleteForeverTarget).toEqual(["artifact:a", "artifact:b"])
  await user.click(screen.getByRole("button", { name: "Restore" }))
  expect(a.restore).toHaveBeenCalledWith(selected)
  expect(onClear).toHaveBeenCalled()
})

it("keeps Share on the bar, disabled, on a paired device", () => {
  render(
    <FilesBulkBar
      selected={two()}
      folders={[]}
      trash={false}
      actions={actions()}
      confirmPartialExport={confirmPartialExport}
      onClear={jest.fn()}
    />,
    { wrapper: pairedWrapper() }
  )
  const share = screen.getByRole("button", { name: "Share…" })
  expect(share).toBeDisabled()
  expect(share).toHaveAttribute("title", "Share links are made on the desktop app.")
  expect(screen.getByRole("button", { name: "Move to Trash" })).not.toBeDisabled()
})

describe("in a team files place (ADR-0262 S5)", () => {
  type Held = { reason: string; remedy: "none" | "desktop" }
  function teamWrapper(over: { write?: true | Held; deleteForever?: true | Held } = {}) {
    const backend = {
      source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
      ops: {
        ...createRemoteFilesOps({ client: {} as never, imageLimit: () => 60, onChanged: () => {} }),
        mode: "team" as const,
        capabilities: {
          createDocuments: { reason: "team-files-documents", remedy: "none" as const },
          share: { reason: "team-files-share", remedy: "none" as const },
          open: "preview" as const,
          workspaceFiles: true as const,
          organize: { reason: "team-files-organize", remedy: "none" as const },
          write: over.write ?? true,
          deleteForever: over.deleteForever ?? true,
        },
      },
    }
    return function Team({ children }: { children: React.ReactNode }) {
      return <FilesBackendProvider backend={backend}>{children}</FilesBackendProvider>
    }
  }
  const bar = (trash = false) => (
    <FilesBulkBar
      selected={two()}
      folders={[]}
      trash={trash}
      actions={actions()}
      confirmPartialExport={confirmPartialExport}
      onClear={jest.fn()}
    />
  )

  it("holds favorites and share back with their reasons, and moves and trashes", () => {
    render(bar(), { wrapper: teamWrapper() })
    const favorite = screen.getByRole("button", { name: "Add to favorites" })
    expect(favorite).toBeDisabled()
    expect(favorite).toHaveAttribute("title", "Not for team files yet")
    expect(screen.getByRole("button", { name: "Share…" })).toHaveAttribute(
      "title",
      "Shared through the workspace"
    )
    expect(screen.getByRole("button", { name: "Move to folder…" })).not.toBeDisabled()
    expect(screen.getByRole("button", { name: "Move to Trash" })).not.toBeDisabled()
  })

  it("lets a Viewer only download", () => {
    render(bar(), {
      wrapper: teamWrapper({ write: { reason: "team-files-viewer", remedy: "none" } }),
    })
    for (const name of ["Move to folder…", "Move to Trash"]) {
      const button = screen.getByRole("button", { name })
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute("title", "Viewers can only read")
    }
    expect(screen.getByRole("button", { name: "Download as zip" })).not.toBeDisabled()
  })

  it("leaves Delete forever in the team Trash to a Maintainer", () => {
    render(bar(true), {
      wrapper: teamWrapper({ deleteForever: { reason: "team-files-maintainer", remedy: "none" } }),
    })
    const deleteForever = screen.getByRole("button", { name: "Delete forever" })
    expect(deleteForever).toBeDisabled()
    expect(deleteForever).toHaveAttribute("title", "Needs a Maintainer")
    expect(screen.getByRole("button", { name: "Restore" })).not.toBeDisabled()
  })
})

it("offers what the selection takes, not what the place does (F04)", () => {
  const folderAccess = { reason: "team-files-folder-access", remedy: "none" as const }
  const capabilitiesOf = jest.fn(() => ({
    ...createLocalFilesOps().capabilities,
    write: true as const,
    relocate: folderAccess,
  }))
  const selected = two()
  render(
    <FilesBackendProvider
      backend={{
        source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
        ops: { ...createLocalFilesOps(), capabilitiesOf },
      }}
    >
      <FilesBulkBar
        selected={selected}
        folders={[]}
        trash={false}
        actions={actions()}
        confirmPartialExport={confirmPartialExport}
        onClear={jest.fn()}
      />
    </FilesBackendProvider>
  )
  expect(capabilitiesOf).toHaveBeenCalledWith({ entries: selected })
  expect(screen.getByTestId("files-bulk-move")).toBeDisabled()
  expect(screen.getByTestId("files-bulk-move")).toHaveAttribute(
    "title",
    "Needs edit access to its folder"
  )
  expect(screen.getByTestId("files-bulk-trash")).toBeEnabled()
})
