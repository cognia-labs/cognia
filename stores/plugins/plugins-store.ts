// Zustand store for in-memory Plugin panel state — filters, batch selection,
// nav section, sub-filters, detail sub-tab, list/card view mode, current
// detail / configure / permission-review / conflict targets. Persistent
// plugin rows live in IndexedDB (Dexie); only `listViewMode` is persisted to
// localStorage via the `persist` middleware (the rest stays ephemeral).
//
// Mirror of `stores/skills/skills-store.ts` with plugin-specific enums and
// dialog targets:
//   * "configure" tab is plugin-specific — drives the manifest.configSchema
//     form (no skill equivalent).
//   * "permissions" / "scheduled" / "devtools" tabs surface plugin platform
//     features that don't apply to skills.
//   * permissionReviewTarget / conflictDialogTarget are dialog hosts that the
//     skills panel doesn't need.
//
// Section model:
//   * `activeSection` drives the 3-pane shell's left nav. Legacy `?tab=`
//     deep links are translated to the section vocabulary by a one-time
//     redirect in `hooks/plugins/use-plugins-url-sync.ts` — the store has no
//     `activeTab` concept.
//   * `librarySubFilter` records the last quick-filter segment picked; the
//     setter writes `filters.statuses` / `filters.hasUpdate` /
//     `filters.configurable` so the one filter pipeline interprets it. The
//     filter sheet can move statuses and has-update directly too, so the LIT
//     segment is derived from `filters` (`deriveActiveSubFilter`), never read
//     from this field. The sheet also owns the other dimensions (capabilities,
//     sources, runtimes, signatures, permission risk, cogset membership, tag);
//     sort lives in the Library header.
//   * `governanceView` picks between the cross-plugin aggregate views.
//   * `devtoolsView` picks between the four Devtools workbench views.
//   * `detailSubTab` is the detail pane's active tab when a plugin is
//     selected. `openConfigure(pluginId)` opens the detail pane on the
//     Configure tab.
//   * `listViewMode` is the only persisted field (localStorage).

import { create } from "zustand"
import { persist } from "zustand/middleware"
import { persistCoalescedLocalStorage } from "@/stores/persist-storage"
import {
  canCapturePluginRuntimeOwner,
  subscribePluginRuntimeAccount,
} from "@/lib/plugin/security/account-runtime-gate"
import { subscribeRuntimeTargetTransitions } from "@/lib/runtime/runtime-target-lifecycle"
import type { PluginTelemetryRange } from "@/lib/plugin/telemetry/query"

// `agent-packages` is the Pi package manager (ADR-0119). It is a section of
// /plugins rather than a page of its own because it answers the same question
// as the rest of the panel — "what extends my agent, and what does it cost?" —
// only for a different runtime's package system.
export type PluginNavSection = "library" | "discover" | "agent-packages" | "governance" | "devtools"

export type PluginLibrarySubFilter = "all" | "enabled" | "updates" | "configurable" | "errored"

export type PluginGovernanceView = "permissions" | "scheduled" | "analytics" | "audit" | "policy"

/**
 * The Devtools workbench views, picked from the header's second tier: the dev
 * session with hot reload and the file watcher, manifest validation with
 * scaffolding, Managed IDE Dev Mode, and the API / lifecycle diagnostics.
 */
export type PluginDevtoolsView = "session" | "manifest" | "managed-ide" | "diagnostics"

/**
 * The expandable sections of the detail pane, and only those.
 *
 * No `"logs"`: that entry navigates to `/logs` rather than expanding in place
 * (`plugin-detail-pane.tsx`), so there is no section for this value to open.
 * Leaving it in the union advertised a state that renders every section
 * collapsed with nothing saying why.
 */
export type PluginDetailSubTab = "overview" | "capabilities" | "configure" | "permissions" | "data"

/**
 * Which face of the Overview tab is showing. "manifest" is the raw manifest
 * JSON, reached from the header's actions menu ("View raw manifest").
 */
export type PluginDetailOverviewView = "info" | "manifest"

export type PluginListViewMode = "list" | "card"

export type PluginSortMode = "name" | "updated" | "usage" | "rating"

export type PluginPermissionFilter = string | "all"

/** How several chosen capabilities combine: any of them (OR) or all of them (AND). */
export type PluginCapabilityMode = "any" | "all"

/**
 * Discover's two axes, which used to be one.
 *
 * The marketplace shipped a single eight-item ToggleGroup that mixed curation
 * (all / featured / popular / recent) with origin (builtin / workspace /
 * shared / vscode). Two orthogonal questions on one control means "featured
 * extensions from Open VSX" cannot be asked at all, and picking a registry
 * silently discards whatever curation the user had chosen.
 *
 * Curation is applied as a membership filter over whatever the origin
 * returned, so the two compose as AND. `curationAnswerableBy` says which
 * origins can answer a curation at all: featured / popular / recent are
 * rankings the cognia registry publishes, and no other source has them.
 */
export type PluginDiscoverCuration = "all" | "featured" | "popular" | "recent"
export type PluginDiscoverOrigin = "all" | "registry" | "builtin" | "workspace" | "vscode"

const DISCOVER_ORIGINS: readonly PluginDiscoverOrigin[] = [
  "all",
  "registry",
  "builtin",
  "workspace",
  "vscode",
]

/** Which of the optional sources this build and platform have. */
export interface DiscoverSourceAvailability {
  /** VS Code extensions can run here (the desktop app). */
  vscode: boolean
  /** This build names a plugin registry (`lib/plugin/package/registry-url.ts`). */
  registry: boolean
}

/**
 * The origins Discover offers. Open VSX only where VS Code extensions can run:
 * elsewhere they could be browsed but never installed. The registry only when
 * the build has one: without it the source could never answer.
 */
export function discoverOriginsFor(
  available: DiscoverSourceAvailability
): readonly PluginDiscoverOrigin[] {
  return DISCOVER_ORIGINS.filter(
    (origin) => (origin !== "vscode" && origin !== "registry") || available[origin]
  )
}

/** The origin Discover shows: a remembered choice falls back to all where it is not offered. */
export function effectiveDiscoverOrigin(
  origin: PluginDiscoverOrigin,
  available: DiscoverSourceAvailability
): PluginDiscoverOrigin {
  return discoverOriginsFor(available).includes(origin) ? origin : "all"
}

/** The ranking Discover applies: only a registry publishes one, so without it there is none. */
export function effectiveDiscoverCuration(
  curation: PluginDiscoverCuration,
  available: DiscoverSourceAvailability
): PluginDiscoverCuration {
  return available.registry ? curation : "all"
}

export function curationAnswerableBy(origin: PluginDiscoverOrigin): boolean {
  return origin === "all" || origin === "registry"
}
/**
 * The Library's filters. Every multi-select dimension is a list: an empty
 * list does not narrow, and the values inside one list combine as OR (a row
 * matches when it matches any of them). Dimensions combine as AND. The one
 * exception is `capabilities`, whose values combine as `capabilityMode` says.
 * The predicates live in `hooks/plugins/use-plugins.ts` (`pluginRowMatchesFilters`), the
 * only place that narrows the list.
 */
export interface PluginFilters {
  query: string
  /** Declared capabilities; the category rail writes a single one. */
  capabilities: string[]
  capabilityMode: PluginCapabilityMode
  /** One exact permission id the plugin must declare. */
  permission: PluginPermissionFilter
  /** Install sources (`row.source`). */
  sources: string[]
  /** Runtime types (`row.type`: frontend, python, hybrid, wasm, …). */
  runtimes: string[]
  /**
   * "enabled" / "disabled" / "waiting" / "error" are the user-facing meanings
   * resolved by `pluginRowMatchesStatus` (hooks/plugins/use-plugins.ts) — the
   * persisted `enabled` flag and the lifecycle, not the Dexie `row.status`
   * column, which is written at discovery and never follows the runtime. Any
   * other value is compared against `row.status` verbatim.
   */
  statuses: string[]
  /** Publisher signature states: "verified" / "unverified" / "failed". */
  signatures: string[]
  /** Permission sensitivity: "sensitive" / "standard" / "none". */
  permissionRisks: string[]
  /**
   * Membership of the running cogset: "member" / "always-on" / "outside".
   * Resolved against the effective cogset and the always-on set.
   */
  cogsetScopes: string[]
  /** A manifest keyword (the detail overview's keyword chips write it). */
  tag: string | null
  sort: PluginSortMode
  /** Show only plugins that have a marketplace update available. */
  hasUpdate: boolean
  /** Show only plugins that declare Dexie tables of their own. */
  hasDataTables: boolean
  /**
   * "Configurable" library sub-filter — keep only plugins that expose
   * configuration (`pluginExposesConfig`: a `configSchema` with properties or
   * a custom `configComponent`). Behaviour lives in `pluginRowMatchesFilters`;
   * the library sub-filter setter is the only writer.
   */
  configurable: boolean
}

export interface PluginImportStaging {
  /** Free-form drafts staged before a final install confirm. */
  drafts: Array<{
    id: string
    name: string
    version: string
    manifest: Record<string, unknown>
    /** Raw bundle path or URL the entry came from. */
    sourceLabel: string
  }>
  /** Aggregate label shown in the dialog header. */
  sourceLabel: string
  /** Manifest validation failures surfaced as a warning list. */
  parseErrors: { name: string; error: string }[]
}

export interface ConflictSummary {
  pluginId: string
  /** Free-form list — the resolved-conflict shape lives in lib/plugin/package. */
  conflicts: Array<{
    severity: "high" | "medium" | "low"
    message: string
    relatedPluginId?: string
  }>
}

interface PluginsStoreState {
  /** Top-level nav section in the 3-pane shell. */
  activeSection: PluginNavSection
  /** Library sub-filter — also mutates `filters.statuses` / `filters.hasUpdate`. */
  librarySubFilter: PluginLibrarySubFilter
  /** Which cross-plugin aggregate view is active under Governance. */
  governanceView: PluginGovernanceView
  /** Which Devtools workbench view is active. */
  devtoolsView: PluginDevtoolsView
  /**
   * Active detail tab when a plugin is selected. Deliberately NOT reset when
   * the selection changes: stepping through plugins on the Permissions tab
   * (to compare what each one holds) is the point of a persistent tab bar.
   */
  detailSubTab: PluginDetailSubTab
  /** Info vs raw manifest on the Overview tab. Reset on every new selection. */
  detailOverviewView: PluginDetailOverviewView
  /**
   * The Data tab's telemetry window. Kept across selections, like the tab, so
   * stepping through plugins compares them over the same window.
   */
  detailDataRange: PluginTelemetryRange
  /** Compact list vs card grid — persisted to localStorage. */
  listViewMode: PluginListViewMode
  filters: PluginFilters
  /** Set of selected plugin ids for batch operations. */
  selection: Set<string>
  /** User selection changes and owner switches end a batch. Filtering out completed rows does not. */
  selectionRevision: number
  /**
   * Whether row checkboxes are showing on a touch layout. The phone list
   * hides them until the user asks to select (toolbar "Select" or a long
   * press), so a row spends its width on the plugin, not on a control most
   * visits never use. The desktop list ignores this flag and always shows
   * them, because a pointer can reach a 16px box without costing a column.
   */
  selectionMode: boolean
  /** The plugin the detail shows. Survives leaving the page. */
  detailPluginId: string | null
  /**
   * Whether the overlay detail (tablet sheet, phone drawer) is up. Separate
   * from the selection: a kept selection must not cover the list on return,
   * and asking for the plugin already selected must still open it. The inline
   * desktop pane follows the selection alone.
   */
  detailOpen: boolean
  /** When true, the right-hand filter sheet is open. */
  filterSheetOpen: boolean
  /** When non-null, show the import dialog with these draft entries staged. */
  importStaging: PluginImportStaging | null
  /** When non-null, show the delete confirmation. */
  deleteTarget: { pluginId: string; name: string } | null
  deleteRevision: number
  /**
   * FIFO of pending deletes from a batch-uninstall. The dialog host pops the
   * head into `deleteTarget` on every cancel/confirm so the user walks the
   * full selection without re-triggering the batch action manually.
   */
  deleteQueue: { pluginId: string; name: string }[]
  /** When non-null, render the permission-review dialog for this plugin. */
  permissionReviewTarget: { pluginId: string } | null
  /** When non-null, show the conflict dialog before completing an install. */
  conflictDialogTarget: ConflictSummary | null
  /** When non-null, open the rollback dialog scoped to this plugin id. */
  rollbackTarget: string | null
  /**
   * When non-null, the update dialog is open. `pluginId` scopes it to one
   * plugin (the detail header's Update action); `null` checks every plugin
   * (the toolbar's Check updates).
   */
  updateDialog: { pluginId: string | null } | null
  /** Discover's curation axis (which ranking), independent of the origin. */
  discoverCuration: PluginDiscoverCuration
  /** Discover's origin axis (which registry or catalog). */
  discoverOrigin: PluginDiscoverOrigin

  setActiveSection: (section: PluginNavSection) => void
  setDiscoverCuration: (curation: PluginDiscoverCuration) => void
  /**
   * Also resets the curation when the new origin cannot answer one, so the
   * control never shows a ranking the visible list is not filtered by.
   */
  setDiscoverOrigin: (origin: PluginDiscoverOrigin) => void
  setLibrarySubFilter: (sub: PluginLibrarySubFilter) => void
  setGovernanceView: (view: PluginGovernanceView) => void
  setDevtoolsView: (view: PluginDevtoolsView) => void
  setDetailSubTab: (sub: PluginDetailSubTab) => void
  setDetailOverviewView: (view: PluginDetailOverviewView) => void
  setDetailDataRange: (range: PluginTelemetryRange) => void
  /** Show the selected plugin's raw manifest (Overview tab, manifest face). */
  openDetailManifest: () => void
  setListViewMode: (mode: PluginListViewMode) => void
  setFilters: (patch: Partial<PluginFilters>) => void
  resetFilters: () => void
  setQuery: (query: string) => void
  toggleSelection: (id: string) => void
  selectAll: (ids: string[]) => void
  clearSelection: () => void
  /**
   * Drop every selected id that is not in `visibleIds`. The batch bar calls
   * it whenever the visible (filtered) set changes, so a selection can never
   * outlive the filter that hid it and a batch action can never reach a
   * plugin the user can no longer see. A no-op (same state object, no
   * re-render) when nothing would be dropped.
   */
  pruneSelection: (visibleIds: Iterable<string>) => void
  /** Leaving selection mode also clears the selection it was holding. */
  setSelectionMode: (on: boolean) => void
  openDetail: (pluginId: string) => void
  closeDetail: () => void
  setDetailOpen: (open: boolean) => void
  setFilterSheetOpen: (open: boolean) => void
  /** Open the detail pane on this plugin's Configure section. */
  openConfigure: (pluginId: string) => void
  setImportStaging: (staging: PluginImportStaging | null) => void
  setDeleteTarget: (target: { pluginId: string; name: string } | null) => void
  /**
   * Queue a batch of plugins for sequential deletion. Sets the first entry
   * as the active `deleteTarget` and stores the remaining ones in
   * `deleteQueue`. Use `advanceDeleteQueue` after the user confirms or
   * cancels each dialog.
   */
  enqueueDeleteTargets: (targets: { pluginId: string; name: string }[]) => void
  /**
   * Pop the next queued delete into `deleteTarget`. Called by the dialog
   * host after both cancel and confirm so the bulk uninstall walks the
   * whole selection without losing entries.
   */
  advanceDeleteQueue: () => void
  /** Drop any pending batch deletes (used by clear-selection / bar dismiss). */
  clearDeleteQueue: () => void
  openPermissionReview: (pluginId: string) => void
  closePermissionReview: () => void
  setConflictDialogTarget: (target: ConflictSummary | null) => void
  setRollbackTarget: (pluginId: string | null) => void
  openUpdateDialog: (pluginId?: string) => void
  closeUpdateDialog: () => void
}

export const DEFAULT_PLUGIN_FILTERS: PluginFilters = {
  query: "",
  capabilities: [],
  capabilityMode: "any",
  permission: "all",
  sources: [],
  runtimes: [],
  statuses: [],
  signatures: [],
  permissionRisks: [],
  cogsetScopes: [],
  tag: null,
  sort: "name",
  hasUpdate: false,
  hasDataTables: false,
  configurable: false,
}

/**
 * Mutate the filters slice so the existing `usePlugins()` filter pipeline
 * keeps interpreting the sub-filter without a parallel code path. This is the
 * single writer of the status / has-update / configurable dimensions.
 */
function applyLibrarySubFilterToFilters(
  sub: PluginLibrarySubFilter,
  base: PluginFilters
): PluginFilters {
  switch (sub) {
    case "enabled":
      return { ...base, statuses: ["enabled"], hasUpdate: false, configurable: false }
    case "errored":
      // The Dexie `row.status` enum uses "error" — not "errored" — for the
      // failure state. The sub-filter name is a UX label, the filter value
      // maps to the underlying enum.
      return { ...base, statuses: ["error"], hasUpdate: false, configurable: false }
    case "updates":
      return { ...base, statuses: [], hasUpdate: true, configurable: false }
    case "configurable":
      return { ...base, statuses: [], hasUpdate: false, configurable: true }
    case "all":
    default:
      return { ...base, statuses: [], hasUpdate: false, configurable: false }
  }
}

function canStartPluginAction() {
  return canCapturePluginRuntimeOwner({ requireTarget: true })
}

export const usePluginsStore = create<PluginsStoreState>()(
  persist(
    (set, get) => ({
      activeSection: "library",
      librarySubFilter: "all",
      governanceView: "permissions",
      devtoolsView: "session",
      detailSubTab: "overview",
      detailOverviewView: "info",
      detailDataRange: "7d",
      listViewMode: "list",
      filters: DEFAULT_PLUGIN_FILTERS,
      selection: new Set<string>(),
      selectionRevision: 0,
      selectionMode: false,
      detailPluginId: null,
      detailOpen: false,
      discoverCuration: "all",
      discoverOrigin: "all",
      filterSheetOpen: false,
      importStaging: null,
      deleteTarget: null,
      deleteRevision: 0,
      deleteQueue: [],
      permissionReviewTarget: null,
      conflictDialogTarget: null,
      rollbackTarget: null,
      updateDialog: null,

      setActiveSection: (section) => set({ activeSection: section, detailOpen: false }),
      setLibrarySubFilter: (sub) =>
        set((s) => ({
          librarySubFilter: sub,
          filters: applyLibrarySubFilterToFilters(sub, s.filters),
        })),
      setGovernanceView: (view) => set({ governanceView: view }),
      setDevtoolsView: (view) => set({ devtoolsView: view }),
      setDetailSubTab: (sub) => set({ detailSubTab: sub }),
      setDetailOverviewView: (view) => set({ detailOverviewView: view }),
      setDetailDataRange: (range) => set({ detailDataRange: range }),
      openDetailManifest: () => set({ detailSubTab: "overview", detailOverviewView: "manifest" }),
      setDiscoverCuration: (curation) => set({ discoverCuration: curation }),
      setDiscoverOrigin: (origin) =>
        set((state) => ({
          discoverOrigin: origin,
          discoverCuration: curationAnswerableBy(origin) ? state.discoverCuration : "all",
        })),
      setListViewMode: (mode) => set({ listViewMode: mode }),
      setFilters: (patch) => set((s) => ({ filters: { ...s.filters, ...patch } })),
      resetFilters: () => set({ filters: DEFAULT_PLUGIN_FILTERS }),
      setQuery: (query) => set((s) => ({ filters: { ...s.filters, query } })),
      toggleSelection: (id) =>
        set((s) => {
          if (!canStartPluginAction()) return s
          const next = new Set(s.selection)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return { selection: next, selectionRevision: s.selectionRevision + 1 }
        }),
      selectAll: (ids) =>
        set((s) =>
          canStartPluginAction()
            ? { selection: new Set(ids), selectionRevision: s.selectionRevision + 1 }
            : s
        ),
      clearSelection: () =>
        set((s) => ({ selection: new Set(), selectionRevision: s.selectionRevision + 1 })),
      pruneSelection: (visibleIds) =>
        set((s) => {
          if (s.selection.size === 0) return s
          const visible = new Set(visibleIds)
          const next = new Set([...s.selection].filter((id) => visible.has(id)))
          return next.size === s.selection.size ? s : { selection: next }
        }),
      setSelectionMode: (on) =>
        set((s) => {
          if (on) return s.selectionMode || !canStartPluginAction() ? s : { selectionMode: true }
          if (!s.selectionMode && s.selection.size === 0) return s
          return {
            selectionMode: false,
            selection: s.selection.size === 0 ? s.selection : new Set<string>(),
            selectionRevision: s.selectionRevision + 1,
          }
        }),
      openDetail: (pluginId) =>
        set((s) => {
          if (s.detailPluginId !== pluginId) {
            return { detailPluginId: pluginId, detailOpen: true, detailOverviewView: "info" }
          }
          return s.detailOpen ? s : { detailOpen: true }
        }),
      closeDetail: () => set({ detailPluginId: null, detailOpen: false }),
      setDetailOpen: (open) => set({ detailOpen: open }),
      setFilterSheetOpen: (open) => set({ filterSheetOpen: open }),
      // Opening Configure drives the detail pane onto its Configure section.
      openConfigure: (pluginId) =>
        set({
          detailPluginId: pluginId,
          detailOpen: true,
          detailSubTab: "configure",
          detailOverviewView: "info",
          activeSection: "library",
        }),
      setImportStaging: (staging) => set({ importStaging: staging }),
      setDeleteTarget: (target) => get().enqueueDeleteTargets(target ? [target] : []),
      enqueueDeleteTargets: (targets) =>
        set((s) => {
          if (targets.length > 0 && !canStartPluginAction()) return s
          const [head, ...rest] = targets
          return {
            deleteTarget: head ?? null,
            deleteQueue: rest,
            deleteRevision: s.deleteRevision + 1,
          }
        }),
      advanceDeleteQueue: () => get().enqueueDeleteTargets(get().deleteQueue),
      clearDeleteQueue: () => set({ deleteQueue: [] }),
      openPermissionReview: (pluginId) => set({ permissionReviewTarget: { pluginId } }),
      closePermissionReview: () => set({ permissionReviewTarget: null }),
      setConflictDialogTarget: (target) => set({ conflictDialogTarget: target }),
      setRollbackTarget: (pluginId) => set({ rollbackTarget: pluginId }),
      openUpdateDialog: (pluginId) =>
        set((s) => (canStartPluginAction() ? { updateDialog: { pluginId: pluginId ?? null } } : s)),
      closeUpdateDialog: () => set({ updateDialog: null }),
    }),
    {
      name: "plugins-ui-prefs",
      version: 1,
      storage: persistCoalescedLocalStorage({ skipShallowEqual: true }),
      // Only `listViewMode` survives reloads. Everything else is ephemeral UI
      // state and should reset every session.
      partialize: (s) => ({ listViewMode: s.listViewMode }),
    }
  )
)

function discardPendingPluginActions() {
  const panel = usePluginsStore.getState()
  usePluginsStore.setState({
    selection: new Set(),
    selectionRevision: panel.selectionRevision + 1,
    selectionMode: false,
    deleteTarget: null,
    deleteRevision: panel.deleteRevision + 1,
    deleteQueue: [],
    updateDialog: null,
  })
}

subscribeRuntimeTargetTransitions(discardPendingPluginActions)
subscribePluginRuntimeAccount(discardPendingPluginActions)
