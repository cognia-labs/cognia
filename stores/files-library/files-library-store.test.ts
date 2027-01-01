import {
  FILES_SIDEBAR_DEFAULT_PX,
  FILES_SIDEBAR_MAX_PX,
  FILES_SIDEBAR_MIN_PX,
  useFilesLibraryStore,
} from "./files-library-store"

const initial = useFilesLibraryStore.getState()
beforeEach(() => useFilesLibraryStore.setState(initial, true))

describe("files library store", () => {
  it("starts on All, Suggested, default order, nothing selected", () => {
    expect(useFilesLibraryStore.getState()).toMatchObject({
      viewMode: "grid",
      sort: null,
      projectScope: "current",
      sidebarWidthPx: FILES_SIDEBAR_DEFAULT_PX,
      expandedFolderIds: [],
      templatesCollapsed: false,
      section: { kind: "all" },
      lens: "suggested",
      search: "",
      filters: { formats: [], modified: "any", size: "any" },
      selectedKey: null,
    })
  })

  it("closes the preview when the place changes, but not when the lens does", () => {
    const s = useFilesLibraryStore.getState()
    s.select("image:h")
    s.setLens("favorites")
    expect(useFilesLibraryStore.getState().selectedKey).toBe("image:h")
    s.setSection({ kind: "trash" })
    expect(useFilesLibraryStore.getState()).toMatchObject({
      section: { kind: "trash" },
      lens: "favorites",
      selectedKey: null,
    })
  })

  it("patches filters and resets them together with the search", () => {
    const s = useFilesLibraryStore.getState()
    s.setFilters({ formats: ["image"] })
    s.setFilters({ size: "large" })
    s.setSearch("plan")
    expect(useFilesLibraryStore.getState().filters).toEqual({
      formats: ["image"],
      modified: "any",
      size: "large",
      tags: [],
    })
    s.resetFilters()
    expect(useFilesLibraryStore.getState()).toMatchObject({
      filters: { formats: [], modified: "any", size: "any", tags: [] },
      search: "",
    })
  })

  it("clamps the sidebar width and remembers open folders once each", () => {
    const s = useFilesLibraryStore.getState()
    s.setSidebarWidth(10)
    expect(useFilesLibraryStore.getState().sidebarWidthPx).toBe(FILES_SIDEBAR_MIN_PX)
    s.setSidebarWidth(9_999)
    expect(useFilesLibraryStore.getState().sidebarWidthPx).toBe(FILES_SIDEBAR_MAX_PX)
    s.setSidebarWidth(Number.NaN)
    expect(useFilesLibraryStore.getState().sidebarWidthPx).toBe(FILES_SIDEBAR_DEFAULT_PX)
    s.setFolderExpanded("lbf_a", true)
    s.setFolderExpanded("lbf_a", true)
    s.setFolderExpanded("lbf_b", true)
    s.setFolderExpanded("lbf_a", false)
    expect(useFilesLibraryStore.getState().expandedFolderIds).toEqual(["lbf_b"])
  })

  it("goes into a folder from the list, and out of the search that found it", () => {
    const s = useFilesLibraryStore.getState()
    useFilesLibraryStore.setState({ search: "spec", selectedKey: "artifact:a" })
    s.openFolder("lbf_a")
    expect(useFilesLibraryStore.getState()).toMatchObject({
      section: { kind: "folder", folderId: "lbf_a" },
      expandedFolderIds: expect.arrayContaining(["lbf_a"]),
      search: "",
      selectedKey: null,
    })
    s.openFolder("team-folder:ws_a:Docs%2FOld")
    expect(useFilesLibraryStore.getState().section).toEqual({
      kind: "team",
      workspaceId: "ws_a",
      path: "Docs/Old",
    })
  })

  it("opens a team place on All instead of Favorites, which it holds back (ADR-0262 S5)", () => {
    const s = useFilesLibraryStore.getState()
    s.setLens("favorites")
    s.setSection({ kind: "team", workspaceId: "ws_a", path: "" })
    expect(useFilesLibraryStore.getState().lens).toBe("suggested")
    s.setLens("favorites")
    expect(useFilesLibraryStore.getState().lens).toBe("suggested")
    s.setLens("mine")
    expect(useFilesLibraryStore.getState().lens).toBe("mine")
    // Back in this library, Favorites works again.
    s.setSection({ kind: "all" })
    s.setLens("favorites")
    expect(useFilesLibraryStore.getState().lens).toBe("favorites")
  })

  it("opens and closes Save to team files for one item", () => {
    const s = useFilesLibraryStore.getState()
    expect(useFilesLibraryStore.getState().saveToTeamTarget).toBeNull()
    s.openSaveToTeam("upload:a1")
    expect(useFilesLibraryStore.getState().saveToTeamTarget).toBe("upload:a1")
    s.closeSaveToTeam()
    expect(useFilesLibraryStore.getState().saveToTeamTarget).toBeNull()
  })

  it("opens and closes every dialog target", () => {
    const s = useFilesLibraryStore.getState()
    s.openMove(["a", "b"])
    s.openRename("a")
    s.openDeleteForever(["a"])
    s.setEmptyTrashOpen(true)
    s.openFolderDialog({ mode: "create", parentId: "root" })
    s.openMoveFolder({ id: "lbf_b", name: "B" })
    s.openDeleteFolder({ id: "lbf_a", name: "A" })
    s.openSaveTemplate("canvas:c1")
    s.openShare(["canvas:c1", "image:h"])
    expect(useFilesLibraryStore.getState()).toMatchObject({
      moveTarget: ["a", "b"],
      renameTarget: "a",
      deleteForeverTarget: ["a"],
      emptyTrashOpen: true,
      folderDialog: { mode: "create", parentId: "root" },
      moveFolderTarget: { id: "lbf_b", name: "B" },
      deleteFolderTarget: { id: "lbf_a", name: "A" },
      saveTemplateTarget: "canvas:c1",
      shareTarget: ["canvas:c1", "image:h"],
    })
    s.closeMove()
    s.closeRename()
    s.closeDeleteForever()
    s.setEmptyTrashOpen(false)
    s.closeFolderDialog()
    s.closeMoveFolder()
    s.closeDeleteFolder()
    s.closeSaveTemplate()
    s.closeShare()
    expect(useFilesLibraryStore.getState()).toMatchObject({
      moveTarget: null,
      renameTarget: null,
      deleteForeverTarget: null,
      emptyTrashOpen: false,
      folderDialog: null,
      moveFolderTarget: null,
      deleteFolderTarget: null,
      saveTemplateTarget: null,
      shareTarget: null,
    })
  })
})
