/**
 * @jest-environment jsdom
 */

import { flushPendingPersistWrites } from "@/stores/persist-storage"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"

// Capture plugin-event dispatch calls so we can verify the canvas hook
// wiring (Tier 2 of ADR 0016). The mock keeps the dispatch surface intact
// for every other dispatcher the store calls but lets us spy on canvas
// invocations.
const mockHooksManager = {
  dispatchArtifactCreate: jest.fn(),
  dispatchArtifactUpdate: jest.fn(),
  dispatchArtifactDelete: jest.fn(),
  dispatchArtifactOpen: jest.fn(),
  dispatchArtifactClose: jest.fn(),
  dispatchCanvasCreate: jest.fn(),
  dispatchCanvasUpdate: jest.fn(),
  dispatchCanvasDelete: jest.fn(),
  dispatchCanvasSwitch: jest.fn(),
  dispatchCanvasContentChange: jest.fn(),
  dispatchCanvasVersionSave: jest.fn(),
  dispatchCanvasVersionRestore: jest.fn(),
  dispatchCanvasSelection: jest.fn(),
  dispatchPanelOpen: jest.fn(),
  dispatchPanelClose: jest.fn(),
}

jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: jest.fn(() => mockHooksManager),
}))

// Controllable active workspace so we can exercise Workspace isolation (v86).
let mockActiveProjectId: string | null = null
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ activeProjectId: mockActiveProjectId }) },
}))

// Controllable focused conversation. `setActiveArtifact` reads it to decide
// which conversation's dock an activation lands in, so cross-session opens
// (the artifact list's "recent" scope) need to be able to drive it.
let mockActiveSessionId: string | null = null
jest.mock("@/stores/chat", () => ({
  useChatStore: { getState: () => ({ activeSessionId: mockActiveSessionId }) },
}))

jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(async () => undefined) }))
import { getSession } from "@/lib/db/sessions"

// Reset the rate-limiter singleton so the high-frequency dispatch tests
// start with a full token bucket.
import { resetPluginRateLimiter } from "@/lib/plugin/security/rate-limiter"

import {
  activateArtifactAccountStorage,
  clearArtifactAccountStorage,
  resetArtifactTargetContent,
  purgeArtifactAccountStorage,
  MAX_OPEN_ARTIFACTS,
  selectActiveArtifactId,
  selectOpenArtifactIds,
  isVisibleToProject,
  filterCanvasDocumentsByWorkspace,
  useArtifactStore,
  withoutArtifacts,
} from "./artifact-store"
import { useCanvasSettingsStore } from "@/stores/canvas/canvas-settings-store"
import { useCanvasLayoutStore } from "@/stores/canvas/canvas-layout-store"
import { useDockTabsStore } from "@/stores/artifact/dock-tabs-store"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { MAX_CANVAS_ACTION_HISTORY } from "@/stores/artifact/artifact-store"
import {
  registerCanvasDocumentDisposer,
  unregisterCanvasDocumentDisposer,
} from "@/lib/canvas/document-disposal"
import {
  loadedArtifactSources,
  loadedCanvasSources,
  purgeProjectBuckets,
  transferProjectArtifacts,
} from "@/lib/project/project-bucket-purge"

const initial = {
  artifacts: {},
  activeArtifactIdBySession: {},
  openArtifactIdsBySession: {},
  artifactVersions: {},
  artifactWorkspace: {
    scope: "session" as const,
    sessionId: null,
    searchQuery: "",
    typeFilter: "all" as const,
    runtimeFilter: "all" as const,
    recentArtifactIds: [],
    returnContext: null,
  },
  canvasDocuments: {},
  activeCanvasId: null,
  // Staged review outcomes survive an apply/reject, so unlike `pendingReviews`
  // they do not clear themselves as a side effect of what each test does —
  // without this they accumulate across the suite.
  reviewReceipts: [],
}

/**
 * What zustand would write to storage right now. Goes through the middleware's
 * own `partialize` rather than re-implementing it, and is independent of the
 * active storage key (the account-scoped suites rename it).
 */
const readPartialize = (): Record<string, unknown> => {
  const partialize = (
    useArtifactStore.persist.getOptions() as {
      partialize?: (s: ReturnType<typeof useArtifactStore.getState>) => Record<string, unknown>
    }
  ).partialize
  expect(partialize).toBeDefined()
  return partialize!(useArtifactStore.getState())
}

/** Tabs and active id are bucketed per session; most suites only use `s1`. */
const openTabs = (sessionId: string | null = "s1") =>
  selectOpenArtifactIds(useArtifactStore.getState(), sessionId)
const activeTab = (sessionId: string | null = "s1") =>
  selectActiveArtifactId(useArtifactStore.getState(), sessionId)

beforeEach(() => {
  flushPendingPersistWrites()
  localStorage.clear()
  useDockTabsStore.setState({ bySession: {} })
  useArtifactStore.setState(initial)
  flushPendingPersistWrites()
  localStorage.clear()
  jest.clearAllMocks()
  resetPluginRateLimiter()
  mockActiveProjectId = null
  mockActiveSessionId = null
  jest.mocked(getSession).mockReset().mockResolvedValue(undefined)
})

it("clears Host-owned content without a mounted provider and keeps workspace preferences", () => {
  activateAccountDatabase("acct_artifacts", "host-a")
  try {
    const store = useArtifactStore.getState()
    const artifact = store.createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "A",
      content: "only A",
    })
    const canvas = store.createCanvasDocument({
      sessionId: "s",
      title: "Draft",
      content: "only A",
      language: "javascript",
      type: "code",
      createdBy: "user",
    })
    store.setArtifactWorkspaceFilters({ typeFilter: "code", searchQuery: "only A" })
    flushPendingPersistWrites()
    const saved = localStorage.getItem(useArtifactStore.persist.getOptions().name!)
    activateAccountDatabase("acct_artifacts", "host-a")
    expect(useArtifactStore.getState().artifacts[artifact.id]?.content).toBe("only A")
    expect(useArtifactStore.getState().canvasDocuments[canvas]?.content).toBe("only A")
    activateAccountDatabase("acct_artifacts", "host-b")
    expect(useArtifactStore.getState()).toMatchObject({
      artifacts: {},
      artifactVersions: {},
      canvasDocuments: {},
      activeCanvasId: null,
      artifactWorkspace: { typeFilter: "code", searchQuery: "", sessionId: null },
    })
    expect(useArtifactStore.getState().artifacts).toEqual({})
    expect(useArtifactStore.getState().canvasDocuments).toEqual({})
    expect(useArtifactStore.getState().artifactVersions).toEqual({})
    flushPendingPersistWrites()
    expect(localStorage.getItem(useArtifactStore.persist.getOptions().name!)).toBe(saved)
  } finally {
    clearAccountDatabaseSelection()
  }
})

describe("proposal attention ownership (B10)", () => {
  it("records artifact and Canvas proposals only against their owning conversations", () => {
    mockActiveSessionId = "foreground"
    const store = useArtifactStore.getState()
    const artifact = store.createArtifact({
      sessionId: "artifact-session",
      messageId: "m",
      type: "code",
      title: "a",
      content: "old",
    })
    const canvas = store.createCanvasDocument({
      sessionId: "canvas-session",
      title: "c",
      content: "old",
      language: "javascript",
      type: "code",
      createdBy: "user",
    })
    store.proposeArtifactUpdate(artifact.id, "new")
    store.proposeCanvasReview(canvas, "new")
    expect(useDockTabsStore.getState().bySession["artifact-session"].reviewAttention).toBe(true)
    expect(useDockTabsStore.getState().bySession["canvas-session"].reviewAttention).toBe(true)
    expect(useDockTabsStore.getState().bySession.foreground).toBeUndefined()
  })
})

it("exposes the current artifact and canvas identities before a durable write", () => {
  const store = useArtifactStore.getState()
  const artifact = store.createArtifact({
    sessionId: "a",
    messageId: "msg",
    type: "html",
    content: "html",
    title: "title",
  })
  const canvas = store.createCanvasDocument({
    sessionId: "c",
    createdBy: "user",
    type: "text",
    language: "markdown",
    content: "text",
    title: "title",
  })
  const current = useArtifactStore.getState()
  expect(loadedArtifactSources()[artifact.id]).toBe(current.artifacts[artifact.id])
  expect(loadedCanvasSources()[canvas]).toBe(current.canvasDocuments[canvas])
})

it("registers the live artifact store with project bucket purge", () => {
  const purge = jest.spyOn(useArtifactStore.getState(), "purgeProject").mockImplementation(() => {})
  purgeProjectBuckets("project-1")
  expect(purge).toHaveBeenCalledWith("project-1")
  purge.mockRestore()
})

describe("openArtifactIds (the dock's tab strip)", () => {
  function make(title: string) {
    return useArtifactStore.getState().createArtifact({
      sessionId: "s1",
      messageId: "m1",
      type: "code",
      title,
      content: "x",
    })
  }

  it("opens a tab on create and on activate, without reordering", () => {
    const a = make("A")
    const b = make("B")
    expect(openTabs()).toEqual([a.id, b.id])

    useArtifactStore.getState().setActiveArtifact(a.id)

    // Tabs keep open order; only `recentArtifactIds` is an MRU list.
    expect(openTabs()).toEqual([a.id, b.id])
    expect(useArtifactStore.getState().artifactWorkspace.recentArtifactIds[0]).toBe(a.id)
  })

  it("drops the oldest tab past the cap", () => {
    const created = Array.from({ length: MAX_OPEN_ARTIFACTS + 2 }, (_, i) => make(`A${i}`))
    const open = openTabs()

    expect(open).toHaveLength(MAX_OPEN_ARTIFACTS)
    expect(open).not.toContain(created[0].id)
    expect(open.at(-1)).toBe(created.at(-1)!.id)
  })

  it("reorders an open tab in place, clamped and MRU-untouched", () => {
    const a = make("A")
    const b = make("B")
    const c = make("C")
    const recentsBefore = useArtifactStore.getState().artifactWorkspace.recentArtifactIds

    useArtifactStore.getState().reorderOpenArtifact(a.id, 2)
    expect(openTabs()).toEqual([b.id, c.id, a.id])

    // Out-of-range targets clamp instead of dropping the id.
    useArtifactStore.getState().reorderOpenArtifact(a.id, -5)
    expect(openTabs()).toEqual([a.id, b.id, c.id])
    useArtifactStore.getState().reorderOpenArtifact(a.id, 99)
    expect(openTabs()).toEqual([b.id, c.id, a.id])

    // Unknown id and same-position moves are no-ops.
    const before = openTabs()
    useArtifactStore.getState().reorderOpenArtifact("nope", 0)
    useArtifactStore.getState().reorderOpenArtifact(a.id, 2)
    expect(openTabs()).toBe(before)

    expect(useArtifactStore.getState().artifactWorkspace.recentArtifactIds).toEqual(recentsBefore)
  })

  it("ignores closing an id that is not open", () => {
    const a = make("A")
    make("B")
    const before = openTabs()

    useArtifactStore.getState().closeArtifact("nope")

    expect(openTabs()).toBe(before)
    expect(activeTab()).toBe(activeTab())
    expect(useArtifactStore.getState().artifacts[a.id]).toBeDefined()
  })

  it("closes the tab in the conversation whose strip shows it, not the artifact's origin (C03)", () => {
    const store = useArtifactStore.getState()
    const foreign = store.createArtifact({
      sessionId: "origin",
      messageId: "m",
      type: "code",
      title: "Foreign",
      content: "x",
    })
    store.createArtifact({
      sessionId: "here",
      messageId: "m2",
      type: "code",
      title: "Local",
      content: "y",
    })
    // Reused in "here" (the Recent list's cross-session open).
    useArtifactStore.getState().setActiveArtifact(foreign.id, "here")
    expect(openTabs("origin")).toContain(foreign.id)
    expect(openTabs("here")).toContain(foreign.id)

    useArtifactStore.getState().closeArtifact(foreign.id, "here")

    expect(openTabs("here")).not.toContain(foreign.id)
    expect(openTabs("origin")).toContain(foreign.id)
    expect(activeTab("here")).not.toBe(foreign.id)
  })

  it("closes in the conversation on screen when no session is named (C03)", () => {
    const foreign = useArtifactStore.getState().createArtifact({
      sessionId: "origin",
      messageId: "m",
      type: "code",
      title: "Foreign",
      content: "x",
    })
    useArtifactStore.getState().setActiveArtifact(foreign.id, "here")
    mockActiveSessionId = "here"
    useArtifactStore.getState().closeArtifact(foreign.id)
    expect(openTabs("here")).not.toContain(foreign.id)
    expect(openTabs("origin")).toContain(foreign.id)
  })

  it("reorders the tab in the named conversation (C03)", () => {
    const store = useArtifactStore.getState()
    const a = store.createArtifact({
      sessionId: "origin",
      messageId: "m",
      type: "code",
      title: "A",
      content: "a",
    })
    const b = store.createArtifact({
      sessionId: "here",
      messageId: "m",
      type: "code",
      title: "B",
      content: "b",
    })
    useArtifactStore.getState().setActiveArtifact(a.id, "here")
    expect(openTabs("here")).toEqual([b.id, a.id])
    useArtifactStore.getState().reorderOpenArtifact(a.id, 0, "here")
    expect(openTabs("here")).toEqual([a.id, b.id])
    expect(openTabs("origin")).toEqual([a.id])
  })

  it("closing a tab keeps the artifact itself", () => {
    const a = make("A")
    make("B")

    useArtifactStore.getState().closeArtifact(a.id)

    // Closing is not deleting — the artifact stays reachable from history.
    expect(useArtifactStore.getState().artifacts[a.id]).toBeDefined()
    expect(openTabs()).not.toContain(a.id)
  })

  it.each([
    ["deleteArtifact", (id: string) => useArtifactStore.getState().deleteArtifact(id)],
    ["deleteArtifacts", (id: string) => useArtifactStore.getState().deleteArtifacts([id])],
  ])("%s drops the tab along with the artifact", (_name, remove) => {
    const a = make("A")
    make("B")

    remove(a.id)

    expect(openTabs()).not.toContain(a.id)
  })

  it("duplicating an artifact opens the copy as a tab", () => {
    const a = make("A")
    make("B")

    const copy = useArtifactStore.getState().duplicateArtifact(a.id)

    // The copy becomes active, so a tab strip missing it would show every tab
    // unselected while the panel displayed something else entirely.
    expect(activeTab()).toBe(copy!.id)
    expect(openTabs()).toContain(copy!.id)
  })

  it("clearSessionData and purgeProject drop tabs for artifacts they remove", () => {
    const a = make("A")
    useArtifactStore.getState().clearSessionData("s1")
    expect(openTabs()).not.toContain(a.id)

    mockActiveProjectId = "proj_x"
    const b = make("B")
    expect(openTabs()).toContain(b.id)
    useArtifactStore.getState().purgeProject("proj_x")
    expect(openTabs()).not.toContain(b.id)
  })
})

describe("createArtifact", () => {
  it("creates an artifact, opens the panel, and emits a plugin dispatch", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s1",
      messageId: "m1",
      type: "code",
      title: "First",
      content: "console.log(1)",
      language: "javascript",
    })
    expect(a.id).toBeDefined()
    const s = useArtifactStore.getState()
    expect(activeTab()).toBe(a.id)
    expect(s.artifactWorkspace.recentArtifactIds[0]).toBe(a.id)
  })
})

describe("updateArtifact", () => {
  it("bumps version and updatedAt", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "v1",
      content: "x",
    })
    const before = a.version
    useArtifactStore.getState().updateArtifact(a.id, { content: "y" })
    const next = useArtifactStore.getState().artifacts[a.id]
    expect(next.version).toBe(before + 1)
    expect(next.content).toBe("y")
  })

  it("ignores updates to unknown ids", () => {
    useArtifactStore.getState().updateArtifact("missing", { content: "y" })
    expect(Object.keys(useArtifactStore.getState().artifacts)).toHaveLength(0)
  })
})

describe("setArtifactRuntimeHealth", () => {
  function seed() {
    return useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "html",
      title: "page",
      content: "<p>hi</p>",
    })
  }

  it("records the settled state without bumping version or updatedAt", () => {
    const a = seed()
    const before = useArtifactStore.getState().artifacts[a.id]

    useArtifactStore.getState().setArtifactRuntimeHealth(a.id, "error", "boom")

    const next = useArtifactStore.getState().artifacts[a.id]
    expect(next.metadata?.runtimeHealth).toBe("error")
    expect(next.metadata?.runtimeError).toBe("boom")
    // A preview finishing its render is not an edit. Routing this through
    // updateArtifact would spin the version counter on every panel open.
    expect(next.version).toBe(before.version)
    expect(next.updatedAt).toEqual(before.updatedAt)
  })

  it("clears the stored error when the artifact later renders cleanly", () => {
    const a = seed()
    useArtifactStore.getState().setArtifactRuntimeHealth(a.id, "error", "boom")

    useArtifactStore.getState().setArtifactRuntimeHealth(a.id, "ready")

    const next = useArtifactStore.getState().artifacts[a.id]
    expect(next.metadata?.runtimeHealth).toBe("ready")
    expect(next.metadata?.runtimeError).toBeUndefined()
  })

  it("is referentially stable when nothing changed", () => {
    // The preview re-reports on every remount; a fresh object each time would
    // re-render every subscriber for nothing.
    const a = seed()
    useArtifactStore.getState().setArtifactRuntimeHealth(a.id, "ready")
    const first = useArtifactStore.getState().artifacts[a.id]

    useArtifactStore.getState().setArtifactRuntimeHealth(a.id, "ready")

    expect(useArtifactStore.getState().artifacts[a.id]).toBe(first)
  })

  it("ignores ids it does not know, which is what synthetic previews hand in", () => {
    // Canvas documents are projected onto a throwaway Artifact for the preview
    // stack; that object has no row here.
    useArtifactStore.getState().setArtifactRuntimeHealth("canvas-doc-1", "ready")
    expect(Object.keys(useArtifactStore.getState().artifacts)).toHaveLength(0)
  })

  it("makes the workspace runtime filter select real rows", () => {
    const broken = seed()
    const fine = seed()
    useArtifactStore.getState().setArtifactRuntimeHealth(broken.id, "error", "boom")
    useArtifactStore.getState().setArtifactRuntimeHealth(fine.id, "ready")

    useArtifactStore.getState().setArtifactWorkspaceFilters({ runtimeFilter: "error" })
    const list = useArtifactStore.getState().getArtifactsForWorkspace({ sessionId: "s" })
    expect(list.map((x) => x.id)).toEqual([broken.id])
  })
})

describe("deleteArtifact + deleteArtifacts", () => {
  it("forgets a peer deletion without dispatching a second user delete", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "A",
      content: "first",
    })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "B", content: "last" })
    mockHooksManager.dispatchArtifactDelete.mockClear()
    useArtifactStore.setState((state) => withoutArtifacts(state, new Set([b.id])))
    const state = useArtifactStore.getState()
    expect(state.artifacts[a.id]).toBe(a)
    expect(state.artifacts[b.id]).toBeUndefined()
    expect(state.activeArtifactIdBySession.s).toBe(a.id)
    expect(state.openArtifactIdsBySession.s).toEqual([a.id])
    expect(state.artifactWorkspace.recentArtifactIds).toEqual([a.id])
    expect(mockHooksManager.dispatchArtifactDelete).not.toHaveBeenCalled()
  })

  it("removes the artifact and clears active when matched", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "t",
      content: "x",
    })
    useArtifactStore.getState().deleteArtifact(a.id)
    expect(useArtifactStore.getState().artifacts[a.id]).toBeUndefined()
    expect(activeTab()).toBeNull()
  })

  it("batch-deletes ids and prunes recents", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "b", content: "y" })
    useArtifactStore.getState().deleteArtifacts([a.id, b.id])
    expect(useArtifactStore.getState().artifacts).toEqual({})
    expect(useArtifactStore.getState().artifactWorkspace.recentArtifactIds).toEqual([])
  })
})

describe("duplicateArtifact", () => {
  it("creates a new artifact derived from the original", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "Source",
      content: "console.log(1)",
    })
    const dup = useArtifactStore.getState().duplicateArtifact(a.id)
    expect(dup).not.toBeNull()
    expect(dup!.id).not.toBe(a.id)
    expect(dup!.title).toBe("Source (Copy)")
    expect(dup!.metadata?.derivedFromArtifactId).toBe(a.id)
  })

  it("returns null for unknown id", () => {
    expect(useArtifactStore.getState().duplicateArtifact("missing")).toBeNull()
  })
})

describe("plugin event dispatch — onPanelOpen / onPanelClose", () => {
  it("openPanel dispatches onPanelOpen with the artifact:artifact id", () => {
    useArtifactStore.getState().openPanel()
    expect(mockHooksManager.dispatchPanelOpen).toHaveBeenLastCalledWith("artifact:artifact")
  })

  it("closePanel dispatches onPanelClose with the artifact:artifact id", () => {
    useArtifactStore.getState().openPanel()
    mockHooksManager.dispatchPanelClose.mockClear()
    useArtifactStore.getState().closePanel()
    expect(mockHooksManager.dispatchPanelClose).toHaveBeenCalledWith("artifact:artifact")
  })
})

describe("setActiveArtifact + panel open/close", () => {
  it("activates the artifact's tab", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "t",
      content: "x",
    })
    useArtifactStore.setState({ activeArtifactIdBySession: {} })
    useArtifactStore.getState().setActiveArtifact(a.id)
    expect(activeTab("s")).toBe(a.id)
  })

  it("clears only the named session's active tab when called with null", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "t",
      content: "x",
    })
    const other = useArtifactStore.getState().createArtifact({
      sessionId: "other",
      messageId: "m",
      type: "code",
      title: "t",
      content: "x",
    })
    useArtifactStore.getState().setActiveArtifact(null, "s")
    expect(activeTab("s")).toBeNull()
    // The clear names one conversation; the other keeps its tab.
    expect(activeTab("other")).toBe(other.id)
    expect(useArtifactStore.getState().artifacts[a.id]).toBeDefined()
  })

  it("lands a cross-session activation in the conversation the user is looking at", () => {
    // The artifact list's "recent" scope (and the artifacts workspace route)
    // surface artifacts from other conversations. Bucketing by the artifact's
    // own session wrote the active id where nothing was reading it: the dock
    // expanded and kept showing the previous content.
    const fromOtherSession = useArtifactStore.getState().createArtifact({
      sessionId: "origin",
      messageId: "m",
      type: "code",
      title: "t",
      content: "x",
    })
    const parkedInOrigin = useArtifactStore.getState().createArtifact({
      sessionId: "origin",
      messageId: "m",
      type: "code",
      title: "parked",
      content: "y",
    })
    useArtifactStore.setState({
      activeArtifactIdBySession: { origin: parkedInOrigin.id },
      openArtifactIdsBySession: {},
    })

    mockActiveSessionId = "focused"
    useArtifactStore.getState().setActiveArtifact(fromOtherSession.id)

    expect(activeTab("focused")).toBe(fromOtherSession.id)
    // …and it opens a tab there, so the strip matches what the dock shows.
    expect(openTabs("focused")).toEqual([fromOtherSession.id])
    // The owning conversation's own parked artifact is left untouched.
    expect(activeTab("origin")).toBe(parkedInOrigin.id)
  })

  it("prefers an explicit session over the focused one", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "origin",
      messageId: "m",
      type: "code",
      title: "t",
      content: "x",
    })
    mockActiveSessionId = "focused"
    useArtifactStore.getState().setActiveArtifact(a.id, "explicit")
    expect(activeTab("explicit")).toBe(a.id)
    expect(activeTab("focused")).toBeNull()
  })

  it("falls back to the artifact's own session when nothing is focused", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "origin",
      messageId: "m",
      type: "code",
      title: "t",
      content: "x",
    })
    mockActiveSessionId = null
    useArtifactStore.getState().setActiveArtifact(a.id)
    expect(activeTab("origin")).toBe(a.id)
  })

  it("points the list's session scope at the bucket it landed in", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "origin",
      messageId: "m",
      type: "code",
      title: "t",
      content: "x",
    })
    mockActiveSessionId = "focused"
    useArtifactStore.getState().setActiveArtifact(a.id)
    expect(useArtifactStore.getState().artifactWorkspace.sessionId).toBe("focused")
  })

  it("closePanel takes the dock off screen and openPanel brings it back (A08)", () => {
    useArtifactDockLayoutStore.getState().setDockCollapsed(false)
    useArtifactStore.getState().closePanel()
    expect(useArtifactDockLayoutStore.getState()).toMatchObject({
      dockCollapsed: true,
      mobileSheetOpen: false,
      userDismissed: true,
    })
    useArtifactStore.getState().openPanel()
    expect(useArtifactDockLayoutStore.getState()).toMatchObject({
      dockCollapsed: false,
      mobileSheetOpen: true,
      userDismissed: false,
    })
  })
})

describe("workspace filters", () => {
  it("setArtifactWorkspaceFilters merges patches", () => {
    useArtifactStore.getState().setArtifactWorkspaceFilters({
      searchQuery: "abc",
      typeFilter: "html",
    })
    const ws = useArtifactStore.getState().artifactWorkspace
    expect(ws.searchQuery).toBe("abc")
    expect(ws.typeFilter).toBe("html")
  })

  it("setArtifactWorkspaceScope updates scope and sessionId", () => {
    useArtifactStore.getState().setArtifactWorkspaceScope("recent", "s2")
    const ws = useArtifactStore.getState().artifactWorkspace
    expect(ws.scope).toBe("recent")
    expect(ws.sessionId).toBe("s2")
  })

  it("resetSessionScopedWorkspaceFilters clears the narrowing but keeps preferences", () => {
    // One global blob backs every conversation's artifact list, so a query or
    // type filter typed in one kept narrowing every conversation after it —
    // usually to nothing, with no visible cause.
    useArtifactStore.getState().setArtifactWorkspaceScope("recent", "s1")
    useArtifactStore.getState().setArtifactWorkspaceFilters({
      searchQuery: "abc",
      typeFilter: "html",
      runtimeFilter: "error",
    })
    useArtifactStore.setState((state) => ({
      artifactWorkspace: { ...state.artifactWorkspace, recentArtifactIds: ["a1"] },
    }))

    useArtifactStore.getState().resetSessionScopedWorkspaceFilters("s2")

    const ws = useArtifactStore.getState().artifactWorkspace
    expect(ws.searchQuery).toBe("")
    expect(ws.typeFilter).toBe("all")
    expect(ws.runtimeFilter).toBe("all")
    expect(ws.sessionId).toBe("s2")
    // Durable preferences are untouched.
    expect(ws.scope).toBe("recent")
    expect(ws.recentArtifactIds).toEqual(["a1"])
  })

  it("setArtifactWorkspaceReturnContext stores context", () => {
    useArtifactStore.getState().setArtifactWorkspaceReturnContext({
      scope: "session",
      sessionId: "s",
      searchQuery: "",
      typeFilter: "all",
      runtimeFilter: "all",
    })
    expect(useArtifactStore.getState().artifactWorkspace.returnContext).not.toBeNull()
  })

  it("getArtifactsForWorkspace honors session filter", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s2", messageId: "m", type: "code", title: "b", content: "y" })
    useArtifactStore.getState().setArtifactWorkspaceScope("session", "s1")
    const list = useArtifactStore.getState().getArtifactsForWorkspace({ sessionId: "s1" })
    expect(list.map((x) => x.id)).toEqual([a.id])
  })

  it("getArtifactsForWorkspace recent scope only includes recent ids", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    useArtifactStore.getState().setArtifactWorkspaceScope("recent")
    const list = useArtifactStore.getState().getArtifactsForWorkspace()
    expect(list.map((x) => x.id)).toContain(a.id)
  })

  it("getArtifactsForWorkspace honors limit", () => {
    for (let i = 0; i < 5; i++) {
      useArtifactStore.getState().createArtifact({
        sessionId: "s",
        messageId: "m",
        type: "code",
        title: `t${i}`,
        content: "x",
      })
    }
    expect(
      useArtifactStore.getState().getArtifactsForWorkspace({ sessionId: "s", limit: 2 })
    ).toHaveLength(2)
  })
})

describe("autoCreateFromContent", () => {
  const codeBlock = "```js\n" + "console.log(1)\n".repeat(15) + "```"

  it.each([false, true])(
    "only moves the workspace session for focused creation (focused=%s)",
    async (focused) => {
      mockActiveSessionId = "foreground"
      const foreground = useArtifactStore.getState().createArtifact({
        sessionId: "foreground",
        messageId: "original",
        type: "code",
        title: "Foreground",
        content: "foreground content",
      })
      expect(useArtifactStore.getState().artifactWorkspace.sessionId).toBe("foreground")
      if (focused) mockActiveSessionId = "creating"
      const [created] = await useArtifactStore.getState().autoCreateFromContent({
        sessionId: "creating",
        messageId: "m",
        content: codeBlock,
      })
      expect(useArtifactStore.getState().artifactWorkspace.sessionId).toBe(
        focused ? "creating" : "foreground"
      )
      expect(activeTab("creating")).toBe(created.id)
      expect(openTabs("creating")).toContain(created.id)
      expect(activeTab("foreground")).toBe(foreground.id)
      expect(useArtifactStore.getState().artifactWorkspace.recentArtifactIds[0]).toBe(created.id)
      if (!focused) {
        expect(
          useArtifactStore
            .getState()
            .getArtifactsForWorkspace()
            .map((artifact) => artifact.id)
        ).toEqual([foreground.id])
      }
    }
  )

  it.each(["switch", "clear", "switch-back", "target"])(
    "abandons creation when account storage changes during import (%s)",
    async (transition) => {
      activateArtifactAccountStorage("account-A")
      const pending = useArtifactStore.getState().autoCreateFromContent({
        sessionId: "s",
        messageId: "m",
        content: codeBlock,
      })
      if (transition === "clear") clearArtifactAccountStorage()
      else if (transition === "target") resetArtifactTargetContent()
      else activateArtifactAccountStorage("account-B")
      if (transition === "switch-back") activateArtifactAccountStorage("account-A")
      try {
        expect(await pending).toEqual([])
        expect(useArtifactStore.getState().artifacts).toEqual({})
        expect(mockHooksManager.dispatchArtifactCreate).not.toHaveBeenCalled()
      } finally {
        clearArtifactAccountStorage()
      }
    }
  )

  it.each([
    { minLines: undefined, enabledTypes: undefined },
    { minLines: NaN, enabledTypes: null },
    { minLines: Infinity, enabledTypes: "code" },
    { minLines: "1", enabledTypes: ["unknown"] },
    { minLines: undefined, enabledTypes: ["code", "unknown"] },
  ])("falls back to valid detection defaults for %j", async (config) => {
    const created = await useArtifactStore.getState().autoCreateFromContent({
      sessionId: "s",
      messageId: "m",
      content: codeBlock,
      config: config as never,
    })
    expect(created).toHaveLength(1)
    expect(created[0].type).toBe("code")
    expect(
      await useArtifactStore.getState().autoCreateFromContent({
        sessionId: "s",
        messageId: "short",
        content: "```js\nconsole.log(1)\n```",
        config: config as never,
      })
    ).toEqual([])
  })

  it("abandons creation if account storage changes during the session lookup", async () => {
    let resolveSession!: (value: undefined) => void
    jest.mocked(getSession).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSession = resolve
      })
    )
    activateArtifactAccountStorage("account-A")
    const pending = useArtifactStore.getState().autoCreateFromContent({
      sessionId: "s",
      messageId: "m",
      content: codeBlock,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getSession).toHaveBeenCalledWith("s")
    activateArtifactAccountStorage("account-B")
    resolveSession(undefined)
    try {
      expect(await pending).toEqual([])
      expect(useArtifactStore.getState().artifacts).toEqual({})
      expect(mockHooksManager.dispatchArtifactCreate).not.toHaveBeenCalled()
    } finally {
      clearArtifactAccountStorage()
    }
  })

  it("propagates a failed session lookup without misattributing or inserting artifacts", async () => {
    mockActiveProjectId = "project-B"
    const failure = new Error("session read failed")
    jest.mocked(getSession).mockRejectedValueOnce(failure)
    await expect(
      useArtifactStore.getState().autoCreateFromContent({
        sessionId: "s",
        messageId: "m",
        content: codeBlock,
      })
    ).rejects.toBe(failure)
    expect(useArtifactStore.getState().artifacts).toEqual({})
  })

  it("preserves an explicitly empty allowed-types list", async () => {
    expect(
      await useArtifactStore.getState().autoCreateFromContent({
        sessionId: "s",
        messageId: "m",
        content: codeBlock,
        config: { enabledTypes: [] },
      })
    ).toEqual([])
  })

  it.each([{ projectId: "project-A" }, { executionContext: { projectId: "project-A" } }])(
    "attributes background artifacts to their session workspace: %j",
    async (binding) => {
      mockActiveProjectId = "project-B"
      jest.mocked(getSession).mockResolvedValueOnce({ id: "s", ...binding } as never)
      const [created] = await useArtifactStore.getState().autoCreateFromContent({
        sessionId: "s",
        messageId: "m",
        content: codeBlock,
      })
      expect(created.projectId).toBe("project-A")
      expect(useArtifactStore.getState().getArtifactsForWorkspace({ sessionId: "s" })).toEqual([])
      useArtifactStore.getState().purgeProject("project-A")
      expect(useArtifactStore.getState().getArtifact(created.id)).toBeUndefined()
    }
  )

  it("captures the fallback project before awaiting an unbound session", async () => {
    mockActiveProjectId = "project-A"
    const pending = useArtifactStore.getState().autoCreateFromContent({
      sessionId: "s",
      messageId: "m",
      content: codeBlock,
    })
    mockActiveProjectId = "project-B"
    expect((await pending)[0].projectId).toBe("project-A")
  })

  it("does not inherit UI workspace for a durable binding with no project", async () => {
    mockActiveProjectId = "project-B"
    jest.mocked(getSession).mockResolvedValueOnce({ executionContext: {} } as never)
    const [created] = await useArtifactStore.getState().autoCreateFromContent({
      sessionId: "s",
      messageId: "m",
      content: codeBlock,
    })
    expect(created.projectId).toBeUndefined()
  })

  it("persists the Diagram Design renderer profile from detected HTML", async () => {
    const html = [
      "<!doctype html>",
      '<html><head><meta name="cognia-renderer" content="diagram-design-v1"></head>',
      '<body><svg viewBox="0 0 100 100"></svg></body></html>',
    ].join("\n")
    const [created] = await useArtifactStore.getState().autoCreateFromContent({
      sessionId: "s",
      messageId: "diagram-message",
      content: `\`\`\`html\n${html}\n\`\`\``,
    })
    expect(created.metadata?.rendererProfile).toBe("diagram-design-v1")
  })

  it("persists the chart shape a fenced payload declared", async () => {
    // Detection never used to set chartType, so a fenced pie arrived in the
    // dock as a line chart with no way for the payload to say otherwise.
    const payload = JSON.stringify({ type: "pie", data: [{ name: "a", value: 1 }] }, null, 2)
    const [created] = await useArtifactStore.getState().autoCreateFromContent({
      sessionId: "s",
      messageId: "chart-message",
      content: "```json\n" + payload + "\n```",
    })
    expect(created.type).toBe("chart")
    expect(created.metadata?.chartType).toBe("pie")
  })

  it("creates artifacts from a multi-line code block", async () => {
    const md = "```js\n" + "console.log(1)\n".repeat(15) + "```"
    const out = await useArtifactStore.getState().autoCreateFromContent({
      sessionId: "s",
      messageId: "m1",
      content: md,
    })
    expect(out.length).toBeGreaterThanOrEqual(1)
    const created = Object.values(useArtifactStore.getState().artifacts)
    expect(created.length).toBeGreaterThanOrEqual(1)
  })

  it("dedupes by source fingerprint when called twice with the same content", async () => {
    const md = "```js\n" + "console.log(1)\n".repeat(15) + "```"
    await useArtifactStore.getState().autoCreateFromContent({
      sessionId: "s",
      messageId: "m1",
      content: md,
    })
    await useArtifactStore.getState().autoCreateFromContent({
      sessionId: "s",
      messageId: "m1",
      content: md,
    })
    expect(Object.keys(useArtifactStore.getState().artifacts)).toHaveLength(1)
  })
})

describe("artifact version history", () => {
  it("saveArtifactVersion + getArtifactVersions round-trip", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "t", content: "x" })
    const v = useArtifactStore.getState().saveArtifactVersion(a.id, "first")
    expect(v).not.toBeNull()
    const versions = useArtifactStore.getState().getArtifactVersions(a.id)
    expect(versions).toHaveLength(1)
    expect(versions[0].changeDescription).toBe("first")
  })

  it("saveArtifactVersion returns null for unknown id", () => {
    expect(useArtifactStore.getState().saveArtifactVersion("missing")).toBeNull()
  })

  it("restoreArtifactVersion restores the snapshotted title, content, and metadata", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "Original",
      content: "v1",
      metadata: { plugin: { kind: "test/workbook", schemaVersion: 1, ownerPluginId: "test" } },
    })
    useArtifactStore.getState().saveArtifactVersion(a.id, "snapshot")
    useArtifactStore.getState().updateArtifact(a.id, {
      title: "Updated",
      content: "v2",
      metadata: { plugin: { kind: "test/workbook", schemaVersion: 2, ownerPluginId: "test" } },
    })
    const versions = useArtifactStore.getState().getArtifactVersions(a.id)
    useArtifactStore.getState().restoreArtifactVersion(a.id, versions[0].id)
    expect(useArtifactStore.getState().artifacts[a.id]).toMatchObject({
      title: "Original",
      content: "v1",
      metadata: {
        plugin: { kind: "test/workbook", schemaVersion: 1, ownerPluginId: "test" },
      },
    })
  })

  it("restoreArtifactVersion keeps relationships formed after the snapshot (C04)", () => {
    const store = useArtifactStore.getState()
    const a = store.createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "t",
      content: "v1",
      metadata: { runnable: false },
    })
    const snapshot = store.saveArtifactVersion(a.id, "before handoff")!
    const docId = useArtifactStore.getState().createCanvasDocument({
      title: "t",
      content: "v1",
      language: "javascript",
      type: "code",
      sourceArtifactId: a.id,
      createdBy: "user",
    })
    useArtifactStore.getState().updateArtifact(a.id, { content: "v2" })
    useArtifactStore.getState().restoreArtifactVersion(a.id, snapshot.id)
    expect(useArtifactStore.getState().artifacts[a.id]).toMatchObject({
      content: "v1",
      metadata: { runnable: false, derivedFromCanvasDocumentId: docId },
    })
  })

  it("restoreArtifactVersion ignores unknown versions", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "t", content: "v1" })
    useArtifactStore.getState().restoreArtifactVersion(a.id, "missing")
    expect(useArtifactStore.getState().artifacts[a.id].content).toBe("v1")
  })

  it("restoreArtifactVersion records the default English auto-save description when none is given", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "t", content: "v1" })
    useArtifactStore.getState().saveArtifactVersion(a.id, "snapshot")
    useArtifactStore.getState().updateArtifact(a.id, { content: "v2" })
    const versions = useArtifactStore.getState().getArtifactVersions(a.id)
    useArtifactStore.getState().restoreArtifactVersion(a.id, versions[0].id)
    const after = useArtifactStore.getState().getArtifactVersions(a.id)
    const autoSave = after.find((v) => v.changeDescription === "Auto-saved before restore")
    expect(autoSave).toBeTruthy()
  })

  it("restoreArtifactVersion uses the provided localized auto-save description", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "t", content: "v1" })
    useArtifactStore.getState().saveArtifactVersion(a.id, "snapshot")
    useArtifactStore.getState().updateArtifact(a.id, { content: "v2" })
    const versions = useArtifactStore.getState().getArtifactVersions(a.id)
    useArtifactStore.getState().restoreArtifactVersion(a.id, versions[0].id, "恢复前自动保存")
    const after = useArtifactStore.getState().getArtifactVersions(a.id)
    const autoSave = after.find((v) => v.changeDescription === "恢复前自动保存")
    expect(autoSave).toBeTruthy()
  })

  it("getArtifactVersions returns [] for unknown id", () => {
    expect(useArtifactStore.getState().getArtifactVersions("missing")).toEqual([])
  })
})

describe("canvas documents", () => {
  it("createCanvasDocument opens the canvas panel", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "console.log(1)",
      language: "javascript",
      type: "code",
    })
    expect(id).toBeDefined()
    const s = useArtifactStore.getState()
    expect(s.activeCanvasId).toBe(id)
  })

  it("updateCanvasDocument bumps updatedAt for content changes", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    const before = useArtifactStore.getState().canvasDocuments[id].updatedAt
    useArtifactStore.getState().updateCanvasDocument(id, { content: "v2" })
    const after = useArtifactStore.getState().canvasDocuments[id]
    expect(after.content).toBe("v2")
    expect(after.editorContext?.saveState).toBe("dirty")
    expect(after.updatedAt).not.toBe(before)
  })

  it("updateCanvasDocument is a no-op for unknown ids", () => {
    useArtifactStore.getState().updateCanvasDocument("missing", { content: "x" })
    expect(useArtifactStore.getState().canvasDocuments).toEqual({})
  })

  it("setActiveCanvas drives the canvas surface on its own", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "x",
      language: "javascript",
      type: "code",
    })
    useArtifactStore.getState().setActiveCanvas(null)
    expect(useArtifactStore.getState().activeCanvasId).toBeNull()
    useArtifactStore.getState().setActiveCanvas(id)
    expect(useArtifactStore.getState().activeCanvasId).toBe(id)
  })

  it("deleteCanvasDocument clears active when needed", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "x",
      language: "javascript",
      type: "code",
    })
    useArtifactStore.getState().deleteCanvasDocument(id)
    expect(useArtifactStore.getState().canvasDocuments).toEqual({})
    expect(useArtifactStore.getState().activeCanvasId).toBeNull()
  })

  it("canvas suggestions add / update / apply / clear", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "a\nb\nc",
      language: "javascript",
      type: "code",
    })
    useArtifactStore.getState().addSuggestion(id, {
      type: "edit",
      range: { startLine: 1, endLine: 1 },
      originalText: "b",
      suggestedText: "B",
      explanation: "case",
      status: "pending",
    })
    const sugId = useArtifactStore.getState().canvasDocuments[id].aiSuggestions![0].id
    useArtifactStore.getState().updateSuggestionStatus(id, sugId, "rejected")
    expect(
      useArtifactStore.getState().canvasDocuments[id].aiSuggestions!.find((s) => s.id === sugId)!
        .status
    ).toBe("rejected")
    useArtifactStore.getState().applySuggestion(id, sugId)
    expect(useArtifactStore.getState().canvasDocuments[id].content).toContain("B")
    useArtifactStore.getState().clearSuggestions(id)
    expect(useArtifactStore.getState().canvasDocuments[id].aiSuggestions).toEqual([])
  })

  it("addSuggestion is a no-op for unknown documents", () => {
    useArtifactStore.getState().addSuggestion("missing", {
      type: "edit",
      range: { startLine: 0, endLine: 0 },
      originalText: "",
      suggestedText: "",
      explanation: "",
      status: "pending",
    })
    expect(useArtifactStore.getState().canvasDocuments).toEqual({})
  })

  it("saveCanvasVersion + restoreCanvasVersion + delete + getCanvasVersions + compareVersions", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    const v1 = useArtifactStore.getState().saveCanvasVersion(id, "first")
    expect(v1).not.toBeNull()
    useArtifactStore.getState().updateCanvasDocument(id, { content: "v2" })
    const v2 = useArtifactStore.getState().saveCanvasVersion(id, "second")
    const versions = useArtifactStore.getState().getCanvasVersions(id)
    expect(versions.length).toBeGreaterThanOrEqual(2)
    useArtifactStore.getState().restoreCanvasVersion(id, v1!.id)
    expect(useArtifactStore.getState().canvasDocuments[id].content).toBe("v1")
    useArtifactStore.getState().deleteCanvasVersion(id, v2!.id)
    expect(
      useArtifactStore.getState().canvasDocuments[id].versions!.some((v) => v.id === v2!.id)
    ).toBe(false)
    const cmp = useArtifactStore.getState().compareVersions(id, v1!.id, v1!.id)
    expect(cmp).not.toBeNull()
  })

  it("restoreCanvasVersion uses provided localized auto-save description", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    const v1 = useArtifactStore.getState().saveCanvasVersion(id, "first")
    useArtifactStore.getState().updateCanvasDocument(id, { content: "v2" })
    useArtifactStore.getState().restoreCanvasVersion(id, v1!.id, "恢复前自动保存")
    const versions = useArtifactStore.getState().canvasDocuments[id].versions!
    expect(versions.some((v) => v.description === "恢复前自动保存")).toBe(true)
  })

  it("saveCanvasVersion returns null for unknown id", () => {
    expect(useArtifactStore.getState().saveCanvasVersion("missing")).toBeNull()
  })

  it("getCanvasVersions returns [] for unknown id", () => {
    expect(useArtifactStore.getState().getCanvasVersions("missing")).toEqual([])
  })

  it("compareVersions returns null when versions are missing", () => {
    expect(useArtifactStore.getState().compareVersions("missing", "x", "y")).toBeNull()
  })
})

describe("applyCanvasReview refuses a stale proposal", () => {
  function seedWithProposal() {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "one\ntwo\nthree",
      language: "markdown",
      type: "text",
    })
    const review = useArtifactStore
      .getState()
      .proposeCanvasReview(id, "one\nTWO\nthree", { actionType: "improve" })!
    useArtifactStore.getState().setReviewItemStatus(id, review.items[0].id, "accepted")
    return { id, review }
  }

  it("applies against the baseline it was diffed from", () => {
    const { id } = seedWithProposal()
    useArtifactStore.getState().applyCanvasReview(id, "applied")
    expect(useArtifactStore.getState().canvasDocuments[id].content).toBe("one\nTWO\nthree")
    expect(useArtifactStore.getState().pendingReviews[id]).toBeUndefined()
  })

  it("refuses when the buffer moved, even with no isStale flag set", () => {
    // Accepted hunks are applied BY LINE NUMBER, so applying one against moved
    // content corrupts the document with no error. The flag only gets set by
    // `updateCanvasDocument`, and a proposal can outlive that write.
    const { id } = seedWithProposal()
    useArtifactStore.setState((state) => ({
      canvasDocuments: {
        ...state.canvasDocuments,
        [id]: { ...state.canvasDocuments[id], content: "zero\none\ntwo\nthree" },
      },
      pendingReviews: {
        ...state.pendingReviews,
        [id]: { ...state.pendingReviews[id], isStale: false },
      },
    }))

    useArtifactStore.getState().applyCanvasReview(id, "applied")

    expect(useArtifactStore.getState().canvasDocuments[id].content).toBe("zero\none\ntwo\nthree")
  })

  it("marks the refused proposal stale so the panel can offer rerun or discard", () => {
    const { id } = seedWithProposal()
    useArtifactStore.setState((state) => ({
      canvasDocuments: {
        ...state.canvasDocuments,
        [id]: { ...state.canvasDocuments[id], content: "moved" },
      },
      pendingReviews: {
        ...state.pendingReviews,
        [id]: { ...state.pendingReviews[id], isStale: false },
      },
    }))

    useArtifactStore.getState().applyCanvasReview(id)

    // A button that silently does nothing is worse than one that explains.
    expect(useArtifactStore.getState().pendingReviews[id]?.isStale).toBe(true)
  })

  it("stamps the baseline hash on the proposal", () => {
    const { review } = seedWithProposal()
    expect(review.baseContentHash).toBeTruthy()
  })
})

describe("canvas AI workbench state", () => {
  function seed() {
    return useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "body",
      language: "markdown",
      type: "text",
    })
  }

  it("reads as the empty workbench before anything writes to it", () => {
    const id = seed()
    expect(useArtifactStore.getState().canvasDocuments[id].aiWorkbench).toBeUndefined()
    useArtifactStore.getState().updateCanvasWorkbench(id, { promptDraft: "hi" })
    expect(useArtifactStore.getState().canvasDocuments[id].aiWorkbench).toEqual({
      promptDraft: "hi",
      selectedPresetAction: null,
      attachments: [],
      actionHistory: [],
      isInlineCommandOpen: false,
    })
  })

  it("does not bump updatedAt, so typing a prompt cannot reorder the rail", () => {
    const id = seed()
    const before = useArtifactStore.getState().canvasDocuments[id].updatedAt
    useArtifactStore.getState().updateCanvasWorkbench(id, { promptDraft: "a" })
    expect(useArtifactStore.getState().canvasDocuments[id].updatedAt).toEqual(before)
  })

  it("ignores a write to a document that is gone", () => {
    expect(() =>
      useArtifactStore.getState().updateCanvasWorkbench("ghost", { promptDraft: "x" })
    ).not.toThrow()
  })

  it("records history newest-first and caps it", () => {
    const id = seed()
    for (let i = 0; i < MAX_CANVAS_ACTION_HISTORY + 5; i += 1) {
      useArtifactStore.getState().appendCanvasActionHistory(id, {
        id: `h${i}`,
        requestId: `h${i}`,
        actionType: "improve",
        prompt: `p${i}`,
        scope: "document",
        entryPoint: "toolbar",
        createdAt: new Date(),
        status: "completed",
        attachmentSummary: [],
      })
    }
    const history = useArtifactStore.getState().canvasDocuments[id].aiWorkbench!.actionHistory
    // The history rides on the row the Dexie mirror rewrites on every change,
    // so an unbounded list would grow the write with the session.
    expect(history).toHaveLength(MAX_CANVAS_ACTION_HISTORY)
    expect(history[0].prompt).toBe(`p${MAX_CANVAS_ACTION_HISTORY + 4}`)
  })

  it("settles a history entry in place", () => {
    const id = seed()
    useArtifactStore.getState().appendCanvasActionHistory(id, {
      id: "h1",
      requestId: "h1",
      actionType: "improve",
      prompt: "p",
      scope: "document",
      entryPoint: "toolbar",
      createdAt: new Date(),
      status: "pending-review",
      attachmentSummary: [],
    })

    useArtifactStore
      .getState()
      .updateCanvasActionHistoryEntry(id, "h1", { status: "failed", error: "network" })

    const [entry] = useArtifactStore.getState().canvasDocuments[id].aiWorkbench!.actionHistory
    expect(entry).toMatchObject({ status: "failed", error: "network" })
  })

  it("ignores settling an entry that is not there", () => {
    const id = seed()
    useArtifactStore.getState().updateCanvasWorkbench(id, { promptDraft: "x" })
    expect(() =>
      useArtifactStore.getState().updateCanvasActionHistoryEntry(id, "ghost", { status: "failed" })
    ).not.toThrow()
  })
})

describe("deleteCanvasDocument cascade", () => {
  it("lets go of the layout references that would otherwise outlive the document", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Linked",
      content: "x",
      language: "markdown",
      type: "text",
    })
    useCanvasLayoutStore.getState().openDocument(id)
    useCanvasLayoutStore.getState().pinDocument(id)

    useArtifactStore.getState().deleteCanvasDocument(id)

    // A pin or a tab pointing at a deleted document renders as a ghost row.
    expect(useCanvasLayoutStore.getState().openDocIds).not.toContain(id)
    expect(useCanvasLayoutStore.getState().isPinned(id)).toBe(false)
  })

  it("calls the cross-store disposers", () => {
    const disposer = jest.fn()
    registerCanvasDocumentDisposer("test-owner", disposer)
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Owned",
      content: "x",
      language: "markdown",
      type: "text",
    })

    useArtifactStore.getState().deleteCanvasDocument(id)

    expect(disposer).toHaveBeenCalledWith(id)
    unregisterCanvasDocumentDisposer("test-owner")
  })

  it("moves focus to the neighbouring tab instead of the empty state", () => {
    const first = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "First",
      content: "a",
      language: "markdown",
      type: "text",
    })
    const second = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Second",
      content: "b",
      language: "markdown",
      type: "text",
    })
    useCanvasLayoutStore.getState().openDocument(first)
    useCanvasLayoutStore.getState().openDocument(second)
    useArtifactStore.getState().setActiveCanvas(second)

    useArtifactStore.getState().deleteCanvasDocument(second)

    expect(useArtifactStore.getState().activeCanvasId).toBe(first)
  })

  it("does not announce a focus change when a background document is deleted", () => {
    const active = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Active",
      content: "a",
      language: "markdown",
      type: "text",
    })
    const background = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Background",
      content: "b",
      language: "markdown",
      type: "text",
    })
    useCanvasLayoutStore.getState().openDocument(active)
    useCanvasLayoutStore.getState().openDocument(background)
    useArtifactStore.getState().setActiveCanvas(active)
    mockHooksManager.dispatchCanvasSwitch.mockClear()

    useArtifactStore.getState().deleteCanvasDocument(background)

    expect(useArtifactStore.getState().activeCanvasId).toBe(active)
    expect(mockHooksManager.dispatchCanvasSwitch).not.toHaveBeenCalled()
  })
})

describe("getCanvasDocumentsForWorkspace (Canvas workspace isolation)", () => {
  function seedIn(projectId: string | null, title: string) {
    mockActiveProjectId = projectId
    return useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title,
      content: title,
      language: "markdown",
      type: "text",
    })
  }

  it("lists only the active workspace's documents", () => {
    seedIn("proj-A", "Alpha")
    seedIn("proj-B", "Beta")

    mockActiveProjectId = "proj-A"
    expect(
      useArtifactStore
        .getState()
        .getCanvasDocumentsForWorkspace()
        .map((doc) => doc.title)
    ).toEqual(["Alpha"])

    mockActiveProjectId = "proj-B"
    expect(
      useArtifactStore
        .getState()
        .getCanvasDocumentsForWorkspace()
        .map((doc) => doc.title)
    ).toEqual(["Beta"])
  })

  it("grandfathers documents with no projectId, like artifacts do", () => {
    const id = seedIn(null, "Legacy")
    expect(useArtifactStore.getState().canvasDocuments[id].projectId).toBeUndefined()

    mockActiveProjectId = "proj-A"
    expect(
      useArtifactStore
        .getState()
        .getCanvasDocumentsForWorkspace()
        .map((doc) => doc.title)
    ).toEqual(["Legacy"])
  })

  it("returns every workspace's documents when no workspace is active", () => {
    seedIn("proj-A", "Alpha")
    seedIn("proj-B", "Beta")
    mockActiveProjectId = null
    expect(useArtifactStore.getState().getCanvasDocumentsForWorkspace()).toHaveLength(2)
  })

  it("narrows by sessionId on top of the workspace scope", () => {
    mockActiveProjectId = "proj-A"
    useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      sessionId: "s1",
      title: "InSession",
      content: "a",
      language: "markdown",
      type: "text",
    })
    useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      sessionId: "s2",
      title: "OtherSession",
      content: "b",
      language: "markdown",
      type: "text",
    })

    expect(
      useArtifactStore
        .getState()
        .getCanvasDocumentsForWorkspace({ sessionId: "s1" })
        .map((doc) => doc.title)
    ).toEqual(["InSession"])
  })

  it("sorts newest-first and honours limit", () => {
    mockActiveProjectId = "proj-A"
    const older = seedIn("proj-A", "Older")
    const newer = seedIn("proj-A", "Newer")
    useArtifactStore.setState((state) => ({
      canvasDocuments: {
        ...state.canvasDocuments,
        [older]: { ...state.canvasDocuments[older], updatedAt: new Date(1_000) },
        [newer]: { ...state.canvasDocuments[newer], updatedAt: new Date(2_000) },
      },
    }))

    const rows = useArtifactStore.getState().getCanvasDocumentsForWorkspace({ limit: 1 })
    expect(rows.map((doc) => doc.title)).toEqual(["Newer"])
  })
})

describe("clearSessionData", () => {
  it("removes only the matching session's artifacts", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s2", messageId: "m", type: "code", title: "b", content: "y" })
    useArtifactStore.getState().clearSessionData("s1")
    const remaining = useArtifactStore.getState().artifacts
    expect(remaining[a.id]).toBeUndefined()
    expect(remaining[b.id]).toBeDefined()
  })
})

describe("getArtifact / getSessionArtifacts / search / filter / recent", () => {
  it("getArtifact returns rehydrated record", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "t", content: "x" })
    expect(useArtifactStore.getState().getArtifact(a.id)?.id).toBe(a.id)
    expect(useArtifactStore.getState().getArtifact("missing")).toBeUndefined()
  })

  it("searchArtifacts matches title/type/language", () => {
    useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "Alpha",
      content: "x",
      language: "python",
    })
    useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "html",
      title: "Beta",
      content: "<html></html>",
    })
    expect(useArtifactStore.getState().searchArtifacts("alpha")).toHaveLength(1)
    expect(useArtifactStore.getState().searchArtifacts("html")).toHaveLength(1)
    expect(useArtifactStore.getState().searchArtifacts("python")).toHaveLength(1)
  })

  it("filterArtifactsByType honors session scope", () => {
    useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s2", messageId: "m", type: "code", title: "b", content: "y" })
    expect(useArtifactStore.getState().filterArtifactsByType("code")).toHaveLength(2)
    expect(useArtifactStore.getState().filterArtifactsByType("code", "s1")).toHaveLength(1)
  })

  it("getRecentArtifacts respects limit", () => {
    for (let i = 0; i < 5; i++) {
      useArtifactStore.getState().createArtifact({
        sessionId: "s",
        messageId: "m",
        type: "code",
        title: `t${i}`,
        content: "x",
      })
    }
    expect(useArtifactStore.getState().getRecentArtifacts(3)).toHaveLength(3)
  })

  it("getSessionArtifacts only includes the matching session and rehydrates dates", () => {
    useArtifactStore.getState().createArtifact({
      sessionId: "s1",
      messageId: "m",
      type: "code",
      title: "a",
      content: "x",
    })
    useArtifactStore.getState().createArtifact({
      sessionId: "s2",
      messageId: "m",
      type: "code",
      title: "b",
      content: "y",
    })
    const list = useArtifactStore.getState().getSessionArtifacts("s1")
    expect(list).toHaveLength(1)
    expect(list[0].title).toBe("a")
    expect(list[0].createdAt).toBeInstanceOf(Date)
  })
})

describe("setActiveArtifact unknown id", () => {
  it("still parks the named session on an id that does not resolve", () => {
    // An id can outlive its artifact (LRU eviction, or a delete in another
    // tab); the caller names the session because the artifact can't.
    useArtifactStore.getState().setActiveArtifact("does-not-exist", "s1")
    expect(activeTab()).toBe("does-not-exist")
  })
})

describe("rehydrateArtifactMetadata", () => {
  it("rehydrates lastAccessedAt from an ISO string in persisted state", () => {
    const iso = "2024-05-01T00:00:00.000Z"
    useArtifactStore.setState({
      artifacts: {
        ar: {
          id: "ar",
          sessionId: "s",
          messageId: "m",
          type: "code",
          title: "t",
          content: "x",
          version: 1,
          createdAt: iso as unknown as Date,
          updatedAt: iso as unknown as Date,
          metadata: {
            lastAccessedAt: iso as unknown as Date,
          },
        },
      },
    })
    const a = useArtifactStore.getState().getArtifact("ar")
    expect(a?.metadata?.lastAccessedAt).toBeInstanceOf(Date)
    expect((a?.metadata?.lastAccessedAt as Date).toISOString()).toBe(iso)
  })

  it("returns undefined metadata when none was set on the artifact", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "t",
      content: "x",
    })
    const fetched = useArtifactStore.getState().getArtifact(a.id)
    expect(fetched?.metadata).toBeUndefined()
  })
})

describe("artifact workspace filters - branch coverage", () => {
  it("typeFilter excludes mismatched artifact types", () => {
    useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "code-1",
      content: "x",
    })
    useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "html",
      title: "html-1",
      content: "<html></html>",
    })
    useArtifactStore.getState().setArtifactWorkspaceFilters({ typeFilter: "html" })
    const list = useArtifactStore.getState().getArtifactsForWorkspace({ sessionId: "s" })
    expect(list).toHaveLength(1)
    expect(list[0].title).toBe("html-1")
  })

  it("runtimeFilter excludes artifacts whose runtimeHealth does not match", () => {
    const a = useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "ready",
      content: "x",
      metadata: { runtimeHealth: "ready" },
    })
    useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "errored",
      content: "y",
      metadata: { runtimeHealth: "error" },
    })
    useArtifactStore.getState().setArtifactWorkspaceFilters({ runtimeFilter: "ready" })
    const list = useArtifactStore.getState().getArtifactsForWorkspace({ sessionId: "s" })
    expect(list.map((x) => x.id)).toEqual([a.id])
  })

  it("searchQuery matches title, type, or language", () => {
    useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "Alpha",
      content: "x",
      language: "python",
    })
    useArtifactStore.getState().createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "html",
      title: "Beta",
      content: "<html></html>",
    })
    useArtifactStore.getState().setArtifactWorkspaceFilters({ searchQuery: "alpha" })
    expect(
      useArtifactStore
        .getState()
        .getArtifactsForWorkspace({ sessionId: "s" })
        .map((x) => x.title)
    ).toEqual(["Alpha"])
    useArtifactStore.getState().setArtifactWorkspaceFilters({ searchQuery: "html" })
    expect(
      useArtifactStore
        .getState()
        .getArtifactsForWorkspace({ sessionId: "s" })
        .map((x) => x.title)
    ).toEqual(["Beta"])
    useArtifactStore.getState().setArtifactWorkspaceFilters({ searchQuery: "python" })
    expect(
      useArtifactStore
        .getState()
        .getArtifactsForWorkspace({ sessionId: "s" })
        .map((x) => x.title)
    ).toEqual(["Alpha"])
  })

  it("falls back to recent ids when scope is recent", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s2", messageId: "m", type: "code", title: "b", content: "y" })
    // Manually drop b from recents so scope=recent only sees a
    useArtifactStore.setState((state) => ({
      artifactWorkspace: {
        ...state.artifactWorkspace,
        scope: "recent",
        recentArtifactIds: [a.id],
      },
    }))
    const list = useArtifactStore.getState().getArtifactsForWorkspace()
    expect(list.map((x) => x.id)).toEqual([a.id])
    expect(list.find((x) => x.id === b.id)).toBeUndefined()
  })
})

describe("deleteArtifact + returnContext interaction", () => {
  it("clears returnContext when the deleted artifact matches it", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "t", content: "x" })
    useArtifactStore.setState((state) => ({
      artifactWorkspace: {
        ...state.artifactWorkspace,
        returnContext: {
          scope: "session",
          sessionId: "s",
          searchQuery: "",
          typeFilter: "all",
          runtimeFilter: "all",
          activeArtifactId: a.id,
        },
      },
    }))
    useArtifactStore.getState().deleteArtifact(a.id)
    expect(useArtifactStore.getState().artifactWorkspace.returnContext).toBeNull()
  })

  it("preserves returnContext when the deleted artifact id does not match", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "b", content: "y" })
    useArtifactStore.setState((state) => ({
      artifactWorkspace: {
        ...state.artifactWorkspace,
        returnContext: {
          scope: "session",
          sessionId: "s",
          searchQuery: "",
          typeFilter: "all",
          runtimeFilter: "all",
          activeArtifactId: b.id,
        },
      },
    }))
    useArtifactStore.getState().deleteArtifact(a.id)
    expect(useArtifactStore.getState().artifactWorkspace.returnContext?.activeArtifactId).toBe(b.id)
  })

  it("falls back to a recent artifact when the active id is deleted", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "b", content: "y" })
    // Both a and b are in recents (newest first). Active artifact is b. Delete b.
    useArtifactStore.getState().deleteArtifact(b.id)
    expect(activeTab("s")).toBe(a.id)
  })

  it("uses returnContext to resolve the next active artifact when available", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "b", content: "y" })
    useArtifactStore.getState().setActiveArtifact(b.id)
    useArtifactStore.setState((state) => ({
      artifactWorkspace: {
        ...state.artifactWorkspace,
        returnContext: {
          scope: "session",
          sessionId: "s",
          searchQuery: "",
          typeFilter: "all",
          runtimeFilter: "all",
          activeArtifactId: a.id,
        },
      },
    }))
    useArtifactStore.getState().deleteArtifact(b.id)
    // returnContext should win over recent fallback
    expect(activeTab("s")).toBe(a.id)
  })
})

describe("openPanel honors returnContext when no active artifact", () => {
  it("activates the returnContext artifact when missing an active one", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "t", content: "x" })
    useArtifactStore.setState((state) => ({
      activeArtifactIdBySession: {},
      artifactWorkspace: {
        ...state.artifactWorkspace,
        returnContext: {
          scope: "session",
          sessionId: "s",
          searchQuery: "",
          typeFilter: "all",
          runtimeFilter: "all",
          activeArtifactId: a.id,
        },
      },
    }))
    useArtifactStore.getState().openPanel()
    // Restored into the session that owns the artifact, not a global slot.
    expect(activeTab("s")).toBe(a.id)
  })

  it("keeps the existing active id when set", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "t", content: "x" })
    useArtifactStore.getState().openPanel()
    expect(activeTab("s")).toBe(a.id)
  })
})

describe("deleteArtifacts batch returnContext handling", () => {
  it("clears returnContext when one of the deleted ids matches it", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    useArtifactStore.setState((state) => ({
      artifactWorkspace: {
        ...state.artifactWorkspace,
        returnContext: {
          scope: "session",
          sessionId: "s",
          searchQuery: "",
          typeFilter: "all",
          runtimeFilter: "all",
          activeArtifactId: a.id,
        },
      },
    }))
    useArtifactStore.getState().deleteArtifacts([a.id])
    expect(useArtifactStore.getState().artifactWorkspace.returnContext).toBeNull()
  })

  it("preserves returnContext when deleting unrelated ids", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "b", content: "y" })
    useArtifactStore.setState((state) => ({
      artifactWorkspace: {
        ...state.artifactWorkspace,
        returnContext: {
          scope: "session",
          sessionId: "s",
          searchQuery: "",
          typeFilter: "all",
          runtimeFilter: "all",
          activeArtifactId: a.id,
        },
      },
    }))
    useArtifactStore.getState().deleteArtifacts([b.id])
    expect(useArtifactStore.getState().artifactWorkspace.returnContext?.activeArtifactId).toBe(a.id)
  })

  it("preserves the active artifact when none of the deleted ids match it", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "b", content: "y" })
    useArtifactStore.getState().setActiveArtifact(a.id)
    useArtifactStore.getState().deleteArtifacts([b.id])
    expect(activeTab("s")).toBe(a.id)
  })
})

describe("updateCanvasDocument editor-context only updates", () => {
  it("does not bump updatedAt when only editorContext changes", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "x",
      language: "javascript",
      type: "code",
    })
    const beforeUpdated = useArtifactStore.getState().canvasDocuments[id].updatedAt
    useArtifactStore.getState().updateCanvasDocument(id, {
      editorContext: { saveState: "saved" },
    })
    expect(useArtifactStore.getState().canvasDocuments[id].updatedAt).toBe(beforeUpdated)
  })

  it("merges nested editor-context fields (selection / visibleRange / location)", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "x",
      language: "javascript",
      type: "code",
    })
    useArtifactStore.getState().updateCanvasDocument(id, {
      editorContext: {
        selection: { startLine: 1, endLine: 2 } as never,
        visibleRange: { startLine: 0, endLine: 10 } as never,
        location: { path: ["a", "b"] } as never,
      },
    })
    const ctx = useArtifactStore.getState().canvasDocuments[id].editorContext
    expect(ctx?.selection).toBeDefined()
    expect(ctx?.visibleRange).toBeDefined()
    expect(ctx?.location?.path).toEqual(["a", "b"])
  })

  it("merges with existing nested editor-context fields", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "x",
      language: "javascript",
      type: "code",
    })
    useArtifactStore.getState().updateCanvasDocument(id, {
      editorContext: {
        selection: { startLine: 1, endLine: 2 } as never,
        visibleRange: { startLine: 0, endLine: 10 } as never,
        location: { path: ["a"] } as never,
      },
    })
    useArtifactStore.getState().updateCanvasDocument(id, {
      editorContext: {
        selection: { startLine: 5, endLine: 6 } as never,
        visibleRange: { startLine: 3, endLine: 30 } as never,
        location: { path: undefined } as never,
      },
    })
    const ctx = useArtifactStore.getState().canvasDocuments[id].editorContext
    expect((ctx?.selection as { startLine: number } | undefined)?.startLine).toBe(5)
    expect((ctx?.visibleRange as { startLine: number } | undefined)?.startLine).toBe(3)
    // Path should fallback to the existing value when undefined
    expect(ctx?.location?.path).toEqual(["a"])
  })

  it("clears nested fields when explicitly passed undefined / null", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "x",
      language: "javascript",
      type: "code",
    })
    useArtifactStore.getState().updateCanvasDocument(id, {
      editorContext: {
        selection: { startLine: 1, endLine: 2 } as never,
        visibleRange: { startLine: 0, endLine: 10 } as never,
        location: { path: ["a"] } as never,
      },
    })
    useArtifactStore.getState().updateCanvasDocument(id, {
      editorContext: {
        selection: undefined,
        visibleRange: undefined,
        location: undefined,
      },
    })
    const ctx = useArtifactStore.getState().canvasDocuments[id].editorContext
    expect(ctx?.selection).toBeUndefined()
    expect(ctx?.visibleRange).toBeUndefined()
    expect(ctx?.location).toBeUndefined()
  })

  it("creates a saved editorContext scaffold when an undefined update is applied", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "x",
      language: "javascript",
      type: "code",
    })

    useArtifactStore.getState().updateCanvasDocument(id, { editorContext: undefined })

    expect(useArtifactStore.getState().canvasDocuments[id].editorContext).toEqual(
      expect.objectContaining({ saveState: "saved" })
    )
  })
})

describe("clearSessionData additional branches", () => {
  it("preserves another session's active tab when one session is purged", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s2", messageId: "m", type: "code", title: "b", content: "y" })
    useArtifactStore.getState().clearSessionData("s1")
    expect(activeTab("s2")).toBe(b.id)
    expect(activeTab("s1")).toBeNull()
    expect(useArtifactStore.getState().artifacts[a.id]).toBeUndefined()
  })

  it("clears the workspace sessionId when it matches the cleared session", () => {
    useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    useArtifactStore.getState().setArtifactWorkspaceScope("session", "s1")
    useArtifactStore.getState().clearSessionData("s1")
    expect(useArtifactStore.getState().artifactWorkspace.sessionId).toBeNull()
  })

  it("preserves the activeCanvasId for canvases that survive the purge", () => {
    const surviving = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      sessionId: "keep",
      title: "k",
      content: "x",
      language: "javascript",
      type: "code",
    })
    useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      sessionId: "purge",
      title: "p",
      content: "y",
      language: "javascript",
      type: "code",
    })
    useArtifactStore.setState({ activeCanvasId: surviving })
    useArtifactStore.getState().clearSessionData("purge")
    expect(useArtifactStore.getState().activeCanvasId).toBe(surviving)
  })

  it("nulls activeCanvasId when its document is purged", () => {
    const purged = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      sessionId: "purge",
      title: "p",
      content: "y",
      language: "javascript",
      type: "code",
    })
    useArtifactStore.setState({ activeCanvasId: purged })
    useArtifactStore.getState().clearSessionData("purge")
    expect(useArtifactStore.getState().activeCanvasId).toBeNull()
  })

  it("spares the artifacts and canvas documents Files keeps, dropping only their tabs", () => {
    const kept = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "k", content: "x" })
    const gone = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "g", content: "y" })
    const keptCanvas = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      sessionId: "s1",
      title: "kc",
      content: "x",
      language: "markdown",
      type: "text",
    })
    const goneCanvas = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      sessionId: "s1",
      title: "gc",
      content: "y",
      language: "markdown",
      type: "text",
    })
    useArtifactStore.getState().clearSessionData("s1", {
      artifactIds: new Set([kept.id]),
      canvasIds: new Set([keptCanvas]),
    })
    const state = useArtifactStore.getState()
    expect(state.artifacts[kept.id]?.sessionId).toBe("s1")
    expect(state.artifacts[gone.id]).toBeUndefined()
    expect(state.canvasDocuments[keptCanvas]?.sessionId).toBe("s1")
    expect(state.canvasDocuments[goneCanvas]).toBeUndefined()
    expect(activeTab("s1")).toBeNull()
  })
})

describe("persisted state", () => {
  const onDiskArtifact = (id: string) => ({
    id,
    sessionId: "session",
    messageId: "message",
    type: "code" as const,
    title: id,
    content: `content:${id}`,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  })

  const rehydrate = (snapshot: unknown) => {
    localStorage.setItem("cognia-artifacts", JSON.stringify(snapshot))
    let state!: ReturnType<typeof useArtifactStore.getState>
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require("./artifact-store") as typeof import("./artifact-store")
      state = mod.useArtifactStore.getState()
    })
    return state
  }

  it("restores the current version's preferences", () => {
    const state = rehydrate({
      state: {
        artifactWorkspace: { scope: "recent" },
        openArtifactIdsBySession: { s1: ["a1"], s2: ["a2"] },
        activeArtifactIdBySession: { s1: "a1", s2: "a2" },
      },
      version: 7,
    })
    expect(state.openArtifactIdsBySession).toEqual({ s1: ["a1"], s2: ["a2"] })
    expect(state.activeArtifactIdBySession).toEqual({ s1: "a1", s2: "a2" })
    // What that blob did not carry has its default, not nothing.
    expect(state.artifactWorkspace).toMatchObject({ scope: "recent", recentArtifactIds: [] })
  })

  it("drops a tab list or a filter that this build cannot use", () => {
    const state = rehydrate({
      state: {
        artifactWorkspace: { scope: "all", typeFilter: "hologram", returnContext: "elsewhere" },
        openArtifactIdsBySession: { s1: ["a1"], s2: "a2" },
      },
      version: 7,
    })
    expect(state.openArtifactIdsBySession).toEqual({ s1: ["a1"] })
    expect(state.artifactWorkspace).toMatchObject({
      scope: "session",
      typeFilter: "all",
      returnContext: null,
    })
  })

  it("never reads artifacts, versions or canvas documents from the blob", () => {
    // Dexie owns them; a blob that still carries them is not read back.
    const state = rehydrate({
      state: {
        artifacts: { a1: onDiskArtifact("a1") },
        artifactVersions: { a1: [] },
        canvasDocuments: { d1: { id: "d1" } },
      },
      version: 7,
    })
    expect(state.artifacts).toEqual({})
    expect(state.artifactVersions).toEqual({})
    expect(state.canvasDocuments).toEqual({})
  })

  it("starts over from a version whose tabs point at artifacts that are gone", () => {
    const state = rehydrate({
      state: {
        artifacts: { a1: onDiskArtifact("a1") },
        openArtifactIdsBySession: { s1: ["a1"] },
        activeArtifactIdBySession: { s1: "a1" },
      },
      version: 5,
    })
    expect(state.artifacts).toEqual({})
    expect(state.openArtifactIdsBySession).toEqual({})
    expect(state.activeArtifactIdBySession).toEqual({})
  })
})

describe("resolveNextActiveArtifactId fallback paths", () => {
  it("never hands a session a neighbour from another conversation", () => {
    const only = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s2", messageId: "m", type: "code", title: "b", content: "y" })
    // The workspace scope used to widen this fallback to every artifact in the
    // store, so deleting a conversation's last artifact parked it on one from
    // an unrelated conversation.
    useArtifactStore.setState((state) => ({
      artifactWorkspace: { ...state.artifactWorkspace, scope: "recent", sessionId: null },
    }))
    useArtifactStore.getState().deleteArtifact(only.id)
    expect(activeTab("s1")).toBeNull()
  })

  it("falls back to the session's newest artifact once recents are exhausted", () => {
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "b", content: "y" })
    const cS2 = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s2", messageId: "m", type: "code", title: "c", content: "z" })
    useArtifactStore.getState().setActiveArtifact(a.id)
    useArtifactStore.setState((state) => ({
      artifactWorkspace: {
        ...state.artifactWorkspace,
        recentArtifactIds: [],
        returnContext: null,
      },
    }))
    useArtifactStore.getState().deleteArtifact(a.id)
    expect(activeTab("s1")).toBe(b.id)
    expect(activeTab("s1")).not.toBe(cS2.id)
  })

  it("prefers the return context, but only when it belongs to the same session", () => {
    const aS1 = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    const bS1 = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "b", content: "y" })
    const cS2 = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s2", messageId: "m", type: "code", title: "c", content: "z" })
    useArtifactStore.getState().setActiveArtifact(aS1.id)
    useArtifactStore.setState((state) => ({
      artifactWorkspace: {
        ...state.artifactWorkspace,
        recentArtifactIds: [],
        returnContext: {
          activeArtifactId: cS2.id,
          scope: "session",
          sessionId: "s2",
          searchQuery: "",
          typeFilter: "all",
          runtimeFilter: "all",
        },
      },
    }))
    useArtifactStore.getState().deleteArtifact(aS1.id)
    // The return context names an artifact from s2, so s1 skips it.
    expect(activeTab("s1")).toBe(bS1.id)
  })
})

describe("persist partialize — artifacts live in Dexie", () => {
  it("writes neither artifacts nor their versions, whatever their size", async () => {
    // The old partialize wrote both, and to fit the ~5 MB localStorage ceiling
    // it cut each artifact's content at 100 KB and evicted everything past the
    // 200 most recent. Both losses were permanent: the truncated copy was what
    // the next reload read back. Dexie owns these two maps now
    // (`lib/artifacts/dexie-bridge.ts`), so the blob must not carry them at all.
    const big = "x".repeat(200_000)
    const artifact = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "big", content: big })
    useArtifactStore.getState().updateArtifact(artifact.id, { content: `${big}!` })

    // Any write flushes the persist middleware.
    useArtifactStore.getState().setArtifactWorkspaceFilters({ searchQuery: "" })
    flushPendingPersistWrites()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const persisted = localStorage.getItem("cognia-artifacts")
    expect(persisted).toBeTruthy()
    const parsed = JSON.parse(persisted!) as {
      state: Record<string, unknown>
      version: number
    }
    expect(parsed.state.artifacts).toBeUndefined()
    expect(parsed.state.artifactVersions).toBeUndefined()
    expect(parsed.state.canvasDocuments).toBeUndefined()
    expect(parsed.version).toBe(7)
    // The whole blob has to be smaller than the single artifact it used to
    // truncate; without this the assertions above could pass while the content
    // rode along under some other key.
    expect(persisted!.length).toBeLessThan(10_000)
    // …and the artifact itself is untouched in memory, full length and all.
    expect(useArtifactStore.getState().artifacts[artifact.id].content.length).toBe(big.length + 1)
  })

  it("still persists the dock preferences a reload needs", async () => {
    const artifact = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "keep", content: "c" })
    // `createArtifact` opens the tab and parks the session on it.
    flushPendingPersistWrites()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const parsed = JSON.parse(localStorage.getItem("cognia-artifacts")!) as {
      state: {
        artifactWorkspace: { scope: string; searchQuery: string; sessionId: string | null }
        openArtifactIdsBySession: Record<string, string[]>
        activeArtifactIdBySession: Record<string, string | null>
      }
    }
    expect(Object.values(parsed.state.openArtifactIdsBySession).flat()).toContain(artifact.id)
    expect(Object.values(parsed.state.activeArtifactIdBySession)).toContain(artifact.id)
    expect(parsed.state.artifactWorkspace.scope).toBeDefined()
    // Deliberately reset on write — see the partialize comment.
    expect(parsed.state.artifactWorkspace.searchQuery).toBe("")
    expect(parsed.state.artifactWorkspace.sessionId).toBeNull()
  })

  it("drops a tab and an active id whose artifact no longer exists", async () => {
    const artifact = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "gone", content: "c" })
    useArtifactStore.getState().deleteArtifact(artifact.id)
    flushPendingPersistWrites()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const parsed = JSON.parse(localStorage.getItem("cognia-artifacts")!) as {
      state: {
        openArtifactIdsBySession: Record<string, string[]>
        activeArtifactIdBySession: Record<string, string | null>
      }
    }
    expect(Object.values(parsed.state.openArtifactIdsBySession).flat()).not.toContain(artifact.id)
    expect(Object.values(parsed.state.activeArtifactIdBySession)).not.toContain(artifact.id)
  })
})

describe("canvas version retention (Settings → Canvas → Versions)", () => {
  // `version.maxVersions` + `version.keepNamedVersions` are written by the
  // canvas settings section and, until the store read them, changed nothing:
  // retention used a hard-coded 30-auto-save cap.
  function seed(count: number, opts: { named?: boolean } = {}) {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "doc",
      content: "v0",
      language: "javascript",
      type: "code",
    })
    const many = Array.from({ length: count }, (_, i) => ({
      id: `v-${i}`,
      content: `c-${i}`,
      title: "doc",
      createdAt: new Date(2023, 0, i + 1),
      isAutoSave: !opts.named,
      ...(opts.named ? { description: `named-${i}` } : {}),
    }))
    useArtifactStore.setState((state) => ({
      canvasDocuments: {
        ...state.canvasDocuments,
        [id]: { ...state.canvasDocuments[id], versions: many as never },
      },
    }))
    return id
  }

  function setRetention(patch: { maxVersions?: number; keepNamedVersions?: boolean }) {
    useCanvasSettingsStore.getState().updateVersionSettings(patch)
  }

  afterEach(() => {
    useCanvasSettingsStore.getState().resetSection("version")
  })

  it("prunes down to the configured maxVersions", () => {
    setRetention({ maxVersions: 10 })
    const id = seed(35)
    useArtifactStore.getState().saveCanvasVersion(id, "trigger", true)
    expect(useArtifactStore.getState().canvasDocuments[id].versions).toHaveLength(10)
  })

  it("honours a raised ceiling instead of the old hard-coded 30", () => {
    setRetention({ maxVersions: 100 })
    const id = seed(35)
    useArtifactStore.getState().saveCanvasVersion(id, "trigger", true)
    expect(useArtifactStore.getState().canvasDocuments[id].versions).toHaveLength(36)
  })

  it("keeps named versions when keepNamedVersions is on", () => {
    setRetention({ maxVersions: 5, keepNamedVersions: true })
    const id = seed(20, { named: true })
    useArtifactStore.getState().saveCanvasVersion(id, "trigger", true)
    const versions = useArtifactStore.getState().canvasDocuments[id].versions || []
    // Only the freshly added auto-save is prunable, and dropping it still
    // leaves the list over the ceiling — protected work is never deleted.
    expect(versions.filter((v) => v.description?.startsWith("named-"))).toHaveLength(20)
  })

  it("prunes named versions too once keepNamedVersions is off", () => {
    setRetention({ maxVersions: 5, keepNamedVersions: false })
    const id = seed(20, { named: true })
    useArtifactStore.getState().saveCanvasVersion(id, "trigger", true)
    expect(useArtifactStore.getState().canvasDocuments[id].versions).toHaveLength(5)
  })

  it("drops the oldest first", () => {
    setRetention({ maxVersions: 3, keepNamedVersions: false })
    const id = seed(10)
    useArtifactStore.getState().saveCanvasVersion(id, "trigger", true)
    const ids = (useArtifactStore.getState().canvasDocuments[id].versions || []).map((v) => v.id)
    expect(ids).toContain("v-9")
    expect(ids).not.toContain("v-0")
  })
})

// ---------------------------------------------------------------------------
// Plugin canvas hook wiring (ADR 0016 Tier 2)
// ---------------------------------------------------------------------------

describe("canvas plugin hook dispatches", () => {
  it("createCanvasDocument fires onCanvasCreate + onCanvasSwitch", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    expect(mockHooksManager.dispatchCanvasCreate).toHaveBeenCalledTimes(1)
    const created = mockHooksManager.dispatchCanvasCreate.mock.calls[0][0] as { id: string }
    expect(created.id).toBe(id)
    expect(mockHooksManager.dispatchCanvasSwitch).toHaveBeenCalledWith(id)
  })

  it("createCanvasDocument plugin payload defaults missing language to markdown", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "v1",
      type: "code",
    } as never)

    expect(mockHooksManager.dispatchCanvasCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id, language: "markdown" })
    )
  })

  it("updateCanvasDocument fires onCanvasUpdate (always) and onCanvasContentChange (only on content change)", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    mockHooksManager.dispatchCanvasUpdate.mockClear()
    mockHooksManager.dispatchCanvasContentChange.mockClear()

    // Title-only update — should fire onCanvasUpdate, NOT onCanvasContentChange.
    useArtifactStore.getState().updateCanvasDocument(id, { title: "Renamed" })
    expect(mockHooksManager.dispatchCanvasUpdate).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchCanvasContentChange).not.toHaveBeenCalled()

    // Content update — should fire BOTH onCanvasUpdate and onCanvasContentChange.
    useArtifactStore.getState().updateCanvasDocument(id, { content: "v2" })
    expect(mockHooksManager.dispatchCanvasUpdate).toHaveBeenCalledTimes(2)
    expect(mockHooksManager.dispatchCanvasContentChange).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchCanvasContentChange).toHaveBeenCalledWith(id, "v2", "v1")
  })

  it("updateCanvasDocument ignores undefined optional plugin payload fields", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    mockHooksManager.dispatchCanvasUpdate.mockClear()

    useArtifactStore.getState().updateCanvasDocument(id, {
      language: undefined,
      type: undefined,
    } as never)

    expect(mockHooksManager.dispatchCanvasUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id }),
      {}
    )
  })

  it("updateCanvasDocument is a no-op for unknown ids and does NOT dispatch", () => {
    useArtifactStore.getState().updateCanvasDocument("missing", { content: "x" })
    expect(mockHooksManager.dispatchCanvasUpdate).not.toHaveBeenCalled()
    expect(mockHooksManager.dispatchCanvasContentChange).not.toHaveBeenCalled()
  })

  it("updateCanvasDocument with editorContext.selection fires onCanvasSelection (with offsets)", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "abc\ndef",
      language: "javascript",
      type: "code",
    })
    mockHooksManager.dispatchCanvasSelection.mockClear()
    useArtifactStore.getState().updateCanvasDocument(id, {
      editorContext: {
        selection: {
          startLineNumber: 1,
          startColumn: 1,
          endLineNumber: 2,
          endColumn: 2,
        } as never,
      },
    })
    expect(mockHooksManager.dispatchCanvasSelection).toHaveBeenCalledTimes(1)
    const [docId, payload] = mockHooksManager.dispatchCanvasSelection.mock.calls[0]
    expect(docId).toBe(id)
    expect(payload).toMatchObject({ start: 0, end: 5 })
    // text spans the selection
    expect((payload as { text: string }).text).toBe("abc\nd")
  })

  it("selection dispatch handles reversed and out-of-range line positions", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "abc\ndef",
      language: "javascript",
      type: "code",
    })
    mockHooksManager.dispatchCanvasSelection.mockClear()

    useArtifactStore.getState().updateCanvasDocument(id, {
      editorContext: {
        selection: {
          startLineNumber: 99,
          startColumn: 1,
          endLineNumber: 1,
          endColumn: 2,
        },
      },
    })

    expect(mockHooksManager.dispatchCanvasSelection).toHaveBeenCalledWith(
      id,
      expect.objectContaining({ start: 1, end: "abc\ndef".length, text: "bc\ndef" })
    )
  })

  it("selection dispatch ignores malformed editor selection coordinates", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "abc",
      language: "javascript",
      type: "code",
    })
    mockHooksManager.dispatchCanvasSelection.mockClear()

    useArtifactStore.getState().updateCanvasDocument(id, {
      editorContext: { selection: { startLineNumber: 1, startColumn: 1 } as never },
    })

    expect(mockHooksManager.dispatchCanvasSelection).not.toHaveBeenCalled()
  })

  it("deleteCanvasDocument fires onCanvasDelete; onCanvasSwitch(null) fires when active", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    mockHooksManager.dispatchCanvasDelete.mockClear()
    mockHooksManager.dispatchCanvasSwitch.mockClear()
    useArtifactStore.getState().deleteCanvasDocument(id)
    expect(mockHooksManager.dispatchCanvasDelete).toHaveBeenCalledWith(id)
    expect(mockHooksManager.dispatchCanvasSwitch).toHaveBeenCalledWith(null)
  })

  it("deleteCanvasDocument is silent for unknown ids", () => {
    useArtifactStore.getState().deleteCanvasDocument("missing")
    expect(mockHooksManager.dispatchCanvasDelete).not.toHaveBeenCalled()
  })

  it("setActiveCanvas fires onCanvasSwitch only when the active id changes", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    mockHooksManager.dispatchCanvasSwitch.mockClear()
    // No-op: same active id.
    useArtifactStore.getState().setActiveCanvas(id)
    expect(mockHooksManager.dispatchCanvasSwitch).not.toHaveBeenCalled()
    // Switch to null
    useArtifactStore.getState().setActiveCanvas(null)
    expect(mockHooksManager.dispatchCanvasSwitch).toHaveBeenCalledWith(null)
  })

  it("saveCanvasVersion fires onCanvasVersionSave with the new version id", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    mockHooksManager.dispatchCanvasVersionSave.mockClear()
    const v = useArtifactStore.getState().saveCanvasVersion(id, "first")
    expect(mockHooksManager.dispatchCanvasVersionSave).toHaveBeenCalledWith(id, v!.id)
  })

  it("restoreCanvasVersion fires onCanvasVersionRestore on success and stays silent on failure", () => {
    const id = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "Doc",
      content: "v1",
      language: "javascript",
      type: "code",
    })
    const v1 = useArtifactStore.getState().saveCanvasVersion(id, "first")
    mockHooksManager.dispatchCanvasVersionRestore.mockClear()
    useArtifactStore.getState().restoreCanvasVersion(id, v1!.id)
    expect(mockHooksManager.dispatchCanvasVersionRestore).toHaveBeenCalledWith(id, v1!.id)

    // Unknown version id should NOT dispatch.
    mockHooksManager.dispatchCanvasVersionRestore.mockClear()
    useArtifactStore.getState().restoreCanvasVersion(id, "missing-version")
    expect(mockHooksManager.dispatchCanvasVersionRestore).not.toHaveBeenCalled()
  })

  it("rate-limiter caps onCanvasContentChange dispatches under burst load", () => {
    // Freeze the wall clock so the token bucket cannot refill mid-burst.
    // The limiter uses Date.now() for refill accounting; without freezing,
    // the 100 rapid iterations span enough real time (~70ms) for the
    // 30/sec refill to leak 1-2 extra dispatches through.
    const realDateNow = Date.now
    const frozen = realDateNow()
    Date.now = () => frozen
    try {
      const id = useArtifactStore.getState().createCanvasDocument({
        createdBy: "user",
        title: "Doc",
        content: "v0",
        language: "javascript",
        type: "code",
      })
      mockHooksManager.dispatchCanvasContentChange.mockClear()

      // Fire 100 rapid content updates. Bucket capacity is 30, so the
      // limiter should drop everything past 30 within the same tick.
      for (let i = 1; i <= 100; i += 1) {
        useArtifactStore.getState().updateCanvasDocument(id, { content: `v${i}` })
      }
      expect(mockHooksManager.dispatchCanvasContentChange.mock.calls.length).toBeLessThanOrEqual(30)
      // But onCanvasUpdate is NOT rate-limited — every mutation fires one.
      expect(mockHooksManager.dispatchCanvasUpdate.mock.calls.length).toBe(100)
    } finally {
      Date.now = realDateNow
    }
  })
})

describe("explicit project visibility (Q3)", () => {
  it.each([
    ["project-A", "project-A", true],
    ["project-A", "project-B", false],
    [undefined, "project-A", true],
    ["project-A", null, true],
    [undefined, null, true],
  ] as const)(
    "item project %s in project %s is visible=%s",
    (ownedProject, currentProject, visible) => {
      expect(isVisibleToProject({ projectId: ownedProject }, currentProject)).toBe(visible)
    }
  )

  it("keeps explicit by-id and list visibility identical while preserving UI defaults", () => {
    const store = useArtifactStore.getState()
    const artifacts = []
    const documentIds = []
    for (const projectId of ["project-A", "project-B", null]) {
      mockActiveProjectId = projectId
      artifacts.push(
        store.createArtifact({
          sessionId: "s1",
          messageId: "m",
          type: "code",
          title: "a",
          content: "x",
        })
      )
      documentIds.push(
        store.createCanvasDocument({
          sessionId: "s1",
          title: "d",
          content: "x",
          language: "markdown",
          type: "text",
          createdBy: "user",
        })
      )
    }
    mockActiveProjectId = "project-B"
    const documents = documentIds.map((id) => useArtifactStore.getState().canvasDocuments[id])
    for (const projectId of ["project-A", "project-B", null]) {
      const expectedArtifacts = artifacts
        .filter((a) => isVisibleToProject(a, projectId))
        .map((a) => a.id)
      const expectedDocuments = documents
        .filter((d) => isVisibleToProject(d, projectId))
        .map((d) => d.id)
      expect(
        store
          .getArtifactsForWorkspace({ sessionId: "s1", projectId })
          .map((a) => a.id)
          .sort()
      ).toEqual([...expectedArtifacts].sort())
      expect(
        store
          .getCanvasDocumentsForWorkspace({ sessionId: "s1", projectId })
          .map((d) => d.id)
          .sort()
      ).toEqual([...expectedDocuments].sort())
      expect(filterCanvasDocumentsByWorkspace(documents, projectId).map((d) => d.id)).toEqual(
        expectedDocuments
      )
      for (const artifact of artifacts) {
        const visible = store.getArtifactForProject(artifact.id, projectId)
        expect(visible?.id).toBe(expectedArtifacts.includes(artifact.id) ? artifact.id : undefined)
        if (visible) expect(visible.updatedAt).toBeInstanceOf(Date)
      }
      for (const document of documents) {
        expect(store.getCanvasDocumentForWorkspace(document.id, projectId)?.id ?? null).toBe(
          expectedDocuments.includes(document.id) ? document.id : null
        )
      }
    }
    expect(store.getArtifactForProject("missing", "project-A")).toBeUndefined()
    expect(store.getCanvasDocumentForWorkspace("missing", "project-A")).toBeNull()
    expect(store.getCanvasDocumentForWorkspace(documentIds[0])).toBeNull()
    expect(store.getCanvasDocumentForWorkspace(documentIds[1])?.id).toBe(documentIds[1])
    expect(store.getArtifact(artifacts[0].id)?.id).toBe(artifacts[0].id)
  })
})

describe("workspace (project) isolation", () => {
  it("createArtifact + createCanvasDocument stamp the active project id", () => {
    mockActiveProjectId = "proj-A"
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    const docId = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "d",
      content: "y",
      language: "javascript",
      type: "code",
    })
    expect(a.projectId).toBe("proj-A")
    expect(useArtifactStore.getState().canvasDocuments[docId].projectId).toBe("proj-A")
  })

  it("getArtifactsForWorkspace hides other workspaces' artifacts but grandfathers legacy ones", () => {
    mockActiveProjectId = "proj-A"
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "a", content: "x" })
    mockActiveProjectId = "proj-B"
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "b", content: "y" })
    // Legacy artifact with no projectId — visible everywhere.
    mockActiveProjectId = null
    const legacy = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s1", messageId: "m", type: "code", title: "leg", content: "z" })

    mockActiveProjectId = "proj-A"
    useArtifactStore.getState().setArtifactWorkspaceScope("session", "s1")
    const ids = useArtifactStore
      .getState()
      .getArtifactsForWorkspace({ sessionId: "s1" })
      .map((x) => x.id)
    expect(ids).toContain(a.id)
    expect(ids).toContain(legacy.id)
    expect(ids).not.toContain(b.id)
  })

  it("purgeProject drops only the target workspace's artifacts + canvas docs", () => {
    mockActiveProjectId = "proj-A"
    const a = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "a", content: "x" })
    const docAId = useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      title: "da",
      content: "y",
      language: "javascript",
      type: "code",
    })
    mockActiveProjectId = "proj-B"
    const b = useArtifactStore
      .getState()
      .createArtifact({ sessionId: "s", messageId: "m", type: "code", title: "b", content: "x" })

    useArtifactStore.getState().purgeProject("proj-A")

    const s = useArtifactStore.getState()
    expect(s.artifacts[a.id]).toBeUndefined()
    expect(s.canvasDocuments[docAId]).toBeUndefined()
    expect(s.artifacts[b.id]).toBeDefined()
    // Active pointers that referenced purged rows are cleared.
    expect(s.activeCanvasId).toBeNull()
  })

  it("moves and purges a canvas with the conversation that holds it, not its label (W01)", () => {
    const canvas = (sessionId: string, projectId: string) => {
      mockActiveProjectId = projectId
      const id = useArtifactStore.getState().createCanvasDocument({
        createdBy: "user",
        title: sessionId,
        content: "y",
        language: "javascript",
        type: "code",
      })
      useArtifactStore.setState((state) => ({
        canvasDocuments: {
          ...state.canvasDocuments,
          [id]: { ...state.canvasDocuments[id]!, sessionId, projectId },
        },
      }))
      return id
    }
    const moved = canvas("moved", "proj-A")
    const stays = canvas("stays", "proj-A")
    const label = (id: string) => useArtifactStore.getState().canvasDocuments[id]?.projectId
    const selection = { artifactIds: new Set<string>(), sessionIds: new Set(["moved"]) }

    transferProjectArtifacts(selection, "proj-B")
    expect([label(moved), label(stays)]).toEqual(["proj-B", "proj-A"])

    // A's removal: the conversation that left keeps its canvas even where the label is stale.
    const stale = canvas("moved", "proj-A")
    useArtifactStore
      .getState()
      .purgeProject("proj-A", { ...selection, sessionIds: new Set(["stays"]) })
    expect([label(moved), label(stale), label(stays)]).toEqual(["proj-B", "proj-A", undefined])
  })
})

describe("account storage isolation", () => {
  afterEach(() => {
    clearArtifactAccountStorage()
    flushPendingPersistWrites()
  })

  it.each(["clear", "switch"] as const)(
    "clears every conversation's runtime review state on account %s",
    (transition) => {
      activateArtifactAccountStorage("acct_a")
      useDockTabsStore.setState({ bySession: {} })
      for (const sessionId of ["foreground", "background"]) {
        useDockTabsStore.getState().rememberDock(sessionId, { open: true, dismissed: false })
        useDockTabsStore.getState().setReviewAttention(sessionId, true)
        useDockTabsStore.getState().setGitDestination(sessionId, {
          id: `review:${sessionId}`,
          kind: "git",
          sessionId,
          rootPath: "/private",
        })
        useDockTabsStore.getState().setChangesDestination(sessionId, {
          id: `changes:${sessionId}`,
          kind: "changes",
          sessionId,
          rootPath: "/private",
        })
      }
      if (transition === "clear") clearArtifactAccountStorage()
      else activateArtifactAccountStorage("acct_b")

      for (const entry of Object.values(useDockTabsStore.getState().bySession)) {
        expect(entry.reviewAttention).toBe(false)
        expect(entry.gitDestination).toBeNull()
        expect(entry.changesDestination).toBeNull()
        expect(entry.dock).toEqual({ open: true, dismissed: false })
      }
    }
  )

  const persistedArtifact = (id: string, title: string) => ({
    id,
    sessionId: "session",
    messageId: "message",
    type: "code" as const,
    title,
    content: `content:${title}`,
    version: 1,
    createdAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
    updatedAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
  })

  it("activates an account-local snapshot without leaking the previous account", () => {
    localStorage.setItem(
      "cognia-artifacts:acct_a",
      JSON.stringify({
        state: { openArtifactIdsBySession: { session: ["art_a"] } },
        version: 7,
      })
    )
    localStorage.setItem(
      "cognia-artifacts:acct_b",
      JSON.stringify({
        state: { openArtifactIdsBySession: { session: ["art_b"] } },
        version: 7,
      })
    )

    activateArtifactAccountStorage("acct_a")
    expect(useArtifactStore.getState().openArtifactIdsBySession).toEqual({ session: ["art_a"] })

    activateArtifactAccountStorage("acct_b")
    expect(useArtifactStore.getState().openArtifactIdsBySession).toEqual({ session: ["art_b"] })
  })

  it("drops the old Host's content without overwriting the account's stored preferences", () => {
    activateArtifactAccountStorage("acct_a")
    const store = useArtifactStore.getState()
    const artifact = store.createArtifact({
      sessionId: "s",
      messageId: "m",
      type: "code",
      title: "old",
      content: "private",
    })
    const canvas = store.createCanvasDocument({
      sessionId: "s",
      type: "code",
      title: "old",
      content: "private",
      language: "javascript",
      createdBy: "user",
    })
    store.proposeArtifactUpdate(artifact.id, "diff")
    store.proposeCanvasReview(canvas, "review")
    flushPendingPersistWrites()
    const before = localStorage.getItem("cognia-artifacts:acct_a")
    expect(before).not.toBeNull()
    resetArtifactTargetContent()
    flushPendingPersistWrites()
    expect(useArtifactStore.getState()).toMatchObject({
      artifacts: {},
      canvasDocuments: {},
      artifactVersions: {},
      pendingReviews: {},
      activeCanvasId: null,
      reviewReceipts: [],
    })
    const current = useArtifactStore.getState()
    expect([
      current.artifacts,
      current.canvasDocuments,
      current.artifactVersions,
      current.pendingReviews,
      current.activeArtifactIdBySession,
      current.openArtifactIdsBySession,
    ]).toEqual([{}, {}, {}, {}, {}, {}])
    expect(useArtifactStore.persist.getOptions().name).toBe("cognia-artifacts:acct_a")
    expect(localStorage.getItem("cognia-artifacts:acct_a")).toEqual(before)
  })

  it("never reads artifacts from an account snapshot", () => {
    localStorage.setItem(
      "cognia-artifacts:acct_a",
      JSON.stringify({
        state: { artifacts: { art_a: persistedArtifact("art_a", "Alpha artifact") } },
        version: 7,
      })
    )

    activateArtifactAccountStorage("acct_a")
    expect(useArtifactStore.getState().artifacts).toEqual({})
  })

  it("clears in-memory account state without deleting the account snapshot", () => {
    localStorage.setItem(
      "cognia-artifacts:acct_a",
      JSON.stringify({
        state: { openArtifactIdsBySession: { session: ["art_a"] } },
        version: 7,
      })
    )

    activateArtifactAccountStorage("acct_a")
    expect(useArtifactStore.getState().openArtifactIdsBySession).toEqual({ session: ["art_a"] })

    clearArtifactAccountStorage()

    expect(useArtifactStore.getState().openArtifactIdsBySession).toEqual({})
    // The bucket still exists — clearing is not deleting. It holds only the
    // dock's preferences; artifacts live in Dexie.
    expect(localStorage.getItem("cognia-artifacts:acct_a")).toBeTruthy()
  })

  it("purges only the deleted account's artifact bucket", () => {
    localStorage.setItem(
      "cognia-artifacts:acct_a",
      JSON.stringify({ state: { artifacts: { art_a: persistedArtifact("art_a", "A") } } })
    )
    localStorage.setItem(
      "cognia-artifacts:acct_b",
      JSON.stringify({ state: { artifacts: { art_b: persistedArtifact("art_b", "B") } } })
    )

    purgeArtifactAccountStorage("acct_a")

    expect(localStorage.getItem("cognia-artifacts:acct_a")).toBeNull()
    expect(localStorage.getItem("cognia-artifacts:acct_b")).toContain("art_b")
  })

  it("falls back to empty state for missing or malformed account snapshots", () => {
    activateArtifactAccountStorage("acct_empty")
    expect(useArtifactStore.getState().artifacts).toEqual({})

    localStorage.setItem("cognia-artifacts:acct_bad", "{")
    activateArtifactAccountStorage("acct_bad")
    expect(useArtifactStore.getState().artifacts).toEqual({})

    localStorage.setItem("cognia-artifacts:acct_null", JSON.stringify({ state: null }))
    activateArtifactAccountStorage("acct_null")
    expect(useArtifactStore.getState().artifacts).toEqual({})
  })
})

describe("AI-revision review (pending reviews)", () => {
  const makeArtifact = (content: string) =>
    useArtifactStore.getState().createArtifact({
      sessionId: "s1",
      messageId: "m1",
      type: "code",
      title: "Snippet",
      content,
      language: "javascript",
    })

  it("proposeArtifactUpdate on a closed artifact opens its tab with the review (C06)", () => {
    const a = makeArtifact("a\nb\nc\nd")
    useArtifactStore.getState().closeArtifact(a.id, a.sessionId)
    expect(useArtifactStore.getState().openArtifactIdsBySession[a.sessionId] ?? []).not.toContain(
      a.id
    )
    useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    const s = useArtifactStore.getState()
    expect(s.activeArtifactIdBySession[a.sessionId]).toBe(a.id)
    expect(s.openArtifactIdsBySession[a.sessionId]).toContain(a.id)
  })

  it("proposeArtifactUpdate stages a review and activates the artifact without raising the panel", () => {
    const a = makeArtifact("a\nb\nc\nd")
    // Whether a proposal may take over the screen depends on `userDismissed`,
    // which lives in the dock's layout store — so the decision belongs to
    // `useDockAttentionSignal`, not here.
    useArtifactStore.getState().closePanel()

    const review = useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")

    expect(review).not.toBeNull()
    expect(review!.items.length).toBeGreaterThanOrEqual(2)
    const s = useArtifactStore.getState()
    expect(s.pendingReviews[a.id]).toBeDefined()
    expect(activeTab()).toBe(a.id)
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(true)
    // content is NOT applied yet
    expect(s.artifacts[a.id].content).toBe("a\nb\nc\nd")
  })

  it("proposeArtifactUpdate returns null for unknown id or identical content", () => {
    const a = makeArtifact("a\nb")
    expect(useArtifactStore.getState().proposeArtifactUpdate("nope", "x")).toBeNull()
    expect(useArtifactStore.getState().proposeArtifactUpdate(a.id, "a\nb")).toBeNull()
    expect(useArtifactStore.getState().pendingReviews[a.id]).toBeUndefined()
  })

  it("setReviewItemStatus flips a single item", () => {
    const a = makeArtifact("a\nb\nc\nd")
    const review = useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")!
    const itemId = review.items[0].id
    useArtifactStore.getState().setReviewItemStatus(a.id, itemId, "accepted")
    const updated = useArtifactStore.getState().pendingReviews[a.id]
    expect(updated.items.find((i) => i.id === itemId)!.status).toBe("accepted")
    expect(updated.items[1].status).toBe("pending")
  })

  it("only lists real changes after reloading the same version properties", () => {
    const store = useArtifactStore.getState()
    const a = makeArtifact("a")
    store.updateArtifact(a.id, {
      metadata: {
        lineageId: "new",
        exportFormats: ["raw"],
        widget: { theme: "dark", sizing: "fixed-height" },
      },
    })
    const review = store.proposeArtifactUpdate(a.id, "b", {
      proposedTitle: a.title,
      proposedMetadata: {
        lineageId: "old",
        widget: { sizing: "fixed-height", theme: "dark" },
        exportFormats: ["raw"],
      },
    })!
    expect(review.proposedTitle).toBeUndefined()
    expect(review.proposedMetadata).toBeUndefined()
  })

  it("keeps the current title and properties when only part of a restore is accepted", () => {
    const store = useArtifactStore.getState()
    const a = makeArtifact("a\nb\nc\nd")
    const review = store.proposeArtifactUpdate(a.id, "A\nb\nc\nD", {
      proposedTitle: "Snapshot",
      proposedMetadata: { technology: "older" },
    })!
    store.setReviewItemStatus(a.id, review.items[0].id, "accepted")
    store.setReviewItemStatus(a.id, review.items[1].id, "rejected")
    store.applyArtifactReview(a.id)
    expect(store.getArtifact(a.id)).toMatchObject({ title: a.title, content: "A\nb\nc\nd" })
    expect(store.getArtifact(a.id)?.metadata).toEqual(a.metadata)
  })

  it.each(["pending", "rejected"] as const)(
    "does not write a version when all hunks are %s",
    (status) => {
      const store = useArtifactStore.getState()
      const a = makeArtifact("a\nb\nc\nd")
      const review = store.proposeArtifactUpdate(a.id, "A\nb\nc\nD", { proposedTitle: "Other" })!
      for (const item of review.items) store.setReviewItemStatus(a.id, item.id, status)
      store.applyArtifactReview(a.id)
      expect(store.getArtifact(a.id)).toEqual(a)
      expect(store.getArtifactVersions(a.id)).toEqual([])
      if (status === "pending") {
        expect(store.getPendingReview(a.id)).not.toBeNull()
        expect(store.peekReviewReceipts(a.sessionId)).toEqual([])
      } else {
        expect(store.getPendingReview(a.id)).toBeNull()
        expect(store.peekReviewReceipts(a.sessionId)[0]?.outcome).toBe("rejected")
      }
    }
  )

  it("preserves later manual edits to review properties when accepting the proposed text", () => {
    const store = useArtifactStore.getState()
    const a = makeArtifact("a")
    const review = store.proposeArtifactUpdate(a.id, "b", {
      proposedTitle: "Snapshot",
      proposedMetadata: { technology: "older" },
    })!
    store.updateArtifact(a.id, { title: "Manual", metadata: { technology: "manual" } })
    expect(store.getPendingReview(a.id)?.proposedTitle).toBeUndefined()
    expect(store.getPendingReview(a.id)?.proposedMetadata).toBeUndefined()
    for (const item of review.items) store.setReviewItemStatus(a.id, item.id, "accepted")
    store.applyArtifactReview(a.id)
    expect(store.getArtifact(a.id)).toMatchObject({
      content: "b",
      title: "Manual",
      metadata: { technology: "manual" },
    })
  })

  it("keeps the proposed revision fields through a clean re-diff and retains current lineage", () => {
    const store = useArtifactStore.getState()
    const a = makeArtifact("a\nb\nc\nd")
    store.proposeArtifactUpdate(a.id, "A\nb\nc\nd", {
      proposedTitle: "Snapshot",
      proposedMetadata: { technology: "older" },
    })
    store.updateArtifact(a.id, {
      content: "a\nb\nc\nmanual",
      metadata: { ...a.metadata, lineageId: "lineage" },
    })
    expect(store.rediffArtifactReview(a.id)).toEqual({ kind: "rebased", conflicts: 0 })
    for (const item of store.getPendingReview(a.id)!.items)
      store.setReviewItemStatus(a.id, item.id, "accepted")
    store.applyArtifactReview(a.id)
    expect(store.getArtifact(a.id)).toMatchObject({
      content: "A\nb\nc\nmanual",
      title: "Snapshot",
      metadata: { technology: "older", lineageId: "lineage" },
    })
  })

  it("detects a revised baseline even if rehydration has replaced the artifact", () => {
    const store = useArtifactStore.getState()
    const a = makeArtifact("a")
    const review = store.proposeArtifactUpdate(a.id, "b")!
    store.setReviewItemStatus(a.id, review.items[0].id, "accepted")
    useArtifactStore.setState({ artifacts: { [a.id]: { ...a, content: "changed" } } })
    store.applyArtifactReview(a.id)
    expect(store.getArtifact(a.id)?.content).toBe("changed")
    expect(store.getPendingReview(a.id)?.isStale).toBe(true)
    expect(store.getArtifactVersions(a.id)).toEqual([])
  })

  it("applyArtifactReview applies only accepted hunks, snapshots a version, and clears the proposal", () => {
    const a = makeArtifact("a\nb\nc\nd")
    const review = useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")!
    // Accept only the first hunk (a -> A); leave the last (d -> D) pending.
    useArtifactStore.getState().setReviewItemStatus(a.id, review.items[0].id, "accepted")
    useArtifactStore.getState().applyArtifactReview(a.id, "applied review")

    const s = useArtifactStore.getState()
    expect(s.pendingReviews[a.id]).toBeUndefined()
    expect(s.artifacts[a.id].content).toBe("A\nb\nc\nd") // only accepted hunk applied
    const versions = useArtifactStore.getState().getArtifactVersions(a.id)
    expect(versions.some((v) => v.content === "a\nb\nc\nd")).toBe(true) // pre-apply snapshot
  })

  it("applyArtifactReview is a no-op for unknown ids", () => {
    expect(() => useArtifactStore.getState().applyArtifactReview("nope")).not.toThrow()
  })

  it("applyArtifactReview refuses to apply a stale proposal", () => {
    const a = makeArtifact("a\nb\nc\nd")
    const review = useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")!
    useArtifactStore.getState().setReviewItemStatus(a.id, review.items[0].id, "accepted")
    // Manual edit moves the baseline -> proposal goes stale.
    useArtifactStore.getState().updateArtifact(a.id, { content: "manual\nedit" })
    expect(useArtifactStore.getState().pendingReviews[a.id].isStale).toBe(true)
    useArtifactStore.getState().applyArtifactReview(a.id)
    // content unchanged from the manual edit; proposal still present (not applied)
    expect(useArtifactStore.getState().artifacts[a.id].content).toBe("manual\nedit")
    expect(useArtifactStore.getState().pendingReviews[a.id]).toBeDefined()
  })

  it("rejectArtifactReview clears the proposal without changing content", () => {
    const a = makeArtifact("a\nb\nc\nd")
    useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    useArtifactStore.getState().rejectArtifactReview(a.id)
    expect(useArtifactStore.getState().pendingReviews[a.id]).toBeUndefined()
    expect(useArtifactStore.getState().artifacts[a.id].content).toBe("a\nb\nc\nd")
    // no-op when nothing to reject
    expect(() => useArtifactStore.getState().rejectArtifactReview(a.id)).not.toThrow()
  })

  it("getPendingReview returns the review or null", () => {
    const a = makeArtifact("a\nb\nc\nd")
    expect(useArtifactStore.getState().getPendingReview(a.id)).toBeNull()
    useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    expect(useArtifactStore.getState().getPendingReview(a.id)).not.toBeNull()
  })

  // The return half of the revision round trip: without a receipt the assistant
  // never learns what happened to its proposal and can re-propose it verbatim.
  describe("review receipts", () => {
    it("records a rejection against the artifact's session", () => {
      const a = makeArtifact("a\nb\nc\nd")
      const review = useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")!
      useArtifactStore.getState().rejectArtifactReview(a.id)

      expect(useArtifactStore.getState().reviewReceipts).toEqual([
        {
          sessionId: "s1",
          artifactId: a.id,
          title: "Snippet",
          outcome: "rejected",
          accepted: 0,
          total: review.items.length,
        },
      ])
    })

    it("records how many hunks an apply actually kept", () => {
      const a = makeArtifact("a\nb\nc\nd")
      const review = useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")!
      useArtifactStore.getState().setReviewItemStatus(a.id, review.items[0].id, "accepted")
      useArtifactStore.getState().applyArtifactReview(a.id)

      const [receipt] = useArtifactStore.getState().reviewReceipts
      expect(receipt.outcome).toBe("applied")
      expect(receipt.accepted).toBe(1)
      expect(receipt.total).toBe(review.items.length)
    })

    it("keeps only the latest verdict per artifact", () => {
      const a = makeArtifact("a\nb\nc\nd")
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      useArtifactStore.getState().rejectArtifactReview(a.id)
      const updated = useArtifactStore.getState().proposeArtifactUpdate(a.id, "X\nb\nc\nY")!
      useArtifactStore.getState().setReviewItemStatus(a.id, updated.items[0].id, "accepted")
      useArtifactStore.getState().applyArtifactReview(a.id)

      const receipts = useArtifactStore.getState().reviewReceipts
      expect(receipts).toHaveLength(1)
      expect(receipts[0].outcome).toBe("applied")
    })

    it("peekReviewReceipts reads only the asked-for session and consumes nothing", () => {
      const a = makeArtifact("a\nb\nc\nd")
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      useArtifactStore.getState().rejectArtifactReview(a.id)

      expect(useArtifactStore.getState().peekReviewReceipts("other")).toEqual([])
      expect(useArtifactStore.getState().peekReviewReceipts("s1")).toHaveLength(1)
      // Reading is not consuming — a bailed send must be able to read again.
      expect(useArtifactStore.getState().peekReviewReceipts("s1")).toHaveLength(1)
      expect(useArtifactStore.getState().reviewReceipts).toHaveLength(1)
    })

    it("consumeReviewReceipts drops exactly what rode out, and only once", () => {
      const a = makeArtifact("a\nb\nc\nd")
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      useArtifactStore.getState().rejectArtifactReview(a.id)

      const sent = useArtifactStore.getState().peekReviewReceipts("s1")
      useArtifactStore.getState().consumeReviewReceipts(sent)
      expect(useArtifactStore.getState().reviewReceipts).toEqual([])
      // A receipt rides exactly one message, never every subsequent one.
      expect(useArtifactStore.getState().peekReviewReceipts("s1")).toEqual([])
    })

    it("consumeReviewReceipts is a no-op for an empty list", () => {
      const a = makeArtifact("a\nb\nc\nd")
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      useArtifactStore.getState().rejectArtifactReview(a.id)

      useArtifactStore.getState().consumeReviewReceipts([])
      expect(useArtifactStore.getState().reviewReceipts).toHaveLength(1)
    })

    // The whole reason the read and the clear are split: a send that bails
    // after the prompt is built must not lose the verdict.
    it("keeps the receipt when a send is abandoned before it commits", () => {
      const a = makeArtifact("a\nb\nc\nd")
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      useArtifactStore.getState().rejectArtifactReview(a.id)

      const sent = useArtifactStore.getState().peekReviewReceipts("s1")
      expect(sent).toHaveLength(1)
      // …the composer returns early instead of calling `consumeReviewReceipts`.
      expect(useArtifactStore.getState().peekReviewReceipts("s1")).toEqual(sent)
    })

    // A newer verdict for the same artifact landing mid-send has not been told
    // to the assistant, so consuming the older one must leave it standing.
    it("spares a newer verdict that arrived while the message was in flight", () => {
      const a = makeArtifact("a\nb\nc\nd")
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      useArtifactStore.getState().rejectArtifactReview(a.id)
      const sent = useArtifactStore.getState().peekReviewReceipts("s1")

      // Mid-flight: the user re-proposes and applies instead.
      const updated = useArtifactStore.getState().proposeArtifactUpdate(a.id, "X\nb\nc\nY")!
      useArtifactStore.getState().setReviewItemStatus(a.id, updated.items[0].id, "accepted")
      useArtifactStore.getState().applyArtifactReview(a.id)

      useArtifactStore.getState().consumeReviewReceipts(sent)
      const left = useArtifactStore.getState().reviewReceipts
      expect(left).toHaveLength(1)
      expect(left[0].outcome).toBe("applied")
    })

    it("stages nothing when the artifact is already gone", () => {
      const a = makeArtifact("a\nb\nc\nd")
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      useArtifactStore.getState().deleteArtifact(a.id)
      useArtifactStore.getState().rejectArtifactReview(a.id)
      // Nothing coherent to tell the assistant about a ghost.
      expect(useArtifactStore.getState().reviewReceipts).toEqual([])
    })

    it("drops receipts for a session that gets cleared", () => {
      const a = makeArtifact("a\nb\nc\nd")
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      useArtifactStore.getState().rejectArtifactReview(a.id)
      useArtifactStore.getState().clearSessionData("s1")
      expect(useArtifactStore.getState().reviewReceipts).toEqual([])
    })
  })

  it("a metadata-only updateArtifact does not mark an open review stale", () => {
    const a = makeArtifact("a\nb\nc\nd")
    useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    useArtifactStore.getState().updateArtifact(a.id, { title: "Renamed" })
    expect(useArtifactStore.getState().pendingReviews[a.id].isStale).toBeFalsy()
  })

  it("restoreArtifactVersion marks an open review stale", () => {
    const a = makeArtifact("v1\nbody")
    const v = useArtifactStore.getState().saveArtifactVersion(a.id)!
    useArtifactStore.getState().updateArtifact(a.id, { content: "v2\nbody" })
    useArtifactStore.getState().proposeArtifactUpdate(a.id, "v2\nBODY")
    useArtifactStore.getState().restoreArtifactVersion(a.id, v.id)
    expect(useArtifactStore.getState().pendingReviews[a.id].isStale).toBe(true)
  })

  it("orphan cleanup drops proposals on delete / batch-delete / clearSessionData / purgeProject", () => {
    // single delete
    const a1 = makeArtifact("a\nb\nc")
    useArtifactStore.getState().proposeArtifactUpdate(a1.id, "A\nb\nc")
    useArtifactStore.getState().deleteArtifact(a1.id)
    expect(useArtifactStore.getState().pendingReviews[a1.id]).toBeUndefined()

    // batch delete
    const a2 = makeArtifact("a\nb\nc")
    useArtifactStore.getState().proposeArtifactUpdate(a2.id, "A\nb\nc")
    useArtifactStore.getState().deleteArtifacts([a2.id])
    expect(useArtifactStore.getState().pendingReviews[a2.id]).toBeUndefined()

    // clearSessionData
    const a3 = makeArtifact("a\nb\nc")
    useArtifactStore.getState().proposeArtifactUpdate(a3.id, "A\nb\nc")
    useArtifactStore.getState().clearSessionData("s1")
    expect(useArtifactStore.getState().pendingReviews[a3.id]).toBeUndefined()

    // purgeProject
    mockActiveProjectId = "proj_x"
    const a4 = makeArtifact("a\nb\nc")
    useArtifactStore.getState().proposeArtifactUpdate(a4.id, "A\nb\nc")
    useArtifactStore.getState().purgeProject("proj_x")
    expect(useArtifactStore.getState().pendingReviews[a4.id]).toBeUndefined()
  })

  it("persists where each conversation was parked, pruned to surviving artifacts", () => {
    // Persisting only the tabs restored the strip but dropped every
    // conversation onto the session workbench after a restart.
    const kept = makeArtifact("a\nb")
    useArtifactStore.setState({
      activeArtifactIdBySession: { s1: kept.id, gone: "evicted-artifact", empty: null },
    })
    const persisted = readPartialize()
    expect(persisted.activeArtifactIdBySession).toEqual({ s1: kept.id })
  })

  it("drops the conversation-shaped artifact-list filters from the persisted blob", () => {
    // `searchQuery` + `sessionId` describe whichever conversation was open when
    // the app closed; restoring them boots the list filtered by a stale query
    // and a session that may not be open, which just reads as "empty".
    useArtifactStore.getState().setArtifactWorkspaceFilters({
      searchQuery: "stale",
      typeFilter: "code",
    })
    useArtifactStore.getState().setArtifactWorkspaceScope("session", "s-gone")
    const workspace = readPartialize().artifactWorkspace as Record<string, unknown>
    expect(workspace.searchQuery).toBe("")
    expect(workspace.sessionId).toBeNull()
    // Durable preferences still survive.
    expect(workspace.typeFilter).toBe("code")
    expect(workspace.scope).toBe("session")
  })

  it("excludes pendingReviews from the persisted partition", () => {
    const a = makeArtifact("a\nb\nc\nd")
    useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    // partialize governs what zustand writes to storage, regardless of the
    // active storage key (account-scoped tests rename it).
    const partialize = (
      useArtifactStore.persist.getOptions() as {
        partialize?: (s: ReturnType<typeof useArtifactStore.getState>) => Record<string, unknown>
      }
    ).partialize
    expect(partialize).toBeDefined()
    const persisted = partialize!(useArtifactStore.getState())
    expect(persisted.pendingReviews).toBeUndefined()
    // Nor the artifact itself — Dexie owns it since v206. The tab strip is the
    // field that still proves the artifact was known when the blob was written.
    expect(persisted.artifacts).toBeUndefined()
    expect(Object.values(persisted.openArtifactIdsBySession ?? {}).flat()).toContain(a.id)
  })
})

describe("canvas AI-revision review", () => {
  const makeCanvasDoc = (content: string) =>
    useArtifactStore.getState().createCanvasDocument({
      createdBy: "user",
      sessionId: "s1",
      title: "Doc",
      content,
      language: "markdown",
      type: "text",
    })

  it("proposeCanvasReview stages a per-hunk review without applying content", () => {
    const id = makeCanvasDoc("a\nb\nc\nd")
    const review = useArtifactStore.getState().proposeCanvasReview(id, "A\nb\nc\nD")
    expect(review).not.toBeNull()
    expect(review!.items.length).toBeGreaterThanOrEqual(2)
    const s = useArtifactStore.getState()
    expect(s.pendingReviews[id]).toBeDefined()
    // Proposal is staged only — the buffer is untouched until applied.
    expect(s.canvasDocuments[id].content).toBe("a\nb\nc\nd")
  })

  it("proposeCanvasReview returns null for unknown id or identical content", () => {
    const id = makeCanvasDoc("a\nb")
    expect(useArtifactStore.getState().proposeCanvasReview("nope", "x")).toBeNull()
    expect(useArtifactStore.getState().proposeCanvasReview(id, "a\nb")).toBeNull()
    expect(useArtifactStore.getState().pendingReviews[id]).toBeUndefined()
  })

  it("keeps a manual Canvas rename and applies only the accepted review text", () => {
    const store = useArtifactStore.getState()
    const id = makeCanvasDoc("a\nb\nc\nd")
    const review = store.proposeCanvasReview(id, "A\nb\nc\nD", { proposedTitle: "Proposed" })!
    store.updateCanvasDocument(id, { title: "User title" })
    expect(store.getPendingReview(id)?.proposedTitle).toBeUndefined()
    store.setReviewItemStatus(id, review.items[0].id, "accepted")
    store.applyCanvasReview(id)
    expect(useArtifactStore.getState().canvasDocuments[id]).toMatchObject({
      title: "User title",
      content: "A\nb\nc\nd",
    })
  })

  it("applyCanvasReview merges only accepted hunks, snapshots a version, and clears the proposal", () => {
    const id = makeCanvasDoc("a\nb\nc\nd")
    const review = useArtifactStore.getState().proposeCanvasReview(id, "A\nb\nc\nD")!
    // Accept only the first hunk (a -> A); leave the last (d -> D) pending.
    useArtifactStore.getState().setReviewItemStatus(id, review.items[0].id, "accepted")
    useArtifactStore.getState().applyCanvasReview(id, "applied")

    const s = useArtifactStore.getState()
    expect(s.pendingReviews[id]).toBeUndefined()
    expect(s.canvasDocuments[id].content).toBe("A\nb\nc\nd") // only accepted hunk applied
    const versions = useArtifactStore.getState().getCanvasVersions(id)
    expect(versions.some((v) => v.content === "a\nb\nc\nd")).toBe(true) // pre-apply snapshot
  })

  it("applyCanvasReview is a no-op for unknown ids and stale proposals", () => {
    expect(() => useArtifactStore.getState().applyCanvasReview("nope")).not.toThrow()

    const id = makeCanvasDoc("a\nb\nc\nd")
    const review = useArtifactStore.getState().proposeCanvasReview(id, "A\nb\nc\nD")!
    useArtifactStore.getState().setReviewItemStatus(id, review.items[0].id, "accepted")
    // A manual edit moves the baseline -> the proposal goes stale.
    useArtifactStore.getState().updateCanvasDocument(id, { content: "manual\nedit" })
    expect(useArtifactStore.getState().pendingReviews[id].isStale).toBe(true)
    useArtifactStore.getState().applyCanvasReview(id)
    expect(useArtifactStore.getState().canvasDocuments[id].content).toBe("manual\nedit")
    expect(useArtifactStore.getState().pendingReviews[id]).toBeDefined()
  })

  it("rejectCanvasReview clears the proposal without changing content", () => {
    const id = makeCanvasDoc("a\nb\nc\nd")
    useArtifactStore.getState().proposeCanvasReview(id, "A\nb\nc\nD")
    useArtifactStore.getState().rejectCanvasReview(id)
    expect(useArtifactStore.getState().pendingReviews[id]).toBeUndefined()
    expect(useArtifactStore.getState().canvasDocuments[id].content).toBe("a\nb\nc\nd")
    // no-op when nothing to reject
    expect(() => useArtifactStore.getState().rejectCanvasReview(id)).not.toThrow()
  })

  it("a non-content updateCanvasDocument does not mark an open review stale", () => {
    const id = makeCanvasDoc("a\nb\nc\nd")
    useArtifactStore.getState().proposeCanvasReview(id, "A\nb\nc\nD")
    useArtifactStore.getState().updateCanvasDocument(id, { title: "Renamed" })
    expect(useArtifactStore.getState().pendingReviews[id].isStale).toBeFalsy()
  })

  it("restoreCanvasVersion marks an open review stale", () => {
    const id = makeCanvasDoc("v1\nbody")
    const v = useArtifactStore.getState().saveCanvasVersion(id, "first")!
    useArtifactStore.getState().updateCanvasDocument(id, { content: "v2\nbody" })
    useArtifactStore.getState().proposeCanvasReview(id, "v2\nBODY")
    useArtifactStore.getState().restoreCanvasVersion(id, v.id)
    expect(useArtifactStore.getState().pendingReviews[id].isStale).toBe(true)
  })

  it("deleteCanvasDocument and purgeProject drop the pending review", () => {
    const id1 = makeCanvasDoc("a\nb\nc")
    useArtifactStore.getState().proposeCanvasReview(id1, "A\nb\nc")
    useArtifactStore.getState().deleteCanvasDocument(id1)
    expect(useArtifactStore.getState().pendingReviews[id1]).toBeUndefined()

    mockActiveProjectId = "proj_c"
    const id2 = makeCanvasDoc("a\nb\nc")
    useArtifactStore.getState().proposeCanvasReview(id2, "A\nb\nc")
    useArtifactStore.getState().purgeProject("proj_c")
    expect(useArtifactStore.getState().pendingReviews[id2]).toBeUndefined()
  })
})

describe("artifact store write-amplification and version-leak guards", () => {
  it("throttles lastAccessedAt mutations on rapid tab switches and bails on same-tab clicks", () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date("2026-11-28T10:00:00.000Z"))
    try {
      const store = useArtifactStore.getState()
      const a = store.createArtifact({
        sessionId: "s1",
        messageId: "m1",
        type: "code",
        title: "A",
        content: "const a = 1",
      })
      const b = store.createArtifact({
        sessionId: "s1",
        messageId: "m2",
        type: "code",
        title: "B",
        content: "const b = 2",
      })

      // First activation writes lastAccessedAt on `a`.
      store.setActiveArtifact(a.id, "s1")
      const aAfterFirst = useArtifactStore.getState().artifacts[a.id]
      const stateAfterFirst = useArtifactStore.getState()

      // Clicking the already-active tab is a complete state no-op.
      store.setActiveArtifact(a.id, "s1")
      expect(useArtifactStore.getState()).toBe(stateAfterFirst)

      // Switching away and back within 60s does not clone `a` or bump lastAccessedAt.
      jest.advanceTimersByTime(10_000)
      store.setActiveArtifact(b.id, "s1")
      store.setActiveArtifact(a.id, "s1")
      expect(useArtifactStore.getState().artifacts[a.id]).toBe(aAfterFirst)

      // Once 60s elapse, switching back updates lastAccessedAt.
      jest.advanceTimersByTime(65_000)
      store.setActiveArtifact(b.id, "s1")
      store.setActiveArtifact(a.id, "s1")
      expect(useArtifactStore.getState().artifacts[a.id]).not.toBe(aAfterFirst)
    } finally {
      jest.useRealTimers()
    }
  })

  it("caps artifact version history at 50 entries and purges versions on deleteArtifact and purgeProject", () => {
    mockActiveProjectId = "proj-versions"
    const store = useArtifactStore.getState()
    const a = store.createArtifact({
      sessionId: "s1",
      messageId: "m1",
      type: "code",
      title: "Versioned",
      content: "v0",
    })
    for (let i = 1; i <= 60; i += 1) {
      store.updateArtifact(a.id, { content: `v${i}` })
      store.saveArtifactVersion(a.id, `snap-${i}`)
    }
    const versions = useArtifactStore.getState().artifactVersions[a.id] ?? []
    expect(versions).toHaveLength(50)
    expect(versions.at(-1)?.content).toBe("v60")

    store.deleteArtifact(a.id)
    expect(useArtifactStore.getState().artifactVersions[a.id]).toBeUndefined()

    const b = store.createArtifact({
      sessionId: "s1",
      messageId: "m2",
      type: "code",
      title: "ProjectVersioned",
      content: "p0",
    })
    store.saveArtifactVersion(b.id, "snap-p")
    expect(useArtifactStore.getState().artifactVersions[b.id]).toHaveLength(1)

    store.purgeProject("proj-versions")
    expect(useArtifactStore.getState().artifactVersions[b.id]).toBeUndefined()
  })

  it("anchors canvas proposals to baselineContent and marks them stale when edits landed in flight (W02)", () => {
    const store = useArtifactStore.getState()
    const id = store.createCanvasDocument({
      createdBy: "user",
      title: "Draft",
      content: "Line A\nLine B",
      language: "markdown",
      type: "text",
    })

    // User typed Line C while the AI request (sent with "Line A\nLine B") was running.
    store.updateCanvasDocument(id, { content: "Line A\nLine B\nHuman Edit C" })

    const review = store.proposeCanvasReview(id, "Line A revised\nLine B", {
      actionType: "improve",
      baselineContent: "Line A\nLine B",
    })
    expect(review).not.toBeNull()
    expect(review?.isStale).toBe(true)
    expect(review?.originalContent).toBe("Line A\nLine B")
    // Human Edit C is NOT classified as a deletion in the diff.
    expect(JSON.stringify(review?.items)).not.toContain("Human Edit C")

    // Re-diff rebases the AI hunk onto the live document while preserving Human Edit C.
    const outcome = store.rediffCanvasReview(id)
    expect(outcome).toEqual({ kind: "rebased", conflicts: 0 })
    const rebased = useArtifactStore.getState().pendingReviews[id]!
    for (const item of rebased.items) {
      store.setReviewItemStatus(id, item.id, "accepted")
    }
    store.applyCanvasReview(id)
    expect(useArtifactStore.getState().canvasDocuments[id]?.content).toBe(
      "Line A revised\nLine B\nHuman Edit C"
    )
  })

  it("applies 1-based canvas suggestions accurately and manages suggestion/history review states (W03, A08)", () => {
    const store = useArtifactStore.getState()
    const id = store.createCanvasDocument({
      createdBy: "user",
      title: "Code",
      content: "const a = 1;\nconst b = 2;",
      language: "typescript",
      type: "code",
    })

    store.addSuggestion(id, {
      type: "improve",
      explanation: "Rename a",
      originalText: "const a = 1;",
      suggestedText: "const alpha = 1;",
      range: { startLine: 1, endLine: 1 },
      status: "pending",
    })
    const suggId = useArtifactStore.getState().canvasDocuments[id]!.aiSuggestions![0]!.id

    // Stage suggestion as proposal: remains pending until applied, and stays pending if rejected.
    const firstProposal = store.proposeCanvasReview(id, "const alpha = 1;\nconst b = 2;", {
      requestId: suggId,
      actionType: "improve",
      baselineContent: "const a = 1;\nconst b = 2;",
      sourceSuggestionId: suggId,
    })
    expect(firstProposal).not.toBeNull()
    expect(useArtifactStore.getState().canvasDocuments[id]!.aiSuggestions![0]!.status).toBe(
      "pending"
    )

    store.rejectCanvasReview(id)
    expect(useArtifactStore.getState().canvasDocuments[id]!.aiSuggestions![0]!.status).toBe(
      "pending"
    )

    // Superseding a pending review invalidates its history entry instead of leaving it stuck.
    store.appendCanvasActionHistory(id, {
      id: "hist-1",
      requestId: "req-1",
      actionType: "improve",
      prompt: "",
      scope: "document",
      entryPoint: "toolbar",
      createdAt: new Date(),
      status: "pending-review",
      attachmentSummary: [],
    })
    store.proposeCanvasReview(id, "const a = 10;\nconst b = 2;", {
      requestId: "req-1",
      actionType: "improve",
    })
    store.proposeCanvasReview(id, "const alpha = 1;\nconst b = 2;", {
      requestId: suggId,
      actionType: "improve",
      sourceSuggestionId: suggId,
    })
    const hist1 = useArtifactStore
      .getState()
      .canvasDocuments[id]!.aiWorkbench!.actionHistory.find((e) => e.id === "hist-1")
    expect(hist1?.status).toBe("invalidated")

    // Applying the suggestion proposal marks the suggestion accepted.
    const open = useArtifactStore.getState().pendingReviews[id]!
    for (const item of open.items) store.setReviewItemStatus(id, item.id, "accepted")
    store.applyCanvasReview(id)
    expect(useArtifactStore.getState().canvasDocuments[id]!.content).toBe(
      "const alpha = 1;\nconst b = 2;"
    )
    expect(useArtifactStore.getState().canvasDocuments[id]!.aiSuggestions![0]!.status).toBe(
      "accepted"
    )
  })

  it("skips redundant unchanged auto-save snapshots and prunes auto-saves at ceiling (W05)", () => {
    const store = useArtifactStore.getState()
    const id = store.createCanvasDocument({
      createdBy: "user",
      title: "Auto",
      content: "unchanged",
      language: "markdown",
      type: "text",
    })

    const first = store.saveCanvasVersion(id, "auto-save", true)
    expect(first?.isAutoSave).toBe(true)
    for (let i = 0; i < 55; i++) {
      expect(store.saveCanvasVersion(id, "auto-save", true)).toBeNull()
    }
    expect(store.getCanvasVersions(id)).toHaveLength(1)

    // Distinct auto-save edits are capped at maxVersions (50 default).
    for (let i = 0; i < 60; i++) {
      store.updateCanvasDocument(id, { content: `edit-${i}` })
      store.saveCanvasVersion(id, "auto-save", true)
    }
    expect(store.getCanvasVersions(id).length).toBeLessThanOrEqual(50)
  })

  it("flushes pending collaborative edits before applyCanvasReview staleness check and settles suggestion/history on rediff (A08, A09)", async () => {
    const { registerCanvasEditFlusher } = await import("@/lib/canvas/pending-edits")
    const store = useArtifactStore.getState()
    const id = store.createCanvasDocument({
      createdBy: "user",
      title: "Collab",
      content: "line 1\nline 2",
      language: "markdown",
      type: "text",
    })
    store.addSuggestion(id, {
      type: "improve",
      explanation: "Polish line 1",
      originalText: "line 1",
      suggestedText: "LINE ONE",
      range: { startLine: 1, endLine: 1 },
      status: "pending",
    })
    const suggId = useArtifactStore.getState().canvasDocuments[id]!.aiSuggestions![0]!.id
    store.appendCanvasActionHistory(id, {
      id: "h-rediff",
      requestId: suggId,
      actionType: "improve",
      prompt: "",
      scope: "document",
      entryPoint: "toolbar",
      createdAt: new Date(),
      status: "pending-review",
      attachmentSummary: [],
    })
    const proposal = store.proposeCanvasReview(id, "LINE ONE\nline 2", {
      requestId: suggId,
      actionType: "improve",
      sourceSuggestionId: suggId,
    })!
    for (const item of proposal.items) store.setReviewItemStatus(id, item.id, "accepted")

    // Simulate an unflushed collaborative Y.Text edit from a peer inside the 400ms window.
    const unregister = registerCanvasEditFlusher(id, () => {
      useArtifactStore
        .getState()
        .updateCanvasDocument(id, { content: "line 1\nline 2\npeer addition" })
    })
    try {
      store.applyCanvasReview(id)
    } finally {
      unregister()
    }

    // Must detect staleness AFTER flushing, preserving the peer's addition.
    expect(useArtifactStore.getState().canvasDocuments[id]?.content).toBe(
      "line 1\nline 2\npeer addition"
    )
    expect(useArtifactStore.getState().pendingReviews[id]?.isStale).toBe(true)

    // Re-diff rebases AND preserves sourceSuggestionId.
    const rebasedOutcome = store.rediffCanvasReview(id)
    expect(rebasedOutcome).toEqual({ kind: "rebased", conflicts: 0 })
    expect(useArtifactStore.getState().pendingReviews[id]?.sourceSuggestionId).toBe(suggId)

    // If the user then applies the exact same edit manually, rediff settles suggestion + history.
    store.updateCanvasDocument(id, { content: "LINE ONE\nline 2\npeer addition" })
    const alreadyOutcome = store.rediffCanvasReview(id)
    expect(alreadyOutcome).toEqual({ kind: "already-applied" })
    expect(useArtifactStore.getState().pendingReviews[id]).toBeUndefined()
    expect(useArtifactStore.getState().canvasDocuments[id]?.aiSuggestions?.[0]?.status).toBe(
      "accepted"
    )
    expect(
      useArtifactStore
        .getState()
        .canvasDocuments[id]?.aiWorkbench?.actionHistory.find((e) => e.id === "h-rediff")?.status
    ).toBe("completed")
  })
})

it.each(["artifact", "canvas"])(
  "applies %s title and description only on accepted revisions",
  (kind) => {
    const store = useArtifactStore.getState()
    const canvas = kind === "canvas"
    const id = canvas
      ? store.createCanvasDocument({
          title: "old",
          content: "a",
          language: "plaintext",
          type: "text",
          createdBy: "agent",
        })
      : store.createArtifact({
          title: "old",
          content: "a",
          sessionId: "s",
          messageId: "m",
          type: "html",
        }).id
    const propose = canvas ? store.proposeCanvasReview : store.proposeArtifactUpdate
    const title = () =>
      canvas ? useArtifactStore.getState().canvasDocuments[id].title : store.getArtifact(id)?.title
    const meta = { requestId: "r", proposedTitle: "new", changeDescription: "edited" }
    propose(id, "b", meta)
    if (canvas) store.rejectCanvasReview(id)
    else store.rejectArtifactReview(id)
    expect(title()).toBe("old")
    const review = propose(id, "b", meta)!
    review.items.forEach((item) => store.setReviewItemStatus(id, item.id, "accepted"))
    if (canvas) store.applyCanvasReview(id)
    else store.applyArtifactReview(id)
    expect(title()).toBe("new")
    expect(
      canvas
        ? store.getCanvasVersions(id)[0]?.description
        : store.getArtifactVersions(id)[0]?.changeDescription
    ).toBe("edited")
  }
)

it("clearSessionData preserves pending Canvas reviews belonging to surviving sessions", () => {
  const store = useArtifactStore.getState()
  const canvasId = store.createCanvasDocument({
    sessionId: "sess-keep",
    title: "Keep Doc",
    content: "hello",
    language: "markdown",
    type: "text",
    createdBy: "user",
  })
  store.proposeCanvasReview(canvasId, "hello world")
  expect(useArtifactStore.getState().pendingReviews[canvasId]).toBeDefined()

  store.clearSessionData("sess-other")
  expect(useArtifactStore.getState().pendingReviews[canvasId]).toBeDefined()
})
