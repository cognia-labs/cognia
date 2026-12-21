import {
  CONTEXT_WORKBENCH_LAYOUT_MAX_AGE_MS,
  NAMED_WORKBENCH_LAYOUT_LIMIT,
  createContextWorkbenchStoreForTesting,
  normalizeNamedLayouts,
  pruneByLastUsed,
  pruneContextWorkbenchLayouts,
  useContextWorkbenchStore,
  visibleContextPanelIds,
  type ContextWorkbenchLayout,
} from "./context-workbench-store"

describe("context workbench layout store", () => {
  it("isolates state by instance and resource key", () => {
    const store = createContextWorkbenchStoreForTesting()
    const first = "window-a::canvas:doc-1"
    const second = "window-b::canvas:doc-1"

    store.getState().activatePanel(first, "comments", "wide", true)

    expect(store.getState().layouts[first]).toMatchObject({
      activePanelId: "comments",
      mode: "wide",
      userPinned: true,
    })
    expect(store.getState().layouts[second]).toBeUndefined()
  })

  it("queues automatic reveals while pinned and lets explicit navigation switch independently", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::workflow:wf-1"

    expect(store.getState().smartReveal(key, "inspect", "wide")).toBe(true)
    store.getState().navigatePanel(key, "ai", "narrow")
    store.getState().setUserPinned(key, true)
    expect(store.getState().smartReveal(key, "inspect", "wide")).toBe(false)
    expect(store.getState().layouts[key]).toMatchObject({
      activePanelId: "ai",
      pendingPanelIds: ["inspect"],
      userPinned: true,
    })

    store.getState().navigatePanel(key, "review", "focus")
    expect(store.getState().layouts[key]).toMatchObject({
      activePanelId: "review",
      mode: "focus",
      pendingPanelIds: ["inspect"],
      userPinned: true,
    })
  })

  it("tracks first activation and clamps persisted width", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::artifact:a-1"
    store.getState().activatePanel(key, "review", "wide", false)
    store.getState().activatePanel(key, "review", "wide", false)
    store.getState().setWidth(key, 2000)

    expect(store.getState().layouts[key]?.activatedPanelIds).toEqual(["review"])
    expect(store.getState().layouts[key]?.width).toBe(960)
  })

  it("updates mode, pin state, minimum width, and removes a scope", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::project:p:r:a.ts"

    store.getState().setMode(key, "focus")
    store.getState().setUserPinned(key, true)
    store.getState().setWidth(key, 20)
    expect(store.getState().layouts[key]).toMatchObject({
      mode: "focus",
      userPinned: true,
      width: 240,
    })

    store.getState().removeScope(key)
    expect(store.getState().layouts[key]).toBeUndefined()
  })

  it("falls back deterministically when an active panel becomes unavailable", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::canvas:doc-1"
    store.getState().navigatePanel(key, "plugin:removed", "wide")
    store.getState().setUserPinned(key, true)
    store.getState().smartReveal(key, "review", "wide")

    store.getState().reconcilePanels(key, ["comments", "review"], "comments")

    expect(store.getState().layouts[key]).toMatchObject({
      activePanelId: "comments",
      mode: "wide",
      userPinned: false,
      pendingPanelIds: ["review"],
    })
  })

  it("retains at most 200 recent scopes and evicts entries unused for 30 days", () => {
    const now = Date.UTC(2026, 6, 18)
    const layouts = Object.fromEntries(
      Array.from({ length: 205 }, (_, index) => [
        `scope-${index}`,
        {
          mode: "narrow" as const,
          width: 360,
          panelWidths: {},
          activePanelId: null,
          userPinned: false,
          activatedPanelIds: [],
          pendingPanelIds: [],
          lastUsedAt: now - index,
          splitPanelId: null,
          splitRatio: 50,
        },
      ])
    )
    layouts.stale = {
      ...layouts["scope-0"]!,
      lastUsedAt: now - CONTEXT_WORKBENCH_LAYOUT_MAX_AGE_MS - 1,
    }

    const pruned = pruneContextWorkbenchLayouts(layouts, now)

    expect(Object.keys(pruned)).toHaveLength(200)
    expect(pruned.stale).toBeUndefined()
    expect(pruned["scope-0"]).toBeDefined()
    expect(pruned["scope-204"]).toBeUndefined()
  })

  it("records the panels a scope resolved, for the dock strip, without persisting them (C06)", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::session:s1"
    store.getState().reconcilePanels(key, ["new-tab", "artifacts"], "new-tab")
    const recorded = store.getState().availablePanelIds[key]
    expect(recorded).toEqual(["new-tab", "artifacts"])

    // The same set again keeps the identity, so subscribers do not re-render.
    store.getState().reconcilePanels(key, ["new-tab", "artifacts"], "new-tab")
    expect(store.getState().availablePanelIds[key]).toBe(recorded)
    store.getState().reconcilePanels(key, ["artifacts"], "artifacts")
    expect(store.getState().availablePanelIds[key]).toEqual(["artifacts"])

    const written = useContextWorkbenchStore.persist.getOptions().partialize?.({
      ...useContextWorkbenchStore.getState(),
      availablePanelIds: { [key]: ["artifacts"] },
    }) as Record<string, unknown>
    expect(written).not.toHaveProperty("availablePanelIds")
  })

  it("never persists the focus takeover, in or out", () => {
    const options = useContextWorkbenchStore.persist.getOptions()
    const focused: Record<string, ContextWorkbenchLayout> = {
      "window-a::canvas:doc-1": {
        mode: "focus",
        width: 360,
        panelWidths: {},
        activePanelId: "comments",
        userPinned: false,
        activatedPanelIds: ["comments"],
        pendingPanelIds: [],
        lastUsedAt: Date.now(),
        splitPanelId: null,
        splitRatio: 50,
      },
    }

    // Writing out: a reload must not come back covering the whole window —
    // least of all when the user collapsed the dock on the way out.
    const written = options.partialize?.({
      ...useContextWorkbenchStore.getState(),
      layouts: focused,
    }) as { layouts: Record<string, ContextWorkbenchLayout> }
    expect(written.layouts["window-a::canvas:doc-1"]).toMatchObject({
      mode: "narrow",
      activePanelId: "comments",
    })

    // Reading back: snapshots written before this rule still have to recover.
    const merged = options.merge?.(
      { layouts: focused, sessionOverrides: {} },
      useContextWorkbenchStore.getState()
    ) as { layouts: Record<string, ContextWorkbenchLayout> }
    expect(merged.layouts["window-a::canvas:doc-1"]?.mode).toBe("narrow")
  })

  it("keeps focus live in memory for as long as the user holds it", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::canvas:doc-1"
    store.getState().navigatePanel(key, "comments", "narrow")

    store.getState().setMode(key, "focus")
    expect(store.getState().layouts[key]?.mode).toBe("focus")
    store.getState().setWidth(key, 500)
    expect(store.getState().layouts[key]?.mode).toBe("focus")
  })

  it("records a session-scoped activation without touching the visible panel or width", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::session:s-1"

    store.getState().navigatePanel(key, "comments", "narrow")
    store.getState().setWidth(key, 500, "comments")
    store.getState().markPanelActivated(key, "browser")

    expect(store.getState().layouts[key]).toMatchObject({
      activePanelId: "comments",
      width: 500,
      activatedPanelIds: ["comments", "browser"],
    })

    // Idempotent — a second call for an already-recorded panel is a no-op.
    const before = store.getState().layouts
    store.getState().markPanelActivated(key, "browser")
    expect(store.getState().layouts).toBe(before)
  })

  describe("per-panel width memory", () => {
    it("does not record a width when the caller names no panel", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::canvas:doc-1"
      store.getState().navigatePanel(key, "comments", "narrow")
      store.getState().setWidth(key, 500)

      expect(store.getState().layouts[key]?.width).toBe(500)
      expect(store.getState().layouts[key]?.panelWidths).toEqual({})
    })

    it("restores the width the user dragged to for that panel when it comes back", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::canvas:doc-1"

      store.getState().navigatePanel(key, "comments", "narrow")
      store.getState().setWidth(key, 500, "comments")
      store.getState().navigatePanel(key, "inspect", "narrow")
      store.getState().setWidth(key, 700, "inspect")

      expect(store.getState().layouts[key]?.width).toBe(700)

      store.getState().navigatePanel(key, "comments", "narrow")
      expect(store.getState().layouts[key]?.width).toBe(500)
      expect(store.getState().layouts[key]?.panelWidths).toEqual({
        comments: 500,
        inspect: 700,
      })
    })

    it("leaves the live width alone for a panel that was never dragged", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::canvas:doc-1"

      store.getState().navigatePanel(key, "comments", "narrow")
      store.getState().setWidth(key, 620, "comments")
      store.getState().navigatePanel(key, "review", "narrow")

      expect(store.getState().layouts[key]?.width).toBe(620)
    })

    it("restores through every reveal route, including a plugin smartReveal", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::artifact:a-1"

      store.getState().activatePanel(key, "demo:panel", "narrow")
      store.getState().setWidth(key, 480, "demo:panel")
      store.getState().navigatePanel(key, "review", "narrow")
      store.getState().setWidth(key, 320, "review")

      expect(store.getState().smartReveal(key, "demo:panel", "narrow")).toBe(true)
      expect(store.getState().layouts[key]?.width).toBe(480)
    })

    it("does not restore a width for a reveal that was queued behind a pin", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::artifact:a-1"

      store.getState().navigatePanel(key, "demo:panel", "narrow")
      store.getState().setWidth(key, 480, "demo:panel")
      store.getState().navigatePanel(key, "review", "narrow")
      store.getState().setWidth(key, 320, "review")
      store.getState().setUserPinned(key, true)

      expect(store.getState().smartReveal(key, "demo:panel", "narrow")).toBe(false)
      // The pinned surface stayed on `review`, so its width must stay too.
      expect(store.getState().layouts[key]?.width).toBe(320)
      expect(store.getState().layouts[key]?.pendingPanelIds).toEqual(["demo:panel"])
    })

    it("restores the fallback panel's width when the active one disappears", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::canvas:doc-1"

      store.getState().navigatePanel(key, "comments", "narrow")
      store.getState().setWidth(key, 500, "comments")
      store.getState().navigatePanel(key, "demo:panel", "narrow")
      store.getState().setWidth(key, 800, "demo:panel")

      // The plugin behind `demo:panel` is disabled — reconcile hands the scope
      // back to `comments`, which has a remembered width of its own.
      store.getState().reconcilePanels(key, ["comments"], "comments")
      expect(store.getState().layouts[key]?.width).toBe(500)
    })

    it("leaves the width alone on a reconcile that does not change the active panel", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::canvas:doc-1"

      store.getState().navigatePanel(key, "comments", "narrow")
      store.getState().setWidth(key, 500, "comments")
      // A width the user dragged *after* the memory was written must not be
      // reverted by the reconcile that runs on every mount.
      store.getState().setWidth(key, 640)
      store.getState().reconcilePanels(key, ["comments", "review"], "comments")
      expect(store.getState().layouts[key]?.width).toBe(640)
    })

    it("stores the clamped width, so an out-of-bounds drag cannot be replayed later", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::canvas:doc-1"

      store.getState().navigatePanel(key, "comments", "narrow")
      store.getState().setWidth(key, 5000, "comments")
      expect(store.getState().layouts[key]?.panelWidths.comments).toBe(960)

      store.getState().setWidth(key, 10, "comments")
      expect(store.getState().layouts[key]?.panelWidths.comments).toBe(240)
    })

    it("re-clamps and sanitises widths restored from disk", () => {
      const now = Date.now()
      const pruned = pruneContextWorkbenchLayouts(
        {
          "window-a::canvas:doc-1": {
            mode: "narrow",
            width: 360,
            // Out-of-range and non-numeric entries are what a bounds change or a
            // hand-edited localStorage snapshot actually looks like.
            panelWidths: { comments: 5000, inspect: 10, broken: "wide" as unknown as number },
            activePanelId: "comments",
            userPinned: false,
            activatedPanelIds: ["comments"],
            pendingPanelIds: [],
            lastUsedAt: now,
            splitPanelId: null,
            splitRatio: 50,
          },
        },
        now
      )
      expect(pruned["window-a::canvas:doc-1"]?.panelWidths).toEqual({
        comments: 960,
        inspect: 240,
      })
    })

    it("defaults panelWidths for a layout persisted before the field existed", () => {
      const now = Date.now()
      const legacy = {
        "window-a::canvas:doc-1": {
          mode: "narrow" as const,
          width: 360,
          activePanelId: "comments",
          userPinned: false,
          activatedPanelIds: ["comments"],
          pendingPanelIds: [],
          lastUsedAt: now,
        } as unknown as ContextWorkbenchLayout,
      }
      expect(
        pruneContextWorkbenchLayouts(legacy, now)["window-a::canvas:doc-1"]?.panelWidths
      ).toEqual({})
    })
  })

  it("persists and clears an explicit resource-session reassociation", () => {
    const store = createContextWorkbenchStoreForTesting()
    store.getState().setSessionOverride("project:p:r:new.ts", "old-session")
    expect(store.getState().sessionOverrides["project:p:r:new.ts"]).toBe("old-session")
    store.getState().setSessionOverride("project:p:r:new.ts", null)
    expect(store.getState().sessionOverrides["project:p:r:new.ts"]).toBeUndefined()
  })

  describe("vertical split", () => {
    /** A scope already showing `comments` in wide mode — the state a split starts from. */
    function splitReadyStore(key = "window-a::canvas:doc-1") {
      const store = createContextWorkbenchStoreForTesting()
      store.getState().navigatePanel(key, "comments", "wide")
      return { store, key }
    }

    it("refuses to split onto the panel already in front", () => {
      const { store, key } = splitReadyStore()
      expect(store.getState().activateSplit(key, "comments")).toBe(false)
      expect(store.getState().layouts[key]?.splitPanelId).toBeNull()
    })

    it("refuses to split a scope that has no panel in front yet", () => {
      const store = createContextWorkbenchStoreForTesting()
      expect(store.getState().activateSplit("window-a::canvas:doc-1", "review")).toBe(false)
    })

    it("refuses to split in narrow, and accepts once the mode has room", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::canvas:doc-1"
      store.getState().navigatePanel(key, "comments", "narrow")

      expect(store.getState().activateSplit(key, "review")).toBe(false)

      store.getState().setMode(key, "wide")
      expect(store.getState().activateSplit(key, "review")).toBe(true)
      expect(store.getState().layouts[key]?.splitPanelId).toBe("review")
    })

    it("records the split panel as activated so the renderer will mount it", () => {
      const { store, key } = splitReadyStore()
      store.getState().activateSplit(key, "review")

      // The renderer's mount gate reads `activatedPanelIds`; without this the
      // second pane would be present in the layout and empty on screen.
      expect(store.getState().layouts[key]?.activatedPanelIds).toEqual(["comments", "review"])
    })

    it("clamps a hand-written ratio on read and replaces a non-finite one", () => {
      const now = Date.UTC(2026, 6, 18)
      const base = {
        mode: "wide" as const,
        width: 360,
        panelWidths: {},
        activePanelId: "comments",
        userPinned: false,
        activatedPanelIds: ["comments"],
        pendingPanelIds: [],
        lastUsedAt: now,
        splitPanelId: null,
      }
      const pruned = pruneContextWorkbenchLayouts(
        {
          low: { ...base, splitRatio: 5 },
          high: { ...base, splitRatio: 95 },
          nan: { ...base, splitRatio: Number.NaN },
          text: { ...base, splitRatio: "wide" as unknown as number },
        },
        now
      )

      expect(pruned.low?.splitRatio).toBe(20)
      expect(pruned.high?.splitRatio).toBe(80)
      expect(pruned.nan?.splitRatio).toBe(50)
      expect(pruned.text?.splitRatio).toBe(50)
    })

    it("drops a persisted split that names the panel already in front", () => {
      const now = Date.UTC(2026, 6, 18)
      const pruned = pruneContextWorkbenchLayouts(
        {
          "window-a::canvas:doc-1": {
            mode: "wide",
            width: 360,
            panelWidths: {},
            activePanelId: "comments",
            userPinned: false,
            activatedPanelIds: ["comments"],
            pendingPanelIds: [],
            lastUsedAt: now,
            splitPanelId: "comments",
            splitRatio: 50,
          },
        },
        now
      )

      expect(pruned["window-a::canvas:doc-1"]?.splitPanelId).toBeNull()
    })

    it("closes the split when the mode goes narrow and keeps it while collapsed", () => {
      const { store, key } = splitReadyStore()
      store.getState().activateSplit(key, "review")

      // Collapse hides the body; it does not rearrange it. `railOnly` hosts
      // never write mode at all, so closing here would make one of the two
      // collapse routes destructive and the other not.
      store.getState().setMode(key, "collapsed")
      expect(store.getState().layouts[key]?.splitPanelId).toBe("review")

      store.getState().setMode(key, "narrow")
      expect(store.getState().layouts[key]?.splitPanelId).toBeNull()
    })

    it("swaps the panes when navigation lands on the split panel, and mirrors the ratio", () => {
      const { store, key } = splitReadyStore()
      store.getState().activateSplit(key, "review")
      store.getState().setSplitRatio(key, 70)

      store.getState().navigatePanel(key, "review", "wide")

      expect(store.getState().layouts[key]).toMatchObject({
        activePanelId: "review",
        splitPanelId: "comments",
        // Mirrored, so each panel keeps the height it already occupied.
        splitRatio: 30,
      })
    })

    it("replaces only the primary when navigation lands on a third panel", () => {
      const { store, key } = splitReadyStore()
      store.getState().activateSplit(key, "review")
      store.getState().setSplitRatio(key, 70)

      store.getState().navigatePanel(key, "inspect", "wide")

      expect(store.getState().layouts[key]).toMatchObject({
        activePanelId: "inspect",
        splitPanelId: "review",
        splitRatio: 70,
      })
    })

    it("keeps a split open against a panel's narrow preference", () => {
      const { store, key } = splitReadyStore()
      store.getState().activateSplit(key, "review")

      // Almost every panel reaches `reveal` with a defaulted "narrow"
      // preference, so honouring it here would close the split on the very next
      // rail click and the swap above could never be reached.
      store.getState().navigatePanel(key, "inspect", "narrow")

      expect(store.getState().layouts[key]).toMatchObject({
        activePanelId: "inspect",
        splitPanelId: "review",
        mode: "wide",
      })
    })

    it("leaves a still-resolvable split alone on the reconcile that runs every mount", () => {
      const { store, key } = splitReadyStore()
      store.getState().activateSplit(key, "review")

      store.getState().reconcilePanels(key, ["comments", "review", "inspect"], "comments")

      expect(store.getState().layouts[key]).toMatchObject({
        activePanelId: "comments",
        splitPanelId: "review",
      })
    })

    it("does not record the split panel twice when it has been opened before", () => {
      const { store, key } = splitReadyStore()
      store.getState().navigatePanel(key, "review", "wide")
      store.getState().navigatePanel(key, "comments", "wide")

      store.getState().activateSplit(key, "review")

      expect(store.getState().layouts[key]?.activatedPanelIds).toEqual(["comments", "review"])
    })

    it("closes a split whose panel is no longer resolvable", () => {
      const { store, key } = splitReadyStore()
      store.getState().activateSplit(key, "plugin:disabled")

      store.getState().reconcilePanels(key, ["comments", "review"], "comments")

      expect(store.getState().layouts[key]).toMatchObject({
        activePanelId: "comments",
        splitPanelId: null,
      })
    })

    it("closes a split the fallback promotion would have duplicated", () => {
      const store = createContextWorkbenchStoreForTesting()
      const key = "window-a::canvas:doc-1"
      store.getState().navigatePanel(key, "plugin:removed", "wide")
      store.getState().activateSplit(key, "comments")

      // The panel in front disappears and the fallback promotes the one already
      // sitting in the second pane — without the dedupe both fields would name
      // `comments` and the body would render it twice.
      store.getState().reconcilePanels(key, ["comments", "review"], "comments")

      expect(store.getState().layouts[key]).toMatchObject({
        activePanelId: "comments",
        splitPanelId: null,
      })
    })

    it("carries a live split through a persist round trip, but not out of focus", () => {
      const options = useContextWorkbenchStore.persist.getOptions()
      const layout: ContextWorkbenchLayout = {
        mode: "wide",
        width: 360,
        panelWidths: {},
        activePanelId: "comments",
        userPinned: false,
        activatedPanelIds: ["comments", "review"],
        pendingPanelIds: [],
        lastUsedAt: Date.now(),
        splitPanelId: "review",
        splitRatio: 65,
      }

      const written = options.partialize?.({
        ...useContextWorkbenchStore.getState(),
        layouts: { wide: layout, focused: { ...layout, mode: "focus" } },
      }) as { layouts: Record<string, ContextWorkbenchLayout> }

      expect(written.layouts.wide).toMatchObject({ splitPanelId: "review", splitRatio: 65 })
      // Focus is downgraded to narrow at the persistence boundary, and narrow
      // has no room for a second pane — so the split goes with it.
      expect(written.layouts.focused).toMatchObject({ mode: "narrow", splitPanelId: null })

      const merged = options.merge?.(
        { layouts: written.layouts, sessionOverrides: {} },
        useContextWorkbenchStore.getState()
      ) as { layouts: Record<string, ContextWorkbenchLayout> }
      expect(merged.layouts.wide?.splitPanelId).toBe("review")
    })

    it("clamps and sanitises the ratio a drag commits", () => {
      const { store, key } = splitReadyStore()
      store.getState().activateSplit(key, "review")

      store.getState().setSplitRatio(key, 5)
      expect(store.getState().layouts[key]?.splitRatio).toBe(20)
      store.getState().setSplitRatio(key, 95)
      expect(store.getState().layouts[key]?.splitRatio).toBe(80)
      // `Math.max(20, Math.min(80, NaN))` is NaN, which would reach the
      // renderer as an unparseable track size.
      store.getState().setSplitRatio(key, Number.NaN)
      expect(store.getState().layouts[key]?.splitRatio).toBe(50)
    })

    it("keeps the ratio as a preference after the split is closed", () => {
      const { store, key } = splitReadyStore()
      store.getState().activateSplit(key, "review")
      store.getState().setSplitRatio(key, 70)

      store.getState().closeSplit(key)

      expect(store.getState().layouts[key]).toMatchObject({
        splitPanelId: null,
        splitRatio: 70,
      })
    })

    it("reports the panels a renderer should show", () => {
      const { store, key } = splitReadyStore()
      expect(visibleContextPanelIds(store.getState().layouts[key]!)).toEqual(["comments"])

      store.getState().activateSplit(key, "review")
      expect(visibleContextPanelIds(store.getState().layouts[key]!)).toEqual(["comments", "review"])
    })
  })
})

describe("browser tab navigation preferences", () => {
  it("keeps the visible secondary foregrounded when closing primary despite a newer hidden tab", () => {
    const store = createContextWorkbenchStoreForTesting()
    store.getState().navigatePanel("a", "one", "wide")
    store.getState().navigatePanel("a", "two", "wide")
    store.getState().setWidth("a", 480, "two")
    store.getState().navigatePanel("a", "three", "wide")
    store.getState().navigatePanel("a", "one", "wide")
    store.getState().activateSplit("a", "two")
    store.getState().closePanelTab("a", "one")
    expect(store.getState().layouts.a).toMatchObject({
      activePanelId: "two",
      splitPanelId: null,
      width: 480,
      activatedPanelIds: ["two", "three"],
    })
  })
  it("persists the navigation style and defaults older layouts to tabs", () => {
    const options = useContextWorkbenchStore.persist.getOptions()
    const state = createContextWorkbenchStoreForTesting().getState()
    const written = options.partialize?.({ ...state, navigationStyle: "rail" })
    expect(options.merge?.(written, state).navigationStyle).toBe("rail")
    expect(options.merge?.({ layouts: {} }, state).navigationStyle).toBe("tabs")
  })
  it("restores remembered width and removes a closed split or pending indicator", () => {
    const store = createContextWorkbenchStoreForTesting()
    store.getState().navigatePanel("a", "one", "wide")
    store.getState().setWidth("a", 480, "one")
    store.getState().navigatePanel("a", "two", "wide")
    store.getState().setWidth("a", 640, "two")
    store.getState().activateSplit("a", "one")
    store.getState().setUserPinned("a", true)
    store.getState().smartReveal("a", "two")
    store.getState().closePanelTab("a", "two")
    expect(store.getState().layouts.a).toMatchObject({
      activePanelId: "one",
      width: 480,
      splitPanelId: null,
      pendingPanelIds: [],
    })
  })
  it("defaults to labeled tabs and stores the compact preference", () => {
    const store = createContextWorkbenchStoreForTesting()
    expect(store.getState().navigationStyle).toBe("tabs")
    store.getState().setNavigationStyle("rail")
    expect(store.getState().navigationStyle).toBe("rail")
  })
  it("closes an inactive tab without disturbing selection and restores a neighbor for the active tab", () => {
    const store = createContextWorkbenchStoreForTesting()
    store.getState().navigatePanel("a", "one")
    store.getState().navigatePanel("a", "two")
    store.getState().navigatePanel("a", "three")
    store.getState().closePanelTab("a", "two")
    expect(store.getState().layouts.a.activePanelId).toBe("three")
    store.getState().closePanelTab("a", "three")
    expect(store.getState().layouts.a.activePanelId).toBe("one")
    expect(store.getState().layouts.a.activatedPanelIds).toEqual(["one"])
    store.getState().closePanelTab("a", "one")
    expect(store.getState().layouts.a.activePanelId).toBeNull()
  })
})

describe("restoring a layout an outage displaced (F1)", () => {
  const key = "window-a::project:p:r:a.ts"
  const all = ["outline", "plugin.panel", "comments"]

  function arranged() {
    const store = createContextWorkbenchStoreForTesting()
    const state = store.getState()
    state.reconcilePanels(key, all, "outline")
    state.navigatePanel(key, "plugin.panel", "wide")
    state.setUserPinned(key, true)
    expect(state.activateSplit(key, "comments")).toBe(true)
    return store
  }

  const view = (store: ReturnType<typeof arranged>) => {
    const layout = store.getState().layouts[key]!
    return {
      mode: layout.mode,
      active: layout.activePanelId,
      split: layout.splitPanelId,
      pinned: layout.userPinned,
    }
  }

  it("shows the fallback while the panels are gone and puts the arrangement back after", () => {
    const store = arranged()
    store.getState().reconcilePanels(key, ["outline"], "outline")
    expect(view(store)).toEqual({ mode: "wide", active: "outline", split: null, pinned: false })

    store.getState().reconcilePanels(key, all, "outline")
    expect(view(store)).toEqual({
      mode: "wide",
      active: "plugin.panel",
      split: "comments",
      pinned: true,
    })
    expect(store.getState().layouts[key]?.displacedIntent).toBeNull()
  })

  it("brings each part back as its own panel returns", () => {
    const store = arranged()
    store.getState().reconcilePanels(key, ["outline"], "outline")
    store.getState().reconcilePanels(key, ["outline", "plugin.panel"], "outline")
    expect(view(store)).toEqual({ mode: "wide", active: "plugin.panel", split: null, pinned: true })

    store.getState().reconcilePanels(key, all, "outline")
    expect(view(store)).toEqual({
      mode: "wide",
      active: "plugin.panel",
      split: "comments",
      pinned: true,
    })
  })

  it("restores a second pane that went away on its own", () => {
    const store = arranged()
    store.getState().reconcilePanels(key, ["outline", "plugin.panel"], "outline")
    expect(view(store)).toMatchObject({ active: "plugin.panel", split: null, pinned: true })

    store.getState().reconcilePanels(key, all, "outline")
    expect(view(store)).toMatchObject({ active: "plugin.panel", split: "comments" })
  })

  it("lets the user's own navigation during the outage win", () => {
    const store = arranged()
    store.getState().reconcilePanels(key, ["outline", "review"], "outline")
    store.getState().navigatePanel(key, "review", "wide")

    store.getState().reconcilePanels(key, [...all, "review"], "outline")
    expect(view(store)).toEqual({ mode: "wide", active: "review", split: null, pinned: false })
  })

  it.each([
    ["closing the split", (s: ReturnType<typeof arranged>) => s.getState().closeSplit(key)],
    ["pinning", (s: ReturnType<typeof arranged>) => s.getState().setUserPinned(key, true)],
    ["closing a tab", (s: ReturnType<typeof arranged>) => s.getState().closePanelTab(key, "x")],
  ])("forgets the displaced arrangement after %s", (_label, act) => {
    const store = arranged()
    store.getState().reconcilePanels(key, ["outline"], "outline")
    act(store)

    store.getState().reconcilePanels(key, all, "outline")
    expect(store.getState().layouts[key]).toMatchObject({
      activePanelId: "outline",
      splitPanelId: null,
      displacedIntent: null,
    })
  })

  it("does not take a re-navigation to the fallback in front for a new choice", () => {
    // The renderer records a first-time front panel by navigating to it.
    const store = arranged()
    store.getState().reconcilePanels(key, ["outline"], "outline")
    store.getState().navigatePanel(key, "outline", "wide")

    store.getState().reconcilePanels(key, all, "outline")
    expect(view(store)).toMatchObject({ active: "plugin.panel", split: "comments", pinned: true })
  })

  it("queues what an automatic reveal put in front once the pin is back", () => {
    const store = arranged()
    store.getState().reconcilePanels(key, ["outline", "review"], "outline")
    expect(store.getState().smartReveal(key, "review", "wide")).toBe(true)

    store.getState().reconcilePanels(key, [...all, "review"], "outline")
    expect(store.getState().layouts[key]).toMatchObject({
      activePanelId: "plugin.panel",
      userPinned: true,
      pendingPanelIds: ["review"],
    })
  })

  it("lets an automatic reveal replace an unpinned displaced panel", () => {
    const store = createContextWorkbenchStoreForTesting()
    store.getState().reconcilePanels(key, all, "outline")
    store.getState().navigatePanel(key, "plugin.panel", "wide")
    store.getState().reconcilePanels(key, ["outline", "review"], "outline")
    store.getState().smartReveal(key, "review", "wide")

    store.getState().reconcilePanels(key, [...all, "review"], "outline")
    expect(store.getState().layouts[key]?.activePanelId).toBe("review")
  })

  it("survives a persist round trip", () => {
    const store = arranged()
    store.getState().reconcilePanels(key, ["outline"], "outline")
    const written = useContextWorkbenchStore.persist.getOptions().partialize?.({
      ...useContextWorkbenchStore.getState(),
      layouts: store.getState().layouts,
    }) as { layouts: Record<string, ContextWorkbenchLayout> }
    const merged = useContextWorkbenchStore.persist
      .getOptions()
      .merge?.(JSON.parse(JSON.stringify(written)), useContextWorkbenchStore.getState()) as {
      layouts: Record<string, ContextWorkbenchLayout>
    }
    expect(merged.layouts[key]?.displacedIntent).toEqual({
      activePanelId: "plugin.panel",
      splitPanelId: "comments",
      userPinned: true,
      substitutePanelId: "outline",
    })
  })

  it("drops a malformed or already-restored displaced arrangement on read", () => {
    const base = pruneContextWorkbenchLayouts({ [key]: { ...arranged().getState().layouts[key]! } })
    const restored = pruneContextWorkbenchLayouts({
      [key]: {
        ...base[key]!,
        activePanelId: "plugin.panel",
        splitPanelId: null,
        displacedIntent: {
          activePanelId: "plugin.panel",
          splitPanelId: null,
          userPinned: true,
          substitutePanelId: "outline",
        },
      },
    })
    expect(restored[key]?.displacedIntent).toBeNull()
    const malformed = pruneContextWorkbenchLayouts({
      [key]: { ...base[key]!, displacedIntent: "nope" as never },
    })
    expect(malformed[key]?.displacedIntent).toBeNull()
  })
})

describe("focus survives navigation (A08)", () => {
  it("keeps the takeover when a panel with a narrow or wide preference comes forward", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::session:s1"
    store.getState().navigatePanel(key, "metadata", "focus")
    store.getState().navigatePanel(key, "metadata", "narrow")
    expect(store.getState().layouts[key]?.mode).toBe("focus")
    store.getState().navigatePanel(key, "browser", "wide")
    expect(store.getState().layouts[key]).toMatchObject({ mode: "focus", activePanelId: "browser" })
    store.getState().smartReveal(key, "review", "narrow")
    expect(store.getState().layouts[key]).toMatchObject({ mode: "focus", activePanelId: "review" })
  })

  it("still leaves focus through an explicit mode change", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::session:s1"
    store.getState().navigatePanel(key, "metadata", "focus")
    store.getState().setMode(key, "wide")
    expect(store.getState().layouts[key]?.mode).toBe("wide")
  })
})

describe("named layouts (gap P3)", () => {
  const key = "window-a::project:p:r:a.ts"
  const all = ["outline", "comments", "review"]

  function arranged() {
    const store = createContextWorkbenchStoreForTesting()
    store.getState().reconcilePanels(key, all, "outline")
    store.getState().navigatePanel(key, "review", "wide")
    store.getState().activateSplit(key, "comments")
    store.getState().setSplitRatio(key, 62)
    return store
  }

  it("saves the arrangement in front under a name, per resource kind", () => {
    const store = arranged()
    const saved = store.getState().saveNamedLayout(key, "project-file", "  Review  ")
    expect(saved).toMatchObject({
      name: "Review",
      resourceKind: "project-file",
      mode: "wide",
      activePanelId: "review",
      splitPanelId: "comments",
      splitRatio: 62,
    })
    expect(store.getState().namedLayouts).toHaveLength(1)
  })

  it("replaces a layout of the same name for the same kind only", () => {
    const store = arranged()
    store.getState().saveNamedLayout(key, "project-file", "Review")
    store.getState().saveNamedLayout(key, "canvas-document", "review")
    store.getState().closeSplit(key)
    store.getState().saveNamedLayout(key, "project-file", "REVIEW")
    const project = store.getState().namedLayouts.filter((e) => e.resourceKind === "project-file")
    expect(project).toHaveLength(1)
    expect(project[0]).toMatchObject({ name: "REVIEW", splitPanelId: null })
    expect(store.getState().namedLayouts).toHaveLength(2)
  })

  it("saves nothing without a name or a panel in front, and focus as wide", () => {
    const store = createContextWorkbenchStoreForTesting()
    expect(store.getState().saveNamedLayout(key, "project-file", "Empty")).toBeNull()
    store.getState().navigatePanel(key, "outline", "focus")
    expect(store.getState().saveNamedLayout(key, "project-file", "   ")).toBeNull()
    expect(store.getState().saveNamedLayout(key, "project-file", "Deep")?.mode).toBe("wide")
  })

  it("applies a layout explicitly — through a pin — and keeps open tabs", () => {
    const store = arranged()
    const saved = store.getState().saveNamedLayout(key, "project-file", "Review")!
    store.getState().closeSplit(key)
    store.getState().navigatePanel(key, "outline", "narrow")
    store.getState().setUserPinned(key, true)

    expect(store.getState().applyNamedLayout(key, saved.id, all)).toEqual({
      applied: true,
      missingPanelIds: [],
    })
    expect(store.getState().layouts[key]).toMatchObject({
      mode: "wide",
      activePanelId: "review",
      splitPanelId: "comments",
      splitRatio: 62,
    })
    expect(store.getState().layouts[key]?.activatedPanelIds).toEqual(
      expect.arrayContaining(["outline", "review", "comments"])
    )
  })

  it("applies what it can and reports what this resource cannot draw", () => {
    const store = arranged()
    const saved = store.getState().saveNamedLayout(key, "project-file", "Review")!
    store.getState().closeSplit(key)
    store.getState().navigatePanel(key, "outline", "narrow")

    expect(store.getState().applyNamedLayout(key, saved.id, ["outline", "review"])).toEqual({
      applied: true,
      missingPanelIds: ["comments"],
    })
    expect(store.getState().layouts[key]).toMatchObject({
      activePanelId: "review",
      splitPanelId: null,
      mode: "wide",
    })
  })

  it("does not apply to a scope with nothing in front when its front panel is missing", () => {
    const store = arranged()
    const saved = store.getState().saveNamedLayout(key, "project-file", "Review")!
    const fresh = "window-b::project:p:r:b.ts"
    expect(store.getState().applyNamedLayout(fresh, saved.id, ["outline"])).toEqual({
      applied: false,
      missingPanelIds: ["review", "comments"],
    })
    expect(store.getState().applyNamedLayout(key, "missing", all).applied).toBe(false)
  })

  it("closes a split the layout does not have", () => {
    const store = createContextWorkbenchStoreForTesting()
    store.getState().reconcilePanels(key, all, "outline")
    store.getState().navigatePanel(key, "review", "narrow")
    const narrow = store.getState().saveNamedLayout(key, "project-file", "Narrow")!
    store.getState().navigatePanel(key, "outline", "wide")
    store.getState().activateSplit(key, "comments")

    store.getState().applyNamedLayout(key, narrow.id, all)
    expect(store.getState().layouts[key]).toMatchObject({
      activePanelId: "review",
      splitPanelId: null,
      mode: "narrow",
    })
  })

  it("deletes a layout", () => {
    const store = arranged()
    const saved = store.getState().saveNamedLayout(key, "project-file", "Review")!
    store.getState().deleteNamedLayout(saved.id)
    expect(store.getState().namedLayouts).toEqual([])
  })

  it("keeps the newest layouts per kind and drops malformed ones on read", () => {
    const entries = Array.from({ length: NAMED_WORKBENCH_LAYOUT_LIMIT + 2 }, (_, i) => ({
      id: `l-${i}`,
      name: `Layout ${i}`,
      resourceKind: "session",
      mode: "wide" as const,
      activePanelId: "workspace",
      splitPanelId: "workspace",
      splitRatio: 500,
      savedAt: i,
    }))
    const normalized = normalizeNamedLayouts([...entries, { id: "bad" }, null, "x"])
    expect(normalized).toHaveLength(NAMED_WORKBENCH_LAYOUT_LIMIT)
    expect(normalized[0]?.id).toBe("l-2")
    expect(normalized[0]).toMatchObject({ splitPanelId: null, splitRatio: 80 })
    expect(normalizeNamedLayouts("nope")).toEqual([])
  })

  it("persists across a reload", () => {
    const store = arranged()
    store.getState().saveNamedLayout(key, "project-file", "Review")
    const written = useContextWorkbenchStore.persist.getOptions().partialize?.({
      ...useContextWorkbenchStore.getState(),
      namedLayouts: store.getState().namedLayouts,
    }) as { namedLayouts: unknown }
    const merged = useContextWorkbenchStore.persist
      .getOptions()
      .merge?.(JSON.parse(JSON.stringify(written)), useContextWorkbenchStore.getState()) as {
      namedLayouts: { name: string }[]
    }
    expect(merged.namedLayouts.map((entry) => entry.name)).toEqual(["Review"])
  })
})

describe("pruneByLastUsed", () => {
  it("keeps the most recent entries within the age, ties broken by key", () => {
    const now = 1_000_000
    const entries = {
      old: { lastUsedAt: now - 100 },
      b: { lastUsedAt: now },
      a: { lastUsedAt: now },
      expired: { lastUsedAt: now - 1000 },
    }
    expect(Object.keys(pruneByLastUsed(entries, now, 500, 2))).toEqual(["a", "b"])
    expect(Object.keys(pruneByLastUsed(entries, now, 500, 10))).toEqual(["a", "b", "old"])
  })
})

describe("no-op bailouts", () => {
  it("preserves layouts reference when reconcilePanels has nothing to change", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::session:s1"
    store.getState().navigatePanel(key, "comments", "wide")
    const beforeLayouts = store.getState().layouts

    store.getState().reconcilePanels(key, ["comments", "review"], "comments")
    expect(store.getState().layouts).toBe(beforeLayouts)
  })

  it("bails out when setWidth receives the already-stored clamped width", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::session:s1"
    store.getState().navigatePanel(key, "comments", "narrow")
    store.getState().setWidth(key, 440, "comments")
    const beforeLayouts = store.getState().layouts

    store.getState().setWidth(key, 440, "comments")
    expect(store.getState().layouts).toBe(beforeLayouts)
  })

  it("commits applyNamedLayout in a single state notification", () => {
    const store = createContextWorkbenchStoreForTesting()
    const key = "window-a::session:s1"
    store.getState().navigatePanel(key, "comments", "wide")
    store.getState().activateSplit(key, "review")
    store.getState().setSplitRatio(key, 65)
    const saved = store.getState().saveNamedLayout(key, "session", "Review Pair")!
    expect(saved).not.toBeNull()

    store.getState().closeSplit(key)
    store.getState().navigatePanel(key, "outline", "narrow")

    let notifications = 0
    const unsub = store.subscribe(() => {
      notifications += 1
    })
    const result = store
      .getState()
      .applyNamedLayout(key, saved.id, ["comments", "review", "outline"])
    unsub()

    expect(result).toEqual({ applied: true, missingPanelIds: [] })
    expect(notifications).toBe(1)
    expect(store.getState().layouts[key]).toMatchObject({
      mode: "wide",
      activePanelId: "comments",
      splitPanelId: "review",
      splitRatio: 65,
    })
  })

  it("memoizes partialize layouts projection while a scope is in focus mode", () => {
    const partialize = useContextWorkbenchStore.persist.getOptions().partialize
    expect(partialize).toBeDefined()
    const key = "window-a::session:focus-memo"
    useContextWorkbenchStore.getState().navigatePanel(key, "comments", "narrow")
    useContextWorkbenchStore.getState().setMode(key, "focus")

    const state = useContextWorkbenchStore.getState()
    const first = partialize!(state) as { layouts?: Record<string, ContextWorkbenchLayout> }
    const second = partialize!(state) as { layouts?: Record<string, ContextWorkbenchLayout> }

    expect(first.layouts?.[key]).toMatchObject({ mode: "narrow", splitPanelId: null })
    expect(second.layouts).toBe(first.layouts)
  })
})
