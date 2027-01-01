/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { LibraryFolder } from "@/lib/db/files-library-types"
import { FilesBackendProvider } from "@/hooks/files-library/files-backend"
import { createLocalFilesOps, type FilesFolderRef } from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { useFilesLibraryStore } from "@/stores/files-library"
import { FilesMoveDialog, FilesMoveFolderDialog } from "./files-move-dialog"

function entry(key: string, folderId?: string): FilesEntry {
  return {
    key,
    kind: "artifact",
    sourceId: key,
    title: key,
    sourceTitle: key,
    projectIds: [],
    sessionIds: [],
    originAlive: true,
    createdAt: 1,
    updatedAt: 1,
    ownedByFiles: false,
    hidden: false,
    sharedWithMe: false,
    creator: "user",
    searchText: "",
    ...(folderId ? { folderId } : {}),
  }
}
const folders: LibraryFolder[] = [
  { id: "lbf_a", name: "Specs", parentFolderId: "root", createdAt: 1, updatedAt: 1 },
  { id: "lbf_b", name: "Drafts", parentFolderId: "lbf_a", createdAt: 1, updatedAt: 1 },
]

it("moves the targeted entries into the chosen folder", async () => {
  const moveToFolder = jest.fn(async () => {})
  const entries = [entry("a"), entry("b", "lbf_a")]
  useFilesLibraryStore.setState({ moveTarget: ["a", "b"] })
  const user = userEvent.setup()
  render(<FilesMoveDialog entries={entries} folders={folders} actions={{ moveToFolder }} />)
  expect(screen.getByText(/^2 items\./)).toBeInTheDocument()
  await user.click(screen.getByLabelText("Drafts"))
  await user.click(screen.getByRole("button", { name: "Move" }))
  expect(moveToFolder).toHaveBeenCalledWith(entries, "lbf_b")
  expect(useFilesLibraryStore.getState().moveTarget).toBeNull()
})

it("starts on a single entry's own folder and can take it out of Folders", async () => {
  const moveToFolder = jest.fn(async () => {})
  const entries = [entry("b", "lbf_a")]
  useFilesLibraryStore.setState({ moveTarget: ["b"] })
  const user = userEvent.setup()
  render(<FilesMoveDialog entries={entries} folders={[]} actions={{ moveToFolder }} />)
  expect(screen.getByText("No folders yet. Create one from the sidebar.")).toBeInTheDocument()
  await user.click(screen.getByLabelText("Take out of Folders"))
  await user.click(screen.getByRole("button", { name: "Move" }))
  expect(moveToFolder).toHaveBeenCalledWith(entries, null)
})

it("is closed without a target and cancels cleanly", async () => {
  useFilesLibraryStore.setState({ moveTarget: null })
  const { rerender } = render(
    <FilesMoveDialog entries={[]} folders={folders} actions={{ moveToFolder: jest.fn() }} />
  )
  expect(screen.queryByRole("dialog")).toBeNull()
  useFilesLibraryStore.setState({ moveTarget: ["x"] })
  rerender(<FilesMoveDialog entries={[]} folders={folders} actions={{ moveToFolder: jest.fn() }} />)
  expect(screen.getByRole("button", { name: "Move" })).toBeDisabled()
  await userEvent.setup().click(screen.getByRole("button", { name: "Cancel" }))
  expect(useFilesLibraryStore.getState().moveTarget).toBeNull()
})

it("bounds a deep folder picker and keeps confirmation reachable in short viewports", () => {
  useFilesLibraryStore.setState({ moveTarget: ["a"] })
  render(
    <FilesMoveDialog
      entries={[entry("a")]}
      folders={folders}
      actions={{ moveToFolder: jest.fn() }}
    />
  )
  expect(screen.getByRole("dialog")).toHaveClass("max-h-[85vh]", "overflow-y-auto")
  expect(screen.getByTestId("files-move-option-lbf_b").parentElement).toHaveClass("min-w-0")
  expect(screen.getByTestId("files-move-option-lbf_b").parentElement).toHaveStyle({
    paddingLeft: "min(2.5rem, 40%)",
  })
})

it("moves a folder while hiding itself and its descendants from valid destinations (G02)", async () => {
  const moveFolder = jest.fn(async () => {})
  const tree: LibraryFolder[] = [
    ...folders,
    { id: "lbf_c", name: "Archive", parentFolderId: "root", createdAt: 1, updatedAt: 1 },
  ]
  const specs = { id: "lbf_a", name: "Specs" }
  useFilesLibraryStore.setState({ moveFolderTarget: specs, expandedFolderIds: [] })
  const user = userEvent.setup()
  render(<FilesMoveFolderDialog folders={tree} actions={{ moveFolder }} />)
  // Neither Specs (self) nor Drafts (child of Specs) may appear as targets.
  expect(screen.queryByLabelText("Specs")).toBeNull()
  expect(screen.queryByLabelText("Drafts")).toBeNull()
  await user.click(screen.getByLabelText("Archive"))
  await user.click(screen.getByTestId("files-move-folder-confirm"))
  expect(moveFolder).toHaveBeenCalledWith(specs, "lbf_c")
  expect(useFilesLibraryStore.getState().moveFolderTarget).toBeNull()
  expect(useFilesLibraryStore.getState().expandedFolderIds).toContain("lbf_c")
})

describe("in a team files place (ADR-0262 S5)", () => {
  const teamFolders: LibraryFolder[] = [
    { id: "team-folder:ws_a:", name: "Design", parentFolderId: "", createdAt: 1, updatedAt: 1 },
    {
      id: "team-folder:ws_a:Docs",
      name: "Docs",
      parentFolderId: "team-folder:ws_a:",
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "team-folder:ws_a:Media",
      name: "Media",
      parentFolderId: "team-folder:ws_a:",
      createdAt: 1,
      updatedAt: 1,
    },
  ]

  it("offers the workspace root and its folders, with no way out of Folders", async () => {
    const moveToFolder = jest.fn(async () => {})
    const entries = [entry("team:ws_a:e1", "team-folder:ws_a:Docs")]
    useFilesLibraryStore.setState({
      moveTarget: ["team:ws_a:e1"],
      section: { kind: "team", workspaceId: "ws_a", path: "Docs" },
    })
    const user = userEvent.setup()
    render(<FilesMoveDialog entries={entries} folders={teamFolders} actions={{ moveToFolder }} />)
    expect(screen.queryByLabelText("Take out of Folders")).toBeNull()
    expect(screen.getByLabelText("Design")).toBeInTheDocument()
    await user.click(screen.getByLabelText("Media"))
    await user.click(screen.getByRole("button", { name: "Move" }))
    expect(moveToFolder).toHaveBeenCalledWith(entries, "team-folder:ws_a:Media")
  })

  it("moves the team folder it was opened on, whatever is listed by then (F02)", async () => {
    const moveFolder = jest.fn(async () => {})
    const docs: FilesFolderRef = {
      id: "team-folder:ws_a:Docs",
      name: "Docs",
      seen: { serverId: "tff_1", path: "Docs", revision: 4, restricted: false, canAccess: true },
    }
    useFilesLibraryStore.setState({
      moveFolderTarget: docs,
      section: { kind: "team", workspaceId: "ws_a", path: "" },
    })
    const user = userEvent.setup()
    const { rerender } = render(
      <FilesMoveFolderDialog folders={teamFolders} actions={{ moveFolder }} />
    )
    expect(screen.queryByLabelText("Docs")).toBeNull()
    await user.click(screen.getByLabelText("Media"))
    rerender(
      <FilesMoveFolderDialog
        folders={teamFolders.filter((folder) => folder.name !== "Docs")}
        actions={{ moveFolder }}
      />
    )
    await user.click(screen.getByTestId("files-move-folder-confirm"))
    expect(moveFolder).toHaveBeenCalledWith(docs, "team-folder:ws_a:Media")
  })

  it("moves a file as it was when the dialog opened (F02)", async () => {
    const moveToFolder = jest.fn(async () => {})
    const asked = entry("team:ws_a:e1", "team-folder:ws_a:Docs")
    useFilesLibraryStore.setState({ moveTarget: [asked.key] })
    const user = userEvent.setup()
    const { rerender } = render(
      <FilesMoveDialog entries={[asked]} folders={teamFolders} actions={{ moveToFolder }} />
    )
    rerender(
      <FilesMoveDialog
        entries={[{ ...asked, updatedAt: 2 }]}
        folders={teamFolders}
        actions={{ moveToFolder }}
      />
    )
    await user.click(screen.getByLabelText("Media"))
    await user.click(screen.getByRole("button", { name: "Move" }))
    expect(moveToFolder).toHaveBeenCalledWith([asked], "team-folder:ws_a:Media")
  })
})

it("says which folders take nothing and does not move there (F04)", async () => {
  const readAccess = { reason: "team-files-read-access", remedy: "none" as const }
  const ops = createLocalFilesOps()
  const backend = {
    source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
    ops: {
      ...ops,
      capabilitiesOf: (target: Parameters<NonNullable<typeof ops.capabilitiesOf>>[0]) => ({
        ...ops.capabilities,
        ...("folderId" in target && target.folderId === "lbf_a" ? { write: readAccess } : {}),
      }),
    },
  }
  useFilesLibraryStore.setState({
    moveTarget: ["a"],
    moveFolderTarget: null,
    section: { kind: "all" },
  })
  const { rerender } = render(
    <FilesBackendProvider backend={backend}>
      <FilesMoveDialog
        entries={[entry("a", "lbf_a")]}
        folders={folders}
        actions={{ moveToFolder: jest.fn() }}
      />
    </FilesBackendProvider>
  )
  // It starts on the file's own folder, which takes nothing.
  expect(screen.getByTestId("files-move-confirm")).toBeDisabled()
  const specs = screen.getByTestId("files-move-option-lbf_a")
  expect(specs).toBeDisabled()
  expect(specs).toHaveAccessibleDescription("You can read this but not change it")
  await userEvent.setup().click(screen.getByLabelText("Drafts"))
  expect(screen.getByTestId("files-move-confirm")).toBeEnabled()

  useFilesLibraryStore.setState({
    moveTarget: null,
    moveFolderTarget: { id: "lbf_b", name: "Drafts" },
  })
  rerender(
    <FilesBackendProvider backend={backend}>
      <FilesMoveFolderDialog folders={folders} actions={{ moveFolder: jest.fn() }} />
    </FilesBackendProvider>
  )
  expect(screen.getByTestId("files-move-folder-option-lbf_a")).toBeDisabled()
  expect(screen.getByTestId("files-move-folder-confirm")).toBeDisabled()
})
