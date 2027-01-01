/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("@/lib/db/files-library-folders", () => {
  class LibraryFolderError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  }
  return {
    LibraryFolderError,
    createLibraryFolder: jest.fn(async () => ({ id: "lbf_new" })),
    renameLibraryFolder: jest.fn(async () => {}),
  }
})
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))

import { toast } from "sonner"
import {
  createLibraryFolder,
  LibraryFolderError,
  renameLibraryFolder,
} from "@/lib/db/files-library-folders"
import { useFilesLibraryStore } from "@/stores/files-library"
import { FilesBackendProvider, type FilesBackend } from "@/hooks/files-library/files-backend"
import { FilesBackendError, type FilesFolderRef, type FilesOps } from "@/lib/files-library/ops"
import { FilesRemoteError } from "@/lib/files-library/remote/client"
import { FilesFolderDialog } from "./files-folder-dialog"

function withOps(ops: Partial<FilesOps>) {
  const backend = {
    source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
    ops,
  } as unknown as FilesBackend
  return function Paired({ children }: { children: React.ReactNode }) {
    return <FilesBackendProvider backend={backend}>{children}</FilesBackendProvider>
  }
}

const create = createLibraryFolder as jest.Mock
const rename = renameLibraryFolder as jest.Mock

beforeEach(() => {
  create.mockClear()
  rename.mockClear()
})

it("creates a folder under the requested parent and opens the parent in the tree", async () => {
  useFilesLibraryStore.setState({
    folderDialog: { mode: "create", parentId: "lbf_p" },
    expandedFolderIds: [],
  })
  const user = userEvent.setup()
  render(<FilesFolderDialog />)
  expect(screen.getByRole("button", { name: "Create" })).toBeDisabled()
  await user.type(screen.getByLabelText("Name"), "Specs")
  await user.click(screen.getByRole("button", { name: "Create" }))
  await waitFor(() => expect(useFilesLibraryStore.getState().folderDialog).toBeNull())
  expect(create).toHaveBeenCalledWith({ name: "Specs", parentFolderId: "lbf_p" })
  expect(useFilesLibraryStore.getState().expandedFolderIds).toEqual(["lbf_p"])
})

it("renames, prefilled with the current name", async () => {
  useFilesLibraryStore.setState({
    folderDialog: { mode: "rename", folder: { id: "lbf_a", name: "Old" } },
  })
  const user = userEvent.setup()
  render(<FilesFolderDialog />)
  const input = screen.getByLabelText("Name")
  expect(input).toHaveValue("Old")
  await user.clear(input)
  await user.type(input, "New{Enter}")
  await waitFor(() => expect(rename).toHaveBeenCalledWith("lbf_a", "New"))
})

it("reports a refused write and stays open", async () => {
  create.mockRejectedValueOnce(new LibraryFolderError("library_folder_parent_missing"))
  useFilesLibraryStore.setState({ folderDialog: { mode: "create", parentId: "gone" } })
  const user = userEvent.setup()
  render(<FilesFolderDialog />)
  await user.type(screen.getByLabelText("Name"), "X{Enter}")
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("The parent folder no longer exists.")
  )
  expect(useFilesLibraryStore.getState().folderDialog).not.toBeNull()
})

it("creates in the library the page manages, mapping the host's refusals", async () => {
  const createFolder = jest
    .fn()
    .mockRejectedValueOnce(new FilesRemoteError("headless_host"))
    .mockResolvedValueOnce(undefined)
  useFilesLibraryStore.setState({ folderDialog: { mode: "create", parentId: "root" } })
  const user = userEvent.setup()
  render(<FilesFolderDialog />, { wrapper: withOps({ createFolder }) })
  await user.type(screen.getByLabelText("Name"), "Host{Enter}")
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(
      "The paired host can’t manage its Files library. Open Files on the desktop app."
    )
  )
  await user.click(screen.getByRole("button", { name: "Create" }))
  await waitFor(() => expect(useFilesLibraryStore.getState().folderDialog).toBeNull())
  expect(createFolder).toHaveBeenLastCalledWith("Host", "root")
  expect(create).not.toHaveBeenCalled()
})

describe("in a team files place (ADR-0262 S5)", () => {
  const docs: FilesFolderRef = {
    id: "team-folder:ws_a:Docs",
    name: "Docs",
    seen: { serverId: "tff_1", path: "Docs", revision: 4, restricted: false, canAccess: true },
  }

  it("creates a folder in the one in view", async () => {
    const createFolder = jest.fn(async () => "team-folder:ws_a:Docs/New")
    useFilesLibraryStore.setState({
      folderDialog: { mode: "create", parentId: "team-folder:ws_a:Docs" },
      section: { kind: "team", workspaceId: "ws_a", path: "Docs" },
    })
    render(<FilesFolderDialog />, { wrapper: withOps({ createFolder }) })
    const user = userEvent.setup()
    await user.type(screen.getByLabelText("Name"), "New{Enter}")
    await waitFor(() => expect(createFolder).toHaveBeenCalledWith("New", "team-folder:ws_a:Docs"))
  })

  it("follows the place in view to its new path after a rename", async () => {
    const renameFolder = jest.fn(async () => {})
    useFilesLibraryStore.setState({
      folderDialog: { mode: "rename", folder: docs },
      section: { kind: "team", workspaceId: "ws_a", path: "Docs/Old" },
    })
    render(<FilesFolderDialog />, { wrapper: withOps({ renameFolder }) })
    const user = userEvent.setup()
    const input = screen.getByLabelText("Name")
    await user.clear(input)
    await user.type(input, "Papers{Enter}")
    await waitFor(() =>
      expect(useFilesLibraryStore.getState().section).toEqual({
        kind: "team",
        workspaceId: "ws_a",
        path: "Papers/Old",
      })
    )
    expect(renameFolder).toHaveBeenCalledWith(docs, "Papers")
  })

  it("closes when the folder it was opened on is not as it was (F02)", async () => {
    const renameFolder = jest.fn(async () => {
      throw new FilesBackendError("team_files_folder_changed")
    })
    useFilesLibraryStore.setState({ folderDialog: { mode: "rename", folder: docs } })
    render(<FilesFolderDialog />, { wrapper: withOps({ renameFolder }) })
    await userEvent.setup().type(screen.getByLabelText("Name"), "2{Enter}")
    await waitFor(() => expect(useFilesLibraryStore.getState().folderDialog).toBeNull())
    expect(toast.error).toHaveBeenLastCalledWith(
      "This folder changed in the meantime, so nothing was done. Review it and try again."
    )
  })
})
