/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const templatesState: { enabled: boolean; options: unknown[] | undefined } = {
  enabled: true,
  options: [],
}
jest.mock("@/hooks/document-templates/use-document-templates", () => ({
  useDocumentTemplates: () => templatesState,
}))

import { useFilesLibraryStore } from "@/stores/files-library"
import { FilesBackendProvider } from "@/hooks/files-library/files-backend"
import { createRemoteFilesOps } from "@/lib/files-library/remote/remote-ops"
import { FilesNewMenu } from "./files-new-menu"

function pairedWrapper() {
  const backend = {
    source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
    ops: createRemoteFilesOps({ client: {} as never, imageLimit: () => 60, onChanged: () => {} }),
  }
  return function Paired({ children }: { children: React.ReactNode }) {
    return <FilesBackendProvider backend={backend}>{children}</FilesBackendProvider>
  }
}

function actions() {
  return {
    upload: jest.fn(async () => {}),
    newCanvasDocument: jest.fn(),
    newFromTemplate: jest.fn(),
  }
}

beforeEach(() => {
  templatesState.enabled = true
  templatesState.options = []
  useFilesLibraryStore.setState({ section: { kind: "all" }, folderDialog: null })
})

it("uploads the chosen files at the top level", () => {
  const a = actions()
  render(<FilesNewMenu actions={a} />)
  const file = new File(["x"], "a.md")
  fireEvent.change(screen.getByLabelText("Choose files to upload"), { target: { files: [file] } })
  expect(a.upload).toHaveBeenCalledWith([file], undefined)
})

it("files uploads in the folder in view, including nested folder uploads (G04)", () => {
  useFilesLibraryStore.setState({ section: { kind: "folder", folderId: "lbf_1" } })
  const a = { ...actions(), uploadTree: jest.fn(async () => {}) }
  render(<FilesNewMenu actions={a} />)
  const file = new File(["x"], "a.md")
  fireEvent.change(screen.getByLabelText("Choose files to upload"), { target: { files: [file] } })
  expect(a.upload).toHaveBeenCalledWith([file], "lbf_1")

  const nested = new File(["y"], "v1.md")
  Object.defineProperty(nested, "webkitRelativePath", { value: "docs/api/v1.md" })
  fireEvent.change(screen.getByLabelText("Choose a folder to upload"), {
    target: { files: [nested] },
  })
  expect(a.uploadTree).toHaveBeenCalledWith(
    {
      entries: [
        expect.objectContaining({
          folderPath: ["docs", "api"],
          file: expect.objectContaining({ name: "v1.md" }),
        }),
      ],
    },
    { folderId: "lbf_1" }
  )
})

it("starts a canvas document and opens a top-level new-folder dialog", async () => {
  const a = actions()
  const user = userEvent.setup()
  render(<FilesNewMenu actions={a} />)
  await user.click(screen.getByRole("button", { name: "New" }))
  await user.click(screen.getByRole("menuitem", { name: "Canvas document" }))
  expect(a.newCanvasDocument).toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "New" }))
  await user.click(screen.getByRole("menuitem", { name: "Folder" }))
  expect(useFilesLibraryStore.getState().folderDialog).toEqual({
    mode: "create",
    parentId: "root",
  })
})

it("creates the folder inside the folder being browsed", async () => {
  useFilesLibraryStore.setState({ section: { kind: "folder", folderId: "lbf_1" } })
  const user = userEvent.setup()
  render(<FilesNewMenu actions={actions()} />)
  await user.click(screen.getByRole("button", { name: "New" }))
  await user.click(screen.getByRole("menuitem", { name: "Folder" }))
  expect(useFilesLibraryStore.getState().folderDialog).toEqual({
    mode: "create",
    parentId: "lbf_1",
  })
})

it("starts a document from a template in its submenu", async () => {
  const meeting = { id: "meeting-notes", source: "builtin", name: "Meeting notes", icon: "meeting" }
  templatesState.options = [meeting]
  const a = actions()
  const user = userEvent.setup()
  render(<FilesNewMenu actions={a} />)
  await user.click(screen.getByRole("button", { name: "New" }))
  await user.click(screen.getByRole("menuitem", { name: "From template" }))
  fireEvent.click(await screen.findByTestId("files-new-template-meeting-notes"))
  expect(a.newFromTemplate).toHaveBeenCalledWith(meeting)
})

it("offers no template submenu while the platform is off", async () => {
  templatesState.enabled = false
  templatesState.options = [{ id: "guide", source: "builtin", name: "Guide", icon: "guide" }]
  const user = userEvent.setup()
  render(<FilesNewMenu actions={actions()} />)
  await user.click(screen.getByRole("button", { name: "New" }))
  expect(screen.queryByRole("menuitem", { name: "From template" })).toBeNull()
})

it("draws a 40px plus on the phone, with the same menu", async () => {
  const user = userEvent.setup()
  render(<FilesNewMenu actions={actions()} compact />)
  const trigger = screen.getByRole("button", { name: "New" })
  expect(trigger).toHaveClass("size-10")
  expect(trigger).not.toHaveTextContent("New")
  await user.click(trigger)
  expect(screen.getByRole("menuitem", { name: "Upload files" })).toBeInTheDocument()
})

it("keeps the document entries listed but inert on a paired device", async () => {
  templatesState.options = [{ id: "meeting", source: "builtin", name: "Meeting", icon: "meeting" }]
  const a = actions()
  const user = userEvent.setup()
  render(<FilesNewMenu actions={a} />, { wrapper: pairedWrapper() })
  await user.click(screen.getByRole("button", { name: "New" }))
  const canvas = screen.getByRole("menuitem", { name: /^Canvas document/ })
  expect(canvas).toHaveAttribute("aria-disabled", "true")
  expect(canvas).toHaveTextContent("On the desktop")
  // A plain disabled entry, not a submenu of templates that cannot be made here.
  const fromTemplate = screen.getByTestId("files-new-from-template")
  expect(fromTemplate).toHaveAttribute("aria-disabled", "true")
  expect(screen.queryByTestId("files-new-template-meeting")).toBeNull()
  // Uploads and folders go to the host.
  expect(screen.getByRole("menuitem", { name: "Upload files" })).not.toHaveAttribute(
    "aria-disabled"
  )
  expect(screen.getByRole("menuitem", { name: "Folder" })).not.toHaveAttribute("aria-disabled")
})

describe("in a team files place (ADR-0262 S5)", () => {
  function teamWrapper(write: true | { reason: string; remedy: "none" | "desktop" } = true) {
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
          write,
        },
      },
    }
    return function Team({ children }: { children: React.ReactNode }) {
      return <FilesBackendProvider backend={backend}>{children}</FilesBackendProvider>
    }
  }

  beforeEach(() =>
    useFilesLibraryStore.setState({ section: { kind: "team", workspaceId: "ws_a", path: "Docs" } })
  )

  it("uploads into the team folder in view and makes new folders there", async () => {
    const a = actions()
    render(<FilesNewMenu actions={a} />, { wrapper: teamWrapper() })
    const file = new File(["x"], "a.md")
    fireEvent.change(screen.getByLabelText("Choose files to upload"), { target: { files: [file] } })
    expect(a.upload).toHaveBeenCalledWith([file], "team-folder:ws_a:Docs")
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "New" }))
    await user.click(screen.getByRole("menuitem", { name: "Folder" }))
    expect(useFilesLibraryStore.getState().folderDialog).toEqual({
      mode: "create",
      parentId: "team-folder:ws_a:Docs",
    })
  })

  it("keeps documents inert, saying where to make them (rule 7)", async () => {
    render(<FilesNewMenu actions={actions()} />, { wrapper: teamWrapper() })
    await userEvent.setup().click(screen.getByRole("button", { name: "New" }))
    const canvas = screen.getByRole("menuitem", { name: /^Canvas document/ })
    expect(canvas).toHaveAttribute("aria-disabled", "true")
    expect(canvas).toHaveTextContent("Create documents in your own files")
  })

  it("keeps uploads and folders inert, with the reason, for a Viewer", async () => {
    render(<FilesNewMenu actions={actions()} />, {
      wrapper: teamWrapper({ reason: "team-files-viewer", remedy: "none" }),
    })
    await userEvent.setup().click(screen.getByRole("button", { name: "New" }))
    for (const name of [/^Upload files/, /^Folder/]) {
      const item = screen.getByRole("menuitem", { name })
      expect(item).toHaveAttribute("aria-disabled", "true")
      expect(item).toHaveTextContent("Viewers can only read")
    }
  })
})
