"use client"

import { nanoid } from "nanoid"
import { useCallback, useMemo } from "react"

import { getModelDisplayName, getProviderDisplayName } from "@/lib/ai/icons"
import { resolveSessionModelIdentity } from "@/lib/chat/session-model-identity"
import { recordedRuntimeRef, useSessionModelLanes } from "@/hooks/chat/use-session-model-lanes"
import {
  buildConversationFilterOptions,
  type ConversationFilterOptions,
  type NamedEntity,
} from "@/lib/chat/conversation-filter-options"
import {
  DEFAULT_CONVERSATION_SORT_BY,
  countActiveConversationFilters,
  resolveConversationFilters,
  resolveConversationSortBy,
  setConversationActivityFilter,
  setConversationFilterList,
  setConversationKindFilter,
  toggleConversationFilter,
  toggleConversationFilterValue,
  type ConversationFilterContext,
  type ConversationFilterListKey,
  type ConversationFilterToggle,
} from "@/lib/chat/conversation-filters"
import {
  DEFAULT_CONVERSATION_GROUP_BY,
  resolveConversationGroupBy,
} from "@/lib/chat/conversation-grouping"
import { resolveConversationSearchOptions } from "@/lib/chat/conversation-search-scope"
import {
  applyConversationViewOverlay,
  captureConversationViewOverlay,
  conversationViewDrift,
  movePinnedConversationView,
  pinnedConversationViews,
  removeConversationView,
  renameConversationView,
  resolveConversationViews,
  savedConversationViewOrigin,
  setBuiltInViewHidden,
  setConversationViewPinned,
  suggestedConversationViewDimensions,
  switchConversationView,
  toStoredConversationView,
  upsertConversationView,
  type ActiveConversationView,
  type ConversationViewDimension,
  type ConversationViewState,
  type ResolvedConversationView,
} from "@/lib/chat/conversation-views"
import { trackConversationFiltered } from "@/lib/telemetry/conversation-list-events"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useUIStore } from "@/stores/ui"
import type {
  Character,
  ChatSession,
  ConversationActivityFilter,
  ConversationFilters,
  ConversationGroupBy,
  ConversationKindFilter,
  ConversationSearchOptions,
  ConversationSidebarSettings,
  ConversationSortBy,
} from "@cognia/agent-config-types"

/**
 * One controller for the conversation-list filter UI, shared by the desktop
 * sidebar and the mobile channel list.
 *
 * It owns the state the filter menu touches, which is split across two
 * persistence faces on purpose:
 *
 * - **UI store** (per device): the active quick filters and which saved view is
 *   selected. Layout state — a phone and a desktop may sit in different views.
 * - **Settings blob** (follows the profile): sort, grouping, the search reach,
 *   and the saved *view definitions*.
 *
 * Applying a view therefore writes to both, which is exactly why that write
 * lives here rather than in each surface: doing it twice, slightly differently,
 * is how the two lists drifted before this controller existed.
 *
 * Both surfaces get the same prop bags for `ConversationFilterMenu` /
 * `ConversationFilterChips`.
 */

/**
 * A change to the sidebar settings. A function gets them as they are when the
 * change is written, and returns `null` to write nothing.
 */
export type ConversationSidebarPatch =
  | Partial<ConversationSidebarSettings>
  | ((
      current: ConversationSidebarSettings | null | undefined
    ) => Partial<ConversationSidebarSettings> | null)

export function resolveConversationSidebarPatch(
  patch: ConversationSidebarPatch,
  current: ConversationSidebarSettings | null | undefined
): Partial<ConversationSidebarSettings> | null {
  return typeof patch === "function" ? patch(current) : patch
}

export interface UseConversationFilterControllerInput {
  /** Conversations in the current view (after the archive split, before filters). */
  sessions: readonly ChatSession[]
  workspaces?: readonly NamedEntity[]
  folders?: readonly NamedEntity[]
  /** Bound characters — also the model / provider fallback source. */
  characters?: readonly Character[]
  teams?: readonly NamedEntity[]
  /** Current sidebar settings (the surface already subscribes to them). */
  sidebarSettings: ConversationSidebarSettings | null | undefined
  /** Persist a sidebar-settings patch, resolved with {@link resolveConversationSidebarPatch}. */
  saveSidebarSettings: (patch: ConversationSidebarPatch) => void | Promise<void>
  /**
   * True when the surface's own chrome already splits the list into direct vs
   * team conversations, so the `kind` facet has nothing left to decide.
   *
   * The desktop rail is that surface: its guild rows scope the list to Chats or
   * to one team on every grouping axis, which leaves `kind` a second, invisible
   * copy of a choice already on screen — and a stale `kind: "team"` sitting
   * inside Chats then matches nothing and empties the list with no control
   * anywhere to explain it. Set here, the facet is neither offered nor applied.
   *
   * Reading only: the stored value is left exactly as it is, because the mobile
   * list has no guild rows and `kind` is the only way to separate the two there.
   */
  scopeOwnsKind?: boolean
  /**
   * Where the active filters and the selected saved view live. Defaults to
   * the UI store, which the desktop sidebar and the phone drawer share on one
   * device. A surface with its own scope — the conversation manager page —
   * keeps its own, so narrowing a management table never narrows the sidebar
   * behind it. Saved view *definitions* still come from `sidebarSettings`.
   */
  filterState?: ConversationFilterStateOwner
}

/** An owner for the filter state `useConversationFilterController` edits. */
export interface ConversationFilterStateOwner {
  filters: ConversationFilters | undefined
  setFilters: (next: ConversationFilters) => void
  reset: () => void
  activeView: ActiveConversationView | null
  setActiveView: (view: ActiveConversationView | null) => void
}

export interface ConversationFilterActions {
  toggle: (key: ConversationFilterToggle, enabled: boolean) => void
  setKind: (kind: ConversationKindFilter) => void
  setList: (key: ConversationFilterListKey, values: readonly string[]) => void
  toggleValue: (key: ConversationFilterListKey, value: string, enabled: boolean) => void
  setActivity: (activity: ConversationActivityFilter) => void
  reset: () => void
  setSortBy: (sortBy: ConversationSortBy) => void
  /**
   * Write the grouping preference. The desktop rail's ⋯ menu drives it on the
   * compact surfaces; the merged rail never offers it, because its grouping is
   * the scope tree itself (always the team axis).
   */
  setGroupBy: (groupBy: ConversationGroupBy) => void
  setSearchOptions: (patch: Partial<ConversationSearchOptions>) => void
  /**
   * Put the list into a saved view; unknown ids are ignored. The view it was in
   * takes its settings along, and the one it is already in is put back as saved.
   */
  applyView: (id: string) => void
  /** Leave the current view: what it changed goes back to what it was before. */
  leaveView: () => void
  /** Put back every dimension the active view pins. */
  revertView: () => void
  /**
   * Save the current state under `name`, pinning `dimensions`. Returns the new
   * view id, or `null` when refused (blank name, or nothing worth pinning).
   */
  saveView: (
    name: string,
    dimensions: readonly ConversationViewDimension[],
    options?: { pinned?: boolean }
  ) => string | null
  /** Re-capture the active view's own dimensions from the current state. */
  updateView: (id: string) => void
  renameView: (id: string, name: string) => void
  /** Delete a custom view, or hide a built-in one (built-ins are code, not data). */
  removeView: (id: string) => void
  /** Put a hidden built-in view back in the menu. */
  restoreView: (id: string) => void
  /** Draw a view above the list, after the ones already there, or take it off. */
  setViewPinned: (id: string, pinned: boolean) => void
  /** Move a pinned view one place among the ones on screen. */
  movePinnedView: (id: string, delta: -1 | 1) => void
}

export interface ConversationFilterController {
  /**
   * The filters actually narrowing the list — the stored blob minus whatever
   * this surface's scope already owns (see `scopeOwnsKind`). Read this; write
   * through `actions`, which build off the stored blob instead.
   */
  filters: Required<ConversationFilters>
  activeFilters: number
  sortBy: ConversationSortBy
  groupBy: ConversationGroupBy
  /** The resolved search reach — feed to the list and the scope control. */
  search: ConversationViewState["search"]
  /**
   * The per-facet candidates the menu offers. Built on first read and cached
   * until the inputs change, so a render that never opens a facet list never
   * walks the sessions for it.
   */
  readonly options: ConversationFilterOptions
  /** Every view the menu should offer: visible built-ins, then the saved ones. */
  views: ResolvedConversationView[]
  /** The ones pinned above the list, in the user's order. */
  pinnedViews: ResolvedConversationView[]
  /** The view the list is sitting in, if it still exists. */
  activeView: ResolvedConversationView | undefined
  /**
   * Which of the active view's own dimensions no longer match. Empty while the
   * view is exactly in effect; non-empty is what the chip calls "modified".
   */
  activeViewDrift: ConversationViewDimension[]
  /** Built-in views the user has hidden — the menu offers to restore them. */
  hiddenViewIds: string[]
  /** Dimensions a fresh "save as view" dialog should tick. */
  suggestedViewDimensions: ConversationViewDimension[]
  /** Model / provider fallback chain — feed to `useConversationListModel`. */
  filterContext: Pick<ConversationFilterContext, "modelOf" | "providerOf">
  /** Echoes the input: the menu drops the `kind` group when the scope owns it. */
  scopeOwnsKind: boolean
  actions: ConversationFilterActions
}

const EMPTY_SESSIONS: readonly ChatSession[] = []
const EMPTY_DRIFT: ConversationViewDimension[] = []
const EMPTY_IDS: string[] = []

export function useConversationFilterController({
  sessions,
  workspaces,
  folders,
  characters,
  teams,
  sidebarSettings,
  saveSidebarSettings,
  scopeOwnsKind = false,
  filterState,
}: UseConversationFilterControllerInput): ConversationFilterController {
  const storeFilters = useUIStore((s) => s.conversationFilters)
  const storeSetFilters = useUIStore((s) => s.setConversationFilters)
  const storeResetFilters = useUIStore((s) => s.resetConversationFilters)
  const persistedFilters = filterState ? filterState.filters : storeFilters
  const setConversationFilters = filterState ? filterState.setFilters : storeSetFilters
  const resetConversationFilters = filterState ? filterState.reset : storeResetFilters
  const defaultModel = useSettingsStore((s) => s.settings?.defaultModel)
  const defaultProvider = useSettingsStore((s) => s.settings?.defaultProvider)
  const autoRouting = useSettingsStore((s) => s.settings?.autoRouting)

  // Two readings of one blob, and which one a caller wants follows what it is
  // for. `storedFilters` is the persisted truth — every write merges into it,
  // and the saved views pin and compare against it — so a surface that cannot
  // show a facet still cannot quietly erase it for the surface that can.
  // `filters` is what this surface actually applies, which is the same object
  // unless its scope already owns a facet.
  const storedFilters = useMemo(
    () => resolveConversationFilters(persistedFilters),
    [persistedFilters]
  )
  const filters = useMemo(
    () =>
      scopeOwnsKind && storedFilters.kind !== "all"
        ? setConversationKindFilter(storedFilters, "all")
        : storedFilters,
    [storedFilters, scopeOwnsKind]
  )
  const activeFilters = countActiveConversationFilters(filters)
  const sortBy = resolveConversationSortBy(sidebarSettings)
  const groupBy = resolveConversationGroupBy(sidebarSettings)
  const search = useMemo(() => resolveConversationSearchOptions(sidebarSettings), [sidebarSettings])
  // The four dimensions a view can pin, resolved — one object so the drift
  // check, the "save as" capture and the suggestion all read the same state.
  // Stored, not applied: a view that pins `kind` must not read as "modified"
  // on the rail that ignores it, nor be rewritten without it by `updateView`.
  const viewState = useMemo<ConversationViewState>(
    () => ({ filters: storedFilters, sortBy, groupBy, search }),
    [storedFilters, sortBy, groupBy, search]
  )

  const views = useMemo(() => resolveConversationViews(sidebarSettings), [sidebarSettings])
  const hiddenViewIds = useMemo(() => {
    const raw = sidebarSettings?.hiddenViewIds
    return Array.isArray(raw) ? raw : EMPTY_IDS
  }, [sidebarSettings?.hiddenViewIds])
  const pinnedViews = useMemo(
    () => pinnedConversationViews(views, sidebarSettings?.pinnedViewIds),
    [views, sidebarSettings?.pinnedViewIds]
  )
  const storeActiveView = useUIStore((s) => s.activeConversationView)
  const storeSetActiveView = useUIStore((s) => s.setActiveConversationView)
  const current = filterState ? filterState.activeView : storeActiveView
  const setActiveView = filterState ? filterState.setActiveView : storeSetActiveView
  const activeViewId = current?.id
  // A view the user deleted on another device leaves a dangling id here; the
  // chip must then show nothing rather than a name it cannot resolve.
  const activeView = useMemo(
    () => (activeViewId ? views.find((view) => view.id === activeViewId) : undefined),
    [views, activeViewId]
  )
  const activeViewDrift = useMemo(
    () => (activeView ? conversationViewDrift(activeView, viewState) : EMPTY_DRIFT),
    [activeView, viewState]
  )
  const suggestedViewDimensions = useMemo(
    () =>
      suggestedConversationViewDimensions(viewState, {
        sortBy: DEFAULT_CONVERSATION_SORT_BY,
        groupBy: DEFAULT_CONVERSATION_GROUP_BY,
      }),
    [viewState]
  )

  const characterById = useMemo(() => {
    const map = new Map<string, Character>()
    for (const c of characters ?? []) map.set(c.id, c)
    return map
  }, [characters])

  // The resolver the row metadata renders (`lib/chat/session-model-identity.ts`,
  // used by both the desktop rail and the phone drawer), so a "Claude" filter
  // matches exactly the rows whose metadata line says Claude — and a
  // conversation an external agent runs is filed under the agent's model, not
  // the built-in default.
  const { sessionRuntimeRefs, defaultRuntimeRef, agentNameOf, agentDefaultOf } =
    useSessionModelLanes()
  const filterContext = useMemo<Pick<ConversationFilterContext, "modelOf" | "providerOf">>(() => {
    const identityOf = (session: ChatSession) =>
      resolveSessionModelIdentity(session, {
        character: session.characterId ? characterById.get(session.characterId) : undefined,
        sessionRuntimeRef: recordedRuntimeRef(sessionRuntimeRefs, session.id),
        defaultRuntimeRef,
        defaultModel,
        defaultProvider,
        agentNameOf,
        agentDefaultOf,
        autoRouting,
      })
    return {
      modelOf: (session) => identityOf(session).modelId,
      providerOf: (session) => identityOf(session).providerId,
    }
  }, [
    characterById,
    defaultModel,
    defaultProvider,
    autoRouting,
    sessionRuntimeRefs,
    defaultRuntimeRef,
    agentNameOf,
    agentDefaultOf,
  ])

  const agents = useMemo<NamedEntity[]>(
    () => (characters ?? []).map((c) => ({ id: c.id, name: c.name })),
    [characters]
  )

  // Lazy: the candidates walk every session, and they are rebuilt whenever the
  // session list moves — yet most renders (menu closed, no list-facet chip on
  // screen) never look at them. The holder lives and dies with the inputs, so a
  // read after they change always builds from the new ones.
  const readOptions = useMemo(() => {
    const holder: { built?: ConversationFilterOptions } = {}
    return (): ConversationFilterOptions => {
      holder.built ??= buildConversationFilterOptions({
        sessions: sessions ?? EMPTY_SESSIONS,
        workspaces,
        folders,
        agents,
        teams,
        context: filterContext,
        labelModel: getModelDisplayName,
        labelProvider: getProviderDisplayName,
        selected: {
          workspaceIds: filters.workspaceIds,
          folderIds: filters.folderIds,
          agentIds: filters.agentIds,
          teamIds: filters.teamIds,
          models: filters.models,
          providers: filters.providers,
        },
      })
      return holder.built
    }
  }, [sessions, workspaces, folders, agents, teams, filterContext, filters])

  // Every filter mutation funnels through here so the behavior event names the
  // control that changed (`facet`) and how many filters now narrow the list —
  // never a value the user typed or picked.
  const applyFilters = useCallback(
    (facet: string, next: ConversationFilters) => {
      setConversationFilters(next)
      void trackConversationFiltered(facet, countActiveConversationFilters(next))
    },
    [setConversationFilters]
  )
  // Into `view`, or out of every view. `patch` rides in the same settings write.
  const switchView = useCallback(
    (view: ResolvedConversationView | null, patch?: ConversationSidebarPatch) => {
      const { overlay, origin } = switchConversationView(
        view,
        viewState,
        activeView ? current?.origin : undefined
      )
      const { filters: nextFilters, settings } = applyConversationViewOverlay(overlay)
      if (nextFilters) applyFilters("view", nextFilters)
      if (patch) {
        void saveSidebarSettings((stored) => ({
          ...settings,
          ...resolveConversationSidebarPatch(patch, stored),
        }))
      } else if (Object.keys(settings).length > 0) {
        void saveSidebarSettings(settings)
      }
      setActiveView(view ? { id: view.id, origin } : null)
    },
    [viewState, activeView, current, applyFilters, saveSidebarSettings, setActiveView]
  )
  const actions = useMemo<ConversationFilterActions>(
    () => ({
      toggle: (key, enabled) =>
        applyFilters(key, toggleConversationFilter(storedFilters, key, enabled)),
      setKind: (kind) => applyFilters("kind", setConversationKindFilter(storedFilters, kind)),
      setList: (key, values) =>
        applyFilters(key, setConversationFilterList(storedFilters, key, values)),
      toggleValue: (key, value, enabled) =>
        applyFilters(key, toggleConversationFilterValue(storedFilters, key, value, enabled)),
      setActivity: (activity) =>
        applyFilters("activity", setConversationActivityFilter(storedFilters, activity)),
      reset: () => {
        resetConversationFilters()
        void trackConversationFiltered("reset", 0)
      },
      setSortBy: (next) => void saveSidebarSettings({ sortBy: next }),
      setGroupBy: (next) => void saveSidebarSettings({ groupBy: next }),
      // The scope control writes one axis at a time; merge against the resolved
      // object so flipping one never drops the other two.
      setSearchOptions: (patch) => void saveSidebarSettings({ search: { ...search, ...patch } }),

      applyView: (id) => {
        const view = views.find((entry) => entry.id === id)
        if (view) switchView(view)
      },
      leaveView: () => switchView(null),
      revertView: () => {
        if (activeView) switchView(activeView)
      },

      // The view writes below start from the stored lists, not from `views`:
      // built-ins and legacy presets are read into it for display but must
      // never be written back as rows.
      saveView: (name, dimensions, options) => {
        const id = nanoid()
        const overlay = captureConversationViewOverlay(viewState, dimensions)
        const stored = toStoredConversationView({ id, name, createdAt: Date.now(), overlay })
        if (!stored) return null
        void saveSidebarSettings((settings) => ({
          views: upsertConversationView(settings?.views, stored),
          ...(options?.pinned
            ? { pinnedViewIds: setConversationViewPinned(settings?.pinnedViewIds, id, true) }
            : {}),
        }))
        setActiveView({
          id,
          origin: savedConversationViewOrigin(overlay, activeView ? current?.origin : undefined),
        })
        return id
      },
      updateView: (id) => {
        const view = views.find((entry) => entry.id === id)
        // Built-ins are code: "update" would have nowhere to write, and a
        // stored row under their id is refused anyway.
        if (!view || view.builtIn) return
        // Re-capture exactly the dimensions this view already claims, so
        // updating "unread first" does not quietly pin the grouping too.
        const dimensions = (
          ["filters", "sortBy", "groupBy", "search"] as ConversationViewDimension[]
        ).filter((dimension) => view.overlay[dimension] !== undefined)
        const stored = toStoredConversationView({
          id: view.id,
          name: view.name,
          createdAt: view.createdAt,
          overlay: captureConversationViewOverlay(viewState, dimensions),
        })
        if (!stored) return
        void saveSidebarSettings((settings) => ({
          views: upsertConversationView(settings?.views, stored),
        }))
      },
      renameView: (id, name) =>
        void saveSidebarSettings((settings) => ({
          views: renameConversationView(settings?.views, id, name),
        })),
      removeView: (id) => {
        const builtIn = views.some((entry) => entry.id === id && entry.builtIn)
        const remove: ConversationSidebarPatch = (settings) => ({
          ...(builtIn
            ? { hiddenViewIds: setBuiltInViewHidden(settings?.hiddenViewIds, id, true) }
            : { views: removeConversationView(settings?.views, id) }),
          ...(settings?.pinnedViewIds?.includes(id)
            ? { pinnedViewIds: setConversationViewPinned(settings.pinnedViewIds, id, false) }
            : {}),
        })
        // The list cannot stay in a view that is gone.
        if (activeViewId === id) switchView(null, remove)
        else void saveSidebarSettings(remove)
      },
      restoreView: (id) =>
        void saveSidebarSettings((settings) => ({
          hiddenViewIds: setBuiltInViewHidden(settings?.hiddenViewIds, id, false),
        })),
      setViewPinned: (id, pinned) =>
        void saveSidebarSettings((settings) => ({
          pinnedViewIds: setConversationViewPinned(settings?.pinnedViewIds, id, pinned),
        })),
      movePinnedView: (id, delta) => {
        const shown = pinnedViews.map((view) => view.id)
        void saveSidebarSettings((settings) => {
          const next = movePinnedConversationView(settings?.pinnedViewIds, shown, id, delta)
          return next && { pinnedViewIds: next }
        })
      },
    }),
    [
      storedFilters,
      search,
      viewState,
      views,
      pinnedViews,
      activeView,
      activeViewId,
      current,
      setActiveView,
      switchView,
      applyFilters,
      resetConversationFilters,
      saveSidebarSettings,
    ]
  )

  return {
    filters,
    activeFilters,
    sortBy,
    groupBy,
    search,
    get options() {
      return readOptions()
    },
    views,
    pinnedViews,
    activeView,
    activeViewDrift,
    hiddenViewIds,
    suggestedViewDimensions,
    filterContext,
    scopeOwnsKind,
    actions,
  }
}
