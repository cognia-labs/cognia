/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render as rtlRender, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

const entriesState: { entries: unknown; imagesTruncated: boolean; loadMoreImages: jest.Mock } = {
  entries: undefined,
  imagesTruncated: false,
  loadMoreImages: jest.fn(),
}
jest.mock("@/hooks/files-library/use-files-entries", () => ({
  useFilesEntries: () => entriesState,
}))
const folderState: { folders: unknown[]; collections: unknown[] } = {
  folders: [],
  collections: [],
}
jest.mock("@/hooks/files-library/use-files-folders", () => ({
  useFilesFolders: () => folderState.folders,
  useFilesCollections: () => folderState.collections,
}))
const actions = {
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
  purgeFolder: jest.fn(async () => {}),
}
jest.mock("@/hooks/files-library/use-files-actions", () => ({
  ...jest.requireActual("@/hooks/files-library/use-files-actions"),
  useFilesActions: () => actions,
}))
jest.mock("./files-image-thumb", () => ({ FilesImageThumb: () => <div data-testid="thumb" /> }))
jest.mock("@/hooks/document-templates/use-document-templates", () => ({
  useDocumentTemplates: () => ({ enabled: true, options: [] }),
}))
jest.mock("./files-preview-pane", () => ({
  FilesPreviewPane: ({ entry }: { entry: { key: string } }) => (
    <div data-testid={`preview-${entry.key}`} />
  ),
}))
let compact = false
jest.mock("@/hooks/ui/use-compact-layout", () => ({ useCompactLayout: () => compact }))
jest.mock("./mobile/files-mobile-library", () => ({
  FilesMobileLibrary: () => <div data-testid="files-mobile" />,
}))
let runtimeTarget: unknown = null
jest.mock("@/hooks/use-runtime-snapshot", () => ({
  useRuntimeSnapshot: () => ({ target: runtimeTarget }),
}))
const remoteBackend = {
  current: null as unknown,
}
jest.mock("@/hooks/files-library/use-remote-files-backend", () => ({
  useRemoteFilesBackend: () => remoteBackend.current,
}))
let params = new URLSearchParams()
const router = { push: jest.fn(), replace: jest.fn() }
jest.mock("next/navigation", () => ({
  useSearchParams: () => params,
  useRouter: () => router,
  usePathname: () => "/files",
}))

import type { FilesEntry } from "@/lib/files-library/types"
import {
  DEFAULT_FILES_VIEW_FILTERS,
  useFilesLibraryStore,
  useFilesTransferStore,
} from "@/stores/files-library"
import { useProjectStore } from "@/stores/project/project-store"
import { TooltipProvider } from "@/components/ui/tooltip"
import { FILES_PAGE_SIZE, FilesLibrary } from "./files-library"
import { __setPortForTesting } from "@/lib/modules/ports"
import { FilesBackendProvider, type FilesBackend } from "@/hooks/files-library/files-backend"
import { createLocalFilesOps } from "@/lib/files-library/ops"
import type { TeamFilesPort } from "@/types/modules/ports/team-files"

// No team files provider: the real one would read the account (ADR-0262 S5).
beforeEach(() => __setPortForTesting("team-files", null))

// The header's icon buttons carry tooltips, which need the app's provider.
const render = (ui: React.ReactElement) => rtlRender(ui, { wrapper: TooltipProvider })

function entry(key: string, overrides: Partial<FilesEntry> = {}): FilesEntry {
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
    searchText: key.toLowerCase(),
    ...overrides,
  }
}

const grid = () => within(screen.getByTestId("files-grid"))

beforeEach(() => {
  compact = false
  runtimeTarget = null
  params = new URLSearchParams()
  router.replace.mockClear()
  folderState.folders = []
  entriesState.entries = undefined
  entriesState.imagesTruncated = false
  useProjectStore.setState({ activeProjectId: "p1" } as never)
  useFilesTransferStore.getState().reset()
  useFilesLibraryStore.setState({
    section: { kind: "all" },
    lens: "suggested",
    search: "",
    filters: DEFAULT_FILES_VIEW_FILTERS,
    sort: null,
    projectScope: "current",
    viewMode: "grid",
    selectedKey: null,
    moveTarget: null,
    emptyTrashOpen: false,
    deleteForeverTarget: null,
  })
})

it("shows a skeleton until the first load", () => {
  render(<FilesLibrary />)
  expect(screen.getByLabelText("Loading files")).toHaveAttribute("aria-busy", "true")
})

it("lists this workspace's entries and hides removed and trashed ones", () => {
  entriesState.entries = [
    entry("mine", { projectIds: ["p1"] }),
    entry("shared"),
    entry("other", { projectIds: ["p2"] }),
    entry("removed", { hidden: true }),
    entry("binned", { trashedAt: 5 }),
  ]
  render(<FilesLibrary />)
  expect(
    grid()
      .getAllByRole("button", { name: /^Open / })
      .map((el) => el.getAttribute("aria-label"))
  ).toEqual(expect.arrayContaining(["Open mine", "Open shared"]))
  for (const name of ["Open other", "Open removed", "Open binned"]) {
    expect(grid().queryByRole("button", { name })).toBeNull()
  }
  expect(screen.getByText("2 items")).toBeInTheDocument()
  expect(screen.getByRole("heading", { name: "All" })).toBeInTheDocument()
})

it("opens Suggested with the template strip, and nowhere else", () => {
  entriesState.entries = [entry("a")]
  const { rerender } = render(<FilesLibrary />)
  expect(screen.getByTestId("files-template-strip")).toBeInTheDocument()
  act(() => useFilesLibraryStore.getState().setLens("favorites"))
  rerender(<FilesLibrary />)
  expect(screen.queryByTestId("files-template-strip")).toBeNull()
  act(() => {
    useFilesLibraryStore.getState().setLens("suggested")
    useFilesLibraryStore.getState().setSection({ kind: "trash" })
  })
  rerender(<FilesLibrary />)
  expect(screen.queryByTestId("files-template-strip")).toBeNull()
  act(() => {
    useFilesLibraryStore.getState().setSection({ kind: "all" })
    useFilesLibraryStore.getState().setSearch("zzz")
  })
  rerender(<FilesLibrary />)
  expect(screen.queryByTestId("files-template-strip")).toBeNull()
})

// Placed in the window, it lay over the preview beside the list and took the
// clicks meant for that file's own buttons.
it("keeps the transfer tray in the list's pane, clear of the preview", () => {
  entriesState.entries = [entry("a")]
  useFilesLibraryStore.setState({ selectedKey: "a" })
  act(() => {
    useFilesTransferStore
      .getState()
      .enqueueTask({ kind: "upload", name: "a.pdf", totalBytes: 1, status: "running" })
  })
  render(<FilesLibrary />)
  const tray = screen.getByTestId("files-transfer-tray")
  expect(screen.getByTestId("files-drop-zone")).toContainElement(tray)
  expect(tray).toHaveClass("absolute")
  // Beside the list, not in it: it would scroll away with the files.
  expect(screen.getByTestId("files-body")).not.toContainElement(tray)
  expect(screen.getByTestId("preview-a")).not.toContainElement(tray)
})

it("narrows by lens", () => {
  entriesState.entries = [entry("by-me"), entry("by-ai", { creator: "ai" })]
  render(<FilesLibrary />)
  // The resizable panel group claims every pointerdown in jsdom (all rects
  // sit at 0,0, inside its separator's hit area), so press the tab directly.
  fireEvent.mouseDown(screen.getByRole("tab", { name: "AI-generated" }), { button: 0 })
  expect(grid().getByRole("button", { name: "Open by-ai" })).toBeInTheDocument()
  expect(grid().queryByRole("button", { name: "Open by-me" })).toBeNull()
})

it("searches from the header's search field", () => {
  entriesState.entries = [entry("alpha"), entry("beta")]
  render(<FilesLibrary />)
  const header = within(screen.getByTestId("files-header"))
  fireEvent.change(header.getByRole("searchbox", { name: "Search files by name or content" }), {
    target: { value: "beta" },
  })
  expect(useFilesLibraryStore.getState().search).toBe("beta")
  expect(header.getByTestId("files-toolbar")).toBeInTheDocument()
  expect(header.getByRole("tab", { name: "Suggested" })).toHaveAttribute("aria-selected", "true")
})

it("shows the Trash with Empty Trash and no lenses", async () => {
  entriesState.entries = [entry("binned", { trashedAt: 5 }), entry("live")]
  useFilesLibraryStore.setState({ section: { kind: "trash" } })
  render(<FilesLibrary />)
  expect(screen.getByRole("heading", { name: "Trash" })).toBeInTheDocument()
  expect(screen.queryByRole("tablist")).toBeNull()
  expect(grid().getByRole("button", { name: "Open binned" })).toBeInTheDocument()
  expect(grid().queryByRole("button", { name: "Open live" })).toBeNull()
  await userEvent.setup().click(screen.getByRole("button", { name: "Empty Trash" }))
  expect(useFilesLibraryStore.getState().emptyTrashOpen).toBe(true)
  expect(await screen.findByTestId("files-empty-trash-dialog")).toBeInTheDocument()
})

it("shows subfolders before the items of a folder", () => {
  folderState.folders = [
    { id: "lbf_a", name: "Specs", parentFolderId: "root", createdAt: 1, updatedAt: 1 },
    { id: "lbf_b", name: "Drafts", parentFolderId: "lbf_a", createdAt: 1, updatedAt: 1 },
  ]
  entriesState.entries = [entry("filed", { folderId: "lbf_a" }), entry("loose")]
  useFilesLibraryStore.setState({ section: { kind: "folder", folderId: "lbf_a" } })
  render(<FilesLibrary />)
  expect(screen.getByRole("heading", { name: "Specs" })).toBeInTheDocument()
  expect(screen.getByTestId("files-folder-tiles")).toHaveTextContent("Drafts")
  expect(grid().getByRole("button", { name: "Open filed" })).toBeInTheDocument()
  expect(grid().queryByRole("button", { name: "Open loose" })).toBeNull()
})

it("switches to the list layout and to an empty filtered state that can be cleared", async () => {
  entriesState.entries = [entry("alpha")]
  useFilesLibraryStore.setState({ viewMode: "list", search: "zzz" })
  render(<FilesLibrary />)
  expect(screen.getByText("No matches")).toBeInTheDocument()
  await userEvent.setup().click(screen.getByRole("button", { name: "Clear filters" }))
  expect(useFilesLibraryStore.getState().search).toBe("")
  expect(await screen.findByTestId("files-list")).toBeInTheDocument()
})

it("pages long lists and offers older images", async () => {
  entriesState.entries = Array.from({ length: FILES_PAGE_SIZE + 5 }, (_, i) =>
    entry(`e${String(i).padStart(3, "0")}`)
  )
  entriesState.imagesTruncated = true
  const user = userEvent.setup()
  render(<FilesLibrary />)
  expect(grid().getAllByRole("button", { name: /^Open e/ })).toHaveLength(FILES_PAGE_SIZE)
  await user.click(screen.getByTestId("files-show-more"))
  expect(grid().getAllByRole("button", { name: /^Open e/ })).toHaveLength(FILES_PAGE_SIZE + 5)
  await user.click(screen.getByRole("button", { name: "Load older images" }))
  expect(entriesState.loadMoreImages).toHaveBeenCalled()
})

it("selects with modifiers, shows the bulk bar, and clears on Esc", async () => {
  entriesState.entries = [entry("a"), entry("b")]
  render(<FilesLibrary />)
  fireEvent.click(grid().getByRole("button", { name: "Open a" }), { metaKey: true })
  fireEvent.click(grid().getByRole("button", { name: "Open b" }), { metaKey: true })
  expect(screen.getByRole("toolbar", { name: "Selected items" })).toHaveTextContent("2 selected")
  fireEvent.keyDown(grid().getByRole("button", { name: "Open a" }), { key: "Escape" })
  expect(screen.queryByRole("toolbar", { name: "Selected items" })).toBeNull()
})

it("selects everything with ⌘A and trashes the selection with Delete", () => {
  entriesState.entries = [entry("a"), entry("b")]
  render(<FilesLibrary />)
  const body = screen.getByTestId("files-body")
  fireEvent.keyDown(body, { key: "a", metaKey: true })
  expect(screen.getByTestId("files-bulk-count")).toHaveTextContent("2 selected")
  fireEvent.keyDown(body, { key: "Delete" })
  expect(actions.trash).toHaveBeenCalledWith([
    expect.objectContaining({ key: "a" }),
    expect.objectContaining({ key: "b" }),
  ])
})

it("follows the ?item= deep link into the preview pane", () => {
  entriesState.entries = [entry("artifact:a1")]
  params = new URLSearchParams("item=artifact:a1")
  render(<FilesLibrary />)
  expect(screen.getByTestId("preview-artifact:a1")).toBeInTheDocument()
})

it("opens the place and lens a link names without rewriting it", () => {
  entriesState.entries = []
  params = new URLSearchParams("section=trash")
  render(<FilesLibrary />)
  expect(useFilesLibraryStore.getState().section).toEqual({ kind: "trash" })
  expect(router.replace).not.toHaveBeenCalled()
})

it("rewrites an ADR-0200 ?tab= link to its place", () => {
  entriesState.entries = []
  params = new URLSearchParams("tab=folders")
  render(<FilesLibrary />)
  expect(useFilesLibraryStore.getState().section).toEqual({ kind: "folder", folderId: "root" })
  expect(router.replace).toHaveBeenCalledWith("/files?section=folder%3Aroot")
})

it("keeps the URL on the place and lens the person picks", () => {
  entriesState.entries = []
  render(<FilesLibrary />)
  expect(router.replace).not.toHaveBeenCalled()
  act(() => useFilesLibraryStore.getState().setLens("favorites"))
  expect(router.replace).toHaveBeenLastCalledWith("/files?tab=favorites")
  act(() => useFilesLibraryStore.getState().setSection({ kind: "group", group: "images" }))
  expect(router.replace).toHaveBeenLastCalledWith("/files?section=group%3Aimages&tab=favorites")
})

it("lays a phone-width page out as the compact list (ADR-0223 §9)", () => {
  compact = true
  entriesState.entries = [entry("artifact:a")]
  render(<FilesLibrary />)
  expect(screen.getByTestId("files-mobile")).toBeInTheDocument()
  expect(screen.queryByTestId("files-grid")).toBeNull()
  expect(screen.queryByTestId("files-sidebar")).toBeNull()
})

describe("on a device paired to a desktop (ADR-0223 §9)", () => {
  const pairedOps = () =>
    jest.requireActual("@/lib/files-library/remote/remote-ops").createRemoteFilesOps({
      client: {},
      imageLimit: () => 60,
      onChanged: () => {},
    })

  beforeEach(() => {
    runtimeTarget = { id: "desktop", kind: "companion", hostKind: "desktop", platform: "mobile" }
  })

  it("manages the host's library, not this device's", () => {
    entriesState.entries = [entry("artifact:local")]
    remoteBackend.current = {
      source: {
        entries: [entry("artifact:host")],
        imagesTruncated: false,
        loadMoreImages: jest.fn(),
        folders: [],
        refresh: jest.fn(async () => {}),
      },
      ops: pairedOps(),
    }
    render(<FilesLibrary />)
    expect(grid().getByText("artifact:host")).toBeInTheDocument()
    expect(screen.queryByText("artifact:local")).not.toBeInTheDocument()
    // Nothing to create here: the template strip stays off.
    expect(screen.queryByTestId("files-template-strip")).not.toBeInTheDocument()
  })

  it("says why the list may be stale and offers Retry, instead of loading forever", async () => {
    const refresh = jest.fn(async () => {})
    remoteBackend.current = {
      source: {
        entries: undefined,
        imagesTruncated: false,
        loadMoreImages: jest.fn(),
        folders: [],
        refresh,
        error: "files_remote_unreachable",
      },
      ops: pairedOps(),
    }
    render(<FilesLibrary />)
    expect(screen.queryByLabelText("Loading files")).not.toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByTestId("files-remote-retry")))
    expect(refresh).toHaveBeenCalled()
  })
})

describe("in a team files place (ADR-0262 S5)", () => {
  const held = (reason: string) => ({ reason, remedy: "none" as const })
  function teamPort(
    capabilities: Record<string, unknown> = {},
    more: { ops?: Partial<FilesBackend["ops"]>; source?: Partial<FilesBackend["source"]> } = {}
  ): TeamFilesPort {
    const entries = [
      entry("team:ws_a:e1", {
        kind: "upload",
        title: "plan.pdf",
        team: {
          workspaceId: "ws_a",
          entryId: "e1",
          path: "plan.pdf",
          revision: 1,
          version: {
            id: "v1",
            byteLength: 1,
            sha256: "a".repeat(64),
            mediaType: "application/pdf",
          },
        },
      }),
    ]
    const backend: FilesBackend = {
      source: {
        entries,
        imagesTruncated: false,
        loadMoreImages: jest.fn(),
        folders: [
          {
            id: "team-folder:ws_a:",
            name: "Design",
            parentFolderId: "",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        ...more.source,
      },
      ops: {
        ...createLocalFilesOps(),
        ...more.ops,
        mode: "team",
        capabilities: {
          createDocuments: held("team-files-documents"),
          share: held("team-files-share"),
          open: "preview",
          workspaceFiles: true,
          organize: held("team-files-organize"),
          ...capabilities,
        },
      },
    }
    return {
      Places: () => <div data-testid="team-places" />,
      Location: ({ children }) => (
        <FilesBackendProvider backend={backend}>{children}</FilesBackendProvider>
      ),
      SaveDialog: () => null,
      PickInputsDialog: () => null,
      saveHeldBack: () => null,
    }
  }

  it("draws the workspace's files, names the place after it and reads Suggested as All", () => {
    entriesState.entries = [entry("artifact:local")]
    folderState.folders = [
      { id: "lbf_a", name: "Specs", parentFolderId: "root", createdAt: 1, updatedAt: 1 },
    ]
    __setPortForTesting("team-files", teamPort())
    useFilesLibraryStore.setState({ section: { kind: "team", workspaceId: "ws_a", path: "" } })
    render(<FilesLibrary />)
    expect(grid().getByText("plan.pdf")).toBeInTheDocument()
    expect(grid().queryByText("artifact:local")).toBeNull()
    expect(screen.getByRole("heading", { name: "Design" })).toBeInTheDocument()
    expect(
      screen.getByText(
        "Files shared through this workspace, kept with every version. Restricted folders show only to the people chosen for them."
      )
    ).toBeInTheDocument()
    expect(screen.getByTestId("files-lens-suggested")).toHaveTextContent("All")
    expect(screen.getByTestId("files-lens-favorites")).toBeDisabled()
    // The sidebar stays on this device's library, with the team places in it.
    expect(screen.getByRole("tree")).toHaveTextContent("Specs")
    expect(screen.getByTestId("team-places")).toBeInTheDocument()
  })

  it("leaves a team place for All even before the URL catches up", async () => {
    __setPortForTesting("team-files", teamPort())
    // The link that opened the team place; the router has not replaced it yet.
    params = new URLSearchParams("section=team%3Aws_a%3A")
    render(<FilesLibrary />)
    expect(useFilesLibraryStore.getState().section).toEqual({
      kind: "team",
      workspaceId: "ws_a",
      path: "",
    })
    await userEvent.setup().click(screen.getByTestId("files-place-all"))
    // The body remounts over this library; it must not read the old link back.
    expect(useFilesLibraryStore.getState().section).toEqual({ kind: "all" })
    expect(router.replace).toHaveBeenLastCalledWith("/files")
  })

  it("leaves Empty Trash in the workspace's Trash to a Maintainer", () => {
    __setPortForTesting("team-files", teamPort({ deleteForever: held("team-files-maintainer") }))
    useFilesLibraryStore.setState({
      section: { kind: "team", workspaceId: "ws_a", path: "", trash: true },
    })
    render(<FilesLibrary />)
    expect(screen.getByRole("button", { name: "Empty Trash" })).toBeDisabled()
  })

  it("offers on each trashed folder what that folder takes (F04)", () => {
    const folder = { name: "Old", path: "Old", trashedAt: 1, revision: 1 }
    const locked = { ...folder, id: "f_read", access: "read" as const }
    const open = { ...folder, id: "f_write", access: "write" as const }
    __setPortForTesting(
      "team-files",
      teamPort(
        {},
        {
          source: { trashedFolders: [locked, open] },
          ops: {
            capabilitiesOf: (target) => ({
              ...createLocalFilesOps().capabilities,
              ...("trashedFolder" in target && target.trashedFolder.access === "read"
                ? { write: held("team-files-read-access") }
                : {}),
              deleteForever: held("team-files-maintainer"),
            }),
          },
        }
      )
    )
    useFilesLibraryStore.setState({
      section: { kind: "team", workspaceId: "ws_a", path: "", trash: true },
    })
    render(<FilesLibrary />)
    expect(screen.getByTestId("files-restore-folder-f_read")).toBeDisabled()
    expect(screen.getByTestId("files-restore-folder-f_read")).toHaveAttribute(
      "title",
      "You can read this but not change it"
    )
    expect(screen.getByTestId("files-restore-folder-f_write")).toBeEnabled()
    expect(screen.getByTestId("files-purge-folder-f_write")).toBeDisabled()
  })

  it("asks before a trashed folder is deleted for everyone", async () => {
    const folder = { id: "f_old", name: "Old", path: "Old", trashedAt: 1, revision: 1 }
    __setPortForTesting("team-files", teamPort({}, { source: { trashedFolders: [folder] } }))
    useFilesLibraryStore.setState({
      section: { kind: "team", workspaceId: "ws_a", path: "", trash: true },
    })
    render(<FilesLibrary />)
    const user = userEvent.setup()
    await user.click(screen.getByTestId("files-purge-folder-f_old"))
    expect(actions.purgeFolder).not.toHaveBeenCalled()
    await user.click(await screen.findByTestId("files-delete-folder-confirm"))
    expect(actions.purgeFolder).toHaveBeenCalledWith(folder)
    expect(screen.queryByTestId("files-delete-folder-dialog")).not.toBeInTheDocument()
  })

  it("says why a key does nothing (F04)", () => {
    const info = jest.spyOn(toast, "info")
    __setPortForTesting("team-files", teamPort({ write: held("team-files-viewer") }))
    useFilesLibraryStore.setState({ section: { kind: "team", workspaceId: "ws_a", path: "" } })
    render(<FilesLibrary />)
    fireEvent.keyDown(document.querySelector('[data-files-key="team:ws_a:e1"]')!, { key: "F2" })
    expect(info).toHaveBeenCalledWith("Viewers can only read")
    info.mockRestore()
  })
})
