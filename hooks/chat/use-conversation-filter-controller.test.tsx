/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

import {
  resolveConversationSidebarPatch,
  useConversationFilterController,
  type ConversationSidebarPatch,
} from "./use-conversation-filter-controller"
import {
  CONVERSATION_FILTER_UNASSIGNED,
  EMPTY_CONVERSATION_FILTERS,
} from "@/lib/chat/conversation-filters"
import { BUILT_IN_VIEW_IDS, type ActiveConversationView } from "@/lib/chat/conversation-views"
import { DEFAULT_CONVERSATION_GROUP_BY } from "@/lib/chat/conversation-grouping"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useUIStore } from "@/stores/ui"
import type {
  Character,
  ChatSession,
  ConversationFilters,
  ConversationSidebarSettings,
} from "@cognia/agent-config-types"

jest.mock("nanoid", () => {
  let n = 0
  return { nanoid: () => `id-${++n}` }
})

jest.mock("@/lib/ai/icons", () => ({
  getModelDisplayName: (id: string) => `Model ${id}`,
  getProviderDisplayName: (id: string) => `Provider ${id}`,
}))

jest.mock("@/lib/telemetry/conversation-list-events", () => ({
  trackConversationFiltered: jest.fn(() => Promise.resolve(true)),
}))
import { trackConversationFiltered } from "@/lib/telemetry/conversation-list-events"

// Wrapped, not replaced: the real candidates, with a count of how often they
// are built.
jest.mock("@/lib/chat/conversation-filter-options", () => {
  const actual = jest.requireActual<typeof import("@/lib/chat/conversation-filter-options")>(
    "@/lib/chat/conversation-filter-options"
  )
  return {
    ...actual,
    buildConversationFilterOptions: jest.fn(actual.buildConversationFilterOptions),
  }
})
import { buildConversationFilterOptions } from "@/lib/chat/conversation-filter-options"
import { getBuiltInProviderDefaultModel } from "@cognia/provider-types/built-in-provider-catalog"
const buildOptionsMock = jest.mocked(buildConversationFilterOptions)

function session(id: string, overrides: Partial<ChatSession> = {}): ChatSession {
  return { id, title: id, createdAt: 1, updatedAt: 1, ...overrides } as ChatSession
}

const characters = [
  { id: "c1", name: "Alice", model: "claude-a", providerId: "anthropic" },
  { id: "c2", name: "Bob" },
] as Character[]

const sessions = [
  session("s1", { projectId: "w1", characterId: "c1" }),
  session("s2", { projectId: "w1", characterId: "c2", model: "gpt", providerOverride: "openai" }),
  session("s3", { kind: "team", teamId: "t1" }),
]

function setup(settings: ConversationSidebarSettings = {}, scopeOwnsKind = false) {
  // What a surface writes: each patch resolved against the settings as they are.
  let stored = settings
  const saveSidebarSettings = jest.fn((patch: Partial<ConversationSidebarSettings>) => {
    stored = { ...stored, ...patch }
  })
  const save = (change: ConversationSidebarPatch) => {
    const patch = resolveConversationSidebarPatch(change, stored)
    if (patch) saveSidebarSettings(patch)
  }
  const hook = renderHook(
    (props: { sidebarSettings: ConversationSidebarSettings }) =>
      useConversationFilterController({
        sessions,
        workspaces: [{ id: "w1", name: "Alpha" }],
        folders: [],
        characters,
        teams: [{ id: "t1", name: "Squad" }],
        sidebarSettings: props.sidebarSettings,
        saveSidebarSettings: save,
        scopeOwnsKind,
      }),
    { initialProps: { sidebarSettings: settings } }
  )
  /** The store's echo of everything written so far. */
  const settle = () => hook.rerender({ sidebarSettings: stored })
  return { ...hook, saveSidebarSettings, settle }
}

beforeEach(() => {
  jest.mocked(trackConversationFiltered).mockClear()
  buildOptionsMock.mockClear()
  useUIStore.getState().resetConversationFilters()
  useUIStore.getState().setActiveConversationView(null)
  useSettingsStore.setState({
    settings: {
      defaultModel: "default-model",
      defaultProvider: "default-provider",
      customProviders: [{ id: "default-provider", name: "Default", enabled: true }],
    } as never,
  })
})

describe("useConversationFilterController", () => {
  it("starts unfiltered, in no view, with only the built-in views on offer", () => {
    const { result } = setup()
    expect(result.current.filters).toEqual(EMPTY_CONVERSATION_FILTERS)
    expect(result.current.activeFilters).toBe(0)
    expect(result.current.sortBy).toBe("recent")
    expect(result.current.groupBy).toBe("team")
    expect(result.current.search).toEqual({
      workspace: "current",
      includeArchived: false,
      content: false,
    })
    expect(result.current.views.every((view) => view.builtIn)).toBe(true)
    expect(result.current.activeView).toBeUndefined()
    expect(result.current.activeViewDrift).toEqual([])
  })

  it("derives option candidates from the sessions with the character / default fallback", () => {
    const { result } = setup()
    expect(result.current.options.workspaceIds).toEqual([
      { value: "w1", label: "Alpha", count: 2 },
      { value: CONVERSATION_FILTER_UNASSIGNED, label: null, count: 1 },
    ])
    expect(result.current.options.agentIds.map((o) => [o.value, o.count])).toEqual([
      ["c1", 1],
      ["c2", 1],
    ])
    expect(result.current.options.teamIds).toEqual([{ value: "t1", label: "Squad", count: 1 }])
    // s1 → character model, s2 → row model, s3 → profile default.
    expect(result.current.options.models.map((o) => [o.value, o.label, o.count])).toEqual([
      ["claude-a", "Model claude-a", 1],
      ["default-model", "Model default-model", 1],
      ["gpt", "Model gpt", 1],
    ])
    expect(result.current.options.providers.map((o) => o.value).sort()).toEqual([
      "anthropic",
      "default-provider",
      "openai",
    ])
  })

  it("builds the option candidates only when read, once per set of inputs", () => {
    // They walk every session, and most renders — menu closed, no list-facet
    // chip — never look at them.
    const { result } = setup()
    expect(buildOptionsMock).not.toHaveBeenCalled()
    void result.current.options.models
    void result.current.options.providers
    void result.current.options.workspaceIds
    // Three reads, one build: the candidates are cached with their inputs.
    expect(buildOptionsMock).toHaveBeenCalledTimes(1)
  })

  it("rebuilds the candidates after the inputs change", () => {
    const { result } = setup()
    void result.current.options.models
    act(() => result.current.actions.toggleValue("models", "gpt", true))
    const models = result.current.options.models
    expect(buildOptionsMock).toHaveBeenCalledTimes(2)
    // The selected value comes through the new build.
    expect(models.find((option) => option.value === "gpt")).toBeDefined()
  })

  it("falls back to the same built-in default model the row metadata names", () => {
    // It used to fall back to a hard-coded retired model id while the rows
    // said the catalog's — a "model" filter then matched rows whose
    // detail line named a different model.
    useSettingsStore.setState({
      settings: { providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } } } as never,
    })
    const { result } = setup()
    expect(result.current.filterContext.modelOf?.(session("bare"))).toBe(
      getBuiltInProviderDefaultModel("anthropic")
    )
    expect(result.current.options.models.map((option) => option.value)).toContain(
      getBuiltInProviderDefaultModel("anthropic")
    )
  })

  it("exposes the same fallback chain as filterContext for the list model", () => {
    const { result } = setup()
    expect(result.current.filterContext.modelOf?.(sessions[0])).toBe("claude-a")
    expect(result.current.filterContext.modelOf?.(sessions[2])).toBe("default-model")
    expect(result.current.filterContext.providerOf?.(sessions[1])).toBe("openai")
    expect(result.current.filterContext.providerOf?.(sessions[2])).toBe("default-provider")
  })

  it("writes every filter action into the UI store", () => {
    const { result } = setup()
    act(() => result.current.actions.toggle("unread", true))
    act(() => result.current.actions.setKind("team"))
    act(() => result.current.actions.toggleValue("workspaceIds", "w1", true))
    act(() => result.current.actions.setList("models", ["gpt", "gpt"]))
    act(() => result.current.actions.setActivity("week"))
    expect(useUIStore.getState().conversationFilters).toEqual({
      ...EMPTY_CONVERSATION_FILTERS,
      unread: true,
      kind: "team",
      workspaceIds: ["w1"],
      models: ["gpt"],
      activity: "week",
    })
    expect(result.current.activeFilters).toBe(5)
    act(() => result.current.actions.reset())
    expect(result.current.filters).toEqual(EMPTY_CONVERSATION_FILTERS)
  })

  describe("filterState", () => {
    // A page with its own narrowing (the conversation manager) hands the
    // controller its own state owner; the sidebar's store stays untouched.
    function setupOwned() {
      let filters: ConversationFilters = EMPTY_CONVERSATION_FILTERS
      let activeView: ActiveConversationView | null = null
      const owner = {
        setFilters: jest.fn((next: ConversationFilters) => {
          filters = next
        }),
        reset: jest.fn(() => {
          filters = EMPTY_CONVERSATION_FILTERS
        }),
        setActiveView: jest.fn((view: ActiveConversationView | null) => {
          activeView = view
        }),
      }
      const hook = renderHook(() =>
        useConversationFilterController({
          sessions,
          workspaces: [{ id: "w1", name: "Alpha" }],
          folders: [],
          characters,
          teams: [{ id: "t1", name: "Squad" }],
          sidebarSettings: {},
          saveSidebarSettings: jest.fn(),
          filterState: { ...owner, filters, activeView },
        })
      )
      return { ...hook, owner }
    }

    it("reads and writes filters through the owner, never the UI store", () => {
      useUIStore.getState().setConversationFilters({ pinned: true })
      const { result, owner } = setupOwned()
      // The owner's filters are what the page sees, not the sidebar's.
      expect(result.current.filters).toEqual(EMPTY_CONVERSATION_FILTERS)
      act(() => result.current.actions.toggle("unread", true))
      expect(owner.setFilters).toHaveBeenCalledWith({ ...EMPTY_CONVERSATION_FILTERS, unread: true })
      expect(useUIStore.getState().conversationFilters).toEqual({
        ...EMPTY_CONVERSATION_FILTERS,
        pinned: true,
      })
      act(() => result.current.actions.reset())
      expect(owner.reset).toHaveBeenCalled()
      expect(useUIStore.getState().conversationFilters.pinned).toBe(true)
    })

    it("tracks the active view through the owner", () => {
      const { result, owner } = setupOwned()
      act(() => result.current.actions.applyView(BUILT_IN_VIEW_IDS.unread))
      expect(owner.setActiveView).toHaveBeenCalledWith({
        id: BUILT_IN_VIEW_IDS.unread,
        origin: { filters: EMPTY_CONVERSATION_FILTERS, sortBy: "recent" },
      })
      expect(useUIStore.getState().activeConversationView).toBeNull()
    })
  })

  describe("scopeOwnsKind", () => {
    // The desktop rail scopes its list by the selected guild on every grouping
    // axis, so direct-vs-team is already decided before `kind` is consulted.
    // The facet stays in the model for the mobile list, which has no guild rows
    // — which makes "ignore it" and "erase it" two very different things.
    it("stops applying the kind facet without disturbing the stored value", () => {
      const { result } = setup()
      act(() => result.current.actions.setKind("team"))
      expect(result.current.filters.kind).toBe("team")
      expect(result.current.activeFilters).toBe(1)

      // Same store, a surface whose scope already answers the question.
      const scoped = setup({}, true)
      expect(useUIStore.getState().conversationFilters?.kind).toBe("team")
      expect(scoped.result.current.filters.kind).toBe("all")
      expect(scoped.result.current.activeFilters).toBe(0)
      expect(scoped.result.current.scopeOwnsKind).toBe(true)
    })

    it("merges the next filter write into the stored blob, kind included", () => {
      act(() => {
        useUIStore.getState().setConversationFilters({
          ...EMPTY_CONVERSATION_FILTERS,
          kind: "team",
        })
      })
      const { result } = setup({}, true)
      act(() => result.current.actions.toggle("unread", true))
      // Building the write off what this surface *applies* would have quietly
      // reset `kind` on the surface that still honors it.
      expect(useUIStore.getState().conversationFilters).toEqual({
        ...EMPTY_CONVERSATION_FILTERS,
        unread: true,
        kind: "team",
      })
      expect(result.current.filters).toEqual({ ...EMPTY_CONVERSATION_FILTERS, unread: true })
    })

    it("leaves a view that pins kind neither drifting nor rewritten", () => {
      const view = {
        id: "v1",
        name: "Team only",
        createdAt: 1,
        filters: { ...EMPTY_CONVERSATION_FILTERS, kind: "team" as const },
      }
      const { result, saveSidebarSettings } = setup({ views: [view] }, true)
      act(() => result.current.actions.applyView("v1"))
      expect(result.current.activeView?.id).toBe("v1")
      // The rail ignores `kind`, but the view is a profile-level definition the
      // mobile list reads too — so it is neither reported as modified here nor
      // re-captured without the dimension it was saved for.
      expect(result.current.activeViewDrift).toEqual([])
      act(() => result.current.actions.updateView("v1"))
      expect(saveSidebarSettings).toHaveBeenLastCalledWith({
        views: [expect.objectContaining({ filters: expect.objectContaining({ kind: "team" }) })],
      })
    })
  })

  it("reports each filter change by facet and the resulting active count — never a value", () => {
    const { result } = setup()
    act(() => result.current.actions.toggle("unread", true))
    act(() => result.current.actions.setKind("team"))
    act(() => result.current.actions.toggleValue("workspaceIds", "w1", true))
    act(() => result.current.actions.setList("models", ["gpt"]))
    act(() => result.current.actions.setActivity("week"))
    act(() => result.current.actions.reset())
    expect(jest.mocked(trackConversationFiltered).mock.calls).toEqual([
      ["unread", 1],
      ["kind", 2],
      ["workspaceIds", 3],
      ["models", 4],
      ["activity", 5],
      ["reset", 0],
    ])
    expect(JSON.stringify(jest.mocked(trackConversationFiltered).mock.calls)).not.toContain("w1")
  })

  it("reports a preset application as one filter change", () => {
    const { result } = setup({
      filterPresets: [
        {
          id: "p1",
          name: "Unread",
          filters: { ...EMPTY_CONVERSATION_FILTERS, unread: true, pinned: true },
          createdAt: 1,
        },
      ],
    })
    act(() => result.current.actions.applyView("p1"))
    expect(trackConversationFiltered).toHaveBeenCalledWith("view", 2)
    act(() => result.current.actions.applyView("missing"))
    expect(trackConversationFiltered).toHaveBeenCalledTimes(1)
  })

  it("routes sort through the sidebar-settings save", () => {
    const { result, saveSidebarSettings } = setup()
    act(() => result.current.actions.setSortBy("title"))
    expect(saveSidebarSettings).toHaveBeenCalledWith({ sortBy: "title" })
  })

  it("saves the current state as a view and reports it back as active", () => {
    const { result, saveSidebarSettings, rerender } = setup()
    act(() => result.current.actions.toggle("pinned", true))
    let id: string | null = null
    act(() => {
      id = result.current.actions.saveView("  Pinned only ", ["filters"])
    })
    expect(id).toBe("id-1")
    expect(saveSidebarSettings).toHaveBeenCalledWith({
      views: [
        {
          id: "id-1",
          name: "Pinned only",
          createdAt: expect.any(Number),
          filters: { ...EMPTY_CONVERSATION_FILTERS, pinned: true },
        },
      ],
    })
    // The settings store echoes the write back through props.
    const saved = saveSidebarSettings.mock.calls[0][0] as ConversationSidebarSettings
    rerender({ sidebarSettings: saved })
    expect(result.current.views.filter((view) => !view.builtIn)).toHaveLength(1)
    expect(result.current.activeView?.id).toBe("id-1")
    expect(result.current.activeViewDrift).toEqual([])
  })

  it("pins only the ticked dimensions", () => {
    const { result, saveSidebarSettings } = setup({ sortBy: "title", groupBy: "agent" })
    act(() => {
      result.current.actions.saveView("Alphabetical", ["sortBy"])
    })
    expect(saveSidebarSettings).toHaveBeenCalledWith({
      views: [expect.objectContaining({ sortBy: "title" })],
    })
    const stored = (saveSidebarSettings.mock.calls[0][0] as ConversationSidebarSettings).views![0]!
    expect(stored.groupBy).toBeUndefined()
    expect(stored.filters).toBeUndefined()
  })

  it("refuses a blank name or a view that pins nothing", () => {
    const { result, saveSidebarSettings } = setup()
    let id: string | null = "x"
    act(() => {
      // Nothing narrows, so "filters" has nothing to pin.
      id = result.current.actions.saveView("Nothing", ["filters"])
    })
    expect(id).toBeNull()
    act(() => result.current.actions.toggle("unread", true))
    act(() => {
      id = result.current.actions.saveView("   ", ["filters"])
    })
    expect(id).toBeNull()
    expect(saveSidebarSettings).not.toHaveBeenCalled()
  })

  it("applies a view over both persistence faces, touching only what it pins", () => {
    const { result, saveSidebarSettings } = setup({
      views: [
        {
          id: "v1",
          name: "Unread first",
          createdAt: 1,
          filters: { unread: true },
          sortBy: "unread",
        },
        { id: "v2", name: "By agent", createdAt: 2, groupBy: "agent" },
      ],
    })
    // v2 says nothing about filters, so the ones the user set survive —
    // otherwise every grouping-only view would double as a filter reset.
    act(() => result.current.actions.toggle("pinned", true))
    act(() => result.current.actions.applyView("v2"))
    expect(useUIStore.getState().conversationFilters.pinned).toBe(true)
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({ groupBy: "agent" })

    act(() => result.current.actions.applyView("v1"))
    expect(useUIStore.getState().conversationFilters).toMatchObject({ unread: true, pinned: false })
    // The grouping v2 brought goes with it.
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({
      sortBy: "unread",
      groupBy: DEFAULT_CONVERSATION_GROUP_BY,
    })
  })

  it("reports drift on the view's own dimensions, and only those", () => {
    const { result, rerender } = setup({
      sortBy: "unread",
      groupBy: "workspace",
      views: [{ id: "v1", name: "Unread first", createdAt: 1, sortBy: "unread" }],
    })
    act(() => result.current.actions.applyView("v1"))
    expect(result.current.activeViewDrift).toEqual([])
    // Grouping is not this view's claim.
    rerender({
      sidebarSettings: {
        sortBy: "unread",
        groupBy: "agent",
        views: [{ id: "v1", name: "Unread first", createdAt: 1, sortBy: "unread" }],
      },
    })
    expect(result.current.activeViewDrift).toEqual([])
    // Sort is.
    rerender({
      sidebarSettings: {
        sortBy: "title",
        groupBy: "agent",
        views: [{ id: "v1", name: "Unread first", createdAt: 1, sortBy: "unread" }],
      },
    })
    expect(result.current.activeViewDrift).toEqual(["sortBy"])
  })

  it("re-captures exactly the dimensions a view already claims when updating it", () => {
    const views = [{ id: "v1", name: "Unread first", createdAt: 1, sortBy: "unread" as const }]
    const { result, saveSidebarSettings } = setup({ sortBy: "title", groupBy: "agent", views })
    act(() => result.current.actions.updateView("v1"))
    const stored = (saveSidebarSettings.mock.calls.at(-1)![0] as ConversationSidebarSettings)
      .views![0]!
    expect(stored.sortBy).toBe("title")
    // Updating "unread first" must not quietly start pinning the grouping too.
    expect(stored.groupBy).toBeUndefined()
  })

  it("puts every pinned dimension back on revert", () => {
    const views = [
      {
        id: "v1",
        name: "Unread first",
        createdAt: 1,
        filters: { unread: true },
        sortBy: "unread" as const,
      },
    ]
    const { result, saveSidebarSettings } = setup({ sortBy: "title", views })
    act(() => result.current.actions.applyView("v1"))
    act(() => result.current.actions.toggle("unread", false))
    act(() => result.current.actions.revertView())
    expect(useUIStore.getState().conversationFilters.unread).toBe(true)
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({ sortBy: "unread" })
  })

  it("puts the list back as it was on the way out of a view", () => {
    const views = [
      {
        id: "v1",
        name: "Unread first",
        createdAt: 1,
        filters: { unread: true },
        sortBy: "unread" as const,
      },
    ]
    const { result, saveSidebarSettings, settle } = setup({ sortBy: "title", views })
    act(() => result.current.actions.toggle("pinned", true))
    act(() => result.current.actions.applyView("v1"))
    settle()
    // Changed while in the view, and no part of it: that stays.
    act(() => result.current.actions.setGroupBy("agent"))
    settle()
    act(() => result.current.actions.leaveView())
    settle()
    expect(result.current.activeView).toBeUndefined()
    expect(useUIStore.getState().conversationFilters).toMatchObject({ unread: false, pinned: true })
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({ sortBy: "title" })
    expect(result.current.groupBy).toBe("agent")
  })

  it("goes back to before the first of two views picked faster than they are saved", () => {
    const { result, saveSidebarSettings, settle } = setup({ sortBy: "title", groupBy: "agent" })
    act(() => result.current.actions.applyView(BUILT_IN_VIEW_IDS.unread))
    // No echo yet: the settings on screen are still the ones from before.
    act(() => result.current.actions.applyView(BUILT_IN_VIEW_IDS.recentlyCreated))
    settle()
    expect(useUIStore.getState().conversationFilters.unread).toBe(false)
    act(() => result.current.actions.leaveView())
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({ sortBy: "title", groupBy: "agent" })
  })

  it("renames and deletes custom views", () => {
    const views = [
      { id: "v1", name: "Unread", createdAt: 1, filters: { unread: true } },
      { id: "v2", name: "Teams", createdAt: 2, filters: { kind: "team" as const } },
    ]
    const { result, saveSidebarSettings } = setup({ views })
    act(() => result.current.actions.renameView("v1", "Unread chats"))
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({
      views: [
        expect.objectContaining({ id: "v1", name: "Unread chats" }),
        expect.objectContaining({ id: "v2" }),
      ],
    })
    act(() => result.current.actions.removeView("v1"))
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({
      views: [expect.objectContaining({ id: "v2" })],
    })
  })

  it("hides a built-in view instead of deleting it, and can restore it", () => {
    // Built-ins are code, not data: deleting one would have nothing to delete.
    const { result, saveSidebarSettings } = setup()
    act(() => result.current.actions.removeView(BUILT_IN_VIEW_IDS.unread))
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({
      hiddenViewIds: [BUILT_IN_VIEW_IDS.unread],
    })
    act(() => result.current.actions.restoreView(BUILT_IN_VIEW_IDS.unread))
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({ hiddenViewIds: [] })
  })

  it("leaves the view when the one you are in is removed", () => {
    const views = [{ id: "v1", name: "Unread", createdAt: 1, filters: { unread: true } }]
    const { result } = setup({ views })
    act(() => result.current.actions.applyView("v1"))
    act(() => result.current.actions.removeView("v1"))
    expect(useUIStore.getState().activeConversationView).toBeNull()
    // Nothing on screen would say why the list was still narrowed.
    expect(useUIStore.getState().conversationFilters.unread).toBe(false)
  })

  describe("pinned views", () => {
    const views = [
      { id: "v1", name: "Unread", createdAt: 1, filters: { unread: true } },
      { id: "v2", name: "Teams", createdAt: 2, filters: { kind: "team" as const } },
    ]
    const pinnedIds = (result: ReturnType<typeof setup>["result"]) =>
      result.current.pinnedViews.map((view) => view.id)

    it("pins built-in and saved views in the order they were pinned", () => {
      const { result, settle } = setup({ views })
      expect(result.current.pinnedViews).toEqual([])
      act(() => result.current.actions.setViewPinned("v2", true))
      act(() => result.current.actions.setViewPinned(BUILT_IN_VIEW_IDS.unread, true))
      settle()
      expect(pinnedIds(result)).toEqual(["v2", BUILT_IN_VIEW_IDS.unread])
      act(() => result.current.actions.setViewPinned("v2", false))
      settle()
      expect(pinnedIds(result)).toEqual([BUILT_IN_VIEW_IDS.unread])
    })

    it("applies both of two moves made before the first one is saved", () => {
      const { result, settle, saveSidebarSettings } = setup({
        views,
        pinnedViewIds: ["v1", BUILT_IN_VIEW_IDS.unread, "v2"],
      })
      act(() => {
        result.current.actions.movePinnedView("v2", -1)
        result.current.actions.movePinnedView("v2", -1)
      })
      settle()
      expect(pinnedIds(result)).toEqual(["v2", "v1", BUILT_IN_VIEW_IDS.unread])
      saveSidebarSettings.mockClear()
      act(() => result.current.actions.movePinnedView("v2", -1))
      expect(saveSidebarSettings).not.toHaveBeenCalled()
    })

    it("saves a view and pins it in one write", () => {
      const { result, saveSidebarSettings, settle } = setup({ pinnedViewIds: ["v1"], views })
      act(() => result.current.actions.toggle("pinned", true))
      let id: string | null = null
      act(() => {
        id = result.current.actions.saveView("Mine", ["filters"], { pinned: true })
      })
      expect(saveSidebarSettings.mock.calls).toEqual([
        [{ views: [...views, expect.objectContaining({ id })], pinnedViewIds: ["v1", id] }],
      ])
      settle()
      // Leaving what was just saved clears the filters it was saved from.
      act(() => result.current.actions.leaveView())
      expect(useUIStore.getState().conversationFilters.pinned).toBe(false)
    })

    it("unpins what is deleted or hidden, in the same write", () => {
      const { result, saveSidebarSettings } = setup({
        views,
        pinnedViewIds: ["v1", BUILT_IN_VIEW_IDS.unread],
      })
      act(() => result.current.actions.removeView("v1"))
      expect(saveSidebarSettings).toHaveBeenLastCalledWith({
        views: [views[1]],
        pinnedViewIds: [BUILT_IN_VIEW_IDS.unread],
      })
      act(() => result.current.actions.removeView(BUILT_IN_VIEW_IDS.unread))
      expect(saveSidebarSettings).toHaveBeenLastCalledWith({
        hiddenViewIds: [BUILT_IN_VIEW_IDS.unread],
        pinnedViewIds: [],
      })
    })
  })

  it("merges one search axis at a time so flipping one never drops the others", () => {
    const { result, saveSidebarSettings } = setup({
      search: { workspace: "all", includeArchived: true, content: false },
    })
    act(() => result.current.actions.setSearchOptions({ content: true }))
    expect(saveSidebarSettings).toHaveBeenLastCalledWith({
      search: { workspace: "all", includeArchived: true, content: true },
    })
  })

  it("routes grouping through the sidebar-settings save", () => {
    const { result, saveSidebarSettings } = setup()
    act(() => result.current.actions.setGroupBy("agent"))
    expect(saveSidebarSettings).toHaveBeenCalledWith({ groupBy: "agent" })
  })

  it("suggests the dimensions the user has actually moved", () => {
    expect(setup().result.current.suggestedViewDimensions).toEqual([])
    const { result } = setup({ sortBy: "title", search: { content: true } })
    expect(result.current.suggestedViewDimensions).toEqual(["sortBy", "search"])
  })
})
