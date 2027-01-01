/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { LibraryFolder } from "@/lib/db/files-library-types"
import { FilesBackendProvider } from "@/hooks/files-library/files-backend"
import { createLocalFilesOps, type FilesFolderMeta } from "@/lib/files-library/ops"
import { useFilesLibraryStore } from "@/stores/files-library"
import { useFilesFolderMenu } from "./files-folder-menu"
import { FilesMenuNodes } from "./files-menu"

const folder: LibraryFolder = {
  id: "lbf_a",
  name: "Specs",
  parentFolderId: "root",
  createdAt: 1,
  updatedAt: 1,
  color: "blue",
}

function Menu({ setFolderStyle }: { setFolderStyle: jest.Mock }) {
  const nodes = useFilesFolderMenu(folder, { setFolderStyle })
  return (
    <DropdownMenu>
      <DropdownMenuTrigger>open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <FilesMenuNodes nodes={nodes} kind="dropdown" testIdPrefix="f" />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

beforeEach(() =>
  useFilesLibraryStore.setState({
    folderDialog: null,
    moveFolderTarget: null,
    deleteFolderTarget: null,
    expandedFolderIds: [],
  })
)

async function open() {
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "open" }))
  return user
}

it("creates a subfolder inside it, opening it in the tree", async () => {
  render(<Menu setFolderStyle={jest.fn()} />)
  const user = await open()
  await user.click(screen.getByRole("menuitem", { name: "New subfolder" }))
  expect(useFilesLibraryStore.getState()).toMatchObject({
    folderDialog: { mode: "create", parentId: "lbf_a" },
    expandedFolderIds: ["lbf_a"],
  })
})

it("renames, moves, and asks before deleting (G02)", async () => {
  render(<Menu setFolderStyle={jest.fn()} />)
  let user = await open()
  await user.click(screen.getByRole("menuitem", { name: "Rename folder" }))
  expect(useFilesLibraryStore.getState().folderDialog).toEqual({
    mode: "rename",
    folder: { id: "lbf_a", name: "Specs" },
  })
  user = await open()
  await user.click(screen.getByRole("menuitem", { name: "Move folder…" }))
  expect(useFilesLibraryStore.getState().moveFolderTarget).toEqual({
    id: "lbf_a",
    name: "Specs",
  })
  user = await open()
  await user.click(screen.getByRole("menuitem", { name: "Delete folder" }))
  expect(useFilesLibraryStore.getState().deleteFolderTarget).toEqual({
    id: "lbf_a",
    name: "Specs",
  })
})

it("picks a color (marking the current one) and an icon", async () => {
  const setFolderStyle = jest.fn()
  render(<Menu setFolderStyle={setFolderStyle} />)
  let user = await open()
  await user.click(screen.getByRole("menuitem", { name: "Color" }))
  expect(await screen.findByTestId("f-color-blue")).toHaveAttribute("aria-current", "true")
  fireEvent.click(screen.getByTestId("f-color-red"))
  expect(setFolderStyle).toHaveBeenCalledWith("lbf_a", { color: "red" })

  user = await open()
  await user.click(screen.getByRole("menuitem", { name: "Color" }))
  fireEvent.click(await screen.findByTestId("f-color-default"))
  expect(setFolderStyle).toHaveBeenLastCalledWith("lbf_a", { color: null })

  user = await open()
  await user.click(screen.getByRole("menuitem", { name: "Icon" }))
  expect(await screen.findByTestId("f-icon-folder")).toHaveAttribute("aria-current", "true")
  fireEvent.click(screen.getByTestId("f-icon-star"))
  expect(setFolderStyle).toHaveBeenLastCalledWith("lbf_a", { icon: "star" })

  user = await open()
  await user.click(screen.getByRole("menuitem", { name: "Icon" }))
  fireEvent.click(await screen.findByTestId("f-icon-folder"))
  expect(setFolderStyle).toHaveBeenLastCalledWith("lbf_a", { icon: null })
})

describe("a team folder (ADR-0262 S5)", () => {
  type Held = { reason: string; remedy: "none" | "desktop" }
  const teamFolder: LibraryFolder = {
    id: "team-folder:ws_a:Docs",
    name: "Docs",
    parentFolderId: "team-folder:ws_a:",
    createdAt: 1,
    updatedAt: 1,
  }
  const seen: FilesFolderMeta = {
    serverId: "tff_1",
    path: "Docs",
    revision: 4,
    listedSeq: 9,
    restricted: false,
    canAccess: true,
  }
  function TeamMenu({ write = true }: { write?: true | Held }) {
    const backend = {
      source: {
        entries: [],
        imagesTruncated: false,
        loadMoreImages: () => {},
        folders: [],
        folderMeta: new Map([[teamFolder.id, seen]]),
      },
      ops: {
        ...createLocalFilesOps(),
        mode: "team" as const,
        capabilities: {
          ...createLocalFilesOps().capabilities,
          organize: { reason: "team-files-organize", remedy: "none" as const },
          write,
        },
      },
    }
    return (
      <FilesBackendProvider backend={backend}>
        <TeamNodes />
      </FilesBackendProvider>
    )
  }
  function TeamNodes() {
    const nodes = useFilesFolderMenu(teamFolder, { setFolderStyle: jest.fn() })
    return (
      <DropdownMenu>
        <DropdownMenuTrigger>open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <FilesMenuNodes nodes={nodes} kind="dropdown" testIdPrefix="f" />
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }

  it("holds color and icon back with the reason, and renames", async () => {
    render(<TeamMenu />)
    const user = await open()
    const color = screen.getByTestId("f-color")
    expect(color).toHaveAttribute("aria-disabled", "true")
    expect(color).toHaveTextContent("Not for team files yet")
    await user.click(screen.getByRole("menuitem", { name: "Rename folder" }))
    expect(useFilesLibraryStore.getState().folderDialog).toEqual({
      mode: "rename",
      folder: { id: "team-folder:ws_a:Docs", name: "Docs", seen },
    })
  })

  it("asks to delete the folder as it is listed when it is chosen (F02)", async () => {
    render(<TeamMenu />)
    const user = await open()
    await user.click(screen.getByRole("menuitem", { name: "Delete folder" }))
    expect(useFilesLibraryStore.getState().deleteFolderTarget).toEqual({
      id: "team-folder:ws_a:Docs",
      name: "Docs",
      seen,
    })
  })

  it("keeps every change inert for a Viewer", async () => {
    render(<TeamMenu write={{ reason: "team-files-viewer", remedy: "none" }} />)
    await open()
    for (const name of [/^New subfolder/, /^Rename folder/, /^Move folder/, /^Delete folder/]) {
      const item = screen.getByRole("menuitem", { name })
      expect(item).toHaveAttribute("aria-disabled", "true")
      expect(item).toHaveTextContent("Viewers can only read")
    }
  })
})

it("offers what this folder takes, not what the place does (F04)", async () => {
  const readAccess = { reason: "team-files-read-access", remedy: "none" as const }
  const folderAccess = { reason: "team-files-folder-access", remedy: "none" as const }
  const capabilitiesOf = jest.fn(() => ({
    ...createLocalFilesOps().capabilities,
    write: true as const,
    createFiles: readAccess,
    relocate: folderAccess,
  }))
  render(
    <FilesBackendProvider
      backend={{
        source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
        ops: { ...createLocalFilesOps(), capabilitiesOf },
      }}
    >
      <Menu setFolderStyle={jest.fn()} />
    </FilesBackendProvider>
  )
  await open()
  expect(capabilitiesOf).toHaveBeenCalledWith({ folderId: "lbf_a" })
  expect(screen.getByTestId("f-new-subfolder")).toHaveTextContent("You can read this")
  expect(screen.getByTestId("f-rename")).toHaveTextContent("Needs edit access to its folder")
  expect(screen.getByTestId("f-move")).toHaveTextContent("Needs edit access to its folder")
  expect(screen.getByTestId("f-delete")).not.toHaveAttribute("aria-disabled", "true")
})
