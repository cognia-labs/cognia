/**
 * @jest-environment jsdom
 */
import { type ComponentProps, createElement, type ReactNode } from "react"
import { act, renderHook } from "@testing-library/react"

const entriesState: { entries: unknown; imagesTruncated: boolean; loadMoreImages: jest.Mock } = {
  entries: undefined,
  imagesTruncated: false,
  loadMoreImages: jest.fn(),
}
jest.mock("./use-files-entries", () => ({ useFilesEntries: () => entriesState }))
const folderState: { folders: unknown[]; collections: unknown[] } = {
  folders: [],
  collections: [],
}
jest.mock("./use-files-folders", () => ({
  useFilesFolders: () => folderState.folders,
  useFilesCollections: () => folderState.collections,
}))
const actions = { preview: jest.fn() }
const actionsFor = jest.fn()
jest.mock("./use-files-actions", () => ({
  useFilesActions: (ops: unknown) => {
    actionsFor(ops)
    return actions
  },
}))
const deepLink = jest.fn()
jest.mock("./use-files-deep-link", () => ({ useFilesDeepLink: () => deepLink() }))

import type { LibraryFolder } from "@/lib/db/files-library-types"
import type { FilesEntry } from "@/lib/files-library/types"
import { DEFAULT_FILES_VIEW_FILTERS, useFilesLibraryStore } from "@/stores/files-library"
import { useProjectStore } from "@/stores/project/project-store"
import {
  localFilesCapabilities,
  type FilesOps,
  type FilesTrashedFolder,
} from "@/lib/files-library/ops"
import { PAIRED_FILES_CAPABILITIES } from "@/lib/files-library/remote/remote-ops"
import { FilesBackendProvider, FilesHomeBackendProvider, type FilesBackend } from "./files-backend"
import { FILES_PAGE_SIZE, useFilesPage } from "./use-files-page"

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
    searchText: key,
    ...overrides,
  }
}

const folder = (id: string, parentFolderId = "root"): LibraryFolder => ({
  id,
  name: id,
  parentFolderId,
  createdAt: 1,
  updatedAt: 1,
})

beforeEach(() => {
  entriesState.entries = undefined
  entriesState.imagesTruncated = false
  folderState.folders = []
  deepLink.mockClear()
  useProjectStore.setState({ activeProjectId: "p1" } as never)
  useFilesLibraryStore.setState({
    section: { kind: "all" },
    lens: "suggested",
    search: "",
    filters: DEFAULT_FILES_VIEW_FILTERS,
    sort: null,
    projectScope: "current",
    selectedKey: null,
  })
})

it("reports a first load as nothing yet, not empty, and leaves the URL to the page", () => {
  const { result } = renderHook(() => useFilesPage())
  // The page above the body follows the URL: the body remounts on entering a
  // team place and must not read the old URL back (ADR-0262 S5).
  expect(deepLink).not.toHaveBeenCalled()
  expect(result.current.entries).toBeUndefined()
  expect(result.current.page).toEqual([])
  expect(result.current.empty).toBe(false)
  expect(result.current.hasMore).toBe(false)
  expect(result.current.actions).toBe(actions)
})

it("pages the view, expands on ensureRendered, and keeps Show more until the view changes", () => {
  entriesState.entries = Array.from({ length: FILES_PAGE_SIZE + 5 }, (_, i) =>
    entry(`artifact:${String(i).padStart(3, "0")}`)
  )
  const { result } = renderHook(() => useFilesPage())
  expect(result.current.page).toHaveLength(FILES_PAGE_SIZE)
  expect(result.current.hasMore).toBe(true)
  act(() => result.current.ensureRendered("artifact:060"))
  expect(result.current.page).toHaveLength(FILES_PAGE_SIZE + 5)
  expect(result.current.hasMore).toBe(false)
  act(() => useFilesLibraryStore.getState().setLens("mine"))
  expect(result.current.page).toHaveLength(FILES_PAGE_SIZE)
  act(() => result.current.showMore())
  expect(result.current.page).toHaveLength(FILES_PAGE_SIZE + 5)
})

it("offers older images only where images are listed, after the loaded page", () => {
  entriesState.entries = [entry("image:h1", { kind: "image" })]
  entriesState.imagesTruncated = true
  const { result } = renderHook(() => useFilesPage())
  expect(result.current.showImagesMore).toBe(true)
  result.current.loadMoreImages()
  expect(entriesState.loadMoreImages).toHaveBeenCalled()
  act(() => useFilesLibraryStore.getState().setSection({ kind: "group", group: "documents" }))
  expect(result.current.showImagesMore).toBe(false)
})

it("counts items filed directly in each folder, leaving out trashed and removed ones", () => {
  entriesState.entries = [
    entry("artifact:a", { folderId: "f1" }),
    entry("artifact:b", { folderId: "f1" }),
    entry("artifact:c", { folderId: "f1", trashedAt: 5 }),
    entry("artifact:d", { folderId: "f2", hidden: true }),
  ]
  folderState.folders = [folder("f1"), folder("f2")]
  const { result } = renderHook(() => useFilesPage())
  expect(result.current.folderItemCounts.get("f1")).toBe(2)
  expect(result.current.folderItemCounts.has("f2")).toBe(false)
})

it("is empty only with no items and no subfolders", () => {
  entriesState.entries = []
  folderState.folders = [folder("f1")]
  const { result } = renderHook(() => useFilesPage())
  expect(result.current.empty).toBe(true)
  act(() => useFilesLibraryStore.getState().setSection({ kind: "folder", folderId: "root" }))
  expect(result.current.empty).toBe(false)
  expect(result.current.view.childFolders.map((f) => f.id)).toEqual(["f1"])
})

it("puts templates on Suggested in All, and not once something narrows the view", () => {
  entriesState.entries = [entry("artifact:a")]
  const { result } = renderHook(() => useFilesPage())
  expect(result.current.showTemplates).toBe(true)
  act(() => useFilesLibraryStore.getState().setSearch("zzz"))
  expect(result.current.showTemplates).toBe(false)
  act(() => {
    useFilesLibraryStore.getState().setSearch("")
    useFilesLibraryStore.getState().setLens("favorites")
  })
  expect(result.current.showTemplates).toBe(false)
})

it("finds the previewed entry and knows when the place is the Trash", () => {
  entriesState.entries = [entry("artifact:a"), entry("artifact:b")]
  const { result } = renderHook(() => useFilesPage())
  expect(result.current.previewed).toBeUndefined()
  act(() => useFilesLibraryStore.getState().select("artifact:b"))
  expect(result.current.previewed?.key).toBe("artifact:b")
  expect(result.current.trash).toBe(false)
  act(() => useFilesLibraryStore.getState().setSection({ kind: "trash" }))
  expect(result.current.trash).toBe(true)
})

describe("over a mounted backend (ADR-0223 §9)", () => {
  const remoteOps = { mode: "remote", capabilities: PAIRED_FILES_CAPABILITIES } as FilesOps
  function mounted(backend: FilesBackend) {
    return function Mounted({ children }: { children: ReactNode }) {
      return createElement(
        FilesBackendProvider,
        { backend } as ComponentProps<typeof FilesBackendProvider>,
        children
      )
    }
  }

  it("reads the mounted library, not this device's, and runs the actions on its ops", () => {
    entriesState.entries = [entry("artifact:local")]
    const refresh = jest.fn(async () => {})
    const backend: FilesBackend = {
      source: {
        entries: [entry("artifact:host")],
        imagesTruncated: false,
        loadMoreImages: jest.fn(),
        folders: [],
        refresh,
        error: "files_remote_unreachable",
      },
      ops: remoteOps,
    }
    const { result } = renderHook(() => useFilesPage(), { wrapper: mounted(backend) })
    expect(result.current.entries?.map((e) => e.key)).toEqual(["artifact:host"])
    expect(result.current.ops).toBe(remoteOps)
    expect(actionsFor).toHaveBeenLastCalledWith(remoteOps)
    expect(result.current.refresh).toBe(refresh)
    expect(result.current.error).toBe("files_remote_unreachable")
  })

  it("keeps the template strip off where documents are held back", () => {
    const backend: FilesBackend = {
      source: {
        entries: [entry("artifact:a")],
        imagesTruncated: false,
        loadMoreImages: jest.fn(),
        folders: [],
      },
      ops: remoteOps,
    }
    const { result } = renderHook(() => useFilesPage(), { wrapper: mounted(backend) })
    expect(result.current.showTemplates).toBe(false)
  })

  it("finds the host's body matches the entries' own titles miss", () => {
    const retrySearch = jest.fn()
    const backend: FilesBackend = {
      source: {
        entries: [
          entry("artifact:a", { searchText: "plan" }),
          entry("artifact:b", { searchText: "other" }),
        ],
        imagesTruncated: false,
        loadMoreImages: jest.fn(),
        folders: [],
        contentMatches: new Set(["artifact:b"]),
        searchTruncated: true,
        searchError: "files_remote_busy",
        retrySearch,
      },
      ops: remoteOps,
    }
    const { result } = renderHook(() => useFilesPage(), { wrapper: mounted(backend) })
    act(() => useFilesLibraryStore.getState().setSearch("revenue"))
    expect(result.current.page.map((e) => e.key)).toEqual(["artifact:b"])
    expect(result.current.searchTruncated).toBe(true)
    expect(result.current.searchError).toBe("files_remote_busy")
    expect(result.current.retrySearch).toBe(retrySearch)
  })

  it("flags bounded search scope when searching a place with workspace files or unextracted uploads", () => {
    entriesState.entries = [entry("upload:u1", { kind: "upload", searchText: "report.pdf" })]
    const { result } = renderHook(() => useFilesPage())
    expect(result.current.searchBounded).toBe(false)
    act(() => useFilesLibraryStore.getState().setSearch("report"))
    expect(result.current.searchBounded).toBe(true)
  })

  it("is this device's own library without a provider, with no refresh to offer", () => {
    entriesState.entries = [entry("artifact:local")]
    const { result } = renderHook(() => useFilesPage())
    expect(result.current.ops.capabilities).toEqual(localFilesCapabilities())
    expect(result.current.refresh).toBeUndefined()
    expect(result.current.error).toBeUndefined()
  })
})

describe("in a place with its own backend (ADR-0262 S5)", () => {
  it("draws the place's entries but keeps the sidebar on the home library, navigate-only", () => {
    const homeOps = { mode: "local", capabilities: localFilesCapabilities() } as FilesOps
    const teamOps = { mode: "team", capabilities: localFilesCapabilities() } as FilesOps
    const home: FilesBackend = {
      source: {
        entries: [entry("artifact:home"), entry("artifact:trashed", { trashedAt: 5 })],
        imagesTruncated: false,
        loadMoreImages: jest.fn(),
        folders: [{ id: "lbf_a", name: "A", parentFolderId: "root", createdAt: 1, updatedAt: 1 }],
      },
      ops: homeOps,
    }
    const team: FilesBackend = {
      source: {
        entries: [entry("team:ws_a:e1", { kind: "upload" })],
        imagesTruncated: false,
        loadMoreImages: jest.fn(),
        folders: [],
        foundFolders: [{ id: "team-folder:ws_a:New", name: "New" } as LibraryFolder],
      },
      ops: teamOps,
    }
    function Nested({ children }: { children: ReactNode }) {
      return createElement(
        FilesHomeBackendProvider,
        { backend: home } as ComponentProps<typeof FilesHomeBackendProvider>,
        createElement(
          FilesBackendProvider,
          { backend: team } as ComponentProps<typeof FilesBackendProvider>,
          children
        )
      )
    }
    useFilesLibraryStore.setState({ section: { kind: "team", workspaceId: "ws_a", path: "" } })
    const { result } = renderHook(() => useFilesPage(), { wrapper: Nested })
    expect(result.current.ops).toBe(teamOps)
    expect(result.current.sidebar.away).toBe(true)
    expect(result.current.sidebar.folders.map((folder) => folder.id)).toEqual(["lbf_a"])
    expect(result.current.sidebar.trashCount).toBe(1)
    expect(result.current.sidebar.recents.map((e) => e.key)).toEqual(["artifact:home"])
    // The sidebar's actions run on the home library.
    expect(actionsFor).toHaveBeenCalledWith(homeOps)
    expect(actionsFor).toHaveBeenCalledWith(teamOps)
    expect(result.current.view.childFolders).toEqual([])
    act(() => useFilesLibraryStore.getState().setSearch("new"))
    expect(result.current.view.childFolders.map((folder) => folder.name)).toEqual(["New"])
  })

  it("lists and empties a Trash that holds folders alone (F03)", () => {
    const folder = (name: string): FilesTrashedFolder => ({
      id: name,
      name,
      path: name,
      trashedAt: 1,
      revision: 2,
    })
    const open = (capabilities: FilesOps["capabilities"], trashedFolders: FilesTrashedFolder[]) => {
      const backend: FilesBackend = {
        source: {
          entries: [],
          imagesTruncated: false,
          loadMoreImages: jest.fn(),
          folders: [],
          trashedFolders,
        },
        ops: { mode: "team", capabilities } as FilesOps,
      }
      return renderHook(() => useFilesPage(), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(
            FilesHomeBackendProvider,
            { backend } as ComponentProps<typeof FilesHomeBackendProvider>,
            children
          ),
      }).result
    }
    useFilesLibraryStore.setState({
      section: { kind: "team", workspaceId: "ws_a", path: "", trash: true },
    })
    const allowed = localFilesCapabilities()
    const full = open(allowed, [folder("Plans"), folder("Notes")])
    expect(full.current.empty).toBe(false)
    expect(full.current.canEmptyTrash).toBe(true)
    act(() => useFilesLibraryStore.getState().setSearch("plan"))
    expect(full.current.trashedFolders.map(({ name }) => name)).toEqual(["Plans"])
    // Emptying is about the whole Trash, whatever a search shows of it.
    act(() => useFilesLibraryStore.getState().setSearch("nothing"))
    expect(full.current.canEmptyTrash).toBe(true)

    expect(open(allowed, []).current.canEmptyTrash).toBe(false)
    const heldBack = { reason: "team-files-maintainer", remedy: "none" } as const
    expect(
      open({ ...allowed, deleteForever: heldBack }, [folder("Plans")]).current.canEmptyTrash
    ).toBe(false)
  })

  it("is at home on the page's own library", () => {
    const homeOps = { mode: "local", capabilities: localFilesCapabilities() } as FilesOps
    const home: FilesBackend = {
      source: { entries: [], imagesTruncated: false, loadMoreImages: jest.fn(), folders: [] },
      ops: homeOps,
    }
    function Home({ children }: { children: ReactNode }) {
      return createElement(
        FilesHomeBackendProvider,
        { backend: home } as ComponentProps<typeof FilesHomeBackendProvider>,
        children
      )
    }
    const { result } = renderHook(() => useFilesPage(), { wrapper: Home })
    expect(result.current.sidebar.away).toBe(false)
    expect(result.current.sidebar.actions).toBe(actions)
  })
})
