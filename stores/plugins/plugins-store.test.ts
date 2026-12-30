/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"
import {
  usePluginsStore,
  DEFAULT_PLUGIN_FILTERS,
  discoverOriginsFor,
  effectiveDiscoverCuration,
  effectiveDiscoverOrigin,
  type PluginImportStaging,
  type ConflictSummary,
} from "./plugins-store"
import * as barrel from "./"

it("cannot keep or create pending plugin actions while the target is moving", async () => {
  const panel = usePluginsStore.getState()
  const target = { pluginId: "first", name: "First" }
  panel.setSelectionMode(true)
  panel.selectAll(["first"])
  panel.enqueueDeleteTargets([target, { pluginId: "second", name: "Second" }])
  panel.openUpdateDialog("first")
  await runRuntimeTargetTransition(async () => {
    panel.setSelectionMode(true)
    panel.toggleSelection("second")
    panel.selectAll(["second"])
    panel.enqueueDeleteTargets([target])
    panel.setDeleteTarget(target)
    panel.openUpdateDialog("first")
    expect(usePluginsStore.getState()).toMatchObject({
      selectionMode: false,
      selection: new Set(),
      deleteTarget: null,
      deleteQueue: [],
      updateDialog: null,
    })
  })
  panel.selectAll(["second"])
  expect([...usePluginsStore.getState().selection]).toEqual(["second"])
  panel.clearSelection()
})

it("replaces the remaining batch when a single confirmation takes its place", () => {
  const panel = usePluginsStore.getState()
  panel.enqueueDeleteTargets([
    { pluginId: "first", name: "First" },
    { pluginId: "second", name: "Second" },
  ])
  panel.setDeleteTarget({ pluginId: "third", name: "Third" })
  expect(usePluginsStore.getState().deleteQueue).toEqual([])
  panel.setDeleteTarget(null)
})

it("barrel re-exports usePluginsStore", () => {
  expect(barrel.usePluginsStore).toBe(usePluginsStore)
  expect(barrel.discoverOriginsFor).toBe(discoverOriginsFor)
  expect(barrel.effectiveDiscoverOrigin).toBe(effectiveDiscoverOrigin)
})

describe("Discover origins", () => {
  it("offers Open VSX only where VS Code extensions can run", () => {
    const registry = true
    expect(discoverOriginsFor({ vscode: true, registry })).toEqual([
      "all",
      "registry",
      "builtin",
      "workspace",
      "vscode",
    ])
    expect(discoverOriginsFor({ vscode: false, registry })).toEqual([
      "all",
      "registry",
      "builtin",
      "workspace",
    ])
  })

  it("offers the registry and its rankings only in a build that has one", () => {
    const without = { vscode: false, registry: false }
    expect(discoverOriginsFor(without)).toEqual(["all", "builtin", "workspace"])
    expect(effectiveDiscoverOrigin("registry", without)).toBe("all")
    expect(effectiveDiscoverCuration("popular", without)).toBe("all")
    expect(effectiveDiscoverCuration("popular", { ...without, registry: true })).toBe("popular")
  })

  it("shows everything for a remembered Open VSX choice where it is not offered", () => {
    expect(effectiveDiscoverOrigin("vscode", { vscode: true, registry: true })).toBe("vscode")
    expect(effectiveDiscoverOrigin("vscode", { vscode: false, registry: true })).toBe("all")
    expect(effectiveDiscoverOrigin("builtin", { vscode: false, registry: true })).toBe("builtin")
  })
})

const RESET = {
  activeSection: "library" as const,
  librarySubFilter: "all" as const,
  governanceView: "permissions" as const,
  devtoolsView: "session" as const,
  detailSubTab: "overview" as const,
  listViewMode: "list" as const,
  filters: DEFAULT_PLUGIN_FILTERS,
  selection: new Set<string>(),
  detailPluginId: null,
  detailOpen: false,
  filterSheetOpen: false,
  importStaging: null,
  deleteTarget: null,
  deleteQueue: [],
  permissionReviewTarget: null,
  conflictDialogTarget: null,
  rollbackTarget: null,
  updateDialog: null,
  selectionMode: false,
  detailOverviewView: "info" as const,
  detailDataRange: "7d" as const,
}

describe("usePluginsStore", () => {
  beforeEach(() => {
    usePluginsStore.setState(RESET)
  })

  it("rehydrates the v1 layout preference and keeps filter state session-only", async () => {
    const options = usePluginsStore.persist.getOptions()
    expect(options.name).toBe("plugins-ui-prefs")
    expect(options.version).toBe(1)
    await options.storage?.setItem("plugins-ui-prefs", {
      version: 1,
      state: { listViewMode: "card" },
    })
    await usePluginsStore.persist.rehydrate()
    expect(usePluginsStore.getState().listViewMode).toBe("card")
    expect(usePluginsStore.getState().filters).toEqual(DEFAULT_PLUGIN_FILTERS)
    usePluginsStore.getState().setFilters({ statuses: ["waiting", "error"] })
    expect(options.partialize?.(usePluginsStore.getState())).toEqual({ listViewMode: "card" })
  })

  it("starts with documented defaults", () => {
    const { result } = renderHook(() => usePluginsStore())
    expect(result.current.activeSection).toBe("library")
    expect(result.current.librarySubFilter).toBe("all")
    expect(result.current.governanceView).toBe("permissions")
    expect(result.current.devtoolsView).toBe("session")
    expect(result.current.detailSubTab).toBe("overview")
    expect(result.current.listViewMode).toBe("list")
    expect(result.current.filters).toEqual(DEFAULT_PLUGIN_FILTERS)
    expect(result.current.selection.size).toBe(0)
    expect(result.current.detailPluginId).toBeNull()
    expect(result.current.filterSheetOpen).toBe(false)
    expect(result.current.importStaging).toBeNull()
    expect(result.current.deleteTarget).toBeNull()
    expect(result.current.deleteQueue).toEqual([])
    expect(result.current.permissionReviewTarget).toBeNull()
    expect(result.current.conflictDialogTarget).toBeNull()
    expect(result.current.rollbackTarget).toBeNull()
    expect(result.current.updateDialog).toBeNull()
    expect(result.current.selectionMode).toBe(false)
    expect(result.current.detailOverviewView).toBe("info")
  })

  describe("sections and filters", () => {
    it("setActiveSection sets the section without touching filters", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setActiveSection("discover"))
      expect(result.current.activeSection).toBe("discover")
      expect(result.current.filters).toEqual(DEFAULT_PLUGIN_FILTERS)
    })

    it("retains the selection without reopening its overlay after changing sections", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.openConfigure("plugin_a"))
      expect(result.current.detailOpen).toBe(true)
      act(() => result.current.setActiveSection("discover"))
      expect(result.current).toMatchObject({
        activeSection: "discover",
        detailOpen: false,
        detailPluginId: "plugin_a",
        detailSubTab: "configure",
      })
      act(() => result.current.setActiveSection("library"))
      expect(result.current.detailOpen).toBe(false)
      act(() => result.current.openDetail("plugin_a"))
      expect(result.current.detailOpen).toBe(true)
    })

    it("setGovernanceView switches across the four aggregate views", () => {
      const { result } = renderHook(() => usePluginsStore())
      const views = ["scheduled", "analytics", "audit", "permissions"] as const
      for (const view of views) {
        act(() => result.current.setGovernanceView(view))
        expect(result.current.governanceView).toBe(view)
      }
    })

    it("setDevtoolsView switches across the four workbench views", () => {
      const { result } = renderHook(() => usePluginsStore())
      const views = ["manifest", "managed-ide", "diagnostics", "session"] as const
      for (const view of views) {
        act(() => result.current.setDevtoolsView(view))
        expect(result.current.devtoolsView).toBe(view)
      }
    })

    it("setDetailSubTab switches across the 5 sub-tab values", () => {
      const { result } = renderHook(() => usePluginsStore())
      const subs = ["capabilities", "configure", "permissions", "data", "overview"] as const
      for (const sub of subs) {
        act(() => result.current.setDetailSubTab(sub))
        expect(result.current.detailSubTab).toBe(sub)
      }
    })

    it("setListViewMode toggles between list and card", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setListViewMode("card"))
      expect(result.current.listViewMode).toBe("card")
      act(() => result.current.setListViewMode("list"))
      expect(result.current.listViewMode).toBe("list")
    })

    it("setLibrarySubFilter='enabled' mutates filters.statuses to enabled and clears hasUpdate", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setFilters({ hasUpdate: true }))
      act(() => result.current.setLibrarySubFilter("enabled"))
      expect(result.current.librarySubFilter).toBe("enabled")
      expect(result.current.filters.statuses).toEqual(["enabled"])
      expect(result.current.filters.hasUpdate).toBe(false)
    })

    it("setLibrarySubFilter='updates' flips filters.hasUpdate on", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setLibrarySubFilter("updates"))
      expect(result.current.filters.hasUpdate).toBe(true)
      expect(result.current.filters.statuses).toEqual([])
    })

    it("setLibrarySubFilter='errored' mutates filters.statuses to the Dexie 'error' enum value", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setLibrarySubFilter("errored"))
      // Sub-filter UX label is "errored"; the underlying row.status enum is
      // "error" — the store maps between them so the existing filter
      // pipeline matches actual Dexie rows.
      expect(result.current.filters.statuses).toEqual(["error"])
      expect(result.current.filters.configurable).toBe(false)
    })

    it("setLibrarySubFilter='configurable' turns the configurable predicate on", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setFilters({ statuses: ["enabled"], hasUpdate: true }))
      act(() => result.current.setLibrarySubFilter("configurable"))
      expect(result.current.librarySubFilter).toBe("configurable")
      expect(result.current.filters.statuses).toEqual([])
      expect(result.current.filters.hasUpdate).toBe(false)
      expect(result.current.filters.configurable).toBe(true)
    })

    it("setLibrarySubFilter='all' resets the filter axes it owns including configurable", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setLibrarySubFilter("configurable"))
      act(() => result.current.setLibrarySubFilter("all"))
      expect(result.current.filters.statuses).toEqual([])
      expect(result.current.filters.hasUpdate).toBe(false)
      expect(result.current.filters.configurable).toBe(false)
    })

    it("setFilters does a partial merge", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() =>
        result.current.setFilters({
          query: "hello",
          sort: "rating",
          signatures: ["verified"],
        })
      )
      expect(result.current.filters).toEqual({
        ...DEFAULT_PLUGIN_FILTERS,
        query: "hello",
        sort: "rating",
        signatures: ["verified"],
      })
    })

    it("resetFilters restores documented defaults", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() =>
        result.current.setFilters({
          query: "x",
          capabilities: ["tools"],
          statuses: ["error"],
          hasUpdate: true,
        })
      )
      act(() => result.current.resetFilters())
      expect(result.current.filters).toEqual(DEFAULT_PLUGIN_FILTERS)
    })

    it("setQuery only mutates the query field", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setFilters({ capabilities: ["tools"], sort: "usage" }))
      act(() => result.current.setQuery("alpha"))
      expect(result.current.filters.query).toBe("alpha")
      expect(result.current.filters.capabilities).toEqual(["tools"])
      expect(result.current.filters.sort).toBe("usage")
    })
  })

  describe("selection", () => {
    it("toggleSelection adds and removes ids", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.toggleSelection("a"))
      act(() => result.current.toggleSelection("b"))
      expect(result.current.selection.size).toBe(2)
      act(() => result.current.toggleSelection("a"))
      expect(result.current.selection.size).toBe(1)
      expect(result.current.selection.has("b")).toBe(true)
    })

    it("selectAll replaces the selection set", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.toggleSelection("z"))
      act(() => result.current.selectAll(["a", "b", "c"]))
      expect(result.current.selection.size).toBe(3)
      expect(result.current.selection.has("a")).toBe(true)
      expect(result.current.selection.has("z")).toBe(false)
    })

    it("pruneSelection keeps only ids that are still visible", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.selectAll(["a", "b", "c"]))
      act(() => result.current.pruneSelection(["b", "c", "d"]))
      expect([...result.current.selection].sort()).toEqual(["b", "c"])
    })

    it("pruneSelection leaves the state object alone when nothing is dropped", () => {
      act(() => usePluginsStore.getState().selectAll(["a", "b"]))
      const before = usePluginsStore.getState()
      act(() => usePluginsStore.getState().pruneSelection(new Set(["a", "b", "c"])))
      expect(usePluginsStore.getState()).toBe(before)
      act(() => usePluginsStore.getState().clearSelection())
      const empty = usePluginsStore.getState()
      act(() => usePluginsStore.getState().pruneSelection([]))
      expect(usePluginsStore.getState()).toBe(empty)
    })

    it("clearSelection empties the set", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.selectAll(["x", "y"]))
      act(() => result.current.clearSelection())
      expect(result.current.selection.size).toBe(0)
    })

    it("leaving selection mode clears the selection it held; entering keeps it", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setSelectionMode(true))
      act(() => result.current.toggleSelection("a"))
      expect(result.current.selectionMode).toBe(true)
      expect(result.current.selection.has("a")).toBe(true)
      act(() => result.current.setSelectionMode(true))
      expect(result.current.selection.has("a")).toBe(true)
      act(() => result.current.setSelectionMode(false))
      expect(result.current.selectionMode).toBe(false)
      expect(result.current.selection.size).toBe(0)
    })
  })

  describe("dialog targets", () => {
    it("openDetail / closeDetail toggle the detail panel target", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.openDetail("plugin_a"))
      expect(result.current.detailPluginId).toBe("plugin_a")
      act(() => result.current.closeDetail())
      expect(result.current.detailPluginId).toBeNull()
    })

    it("asks for the detail again without moving a selection that was kept", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.openDetail("plugin_a"))
      expect(result.current.detailOpen).toBe(true)
      act(() => result.current.openDetailManifest())
      act(() => result.current.setDetailOpen(false))
      expect(result.current.detailPluginId).toBe("plugin_a")
      act(() => result.current.openDetail("plugin_a"))
      expect(result.current).toMatchObject({ detailOpen: true, detailOverviewView: "manifest" })
      act(() => result.current.closeDetail())
      expect(result.current).toMatchObject({ detailOpen: false, detailPluginId: null })
      act(() => result.current.openConfigure("plugin_a"))
      expect(result.current.detailOpen).toBe(true)
    })

    it("openConfigure routes through the detail pane on the Configure sub-tab", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.openConfigure("plugin_a"))
      expect(result.current.detailPluginId).toBe("plugin_a")
      expect(result.current.detailSubTab).toBe("configure")
      expect(result.current.activeSection).toBe("library")
    })

    it("filter sheet toggle persists", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setFilterSheetOpen(true))
      expect(result.current.filterSheetOpen).toBe(true)
      act(() => result.current.setFilterSheetOpen(false))
      expect(result.current.filterSheetOpen).toBe(false)
    })

    it("setImportStaging persists the staged batch", () => {
      const { result } = renderHook(() => usePluginsStore())
      const staging: PluginImportStaging = {
        drafts: [
          {
            id: "p1",
            name: "Plugin 1",
            version: "1.0.0",
            manifest: { id: "p1", name: "Plugin 1", version: "1.0.0" },
            sourceLabel: "local",
          },
        ],
        sourceLabel: "local bundle",
        parseErrors: [],
      }
      act(() => result.current.setImportStaging(staging))
      expect(result.current.importStaging).toEqual(staging)
      act(() => result.current.setImportStaging(null))
      expect(result.current.importStaging).toBeNull()
    })

    it("setDeleteTarget persists the delete target", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setDeleteTarget({ pluginId: "plugin_x", name: "X" }))
      expect(result.current.deleteTarget).toEqual({
        pluginId: "plugin_x",
        name: "X",
      })
      act(() => result.current.setDeleteTarget(null))
      expect(result.current.deleteTarget).toBeNull()
    })

    it("enqueueDeleteTargets pops the head into deleteTarget and stores the rest", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() =>
        result.current.enqueueDeleteTargets([
          { pluginId: "a", name: "A" },
          { pluginId: "b", name: "B" },
          { pluginId: "c", name: "C" },
        ])
      )
      expect(result.current.deleteTarget).toEqual({ pluginId: "a", name: "A" })
      expect(result.current.deleteQueue).toEqual([
        { pluginId: "b", name: "B" },
        { pluginId: "c", name: "C" },
      ])
    })

    it("enqueueDeleteTargets with an empty list clears both target and queue", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setDeleteTarget({ pluginId: "x", name: "X" }))
      act(() => result.current.enqueueDeleteTargets([]))
      expect(result.current.deleteTarget).toBeNull()
      expect(result.current.deleteQueue).toEqual([])
    })

    it("advanceDeleteQueue walks the queue until it's empty, then clears", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() =>
        result.current.enqueueDeleteTargets([
          { pluginId: "a", name: "A" },
          { pluginId: "b", name: "B" },
        ])
      )
      act(() => result.current.advanceDeleteQueue())
      expect(result.current.deleteTarget).toEqual({ pluginId: "b", name: "B" })
      expect(result.current.deleteQueue).toEqual([])
      act(() => result.current.advanceDeleteQueue())
      expect(result.current.deleteTarget).toBeNull()
    })

    it("clearDeleteQueue drops pending entries without clearing the active target", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() =>
        result.current.enqueueDeleteTargets([
          { pluginId: "a", name: "A" },
          { pluginId: "b", name: "B" },
        ])
      )
      act(() => result.current.clearDeleteQueue())
      expect(result.current.deleteTarget).toEqual({ pluginId: "a", name: "A" })
      expect(result.current.deleteQueue).toEqual([])
    })

    it("openPermissionReview / closePermissionReview toggle the review dialog", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.openPermissionReview("plugin_a"))
      expect(result.current.permissionReviewTarget).toEqual({
        pluginId: "plugin_a",
      })
      act(() => result.current.closePermissionReview())
      expect(result.current.permissionReviewTarget).toBeNull()
    })

    it("setConflictDialogTarget persists conflict summaries", () => {
      const { result } = renderHook(() => usePluginsStore())
      const summary: ConflictSummary = {
        pluginId: "plugin_b",
        conflicts: [
          { severity: "high", message: "version mismatch" },
          { severity: "low", message: "duplicate tool name" },
        ],
      }
      act(() => result.current.setConflictDialogTarget(summary))
      expect(result.current.conflictDialogTarget).toEqual(summary)
      act(() => result.current.setConflictDialogTarget(null))
      expect(result.current.conflictDialogTarget).toBeNull()
    })

    it("keeps the active tab across plugins but resets the overview face", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.openDetail("plugin_a"))
      act(() => result.current.setDetailSubTab("permissions"))
      act(() => result.current.openDetailManifest())
      expect(result.current.detailSubTab).toBe("overview")
      expect(result.current.detailOverviewView).toBe("manifest")
      // Re-selecting the same plugin keeps the face the user chose.
      act(() => result.current.openDetail("plugin_a"))
      expect(result.current.detailOverviewView).toBe("manifest")
      act(() => result.current.setDetailSubTab("permissions"))
      act(() => result.current.openDetail("plugin_b"))
      expect(result.current.detailSubTab).toBe("permissions")
      expect(result.current.detailOverviewView).toBe("info")
    })

    it("keeps the Data tab's telemetry window across plugins", () => {
      const { result } = renderHook(() => usePluginsStore())
      expect(result.current.detailDataRange).toBe("7d")
      act(() => result.current.openDetail("plugin_a"))
      act(() => result.current.setDetailDataRange("24h"))
      act(() => result.current.openDetail("plugin_b"))
      expect(result.current.detailDataRange).toBe("24h")
    })

    it("openUpdateDialog scopes to one plugin or to all", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.openUpdateDialog("plugin_a"))
      expect(result.current.updateDialog).toEqual({ pluginId: "plugin_a" })
      act(() => result.current.openUpdateDialog())
      expect(result.current.updateDialog).toEqual({ pluginId: null })
      act(() => result.current.closeUpdateDialog())
      expect(result.current.updateDialog).toBeNull()
    })

    it("setRollbackTarget toggles the rollback dialog target", () => {
      const { result } = renderHook(() => usePluginsStore())
      act(() => result.current.setRollbackTarget("plugin_z"))
      expect(result.current.rollbackTarget).toBe("plugin_z")
      act(() => result.current.setRollbackTarget(null))
      expect(result.current.rollbackTarget).toBeNull()
    })

    it("skips localStorage persistence on transient query/selection updates and no-ops redundant openDetail", () => {
      jest.useFakeTimers()
      const setItemSpy = jest.spyOn(Storage.prototype, "setItem")
      try {
        act(() => usePluginsStore.getState().setListViewMode("card"))
        jest.advanceTimersByTime(300)
        setItemSpy.mockClear()

        act(() => {
          usePluginsStore.getState().setQuery("git")
          usePluginsStore.getState().toggleSelection("p1")
          usePluginsStore.getState().setDeleteTarget({ pluginId: "p1", name: "Plugin" })
          usePluginsStore.getState().openUpdateDialog("p1")
          usePluginsStore.getState().openDetail("p1")
        })
        const afterOpen = usePluginsStore.getState()
        act(() => usePluginsStore.getState().openDetail("p1"))
        expect(usePluginsStore.getState()).toBe(afterOpen)

        jest.advanceTimersByTime(1100)
        expect(setItemSpy).not.toHaveBeenCalled()
      } finally {
        setItemSpy.mockRestore()
        jest.useRealTimers()
      }
    })
  })
})
