/** @jest-environment jsdom */
import { EMPTY_CONVERSATION_FILTERS } from "@/lib/chat/conversation-filters"
import { flushPendingPersistWrites } from "@/stores/persist-storage"
import { act, renderHook } from "@testing-library/react"
import { useMemberActivity, useMemberStatus, useUIStore, type SelectedGuild } from "./ui-store"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"

const RESET = {
  selectedGuild: { kind: "dm" } as SelectedGuild,
  memberStatus: {},
  memberActivity: {},
  scratchpadCollapsed: {},
  stopRequestedFor: {},
  pendingSettingsRequest: null,
  pendingCreateRequest: null,
  guildRailCollapsed: false,
  focusMode: null,
  statusBarCollapsed: false,
  webTitleBarEnabled: false,
  sidebarCollapsed: false,
  sidebarAutoCollapsed: false,
  sidebarAutoCollapseSuppressed: false,
  sidebarTeamsCollapsed: false,
  sidebarWidth: 256,
  channelListView: "active" as const,
  collapsedFolderIds: [] as string[],
  findOpen: false,
  predictionSetupHintHidden: false,
  followUpPresentation: "list" as const,
  runInspectBehavior: "auto" as const,
  runShowWhenIdle: false,
  runShowTtft: true,
  abovePromptCollapsed: false,
}

describe("useUIStore", () => {
  beforeEach(() => {
    useUIStore.persist.clearStorage()
    window.localStorage.clear()
    useUIStore.setState(RESET)
    flushPendingPersistWrites()
  })

  describe("selectedGuild", () => {
    it("defaults to direct messages", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.selectedGuild).toEqual({ kind: "dm" })
    })

    it("setSelectedGuild switches between dm / team / canvas", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setSelectedGuild({ kind: "team", teamId: "t1" }))
      expect(result.current.selectedGuild).toEqual({ kind: "team", teamId: "t1" })
      act(() => result.current.setSelectedGuild({ kind: "canvas" }))
      expect(result.current.selectedGuild).toEqual({ kind: "canvas" })
      act(() => result.current.setSelectedGuild({ kind: "dm" }))
      expect(result.current.selectedGuild).toEqual({ kind: "dm" })
    })

    it("bumps selectedGuildEpoch on every set", () => {
      const { result } = renderHook(() => useUIStore())
      const start = result.current.selectedGuildEpoch
      act(() => result.current.setSelectedGuild({ kind: "team", teamId: "t1" }))
      const afterFirst = result.current.selectedGuildEpoch
      expect(afterFirst).toBeGreaterThan(start)
      act(() => result.current.setSelectedGuild({ kind: "dm" }))
      expect(result.current.selectedGuildEpoch).toBeGreaterThan(afterFirst)
    })
  })

  describe("memberStatus", () => {
    it("setMemberStatus stores the status under the composite key", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setMemberStatus("ts1", "char-a", "thinking"))
      expect(result.current.memberStatus).toEqual({ "ts1::char-a": "thinking" })
    })

    it("clearMemberStatusFor removes only entries belonging to the given session", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => {
        result.current.setMemberStatus("ts1", "a", "thinking")
        result.current.setMemberStatus("ts1", "b", "errored")
        result.current.setMemberStatus("ts2", "c", "thinking")
      })
      act(() => result.current.clearMemberStatusFor("ts1"))
      expect(result.current.memberStatus).toEqual({ "ts2::c": "thinking" })
    })
  })

  describe("scratchpadCollapsed", () => {
    it("setScratchpadCollapsed records per-session collapse state", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setScratchpadCollapsed("ts1", true))
      act(() => result.current.setScratchpadCollapsed("ts2", false))
      expect(result.current.scratchpadCollapsed).toEqual({ ts1: true, ts2: false })
    })
  })

  describe("stop requests", () => {
    it("requestStopMember adds char id and dedupes repeated requests", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestStopMember("ts1", "a"))
      act(() => result.current.requestStopMember("ts1", "a")) // duplicate
      expect(result.current.stopRequestedFor).toEqual({ ts1: ["a"] })

      act(() => result.current.requestStopMember("ts1", "b"))
      expect(result.current.stopRequestedFor.ts1).toEqual(["a", "b"])
    })

    it("clearStopRequest filters out the char id", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => {
        result.current.requestStopMember("ts1", "a")
        result.current.requestStopMember("ts1", "b")
      })
      act(() => result.current.clearStopRequest("ts1", "a"))
      expect(result.current.stopRequestedFor).toEqual({ ts1: ["b"] })
    })

    it("clearStopRequest deletes the team-session key when the char list empties", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestStopMember("ts1", "only"))
      act(() => result.current.clearStopRequest("ts1", "only"))
      expect(result.current.stopRequestedFor).toEqual({})
    })

    it("clearStopRequest is a no-op when the team session is unknown", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.clearStopRequest("missing", "any"))
      expect(result.current.stopRequestedFor).toEqual({})
    })

    it("clearStopRequest is a no-op when the char id is not in the list", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestStopMember("ts1", "a"))
      const before = result.current.stopRequestedFor
      act(() => result.current.clearStopRequest("ts1", "ghost"))
      expect(result.current.stopRequestedFor).toEqual(before)
    })

    it("clearStopRequestsFor removes the team-session key, no-op when absent", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => {
        result.current.requestStopMember("ts1", "a")
        result.current.requestStopMember("ts2", "b")
      })
      act(() => result.current.clearStopRequestsFor("ts1"))
      expect(result.current.stopRequestedFor).toEqual({ ts2: ["b"] })

      // No-op for unknown
      act(() => result.current.clearStopRequestsFor("ts9"))
      expect(result.current.stopRequestedFor).toEqual({ ts2: ["b"] })
    })

    it("isStopRequested returns true / false / false for present / absent / unknown", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestStopMember("ts1", "a"))
      expect(result.current.isStopRequested("ts1", "a")).toBe(true)
      expect(result.current.isStopRequested("ts1", "ghost")).toBe(false)
      expect(result.current.isStopRequested("ts9", "a")).toBe(false)
    })
  })

  describe("pendingSettingsRequest", () => {
    it("defaults to null", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.pendingSettingsRequest).toBeNull()
    })

    it("requestOpenSettings increments the nonce and stores the tab", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestOpenSettings("api-key"))
      expect(result.current.pendingSettingsRequest).toEqual({
        tab: "api-key",
        nonce: 1,
      })

      act(() => result.current.requestOpenSettings("appearance"))
      expect(result.current.pendingSettingsRequest).toEqual({
        tab: "appearance",
        nonce: 2,
      })
    })

    it("requestOpenSettings without a tab still bumps the nonce", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestOpenSettings())
      expect(result.current.pendingSettingsRequest).toEqual({
        tab: undefined,
        nonce: 1,
      })
    })

    it("requestReportProblem stores the context and bumps the nonce; clear resets", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.pendingReportRequest).toBeNull()
      act(() => result.current.requestReportProblem({ surface: "tray" }))
      expect(result.current.pendingReportRequest).toEqual({
        context: { surface: "tray" },
        nonce: 1,
      })
      act(() => result.current.requestReportProblem({ surface: "chat", sessionId: "s1" }))
      expect(result.current.pendingReportRequest).toEqual({
        context: { surface: "chat", sessionId: "s1" },
        nonce: 2,
      })
      act(() => result.current.clearPendingReport())
      expect(result.current.pendingReportRequest).toBeNull()
    })

    it("clearPendingSettings resets the request to null", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestOpenSettings("data"))
      act(() => result.current.clearPendingSettings())
      expect(result.current.pendingSettingsRequest).toBeNull()
    })
  })

  describe("activeConversationView", () => {
    it("defaults to no view, and keeps what the view replaced across a reload", async () => {
      expect(useUIStore.getState().activeConversationView).toBeNull()
      const active = { id: "builtin:unread", origin: { sortBy: "recent" as const } }
      act(() => useUIStore.getState().setActiveConversationView(active))
      flushPendingPersistWrites()
      const saved = window.localStorage.getItem("cognia-ui")!
      act(() => useUIStore.getState().setActiveConversationView(null))
      expect(useUIStore.getState().activeConversationView).toBeNull()
      flushPendingPersistWrites()
      window.localStorage.setItem("cognia-ui", saved)
      await useUIStore.persist.rehydrate()
      expect(useUIStore.getState().activeConversationView).toEqual(active)
      // The store is shared across tests in this file and persists: leave it as
      // found so the partialize assertion below is not order-dependent.
      act(() => useUIStore.getState().setActiveConversationView(null))
    })
  })

  describe("persistence partialize", () => {
    it("restores the prediction setup hint opt-out after rehydration", async () => {
      useUIStore.getState().hidePredictionSetupHint()
      flushPendingPersistWrites()
      const saved = window.localStorage.getItem("cognia-ui")!
      expect(JSON.parse(saved).state.predictionSetupHintHidden).toBe(true)
      useUIStore.setState({ predictionSetupHintHidden: false })
      flushPendingPersistWrites()
      window.localStorage.setItem("cognia-ui", saved)
      await useUIStore.persist.rehydrate()
      expect(useUIStore.getState().predictionSetupHintHidden).toBe(true)
    })

    it("persists only the safe-to-restore fields", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => {
        result.current.setSelectedGuild({ kind: "team", teamId: "t1" })
        result.current.setScratchpadCollapsed("ts1", true)
        result.current.toggleGuildRail()
        result.current.setStatusBarCollapsed(true)
        result.current.setWebTitleBarEnabled(true)
        // Transient fields — must NOT appear in localStorage
        result.current.setMemberStatus("ts1", "a", "thinking")
        result.current.requestStopMember("ts1", "a")
        result.current.requestOpenSettings("data")
      })

      flushPendingPersistWrites()
      const raw = window.localStorage.getItem("cognia-ui")
      expect(raw).not.toBeNull()
      const parsed = JSON.parse(raw as string) as { state: Record<string, unknown> }
      expect(parsed.state).toEqual({
        scratchpadCollapsed: { ts1: true },
        predictionSetupHintHidden: false,
        followUpPresentation: "list",
        runInspectBehavior: "auto",
        runShowWhenIdle: false,
        runShowTtft: true,
        sidebarCollapsed: false,
        sidebarTeamsCollapsed: false,
        sidebarWidth: 256,
        sidebarPeekEnabled: true,
        sidebarSearchCollapsible: true,
        channelListView: "active",
        collapsedFolderIds: [],
        groupCollapseOverrides: {},
        conversationFilters: EMPTY_CONVERSATION_FILTERS,
        activeConversationView: null,
        guildRailCollapsed: true,
        statusBarCollapsed: true,
        webTitleBarEnabled: true,
      })
      // Transient fields explicitly excluded — the chat scope among them: a
      // run always starts in the direct scope (ADR-0270 §1).
      expect(parsed.state.selectedGuild).toBeUndefined()
      expect(parsed.state.memberStatus).toBeUndefined()
      expect(parsed.state.stopRequestedFor).toBeUndefined()
      expect(parsed.state.pendingSettingsRequest).toBeUndefined()
    })
  })

  describe("chat scope on a new run", () => {
    it("starts in the direct scope even when an earlier build saved another one", async () => {
      useUIStore.setState({ selectedGuild: { kind: "dm" } })
      window.localStorage.setItem(
        "cognia-ui",
        JSON.stringify({
          state: { selectedGuild: { kind: "team", teamId: "t1" }, sidebarWidth: 320 },
          version: 3,
        })
      )
      await act(async () => {
        await useUIStore.persist.rehydrate()
      })
      const { result } = renderHook(() => useUIStore())
      expect(result.current.selectedGuild).toEqual({ kind: "dm" })
      // The rest of the blob still restores.
      expect(result.current.sidebarWidth).toBe(320)
    })
  })

  describe("persisted state from an older version", () => {
    it("falls back to the defaults instead of carrying old chrome keys over", async () => {
      window.localStorage.setItem(
        "cognia-ui",
        JSON.stringify({
          state: { sidebarWidth: 320, guildRailCollapsed: true, statusBarCollapsed: true },
          version: 2,
        })
      )
      await act(async () => {
        await useUIStore.persist.rehydrate()
      })
      const { result } = renderHook(() => useUIStore())
      expect(result.current.sidebarWidth).toBe(256)
      expect(result.current.guildRailCollapsed).toBe(false)
      expect(result.current.statusBarCollapsed).toBe(false)
    })

    it("restores a current-version snapshot as written", async () => {
      window.localStorage.setItem(
        "cognia-ui",
        JSON.stringify({
          state: { sidebarWidth: 320, guildRailCollapsed: true, statusBarCollapsed: true },
          version: 3,
        })
      )
      await act(async () => {
        await useUIStore.persist.rehydrate()
      })
      const { result } = renderHook(() => useUIStore())
      expect(result.current.sidebarWidth).toBe(320)
      expect(result.current.guildRailCollapsed).toBe(true)
      expect(result.current.statusBarCollapsed).toBe(true)
    })
  })

  describe("webTitleBarEnabled", () => {
    it("defaults to false — the web shell starts bar-less — and sets", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.webTitleBarEnabled).toBe(false)
      act(() => result.current.setWebTitleBarEnabled(true))
      expect(result.current.webTitleBarEnabled).toBe(true)
      act(() => result.current.setWebTitleBarEnabled(false))
      expect(result.current.webTitleBarEnabled).toBe(false)
    })
  })

  describe("guildRailCollapsed", () => {
    it("defaults to false and toggles", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.guildRailCollapsed).toBe(false)
      act(() => result.current.toggleGuildRail())
      expect(result.current.guildRailCollapsed).toBe(true)
      act(() => result.current.toggleGuildRail())
      expect(result.current.guildRailCollapsed).toBe(false)
    })

    it("has no absolute setter — the View menu and the layout dropdown both toggle", () => {
      const { result } = renderHook(() => useUIStore())
      expect(
        (result.current as unknown as Record<string, unknown>).setGuildRailCollapsed
      ).toBeUndefined()
    })
  })

  describe("statusBarCollapsed", () => {
    it("defaults to false and toggles", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.statusBarCollapsed).toBe(false)
      act(() => result.current.toggleStatusBar())
      expect(result.current.statusBarCollapsed).toBe(true)
      act(() => result.current.toggleStatusBar())
      expect(result.current.statusBarCollapsed).toBe(false)
    })

    it("setStatusBarCollapsed sets the state directly", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setStatusBarCollapsed(true))
      expect(result.current.statusBarCollapsed).toBe(true)
      act(() => result.current.setStatusBarCollapsed(false))
      expect(result.current.statusBarCollapsed).toBe(false)
    })
  })

  describe("findOpen", () => {
    it("defaults closed and toggles via openFind/closeFind", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.findOpen).toBe(false)
      act(() => result.current.openFind())
      expect(result.current.findOpen).toBe(true)
      act(() => result.current.closeFind())
      expect(result.current.findOpen).toBe(false)
    })

    it("is not persisted to localStorage", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.openFind())
      flushPendingPersistWrites()
      const raw = window.localStorage.getItem("cognia-ui")
      const parsed = JSON.parse(raw as string) as { state: Record<string, unknown> }
      expect(parsed.state.findOpen).toBeUndefined()
    })
  })

  describe("sidebar behaviour preferences", () => {
    it("defaults both to on, which is the behaviour the rail was redesigned around", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.sidebarPeekEnabled).toBe(true)
      expect(result.current.sidebarSearchCollapsible).toBe(true)
    })

    it("switches each independently", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setSidebarPeekEnabled(false))
      expect(result.current.sidebarPeekEnabled).toBe(false)
      expect(result.current.sidebarSearchCollapsible).toBe(true)

      act(() => result.current.setSidebarSearchCollapsible(false))
      expect(result.current.sidebarSearchCollapsible).toBe(false)
      expect(result.current.sidebarPeekEnabled).toBe(false)
    })
  })

  describe("sidebarWidth", () => {
    it("defaults to 256 and clamps into [220, 420]", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.sidebarWidth).toBe(256)
      act(() => result.current.setSidebarWidth(300))
      expect(result.current.sidebarWidth).toBe(300)
      act(() => result.current.setSidebarWidth(9999))
      expect(result.current.sidebarWidth).toBe(420)
      act(() => result.current.setSidebarWidth(10))
      expect(result.current.sidebarWidth).toBe(220)
    })

    it("rounds fractional widths and rejects non-finite values", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setSidebarWidth(301.6))
      expect(result.current.sidebarWidth).toBe(302)
      act(() => result.current.setSidebarWidth(Number.NaN))
      expect(result.current.sidebarWidth).toBe(256)
    })
  })

  describe("channelListView", () => {
    it("defaults to active and switches", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.channelListView).toBe("active")
      act(() => result.current.setChannelListView("archived"))
      expect(result.current.channelListView).toBe("archived")
      act(() => result.current.setChannelListView("active"))
      expect(result.current.channelListView).toBe("active")
    })
  })

  describe("pendingConversationReveal", () => {
    it("holds the conversation the list still has to show, and lets go", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.pendingConversationReveal).toBeNull()
      act(() => result.current.requestConversationReveal("s1"))
      expect(result.current.pendingConversationReveal).toBe("s1")
      act(() => result.current.clearConversationReveal())
      expect(result.current.pendingConversationReveal).toBeNull()
    })

    it("no-ops a clear when nothing is pending, so consumers can call it freely", () => {
      act(() => useUIStore.getState().clearConversationReveal())
      const before = useUIStore.getState()
      act(() => useUIStore.getState().clearConversationReveal())
      expect(useUIStore.getState()).toBe(before)
    })
  })

  describe("groupCollapseOverrides", () => {
    it("records an explicit choice in both directions", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.groupCollapseOverrides).toEqual({})
      // A tri-state: absent means "use the default", which is not uniform —
      // every workspace but the active one starts collapsed.
      act(() => result.current.setGroupCollapsed("workspace:w1", false))
      expect(result.current.groupCollapseOverrides).toEqual({ "workspace:w1": false })
      act(() => result.current.setGroupCollapsed("workspace:w1", true))
      expect(result.current.groupCollapseOverrides).toEqual({ "workspace:w1": true })
    })

    it("no-ops when the value already matches", () => {
      act(() => useUIStore.getState().setGroupCollapsed("agent:a1", true))
      const before = useUIStore.getState().groupCollapseOverrides
      act(() => useUIStore.getState().setGroupCollapsed("agent:a1", true))
      expect(useUIStore.getState().groupCollapseOverrides).toBe(before)
    })
  })

  describe("conversationFilters", () => {
    it("starts unfiltered", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.conversationFilters).toEqual(EMPTY_CONVERSATION_FILTERS)
    })

    it("normalizes a partial write into the complete shape", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setConversationFilters({ unread: true }))
      expect(result.current.conversationFilters).toEqual({
        ...EMPTY_CONVERSATION_FILTERS,
        unread: true,
      })
    })

    it("degrades an unknown kind to 'all' rather than hiding every row", () => {
      const { result } = renderHook(() => useUIStore())
      act(() =>
        result.current.setConversationFilters({
          kind: "nonsense",
        } as unknown as Parameters<typeof result.current.setConversationFilters>[0])
      )
      expect(result.current.conversationFilters.kind).toBe("all")
    })

    it("resetConversationFilters clears every facet", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setConversationFilters({ unread: true, pinned: true, kind: "team" }))
      act(() => result.current.resetConversationFilters())
      expect(result.current.conversationFilters).toEqual(EMPTY_CONVERSATION_FILTERS)
    })

    it("normalizes a corrupt persisted blob on rehydrate", async () => {
      window.localStorage.setItem(
        "cognia-ui",
        JSON.stringify({
          state: { conversationFilters: { unread: "yes", kind: "team" } },
          version: 3,
        })
      )
      await act(async () => {
        await useUIStore.persist.rehydrate()
      })
      expect(useUIStore.getState().conversationFilters).toEqual({
        ...EMPTY_CONVERSATION_FILTERS,
        // A non-boolean is not "on" — a filter nobody set must not hide rows.
        unread: false,
        kind: "team",
      })
    })
  })

  describe("collapsedFolderIds", () => {
    it("toggleCollapsedFolder adds then removes an id", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.collapsedFolderIds).toEqual([])
      act(() => result.current.toggleCollapsedFolder("f1"))
      expect(result.current.collapsedFolderIds).toEqual(["f1"])
      act(() => result.current.toggleCollapsedFolder("f2"))
      expect(result.current.collapsedFolderIds).toEqual(["f1", "f2"])
      act(() => result.current.toggleCollapsedFolder("f1"))
      expect(result.current.collapsedFolderIds).toEqual(["f2"])
    })

    it("setCollapsedFolders replaces the whole set", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setCollapsedFolders(["a", "b"]))
      expect(result.current.collapsedFolderIds).toEqual(["a", "b"])
      act(() => result.current.setCollapsedFolders([]))
      expect(result.current.collapsedFolderIds).toEqual([])
    })
  })

  describe("pendingCreateRequest", () => {
    it("defaults to null", () => {
      const { result } = renderHook(() => useUIStore())
      expect(result.current.pendingCreateRequest).toBeNull()
    })

    it("requestCreate bumps the nonce per call", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestCreate("workflow"))
      expect(result.current.pendingCreateRequest).toEqual({
        kind: "workflow",
        nonce: 1,
      })
      act(() => result.current.requestCreate("workflow"))
      expect(result.current.pendingCreateRequest).toEqual({
        kind: "workflow",
        nonce: 2,
      })
      act(() => result.current.requestCreate("agentTeam"))
      expect(result.current.pendingCreateRequest).toEqual({
        kind: "agentTeam",
        nonce: 3,
      })
    })

    it("clearPendingCreate resets to null", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestCreate("agentTeam"))
      act(() => result.current.clearPendingCreate())
      expect(result.current.pendingCreateRequest).toBeNull()
    })

    it("is not persisted across reloads", () => {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.requestCreate("workflow"))
      flushPendingPersistWrites()
      const raw = window.localStorage.getItem("cognia-ui")
      expect(raw).not.toBeNull()
      const parsed = JSON.parse(raw as string) as { state: Record<string, unknown> }
      expect(parsed.state.pendingCreateRequest).toBeUndefined()
    })
  })
})

describe("plugin event dispatch — onSidebarToggle", () => {
  beforeEach(() => {
    useUIStore.persist.clearStorage()
    window.localStorage.clear()
    useUIStore.setState(RESET)
    flushPendingPersistWrites()
  })

  it("toggleSidebar dispatches the negated visibility through getPluginEventHooks", () => {
    const spy = jest
      .spyOn(getPluginEventHooks(), "dispatchSidebarToggle")
      .mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useUIStore())
      // Default sidebarCollapsed === false → toggle makes it collapsed === true → visible === false
      act(() => result.current.toggleSidebar())
      expect(spy).toHaveBeenLastCalledWith(false)
      // Toggle back: collapsed === false → visible === true
      act(() => result.current.toggleSidebar())
      expect(spy).toHaveBeenLastCalledWith(true)
    } finally {
      spy.mockRestore()
    }
  })

  it("setSidebarCollapsed dispatches once with the inverted boolean", () => {
    const spy = jest
      .spyOn(getPluginEventHooks(), "dispatchSidebarToggle")
      .mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useUIStore())
      act(() => result.current.setSidebarCollapsed(true))
      expect(spy).toHaveBeenLastCalledWith(false)
      act(() => result.current.setSidebarCollapsed(false))
      expect(spy).toHaveBeenLastCalledWith(true)
    } finally {
      spy.mockRestore()
    }
  })
})

describe("useMemberStatus selector", () => {
  beforeEach(() => {
    useUIStore.persist.clearStorage()
    window.localStorage.clear()
    useUIStore.setState(RESET)
    flushPendingPersistWrites()
  })

  it("returns 'idle' when teamSessionId is null", () => {
    const { result } = renderHook(() => useMemberStatus(null, "anyone"))
    expect(result.current).toBe("idle")
  })

  it("returns 'idle' when no status is recorded for that pair", () => {
    const { result } = renderHook(() => useMemberStatus("ts1", "ghost"))
    expect(result.current).toBe("idle")
  })

  it("returns the recorded status when present", () => {
    act(() => useUIStore.getState().setMemberStatus("ts1", "char-a", "errored"))
    const { result } = renderHook(() => useMemberStatus("ts1", "char-a"))
    expect(result.current).toBe("errored")
  })
})

describe("member activity", () => {
  beforeEach(() => {
    useUIStore.persist.clearStorage()
    window.localStorage.clear()
    useUIStore.setState(RESET)
    flushPendingPersistWrites()
  })

  it("stores one string per member, drops it on null, and keeps identity on a repeat", () => {
    act(() => useUIStore.getState().setMemberActivity("ts1", "a", "Read · foo.ts"))
    const { result } = renderHook(() => useMemberActivity("ts1", "a"))
    expect(result.current).toBe("Read · foo.ts")
    const before = useUIStore.getState()
    act(() => useUIStore.getState().setMemberActivity("ts1", "a", "Read · foo.ts"))
    expect(useUIStore.getState()).toBe(before)
    act(() => useUIStore.getState().setMemberActivity("ts1", "a", null))
    expect(useUIStore.getState().memberActivity).toEqual({})
    expect(renderHook(() => useMemberActivity(null, "a")).result.current).toBeNull()
  })

  it("is cleared with the member status of the same room only", () => {
    act(() => {
      useUIStore.getState().setMemberActivity("ts1", "a", "Bash · pnpm test")
      useUIStore.getState().setMemberActivity("ts2", "a", "Grep · x")
      useUIStore.getState().clearMemberStatusFor("ts1")
    })
    expect(useUIStore.getState().memberActivity).toEqual({ "ts2::a": "Grep · x" })
  })

  it("is transient: never persisted", () => {
    act(() => useUIStore.getState().setMemberActivity("ts1", "a", "Read · a"))
    const raw = window.localStorage.getItem("cognia-ui") ?? ""
    expect(raw).not.toContain("memberActivity")
  })
})

describe("sidebar auto-fold (ADR-0214 D5)", () => {
  beforeEach(() => {
    useUIStore.persist.clearStorage()
    window.localStorage.clear()
    useUIStore.setState(RESET)
    flushPendingPersistWrites()
  })

  function persistedCollapsed(): unknown {
    flushPendingPersistWrites()
    const raw = window.localStorage.getItem("cognia-ui")
    return raw
      ? (JSON.parse(raw) as { state: Record<string, unknown> }).state.sidebarCollapsed
      : null
  }

  describe("focus mode", () => {
    it("folds the list and gives it back as it stood", () => {
      act(() => useUIStore.getState().toggleFocusMode())
      expect(useUIStore.getState()).toMatchObject({
        sidebarCollapsed: true,
        focusMode: { sidebarCollapsed: false },
      })
      act(() => useUIStore.getState().toggleFocusMode())
      expect(useUIStore.getState()).toMatchObject({ sidebarCollapsed: false, focusMode: null })

      act(() => useUIStore.getState().setSidebarCollapsed(true))
      act(() => useUIStore.getState().toggleFocusMode())
      act(() => useUIStore.getState().toggleFocusMode())
      expect(useUIStore.getState()).toMatchObject({ sidebarCollapsed: true, focusMode: null })
    })

    it("does not persist the fold it borrows", () => {
      act(() => useUIStore.getState().toggleFocusMode())
      expect(persistedCollapsed()).toBe(false)
      expect(window.localStorage.getItem("cognia-ui") ?? "").not.toContain("focusMode")
    })

    it("ends when the list is asked for", () => {
      act(() => useUIStore.getState().toggleFocusMode())
      act(() => useUIStore.getState().toggleSidebar())
      expect(useUIStore.getState()).toMatchObject({ sidebarCollapsed: false, focusMode: null })
    })

    it("ends when the rail is asked for, which then shows even where it was switched off", () => {
      useUIStore.setState({ guildRailCollapsed: true })
      act(() => useUIStore.getState().toggleFocusMode())
      act(() => useUIStore.getState().toggleGuildRail())
      expect(useUIStore.getState()).toMatchObject({
        guildRailCollapsed: false,
        sidebarCollapsed: false,
        focusMode: null,
      })
    })
  })

  it("folds an open sidebar without persisting the fold", () => {
    act(() => useUIStore.getState().autoCollapseSidebar())
    expect(useUIStore.getState()).toMatchObject({
      sidebarCollapsed: true,
      sidebarAutoCollapsed: true,
    })
    expect(persistedCollapsed()).toBe(false)
    const raw = window.localStorage.getItem("cognia-ui") ?? ""
    expect(raw).not.toContain("sidebarAutoCollapsed")
    expect(raw).not.toContain("sidebarAutoCollapseSuppressed")
  })

  it("never takes over a sidebar the user folded, and releases only its own fold", () => {
    act(() => useUIStore.getState().setSidebarCollapsed(true))
    act(() => useUIStore.getState().autoCollapseSidebar())
    expect(useUIStore.getState().sidebarAutoCollapsed).toBe(false)
    act(() => useUIStore.getState().releaseSidebarAutoCollapse())
    expect(useUIStore.getState().sidebarCollapsed).toBe(true)
    expect(persistedCollapsed()).toBe(true)
  })

  it("unfolds when the row has room again", () => {
    act(() => useUIStore.getState().autoCollapseSidebar())
    act(() => useUIStore.getState().releaseSidebarAutoCollapse())
    expect(useUIStore.getState()).toMatchObject({
      sidebarCollapsed: false,
      sidebarAutoCollapsed: false,
    })
  })

  it("treats re-opening a borrowed fold as a refusal until the row has room", () => {
    act(() => useUIStore.getState().autoCollapseSidebar())
    act(() => useUIStore.getState().toggleSidebar())
    expect(useUIStore.getState()).toMatchObject({
      sidebarCollapsed: false,
      sidebarAutoCollapsed: false,
      sidebarAutoCollapseSuppressed: true,
    })
    act(() => useUIStore.getState().autoCollapseSidebar())
    expect(useUIStore.getState().sidebarCollapsed).toBe(false)
    // Room returned: the next squeeze may fold again.
    act(() => useUIStore.getState().releaseSidebarAutoCollapse())
    expect(useUIStore.getState().sidebarAutoCollapseSuppressed).toBe(false)
    act(() => useUIStore.getState().autoCollapseSidebar())
    expect(useUIStore.getState().sidebarAutoCollapsed).toBe(true)
  })

  it("lets the user keep a borrowed fold as their own", () => {
    act(() => useUIStore.getState().autoCollapseSidebar())
    act(() => useUIStore.getState().setSidebarCollapsed(true))
    expect(useUIStore.getState()).toMatchObject({
      sidebarCollapsed: true,
      sidebarAutoCollapsed: false,
      sidebarAutoCollapseSuppressed: false,
    })
    expect(persistedCollapsed()).toBe(true)
  })

  it("tells plugins the sidebar's visibility changed", () => {
    const spy = jest
      .spyOn(getPluginEventHooks(), "dispatchSidebarToggle")
      .mockImplementation(() => {})
    try {
      act(() => useUIStore.getState().autoCollapseSidebar())
      expect(spy).toHaveBeenLastCalledWith(false)
      act(() => useUIStore.getState().releaseSidebarAutoCollapse())
      expect(spy).toHaveBeenLastCalledWith(true)
    } finally {
      spy.mockRestore()
    }
  })

  it("caps scratchpadCollapsed and groupCollapseOverrides and short-circuits no-op writes", () => {
    const ui = useUIStore.getState()
    for (let i = 0; i < 210; i += 1) {
      ui.setScratchpadCollapsed(`ses-${i}`, true)
      ui.setGroupCollapsed(`grp-${i}`, true)
    }
    expect(Object.keys(useUIStore.getState().scratchpadCollapsed)).toHaveLength(200)
    expect(Object.keys(useUIStore.getState().groupCollapseOverrides)).toHaveLength(200)

    const before = useUIStore.getState()
    ui.setScratchpadCollapsed("ses-209", true)
    ui.setSidebarWidth(before.sidebarWidth)
    ui.clearMemberStatusFor("never-existed")
    expect(useUIStore.getState()).toBe(before)
  })
})
