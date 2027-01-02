/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { ChatStatus } from "@/stores/chat/chat-store"
import {
  HISTORY_PREVIEW_MIN_TOTAL,
  HISTORY_PREVIEW_TAIL,
  clearAllHistoryPreviews,
  getHistoryPreview,
  waitForFullHistory,
  whenFullHistory,
} from "@/lib/chat/history-preview"
import {
  __resetStartupContentForTesting,
  markStartupShellReady,
  whenStartupContentShown,
} from "@/lib/boot/startup-content"
import { clearPaneRowCache } from "@/lib/chat/pane-row-cache"
import { chatSwitchPerformance } from "@/lib/perf/chat-switch-performance"

jest.mock("@/lib/perf/chat-switch-performance", () => ({
  chatSwitchPerformance: { begin: jest.fn(), markTail: jest.fn(), markFull: jest.fn() },
}))

const liveQueryMock = jest.fn()
let mockRealLiveQuery = false
let mockDatabaseName = "test-db"
let mockAgentTurnRevisions = "[]"
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: <T>(fn: () => Promise<T> | T, deps: unknown[]): T | undefined => {
    if (mockRealLiveQuery) return jest.requireActual("dexie-react-hooks").useLiveQuery(fn, deps)
    if (fn.name === "readAgentTurnRevisions")
      return {
        key: JSON.stringify([
          jest.requireActual("@/lib/runtime/runtime-target-context").getRuntimeTargetScopeKey(),
          mockDatabaseName,
        ]),
        revisions: mockAgentTurnRevisions,
      } as T
    const result = liveQueryMock(fn)
    if (Array.isArray(result) && ["readSessionList", "readSessionFolders"].includes(fn.name)) {
      return {
        key: JSON.stringify([
          jest.requireActual("@/lib/runtime/runtime-target-context").getRuntimeTargetScopeKey(),
          mockDatabaseName,
        ]),
        rows: result,
      } as T
    }
    return result as T | undefined
  },
}))

const listMessagesMock = jest.fn()
const countMessagesMock = jest.fn()
const listRecentMessagesMock = jest.fn()
const persistMessagesMock = jest.fn()
const commitMessageDeltaMock = jest.fn().mockResolvedValue(undefined)
const repairEndedTurnToolPartsMock = jest.fn().mockResolvedValue(0)
jest.mock("@/lib/db/messages", () => ({
  listMessages: (id: string) => listMessagesMock(id),
  listColdHistory: async (
    id: string,
    picks: Record<string, string>,
    preview: (tail: unknown[], total: number) => void,
    isCurrent: () => boolean
  ) => {
    const total = await countMessagesMock(id)
    if (!isCurrent()) return
    if (total > HISTORY_PREVIEW_MIN_TOTAL) {
      const tail = await listRecentMessagesMock(id, HISTORY_PREVIEW_TAIL, picks)
      if (!isCurrent()) return
      preview(tail, total)
    }
    return listMessagesMock(id)
  },
  persistMessages: (id: string, msgs: unknown) => persistMessagesMock(id, msgs),
  commitMessageDelta: (id: string, delta: unknown) => commitMessageDeltaMock(id, delta),
  repairEndedTurnToolParts: (id: string, candidateIds: readonly string[], options?: unknown) =>
    repairEndedTurnToolPartsMock(id, candidateIds, options),
}))

const createSessionMock = jest.fn()
const deleteSessionMock = jest.fn()
const bulkDeleteSessionsMock = jest.fn()
const listSessionListRowsMock = jest.fn()
const listSessionsMock = jest.fn()
const listAllSessionsMock = jest.fn()
const updateSessionMock = jest.fn()
const getSessionMock = jest.fn()
const archiveSessionMock = jest.fn()
const unarchiveSessionMock = jest.fn()
const bulkArchiveSessionsMock = jest.fn()
const bulkUnarchiveSessionsMock = jest.fn()
const bulkSetSessionsPinnedMock = jest.fn()
const assignSessionToFolderMock = jest.fn()
const setSessionRanksMock = jest.fn()
jest.mock("@/lib/db/sessions", () => ({
  createSession: (p: unknown) => createSessionMock(p),
  deleteSession: (id: string) => deleteSessionMock(id),
  bulkDeleteSessions: (ids: readonly string[]) => bulkDeleteSessionsMock(ids),
  listWorkspaceSessions: (projectId: string) => listSessionsMock(projectId),
  listSessionListRows: (...args: unknown[]) => listSessionListRowsMock(...args),
  listSessions: () => listAllSessionsMock(),
  updateSession: (id: string, p: unknown) => updateSessionMock(id, p),
  getSession: (id: string) => getSessionMock(id),
  archiveSession: (id: string) => archiveSessionMock(id),
  unarchiveSession: (id: string) => unarchiveSessionMock(id),
  bulkArchiveSessions: (ids: readonly string[]) => bulkArchiveSessionsMock(ids),
  bulkUnarchiveSessions: (ids: readonly string[]) => bulkUnarchiveSessionsMock(ids),
  bulkSetSessionsPinned: (ids: readonly string[], pinned: boolean) =>
    bulkSetSessionsPinnedMock(ids, pinned),
  assignSessionToFolder: (sid: string, fid: string | null) => assignSessionToFolderMock(sid, fid),
  setSessionRanks: (ranks: unknown, sectionKey: string) => setSessionRanksMock(ranks, sectionKey),
}))

const listFoldersMock = jest.fn()
const createFolderDbMock = jest.fn()
const renameFolderDbMock = jest.fn()
const deleteFolderDbMock = jest.fn()
jest.mock("@/lib/db/session-folders", () => ({
  listFolders: (projectId?: string) => listFoldersMock(projectId),
  createFolder: (name: string) => createFolderDbMock(name),
  renameFolder: (id: string, name: string) => renameFolderDbMock(id, name),
  deleteFolder: (id: string) => deleteFolderDbMock(id),
}))

const resolveCharacterByIdMock = jest.fn()
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (id: string) => resolveCharacterByIdMock(id),
}))

// `transaction` runs its scope inline and records what it was asked for, so a
// test can tell a batched write from a loop of single ones.
const dbTransactionMock = jest.fn((_mode: string, _table: unknown, scope: () => Promise<unknown>) =>
  scope()
)
const heldOwners = jest.fn()
jest.mock("@/lib/execution/child-run-ownership", () => ({
  heldChildRunOwnership: () => heldOwners(),
}))
const readCard = jest.fn()
const readReceipt = jest.fn()
jest.mock("@/lib/db/schema", () => ({
  withDbReadRetry: (read: () => Promise<unknown>) =>
    jest.requireActual("@/lib/db/schema").withDbReadRetry(read),
  captureDatabaseScope: () => ({ assertActive() {}, isActive: () => true }),
  getDb: () => ({
    messages: {
      get: (id: string) => readCard(id),
      where: () => ({ equals: () => ({ filter: () => ({ first: () => readReceipt() }) }) }),
    },
    name: mockDatabaseName,
    connected: true,
    sessions: "sessions-table",
    transaction: (mode: string, table: unknown, scope: () => Promise<unknown>) =>
      dbTransactionMock(mode, table, scope),
  }),
}))

const closeSessionIpcMock = jest.fn()
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: (id: string) => closeSessionIpcMock(id),
}))

const chatStoreState = {
  setActiveSession: jest.fn(),
  setMessages: jest.fn(),
  setSessionMessages: jest.fn(),
  setSessionStatus: jest.fn(),
  setSessionMessagesLoadError: jest.fn(),
  setSessionMessagesLoading: jest.fn(),
  setMessagesLoadError: jest.fn(),
  hydrateSessionActiveBranches: jest.fn(),
  activeSessionId: null as string | null,
  splitSessionId: null as string | null,
  openSessionIds: [] as string[],
  messages: [] as Array<{ id: string }>,
  sessions: {} as Record<
    string,
    { messages: Array<{ id: string }>; status?: ChatStatus; messagesReloadNonce?: number }
  >,
}

jest.mock("@/stores/chat", () => ({
  useChatStore: Object.assign(
    <T>(selector: (s: typeof chatStoreState) => T): T => selector(chatStoreState),
    {
      getState: () => chatStoreState,
    }
  ),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn().mockReturnValue(true),
}))
const isTauriMock = (jest.requireMock("@/lib/tauri") as { isTauri: jest.Mock }).isTauri

const isCapacitorMock = jest.fn().mockReturnValue(false)
jest.mock("@/lib/platform/detect", () => ({
  isCapacitor: () => isCapacitorMock(),
  isHeadlessHost: () => false,
  isCliHost: () => false,
  // `capabilities.hasHostRuntime` (reached via `startNewSession`'s managed
  // workspace path) resolves through `detectPlatform` / `isTauri`.
  detectPlatform: () => "web" as const,
  isTauri: () => isTauriMock(),
}))

const hasWebCompanionTargetMock = jest.fn().mockReturnValue(false)
jest.mock("@/lib/platform/web-companion", () => ({
  hasWebCompanionTarget: () => hasWebCompanionTargetMock(),
}))

const hydrateSessionHistoryMock = jest.fn()
jest.mock("@/lib/sync/session-history", () => ({
  hydrateSessionHistory: (...args: unknown[]) => hydrateSessionHistoryMock(...args),
  getSessionHistoryMode: jest.fn(() => null),
  subscribeSessionHistoryMode: jest.fn(() => () => {}),
}))

const enqueueHostStateIntentMock = jest.fn().mockResolvedValue(null)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (...args: unknown[]) => enqueueHostStateIntentMock(...args),
}))

const transportChangeListeners = new Set<() => void>()
jest.mock("@/lib/tauri/transport-instance", () => ({
  onTransportChange: (listener: () => void) => {
    transportChangeListeners.add(listener)
    return () => transportChangeListeners.delete(listener)
  },
  transport: { call: jest.fn(), subscribe: jest.fn() },
}))
const companionTransportMock = (
  jest.requireMock("@/lib/tauri/transport-instance") as {
    transport: { call: jest.Mock; subscribe: jest.Mock }
  }
).transport

const mockProjectState = {
  activeProjectId: null as string | null,
  loaded: false,
  loadFailed: false,
  projects: [] as Array<{ id: string }>,
  addSessionToProject: jest.fn(),
  // `startSession` hydrates the store once when the workspace the new row names
  // is not visible yet (`resolveScopeProjectId` may have only just created
  // Default in Dexie). A no-op here — the mock's `projects` is the fixture.
  load: jest.fn(async () => undefined),
  updateProject: jest.fn(async () => undefined),
}
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: Object.assign(
    <T>(selector: (s: typeof mockProjectState) => T): T => selector(mockProjectState),
    { getState: () => mockProjectState }
  ),
}))

jest.mock("@/lib/plugin/messaging/message-bus", () => {
  const actual = jest.requireActual("@/lib/plugin/messaging/message-bus")
  return { ...actual, emitSystemBusEvent: jest.fn() }
})

import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { publishRemoteChanges } from "@/lib/account-sync/data/remote-changes"
import { useSessions } from "./use-sessions"
import { emitSystemBusEvent, SystemEvents } from "@/lib/plugin/messaging/message-bus"

const mockedEmit = emitSystemBusEvent as jest.Mock

beforeEach(() => {
  mockRealLiveQuery = false
  mockDatabaseName = "test-db"
  mockAgentTurnRevisions = "[]"
  clearActiveRuntimeTargetContext()
  chatStoreState.setSessionMessages.mockClear()
  chatStoreState.setSessionMessagesLoadError.mockClear()
  listSessionListRowsMock.mockReset().mockResolvedValue([])
  chatStoreState.splitSessionId = null
  chatStoreState.openSessionIds = []
  liveQueryMock.mockReset().mockReturnValue([])
  listMessagesMock.mockReset().mockResolvedValue([])
  countMessagesMock.mockReset().mockResolvedValue(0)
  listRecentMessagesMock.mockReset().mockResolvedValue([])
  clearAllHistoryPreviews()
  clearPaneRowCache()
  persistMessagesMock.mockReset().mockResolvedValue(undefined)
  createSessionMock.mockReset()
  deleteSessionMock.mockReset().mockResolvedValue(undefined)
  bulkDeleteSessionsMock.mockReset().mockResolvedValue(undefined)
  listSessionsMock.mockReset().mockResolvedValue([])
  listAllSessionsMock.mockReset().mockResolvedValue([])
  updateSessionMock.mockReset().mockResolvedValue(undefined)
  getSessionMock.mockReset().mockResolvedValue({ id: "s1" })
  archiveSessionMock.mockReset().mockResolvedValue(undefined)
  unarchiveSessionMock.mockReset().mockResolvedValue(undefined)
  bulkArchiveSessionsMock.mockReset().mockResolvedValue(undefined)
  bulkUnarchiveSessionsMock.mockReset().mockResolvedValue(undefined)
  bulkSetSessionsPinnedMock.mockReset().mockResolvedValue(undefined)
  assignSessionToFolderMock.mockReset().mockResolvedValue(undefined)
  setSessionRanksMock.mockReset().mockResolvedValue(undefined)
  listFoldersMock.mockReset().mockResolvedValue([])
  createFolderDbMock.mockReset().mockResolvedValue({ id: "f-new" })
  renameFolderDbMock.mockReset().mockResolvedValue(undefined)
  deleteFolderDbMock.mockReset().mockResolvedValue(undefined)
  resolveCharacterByIdMock.mockReset().mockResolvedValue(undefined)
  closeSessionIpcMock.mockReset().mockResolvedValue(undefined)
  chatStoreState.setActiveSession.mockClear()
  chatStoreState.setMessages.mockClear()
  chatStoreState.setSessionMessagesLoading.mockClear()
  chatStoreState.setMessagesLoadError.mockClear()
  chatStoreState.hydrateSessionActiveBranches.mockClear()
  chatStoreState.activeSessionId = null
  chatStoreState.messages = []
  chatStoreState.sessions = {}
  isTauriMock.mockReset().mockReturnValue(true)
  isCapacitorMock.mockReset().mockReturnValue(false)
  hasWebCompanionTargetMock.mockReset().mockReturnValue(false)
  hydrateSessionHistoryMock.mockReset().mockResolvedValue({
    applied: 0,
    total: 0,
    mode: "timeline",
  })
  enqueueHostStateIntentMock.mockReset().mockResolvedValue(null)
  mockProjectState.activeProjectId = null
  mockProjectState.loaded = false
  mockProjectState.loadFailed = false
  mockProjectState.addSessionToProject.mockReset()
  mockedEmit.mockClear()
})

describe("useSessions", () => {
  it("does not query scoped sessions before the project store has an active project", () => {
    liveQueryMock.mockImplementation((fn) => fn())
    mockProjectState.loaded = false
    mockProjectState.activeProjectId = null

    renderHook(() => useSessions())

    expect(listSessionsMock).not.toHaveBeenCalled()
  })

  it("queries scoped sessions with the active project after project hydration", () => {
    liveQueryMock.mockImplementation((fn) => fn())
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-default"

    renderHook(() => useSessions())

    expect(listSessionsMock).toHaveBeenCalledWith("project-default")
  })

  it("reads every workspace's sessions in crossWorkspace mode", () => {
    liveQueryMock.mockImplementation((fn) => fn())
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-default"

    renderHook(() => useSessions({ crossWorkspace: true }))

    expect(listAllSessionsMock).toHaveBeenCalled()
    expect(listSessionsMock).not.toHaveBeenCalled()
  })

  it("does not read the table at all when disabled", () => {
    // The command palette is mounted unconditionally by the desktop shell. Its
    // cross-workspace live query re-read every FULL session row on each
    // `sessions` write — once per persisted streaming chunk — with the dialog
    // closed.
    liveQueryMock.mockImplementation((fn) => fn())
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-default"

    renderHook(() => useSessions({ crossWorkspace: true, enabled: false }))

    expect(listAllSessionsMock).not.toHaveBeenCalled()
    expect(listSessionsMock).not.toHaveBeenCalled()
  })

  it("reads again once re-enabled", () => {
    liveQueryMock.mockImplementation((fn) => fn())
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-default"

    const { rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useSessions({ crossWorkspace: true, enabled }),
      { initialProps: { enabled: false } }
    )
    expect(listAllSessionsMock).not.toHaveBeenCalled()
    rerender({ enabled: true })
    expect(listAllSessionsMock).toHaveBeenCalled()
  })

  it("still treats a foreign-workspace active session as absent in crossWorkspace mode", async () => {
    // "Belongs to another workspace" is what re-points the chat pane after a
    // workspace switch; a cross-workspace list would otherwise resolve the row
    // and strand the previous workspace's conversation on screen.
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-a"
    chatStoreState.activeSessionId = "s-foreign"
    getSessionMock.mockResolvedValue({ id: "s-foreign", projectId: "project-b" })
    liveQueryMock.mockReturnValue([{ id: "s-foreign", kind: "direct", projectId: "project-b" }])

    const { result } = renderHook(() => useSessions({ crossWorkspace: true }))

    await waitFor(() => expect(result.current.activeSessionState).toBe("absent"))
    expect(result.current.activeSession).toBeNull()
  })

  it("resolves an active session from the current workspace in crossWorkspace mode", async () => {
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-a"
    chatStoreState.activeSessionId = "s-local"
    liveQueryMock.mockReturnValue([{ id: "s-local", kind: "direct", projectId: "project-a" }])

    const { result } = renderHook(() => useSessions({ crossWorkspace: true }))

    await waitFor(() => expect(result.current.activeSessionState).toBe("present"))
  })

  it("returns sessions from useLiveQuery (or [] when undefined)", () => {
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-default"
    liveQueryMock.mockReturnValue([{ id: "s1" }])
    const { result } = renderHook(() => useSessions())
    expect(result.current.sessions).toEqual([{ id: "s1" }])
  })

  it("excludes embedded resource sessions from ordinary lists and command palettes", () => {
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-default"
    liveQueryMock.mockReturnValue([
      { id: "ordinary", kind: "direct" },
      { id: "resource", kind: "resource-workbench", visibility: "embedded" },
      { id: "workflow", kind: "workflow-editor", visibility: "embedded" },
    ])

    const { result } = renderHook(() => useSessions())

    expect(result.current.sessions).toEqual([{ id: "ordinary", kind: "direct" }])
  })

  it("collapses a session the live query emitted twice and warns about it", () => {
    // A transient duplicate emit (optimistic re-emit mid-transaction, overlapping
    // subscriptions across a workspace switch) must not reach consumers: every id
    // becomes a React key in the sidebar and the welcome grid.
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-default"
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    liveQueryMock.mockReturnValue([
      { id: "dup", kind: "direct", title: "stale", updatedAt: 1 },
      { id: "solo", kind: "direct", updatedAt: 3 },
      { id: "dup", kind: "direct", title: "fresh", updatedAt: 2 },
    ])

    const { result } = renderHook(() => useSessions())

    expect(result.current.sessions).toEqual([
      { id: "dup", kind: "direct", title: "fresh", updatedAt: 2 },
      { id: "solo", kind: "direct", updatedAt: 3 },
    ])
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("useSessions: live query emitted duplicate session rows"),
      expect.anything(),
      expect.objectContaining({ ids: ["dup"], crossWorkspace: false })
    )
    warn.mockRestore()
  })

  it("reports isLoadingSessions until the first live query resolves", () => {
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-default"
    liveQueryMock.mockReturnValue(undefined)
    const { result, rerender } = renderHook(() => useSessions())
    expect(result.current.isLoadingSessions).toBe(true)
    expect(result.current.sessions).toEqual([])

    liveQueryMock.mockReturnValue([{ id: "s1" }])
    rerender()
    expect(result.current.isLoadingSessions).toBe(false)
    expect(result.current.sessions).toEqual([{ id: "s1" }])
  })

  it("stays loading during hydration and accepts an empty result from the active workspace", () => {
    mockProjectState.loaded = false
    liveQueryMock.mockReturnValue([])
    const { result, rerender } = renderHook(() => useSessions())
    expect(result.current.isLoadingSessions).toBe(true)

    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-default"
    rerender()
    expect(result.current.isLoadingSessions).toBe(false)
  })

  it.each(["saved history", "empty history"])(
    "keeps the sidebar loading from workspace hydration through the first read of %s",
    async (history) => {
      mockRealLiveQuery = true
      const saved = { id: "s1", projectId: "project-default", title: "Saved" }
      const rows = history === "saved history" ? [saved] : []
      let finish!: (value: typeof rows) => void
      listSessionListRowsMock.mockReturnValueOnce(
        new Promise<typeof rows>((resolve) => {
          finish = resolve
        })
      )
      jest.useFakeTimers()
      const { result, rerender } = renderHook(() => useSessions({ listOnly: true }))
      // Flush the first subscription before the workspace becomes available.
      try {
        await act(() => jest.advanceTimersByTimeAsync(20))
      } finally {
        jest.useRealTimers()
      }
      expect(listSessionListRowsMock).not.toHaveBeenCalled()
      expect(result.current.isLoadingSessions).toBe(true)

      mockProjectState.loaded = true
      mockProjectState.activeProjectId = saved.projectId
      rerender()
      await waitFor(() => expect(listSessionListRowsMock).toHaveBeenCalledTimes(1))
      expect(result.current.isLoadingSessions).toBe(true)
      expect(result.current.retrySessionList).toBeUndefined()

      await act(async () => finish(rows))
      await waitFor(() => expect(result.current.isLoadingSessions).toBe(false))
      expect(result.current.sessions).toEqual(rows)
    }
  )

  it("never reports loading for a disabled consumer", () => {
    mockProjectState.loaded = false
    liveQueryMock.mockReturnValue(undefined)
    const { result, rerender } = renderHook(() => useSessions({ enabled: false }))
    expect(result.current.isLoadingSessions).toBe(false)
    liveQueryMock.mockReturnValue([])
    rerender()
    expect(result.current.isLoadingSessions).toBe(false)
  })

  it("does not wait for a query when the active workspace was explicitly cleared", () => {
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = null
    liveQueryMock.mockReturnValue(undefined)
    const { result } = renderHook(() => useSessions({ listOnly: true }))
    expect(result.current.isLoadingSessions).toBe(false)
    expect(result.current.retrySessionList).toBeUndefined()
    expect(result.current.sessions).toEqual([])
  })

  describe("structural sharing across live-query emissions", () => {
    // Capture the querier `useLiveQuery` was handed and drive it by hand, the
    // way Dexie re-runs it on every write to the table.
    function captureQuerier() {
      mockProjectState.loaded = true
      mockProjectState.activeProjectId = "project-default"
      // The hook runs two live queries per render — the sessions, then the
      // folders. The sessions querier is the first one handed over.
      type Row = Record<string, unknown>
      const queriers: Array<() => Promise<readonly Row[]>> = []
      liveQueryMock.mockImplementation((fn: () => Promise<readonly Row[]>) => {
        queriers.push(fn)
        return undefined
      })
      renderHook(() => useSessions())
      return async () => ((await queriers[0]!()) as unknown as { rows: readonly Row[] }).rows
    }
    const row = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      kind: "direct",
      title: id,
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    })

    it("hands back the previous array when only transcriptRevision moved", async () => {
      // A streaming reply bumps `transcriptRevision` about four times a
      // second. Returning the same array is what lets `useLiveQuery` skip the
      // render — the whole sidebar used to re-render on each of those.
      const query = captureQuerier()
      listSessionsMock.mockResolvedValueOnce([
        row("a", { transcriptRevision: 1 }),
        row("b", { transcriptRevision: 7 }),
      ])
      const first = await query()
      listSessionsMock.mockResolvedValueOnce([
        row("a", { transcriptRevision: 2 }),
        row("b", { transcriptRevision: 7 }),
      ])
      const second = await query()
      expect(second).toBe(first)
    })

    it("keeps unchanged rows' identity when one row really changed", async () => {
      const query = captureQuerier()
      listSessionsMock.mockResolvedValueOnce([row("a"), row("b"), row("c")])
      const first = await query()
      listSessionsMock.mockResolvedValueOnce([
        row("a", { lastMessageAt: 50, lastMessagePreview: "new" }),
        row("b"),
        row("c"),
      ])
      const second = await query()
      expect(second).not.toBe(first)
      expect(second[0]).not.toBe(first[0])
      expect(second[0]).toEqual(expect.objectContaining({ lastMessagePreview: "new" }))
      expect(second[1]).toBe(first[1])
      expect(second[2]).toBe(first[2])
    })

    it("treats a dropped field, a nested change and a re-order as changes", async () => {
      const query = captureQuerier()
      listSessionsMock.mockResolvedValueOnce([
        row("a", { pinned: true, collaboration: { syncCursor: 1 } }),
        row("b"),
      ])
      const first = await query()
      listSessionsMock.mockResolvedValueOnce([
        row("a", { collaboration: { syncCursor: 2 } }),
        row("b"),
      ])
      const second = await query()
      expect(second[0]).not.toBe(first[0])
      expect(second[1]).toBe(first[1])
      listSessionsMock.mockResolvedValueOnce([second[1], second[0]].map((r) => ({ ...r })))
      const third = await query()
      expect(third).not.toBe(second)
      // Same rows by value, new order: the rows keep their identity, the
      // array does not.
      expect(third[0]).toBe(second[1])
      expect(third[1]).toBe(second[0])
    })
  })

  it.each([{ enabled: false }, { hydrateMessages: false }])(
    "does not hydrate a transcript for a list consumer %j",
    async (options) => {
      chatStoreState.activeSessionId = "s1"
      await act(async () => {
        renderHook(() => useSessions(options))
      })
      expect(countMessagesMock).not.toHaveBeenCalled()
      expect(listMessagesMock).not.toHaveBeenCalled()
    }
  )

  it.each(["orphan", "live", "answered", "settled"] as const)(
    "restores a verification after reload (%s)",
    async (state) => {
      chatStoreState.activeSessionId = "s1"
      chatStoreState.sessions.s1 = { messages: [] }
      const running = {
        type: "verification-verdict",
        status: "running",
        verificationSessionId: "child",
        mainSessionId: "s1",
        points: [],
        startedAt: 1,
        diffIncluded: false,
      }
      const done = { ...running, status: "completed", verdict: "unsure", summary: "review receipt" }
      const card = { id: "r", role: "assistant", parts: [running] }
      listMessagesMock.mockResolvedValue([card])
      heldOwners.mockResolvedValue(new Set(state === "live" ? ["child"] : []))
      readCard.mockResolvedValue({
        ...card,
        sessionId: "s1",
        parts: [state === "settled" ? done : running],
      })
      readReceipt.mockResolvedValue(
        state === "answered" ? { metadata: { verificationVerdict: done } } : undefined
      )
      commitMessageDeltaMock.mockClear()
      renderHook(() => useSessions())
      const expected =
        state === "orphan"
          ? expect.objectContaining({ status: "failed" })
          : state === "live"
            ? running
            : done
      await waitFor(() =>
        expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ ...card, parts: [expected] }])
      )
      if (state === "orphan" || state === "answered") {
        expect(commitMessageDeltaMock).toHaveBeenCalledWith(
          "s1",
          expect.objectContaining({
            requireSession: true,
            updateOnlyIds: ["r"],
            upserts: [expect.objectContaining({ id: "r", parts: [expected] })],
          })
        )
      } else {
        expect(commitMessageDeltaMock).not.toHaveBeenCalled()
      }
    }
  )

  it("reuses a published local transcript only at its loaded revision", async () => {
    chatStoreState.setMessages.mockClear()
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: [] }
    getSessionMock.mockResolvedValue({ id: "s1", transcriptRevision: 1 })
    listMessagesMock.mockResolvedValue([{ id: "first", parts: [] }])
    const hook = renderHook(() => useSessions())
    await waitFor(() => expect(chatStoreState.setMessages).toHaveBeenCalled())
    chatStoreState.sessions.s1.messages = chatStoreState.setMessages.mock.calls.at(-1)![0]
    const reopen = async () => {
      chatStoreState.activeSessionId = null
      hook.rerender()
      chatStoreState.activeSessionId = "s1"
      await act(async () => {
        hook.rerender()
      })
    }
    await reopen()
    expect(listMessagesMock).toHaveBeenCalledTimes(1)
    getSessionMock.mockResolvedValue({ id: "s1", transcriptRevision: 2 })
    await reopen()
    expect(listMessagesMock).toHaveBeenCalledTimes(2)
  })

  it.each(["switch", "error"])(
    "does not dispatch a waiting action after a preview %s",
    async (reason) => {
      chatStoreState.activeSessionId = "s1"
      chatStoreState.sessions.s1 = { messages: [] }
      countMessagesMock.mockResolvedValue(100)
      listRecentMessagesMock.mockResolvedValue([{ id: "tail", parts: [] }])
      let reject!: (reason: Error) => void
      listMessagesMock.mockReturnValueOnce(
        new Promise((_, fail) => {
          reject = fail
        })
      )
      const hook = renderHook(() => useSessions())
      await waitFor(() => expect(getHistoryPreview("s1")).not.toBeNull())
      const send = jest.fn()
      const write = whenFullHistory("s1", send)
      if (reason === "switch") {
        chatStoreState.activeSessionId = "s2"
        hook.rerender()
      } else {
        await act(async () => reject(new Error("read failed")))
      }
      expect(getHistoryPreview("s1")).toBeNull()
      await write
      expect(send).not.toHaveBeenCalled()
    }
  )

  it("hydrates messages when activeSessionId changes", async () => {
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: chatStoreState.messages }
    listMessagesMock.mockResolvedValueOnce([{ id: "m1" }])
    renderHook(() => useSessions())
    await waitFor(() => expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ id: "m1" }]))
    expect(chatStoreState.hydrateSessionActiveBranches).toHaveBeenCalledWith("s1", {})
    // The switch clock stops when the full history reaches the store.
    expect(chatSwitchPerformance.markFull).toHaveBeenCalledWith("s1")
  })

  type Settle = { resolve: (rows: unknown[]) => void; reject: (error: Error) => void }
  it.each([
    ["is read", (settle: Settle) => settle.resolve([{ id: "m1" }])],
    ["cannot be read", (settle: Settle) => settle.reject(new Error("read failed"))],
  ])("holds background start-up work until the conversation %s", async (_name, finish) => {
    __resetStartupContentForTesting()
    markStartupShellReady()
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: chatStoreState.messages }
    let settle!: Settle
    listMessagesMock.mockReturnValueOnce(
      new Promise<unknown[]>((resolve, reject) => {
        settle = { resolve, reject }
      })
    )
    renderHook(() => useSessions())
    const shown = jest.fn()
    void whenStartupContentShown().then(shown)
    await waitFor(() => expect(listMessagesMock).toHaveBeenCalled())
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))
    expect(shown).not.toHaveBeenCalled()
    finish(settle)
    await waitFor(() => expect(shown).toHaveBeenCalled())
  })

  it("shows the newest messages of a long conversation until its full history lands", async () => {
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: [] }
    chatStoreState.setMessages.mockClear()
    countMessagesMock.mockResolvedValue(HISTORY_PREVIEW_MIN_TOTAL + 60)
    const tail = [
      { id: "t1", role: "user", parts: [{ type: "text", text: "late question" }] },
      { id: "t2", role: "assistant", parts: [{ type: "text", text: "late answer" }] },
    ]
    listRecentMessagesMock.mockResolvedValue(tail)
    getSessionMock.mockResolvedValue({ id: "s1", activeBranchByGroup: { g: "t2" } })
    let releaseFull!: (rows: unknown[]) => void
    listMessagesMock.mockReturnValueOnce(new Promise((resolve) => (releaseFull = resolve)))
    renderHook(() => useSessions())

    await waitFor(() => expect(getHistoryPreview("s1")).not.toBeNull())
    expect(listRecentMessagesMock.mock.invocationCallOrder[0]).toBeLessThan(
      listMessagesMock.mock.invocationCallOrder[0]
    )
    // Read for the versions this conversation shows.
    expect(listRecentMessagesMock).toHaveBeenCalledWith("s1", HISTORY_PREVIEW_TAIL, { g: "t2" })
    expect(getHistoryPreview("s1")?.total).toBe(HISTORY_PREVIEW_MIN_TOTAL + 60)
    expect(chatStoreState.setMessages).not.toHaveBeenCalled()
    expect(chatSwitchPerformance.markTail).toHaveBeenCalledWith("s1")
    // A write waits for the full history while the preview is up.
    let written = false
    const write = waitForFullHistory("s1").then(() => (written = true))
    await Promise.resolve()
    expect(written).toBe(false)

    const full = [
      { id: "o1", role: "user", parts: [{ type: "text", text: "early" }] },
      { id: "t1", role: "user", parts: [{ type: "text", text: "late question" }] },
      { id: "t2", role: "assistant", parts: [{ type: "text", text: "late answer" }] },
    ]
    releaseFull(full)
    await waitFor(() => expect(chatStoreState.setMessages).toHaveBeenCalled())
    await write
    expect(getHistoryPreview("s1")).toBeNull()
    // The rows the preview drew keep their identity in the full history.
    const published = chatStoreState.setMessages.mock.calls.at(-1)![0] as unknown[]
    expect(published.map((m) => (m as { id: string }).id)).toEqual(["o1", "t1", "t2"])
    expect(getHistoryPreview("s1")).toBeNull()
  })

  it("does not preview a conversation short enough to load in one read", async () => {
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: [] }
    countMessagesMock.mockResolvedValue(HISTORY_PREVIEW_MIN_TOTAL)
    listRecentMessagesMock.mockResolvedValue([{ id: "t1" }])
    let releaseFull!: (rows: unknown[]) => void
    listMessagesMock.mockReturnValueOnce(new Promise((resolve) => (releaseFull = resolve)))
    renderHook(() => useSessions())
    await waitFor(() => expect(countMessagesMock).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getHistoryPreview("s1")).toBeNull()
    releaseFull([{ id: "t1" }])
  })

  it("keeps the store's own message objects when a re-read changed nothing", async () => {
    const kept = [{ id: "m1", role: "user", parts: [{ type: "text", text: "same" }] }]
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: kept }
    chatStoreState.setMessages.mockClear()
    listMessagesMock.mockResolvedValueOnce([
      { id: "m1", role: "user", parts: [{ type: "text", text: "same" }] },
    ])
    renderHook(() => useSessions())
    await waitFor(() => expect(chatStoreState.setMessages).toHaveBeenCalled())
    expect(chatStoreState.setMessages.mock.calls.at(-1)![0]).toBe(kept)
    // A cached conversation never takes the preview path.
    expect(countMessagesMock).not.toHaveBeenCalled()
  })

  it.each(["idle", "streaming"])(
    "reloads a committed Bot transcript when the pane is %s",
    async (status) => {
      mockAgentTurnRevisions = JSON.stringify([["s1", 1]])
      chatStoreState.activeSessionId = "s1"
      chatStoreState.sessions.s1 = { messages: chatStoreState.messages, status: "idle" }
      const hook = renderHook(() => useSessions())
      await waitFor(() => expect(listMessagesMock).toHaveBeenCalled())
      listMessagesMock.mockClear().mockResolvedValue([{ id: "bot-reply" }])
      act(() => {
        chatStoreState.sessions.s1!.status = status as ChatStatus
        mockAgentTurnRevisions = JSON.stringify([["s1", 2]])
        hook.rerender()
      })
      if (status === "streaming") {
        expect(listMessagesMock).not.toHaveBeenCalled()
        act(() => {
          chatStoreState.sessions.s1!.status = "idle"
          hook.rerender()
        })
      }
      await waitFor(() =>
        expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ id: "bot-reply" }])
      )
    }
  )

  it("reloads the open transcript when account sync applies another device's messages", async () => {
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: chatStoreState.messages }
    listMessagesMock.mockResolvedValueOnce([{ id: "m1" }])
    renderHook(() => useSessions())
    await waitFor(() => expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ id: "m1" }]))

    listMessagesMock.mockResolvedValueOnce([{ id: "m1" }, { id: "m2" }])
    act(() => publishRemoteChanges(new Set(["sessions"])))
    act(() => publishRemoteChanges(new Set(["messages"])))
    await waitFor(() =>
      expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ id: "m1" }, { id: "m2" }])
    )
    expect(listMessagesMock).toHaveBeenCalledTimes(2)
  })

  it("leaves a transcript this tab is streaming alone when remote messages land", async () => {
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: chatStoreState.messages, status: "streaming" }
    renderHook(() => useSessions())
    await waitFor(() => expect(listMessagesMock).toHaveBeenCalledTimes(1))
    act(() => publishRemoteChanges(new Set(["messages"])))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(listMessagesMock).toHaveBeenCalledTimes(1)
  })

  it("closes tool calls a failed turn left running, and writes only those rows back", async () => {
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: chatStoreState.messages }
    commitMessageDeltaMock.mockClear()
    const failedUser = {
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "go" }],
      metadata: {
        turnAdmission: {
          state: "failed",
          code: "external_agent_error",
          detail: "Request timeout: session/prompt",
          at: 1,
        },
      },
    }
    const openTool = {
      type: "dynamic-tool",
      toolName: "Read",
      toolCallId: "t1",
      state: "input-available",
      input: { path: "permission-modes.ts" },
    }
    listMessagesMock.mockResolvedValueOnce([
      failedUser,
      { id: "a1", role: "assistant", parts: [openTool] },
    ])
    renderHook(() => useSessions())
    const closedTool = {
      type: "dynamic-tool",
      toolName: "Read",
      toolCallId: "t1",
      state: "output-error",
      input: { path: "permission-modes.ts" },
      errorText: expect.stringContaining("Request timeout: session/prompt"),
    }
    await waitFor(() =>
      expect(chatStoreState.setMessages).toHaveBeenCalledWith([
        failedUser,
        { id: "a1", role: "assistant", parts: [closedTool] },
      ])
    )
    expect(repairEndedTurnToolPartsMock).toHaveBeenCalledWith("s1", ["a1"], {
      trailingMayBeLive: false,
    })
    expect(commitMessageDeltaMock).not.toHaveBeenCalled()
  })

  it("leaves a running trailing turn alone on hydration", async () => {
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: chatStoreState.messages }
    commitMessageDeltaMock.mockClear()
    const open = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "go" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [{ type: "tool-Read", toolCallId: "t1", state: "input-available", input: {} }],
      },
    ]
    listMessagesMock.mockResolvedValueOnce(open)
    renderHook(() => useSessions())
    await waitFor(() => expect(chatStoreState.setMessages).toHaveBeenCalledWith(open))
    expect(commitMessageDeltaMock).not.toHaveBeenCalled()
  })

  it("refreshes the visible shared transcript when its applied cursor advances", async () => {
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: [] }
    liveQueryMock.mockReturnValue([{ id: "s1", collaboration: { syncCursor: 0 } }])
    listMessagesMock.mockResolvedValue([])
    const { rerender } = renderHook(() => useSessions())
    await waitFor(() => expect(chatStoreState.setMessages).toHaveBeenCalledWith([]))
    chatStoreState.setMessages.mockClear()
    listMessagesMock.mockResolvedValue([{ id: "incoming" }])
    liveQueryMock.mockReturnValue([{ id: "s1", collaboration: { syncCursor: 1 } }])
    rerender()
    await waitFor(() =>
      expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ id: "incoming" }])
    )
    chatStoreState.setMessages.mockClear()
    liveQueryMock.mockReturnValue([
      { id: "s1", collaboration: { syncCursor: 1 } },
      { id: "other", collaboration: { syncCursor: 2 } },
    ])
    rerender()
    expect(chatStoreState.setMessages).not.toHaveBeenCalled()
  })

  it("does not replace a newer live first turn with a stale hydration order", async () => {
    let resolveHistory!: (messages: Array<{ id: string }>) => void
    chatStoreState.activeSessionId = "s1"
    chatStoreState.sessions.s1 = { messages: chatStoreState.messages }
    listMessagesMock.mockReturnValueOnce(
      new Promise<Array<{ id: string }>>((resolve) => {
        resolveHistory = resolve
      })
    )

    renderHook(() => useSessions())
    await waitFor(() => expect(listMessagesMock).toHaveBeenCalledWith("s1"))

    // The first send wins the UI while the activation read is still in flight.
    // Its live order must not be replaced by the older Dexie snapshot when that
    // snapshot eventually resolves.
    const liveFirstTurn = [{ id: "user-1" }, { id: "assistant-1" }]
    chatStoreState.messages = liveFirstTurn
    chatStoreState.sessions.s1 = { messages: liveFirstTurn }

    resolveHistory([{ id: "assistant-1" }, { id: "user-1" }])

    await waitFor(() => expect(getSessionMock).toHaveBeenCalledWith("s1"))
    expect(chatStoreState.setMessages).not.toHaveBeenCalled()
    expect(chatStoreState.setSessionMessagesLoading).toHaveBeenCalledWith("s1", false)
    expect(chatStoreState.messages.map((message) => message.id)).toEqual(["user-1", "assistant-1"])
  })

  it("publishes cached local rows alongside the load error on paired offline negotiation failure (F8)", async () => {
    chatStoreState.activeSessionId = "s1"
    isTauriMock.mockReturnValue(false)
    hasWebCompanionTargetMock.mockReturnValue(true)
    listMessagesMock.mockResolvedValue([{ id: "recent-tail" }])
    hydrateSessionHistoryMock.mockRejectedValueOnce(new Error("host unavailable"))

    renderHook(() => useSessions())

    await waitFor(() => expect(chatStoreState.setMessagesLoadError).toHaveBeenCalled())
    expect(hydrateSessionHistoryMock).toHaveBeenCalledWith(companionTransportMock, "s1")
    expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ id: "recent-tail" }])
  })

  it("retries history after transport replacement without a companion config event", async () => {
    chatStoreState.activeSessionId = "s1"
    isTauriMock.mockReturnValue(false)
    hasWebCompanionTargetMock.mockReturnValue(true)
    listMessagesMock.mockResolvedValue([])
    hydrateSessionHistoryMock.mockRejectedValueOnce(
      Object.assign(new Error("companion target scope changed"), {
        code: "companion_target_scope_changed",
      })
    )
    const instance = jest.requireMock("@/lib/tauri/transport-instance")
    const hook = renderHook(() => useSessions())
    try {
      await waitFor(() => expect(chatStoreState.setMessagesLoadError).toHaveBeenCalled())
      const next = { call: jest.fn(), subscribe: jest.fn() }
      listMessagesMock.mockResolvedValue([{ id: "host-b-history" }])
      act(() => {
        instance.transport = next
        for (const listener of transportChangeListeners) listener()
      })
      await waitFor(() => expect(hydrateSessionHistoryMock).toHaveBeenCalledWith(next, "s1"))
      await waitFor(() =>
        expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ id: "host-b-history" }])
      )
    } finally {
      hook.unmount()
      instance.transport = companionTransportMock
    }
  })

  it("keeps the bounded synced tail when the host supports transcript pages", async () => {
    chatStoreState.activeSessionId = "s1"
    isTauriMock.mockReturnValue(false)
    hasWebCompanionTargetMock.mockReturnValue(true)
    listMessagesMock.mockResolvedValueOnce([{ id: "recent-tail" }])
    hydrateSessionHistoryMock.mockResolvedValueOnce({ applied: 0, total: 0, mode: "timeline" })

    renderHook(() => useSessions())

    await waitFor(() =>
      expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ id: "recent-tail" }])
    )
    expect(listMessagesMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    { platform: "Tauri", tauri: true, capacitor: false },
    { platform: "Capacitor", tauri: false, capacitor: true },
  ])(
    "does not unfold cloud history through the wrong transport on $platform",
    async ({ tauri, capacitor }) => {
      chatStoreState.activeSessionId = "s1"
      isTauriMock.mockReturnValue(tauri)
      isCapacitorMock.mockReturnValue(capacitor)
      hasWebCompanionTargetMock.mockReturnValue(true)
      listMessagesMock.mockResolvedValueOnce([{ id: "local" }])

      renderHook(() => useSessions())

      await waitFor(() =>
        expect(chatStoreState.setMessages).toHaveBeenCalledWith([{ id: "local" }])
      )
      expect(hydrateSessionHistoryMock).not.toHaveBeenCalled()
    }
  )

  it("does not hydrate when activeSessionId is null", () => {
    chatStoreState.activeSessionId = null
    renderHook(() => useSessions())
    expect(listMessagesMock).not.toHaveBeenCalled()
  })

  it("seeds the character opening message for an empty session", async () => {
    chatStoreState.activeSessionId = "s1"
    listMessagesMock.mockResolvedValueOnce([])
    getSessionMock.mockResolvedValueOnce({ id: "s1", characterId: "c1" })
    resolveCharacterByIdMock.mockResolvedValueOnce({
      id: "c1",
      name: "Tutor",
      persona: { openingMessage: "Welcome aboard!" },
    })
    renderHook(() => useSessions())
    await waitFor(() => expect(persistMessagesMock).toHaveBeenCalledTimes(1))
    const [persistedId, persistedMsgs] = persistMessagesMock.mock.calls[0]
    expect(persistedId).toBe("s1")
    expect(persistedMsgs[0].parts).toEqual([
      { type: "text", text: "Welcome aboard!", state: "done" },
    ])
    expect(chatStoreState.setMessages).toHaveBeenCalledWith(persistedMsgs)
  })

  it("does not seed when the session is empty but has no character opening message", async () => {
    chatStoreState.activeSessionId = "s1"
    listMessagesMock.mockResolvedValueOnce([])
    getSessionMock.mockResolvedValueOnce({ id: "s1", characterId: "c1" })
    resolveCharacterByIdMock.mockResolvedValueOnce({ id: "c1", name: "Tutor", persona: {} })
    renderHook(() => useSessions())
    await waitFor(() => expect(chatStoreState.setMessages).toHaveBeenCalledWith([]))
    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("does not seed an empty session with no character", async () => {
    chatStoreState.activeSessionId = "s1"
    listMessagesMock.mockResolvedValueOnce([])
    getSessionMock.mockResolvedValueOnce({ id: "s1" })
    renderHook(() => useSessions())
    await waitFor(() => expect(chatStoreState.setMessages).toHaveBeenCalledWith([]))
    expect(resolveCharacterByIdMock).not.toHaveBeenCalled()
    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("select forwards to chat store", () => {
    const { result } = renderHook(() => useSessions())
    act(() => result.current.select("s2"))
    expect(chatStoreState.setActiveSession).toHaveBeenCalledWith("s2")
  })

  it("select emits SESSION_SWITCHED on the plugin bus (and skips it for null)", () => {
    const { result } = renderHook(() => useSessions())
    act(() => result.current.select("s2"))
    expect(mockedEmit).toHaveBeenCalledWith(SystemEvents.SESSION_SWITCHED, { sessionId: "s2" })
    mockedEmit.mockClear()
    act(() => result.current.select(null))
    expect(mockedEmit).not.toHaveBeenCalled()
  })

  it("create emits SESSION_CREATED on the plugin bus", async () => {
    createSessionMock.mockResolvedValueOnce({ id: "s-new" })
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.create({ title: "T" } as never)
    })
    expect(mockedEmit).toHaveBeenCalledWith(SystemEvents.SESSION_CREATED, { sessionId: "s-new" })
  })

  it("remove emits SESSION_DELETED on the plugin bus", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.remove("s1")
    })
    expect(mockedEmit).toHaveBeenCalledWith(SystemEvents.SESSION_DELETED, { sessionId: "s1" })
  })

  it("bulkRemove emits SESSION_DELETED for each removed session", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkRemove(["s1", "s2"])
    })
    expect(mockedEmit).toHaveBeenCalledWith(SystemEvents.SESSION_DELETED, { sessionId: "s1" })
    expect(mockedEmit).toHaveBeenCalledWith(SystemEvents.SESSION_DELETED, { sessionId: "s2" })
  })

  it("create returns the new session and sets it as active", async () => {
    createSessionMock.mockResolvedValueOnce({ id: "s-new" })
    const { result } = renderHook(() => useSessions())
    let session: unknown
    await act(async () => {
      session = await result.current.create({ title: "T" } as never)
    })
    expect((session as { id: string }).id).toBe("s-new")
    expect(chatStoreState.setActiveSession).toHaveBeenCalledWith("s-new")
  })

  it("create auto-links the new session to the active workspace", async () => {
    mockProjectState.activeProjectId = "ws-1"
    createSessionMock.mockResolvedValueOnce({ id: "s-new" })
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.create({ title: "T" } as never)
    })
    expect(mockProjectState.addSessionToProject).toHaveBeenCalledWith("ws-1", "s-new")
  })

  it("create does not link when no workspace is active", async () => {
    mockProjectState.activeProjectId = null
    createSessionMock.mockResolvedValueOnce({ id: "s-new" })
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.create({ title: "T" } as never)
    })
    expect(mockProjectState.addSessionToProject).not.toHaveBeenCalled()
  })

  it("remove tears down the IPC session and deletes the row", async () => {
    chatStoreState.activeSessionId = "s1"
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.remove("s1")
    })
    expect(closeSessionIpcMock).toHaveBeenCalledWith("s1")
    // The shared teardown (`deleteSessionsWithTeardown`) runs the one cascade.
    expect(bulkDeleteSessionsMock).toHaveBeenCalledWith(["s1"])
    expect(chatStoreState.setActiveSession).toHaveBeenCalledWith(null)
  })

  it("remove tolerates IPC closeSession failures", async () => {
    closeSessionIpcMock.mockRejectedValueOnce(new Error("ipc"))
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.remove("s1")
    })
    expect(bulkDeleteSessionsMock).toHaveBeenCalledWith(["s1"])
  })

  it("remove disarms the session's IM notify entry", async () => {
    const { useImNotifyStore } = await import("@/stores/chat/im-notify-store")
    useImNotifyStore.setState({
      enabled: true,
      armed: {
        s1: {
          conversationKey: null,
          events: { done: true, error: true, attention: false },
          armedAt: 1,
        },
      },
    })
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.remove("s1")
    })
    expect(useImNotifyStore.getState().armed).not.toHaveProperty("s1")
  })

  it("remove skips closeSession outside Tauri", async () => {
    isTauriMock.mockReturnValue(false)
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.remove("s1")
    })
    expect(closeSessionIpcMock).not.toHaveBeenCalled()
  })

  it("rename forwards to updateSession and opts out of auto-title generation", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.rename("s1", "Hi")
    })
    expect(updateSessionMock).toHaveBeenCalledWith("s1", { title: "Hi", titleAuto: false })
  })

  it("routes attached rename and archive mutations through the durable HostState outbox", async () => {
    enqueueHostStateIntentMock.mockResolvedValue({ id: "queued", status: "pending" })
    const { result } = renderHook(() => useSessions())

    await act(async () => {
      await result.current.rename("s1", "Host title")
      await result.current.archive("s1")
      await result.current.unarchive("s2")
    })

    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "s1",
      action: { kind: "session.rename", title: "Host title" },
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "s1",
      action: { kind: "session.archive", archived: true },
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "s2",
      action: { kind: "session.archive", archived: false },
    })
    expect(updateSessionMock).not.toHaveBeenCalled()
    expect(archiveSessionMock).not.toHaveBeenCalled()
    expect(unarchiveSessionMock).not.toHaveBeenCalled()
  })

  it("bulkRemove tears down every session via IPC then deletes them in one Dexie tx", async () => {
    chatStoreState.activeSessionId = "s2"
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkRemove(["s1", "s2", "s3"])
    })
    expect(closeSessionIpcMock).toHaveBeenCalledTimes(3)
    expect(bulkDeleteSessionsMock).toHaveBeenCalledWith(["s1", "s2", "s3"])
    expect(chatStoreState.setActiveSession).toHaveBeenCalledWith(null)
  })

  it("bulkRemove leaves the active session pointer alone when it is not in the ids list", async () => {
    chatStoreState.activeSessionId = "untouched"
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkRemove(["s1", "s2"])
    })
    expect(chatStoreState.setActiveSession).not.toHaveBeenCalledWith(null)
  })

  it("bulkRemove skips closeSession outside Tauri", async () => {
    isTauriMock.mockReturnValue(false)
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkRemove(["s1"])
    })
    expect(closeSessionIpcMock).not.toHaveBeenCalled()
    expect(bulkDeleteSessionsMock).toHaveBeenCalledWith(["s1"])
  })

  it("bulkRemove on an empty array is a no-op (no Dexie call, no IPC call)", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkRemove([])
    })
    expect(bulkDeleteSessionsMock).not.toHaveBeenCalled()
    expect(closeSessionIpcMock).not.toHaveBeenCalled()
  })

  it("hands a delete to the Host and leaves the doomed conversation", async () => {
    enqueueHostStateIntentMock.mockResolvedValue({ id: "queued", status: "pending" })
    chatStoreState.activeSessionId = "s1"
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.remove("s1")
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "s1",
      action: { kind: "session.delete" },
    })
    // The Host runs the cascade and the sidecar teardown; nothing local does.
    expect(bulkDeleteSessionsMock).not.toHaveBeenCalled()
    expect(closeSessionIpcMock).not.toHaveBeenCalled()
    expect(mockedEmit).not.toHaveBeenCalledWith(SystemEvents.SESSION_DELETED, expect.anything())
    expect(chatStoreState.setActiveSession).toHaveBeenCalledWith(null)
  })

  it("splits a bulk delete between the Host and the local cascade", async () => {
    // s2 has no confirmed Host channel on this client, so it is deleted here.
    enqueueHostStateIntentMock.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
      sessionId === "s2" ? null : { id: `q-${sessionId}` }
    )
    chatStoreState.activeSessionId = "s1"
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkRemove(["s1", "s2", "s1", "s3"])
    })
    expect(enqueueHostStateIntentMock.mock.calls.map(([input]) => input)).toEqual([
      { sessionId: "s1", action: { kind: "session.delete" } },
      { sessionId: "s2", action: { kind: "session.delete" } },
      { sessionId: "s3", action: { kind: "session.delete" } },
    ])
    expect(bulkDeleteSessionsMock).toHaveBeenCalledWith(["s2"])
    expect(chatStoreState.setActiveSession).toHaveBeenCalledWith(null)
  })

  it("forwards pins to the Host and pins only the remainder locally", async () => {
    enqueueHostStateIntentMock.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
      sessionId === "s1" ? { id: "q-s1" } : null
    )
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkSetPinned(["s1", "s2", "s2"], true)
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "s1",
      action: { kind: "session.pin", pinned: true },
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledTimes(2)
    expect(bulkSetSessionsPinnedMock).toHaveBeenCalledWith(["s2"], true)
  })

  it("does not touch Dexie for a pin every row of which the Host took", async () => {
    enqueueHostStateIntentMock.mockResolvedValue({ id: "queued" })
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkSetPinned(["s1"], false)
    })
    expect(bulkSetSessionsPinnedMock).not.toHaveBeenCalled()
  })

  it("routes folder filing through the Host, one intent per row", async () => {
    enqueueHostStateIntentMock.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
      sessionId === "s1" ? { id: "q-s1" } : null
    )
    dbTransactionMock.mockClear()
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.assignToFolder("s1", "f1")
      await result.current.bulkAssignToFolder(["s1", "s2"], null)
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "s1",
      action: { kind: "session.folder", folderId: "f1" },
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "s2",
      action: { kind: "session.folder", folderId: null },
    })
    // Only the row no Host took is filed locally, still in one transaction.
    expect(assignSessionToFolderMock.mock.calls).toEqual([["s2", null]])
    expect(dbTransactionMock).toHaveBeenCalledTimes(1)
  })

  it("skips the local transaction when the Host took the whole filing", async () => {
    enqueueHostStateIntentMock.mockResolvedValue({ id: "queued" })
    dbTransactionMock.mockClear()
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkAssignToFolder(["s1", "s2"], "f1")
    })
    expect(dbTransactionMock).not.toHaveBeenCalled()
    expect(assignSessionToFolderMock).not.toHaveBeenCalled()
  })

  it("leaves a folder delete's routing, member unfiles included, to the folder repository", async () => {
    // The Host unfiles members inside its own folder.delete, so the hook no
    // longer forwards per-member intents of its own.
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.deleteFolder("f1")
    })
    expect(deleteFolderDbMock).toHaveBeenCalledWith("f1")
    expect(enqueueHostStateIntentMock).not.toHaveBeenCalled()
  })

  it("forwards a reorder with each row's rank in the full arrangement", async () => {
    enqueueHostStateIntentMock.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
      sessionId === "b" ? null : { id: `q-${sessionId}` }
    )
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.reorderSessions(["c", "b", "a"], "date:today")
    })
    expect(enqueueHostStateIntentMock.mock.calls.map(([input]) => input)).toEqual([
      {
        sessionId: "c",
        action: { kind: "session.order", manualOrder: 0, sectionKey: "date:today" },
      },
      {
        sessionId: "b",
        action: { kind: "session.order", manualOrder: 1, sectionKey: "date:today" },
      },
      {
        sessionId: "a",
        action: { kind: "session.order", manualOrder: 2, sectionKey: "date:today" },
      },
    ])
    // The local row keeps rank 1 — not renumbered from zero.
    expect(setSessionRanksMock).toHaveBeenCalledWith([{ id: "b", manualOrder: 1 }], "date:today")
  })

  it("reorders locally when no Host takes the write, and ignores an empty section", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.reorderSessions([], "pinned")
      await result.current.reorderSessions(["a", "b"], "pinned")
    })
    expect(setSessionRanksMock).toHaveBeenCalledTimes(1)
    expect(setSessionRanksMock).toHaveBeenCalledWith(
      [
        { id: "a", manualOrder: 0 },
        { id: "b", manualOrder: 1 },
      ],
      "pinned"
    )
  })

  it("bulkSetPinned delegates the whole selection to the atomic database operation", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkSetPinned(["s1", "s2"], true)
    })
    expect(bulkSetSessionsPinnedMock).toHaveBeenCalledWith(["s1", "s2"], true)
    expect(updateSessionMock).not.toHaveBeenCalled()
  })

  it("bulkSetPinned on an empty array does not touch Dexie", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkSetPinned([], false)
    })
    expect(bulkSetSessionsPinnedMock).not.toHaveBeenCalled()
  })

  it("archive stamps the row and deselects it when it is the active session", async () => {
    chatStoreState.activeSessionId = "s1"
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.archive("s1")
    })
    expect(archiveSessionMock).toHaveBeenCalledWith("s1")
    expect(chatStoreState.setActiveSession).toHaveBeenCalledWith(null)
  })

  it("archive leaves the active pointer alone for a non-active session", async () => {
    chatStoreState.activeSessionId = "other"
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.archive("s1")
    })
    expect(archiveSessionMock).toHaveBeenCalledWith("s1")
    expect(chatStoreState.setActiveSession).not.toHaveBeenCalled()
  })

  it("unarchive clears the archive marker", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.unarchive("s1")
    })
    expect(unarchiveSessionMock).toHaveBeenCalledWith("s1")
  })

  it("bulkUnarchive delegates to the transactional db helper", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkUnarchive(["s1", "s2"])
    })
    expect(bulkUnarchiveSessionsMock).toHaveBeenCalledWith(["s1", "s2"])
  })

  it("bulkArchive archives every id and deselects the active one", async () => {
    chatStoreState.activeSessionId = "s2"
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkArchive(["s1", "s2"])
    })
    expect(bulkArchiveSessionsMock).toHaveBeenCalledWith(["s1", "s2"])
    expect(chatStoreState.setActiveSession).toHaveBeenCalledWith(null)
  })

  it("bulkArchive on an empty array is a no-op", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkArchive([])
    })
    expect(bulkArchiveSessionsMock).not.toHaveBeenCalled()
  })

  it("files a whole selection in one transaction", async () => {
    // One write for the batch: the list re-emits once, and a refused row rolls
    // the whole move back instead of leaving the selection half-filed.
    dbTransactionMock.mockClear()
    assignSessionToFolderMock.mockReset().mockResolvedValue(undefined)
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkAssignToFolder(["s1", "s2", "s1"], "f1")
    })
    expect(dbTransactionMock).toHaveBeenCalledTimes(1)
    expect(dbTransactionMock).toHaveBeenCalledWith("rw", "sessions-table", expect.any(Function))
    // Duplicates collapse; each distinct row is written once.
    expect(assignSessionToFolderMock.mock.calls).toEqual([
      ["s1", "f1"],
      ["s2", "f1"],
    ])
  })

  it("propagates a refused row out of the batch", async () => {
    dbTransactionMock.mockClear()
    assignSessionToFolderMock
      .mockReset()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("handoff-locked"))
    const { result } = renderHook(() => useSessions())
    await expect(
      act(async () => {
        await result.current.bulkAssignToFolder(["s1", "s2"], null)
      })
    ).rejects.toThrow("handoff-locked")
  })

  it("does not open a transaction for an empty selection", async () => {
    dbTransactionMock.mockClear()
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.bulkAssignToFolder([], "f1")
    })
    expect(dbTransactionMock).not.toHaveBeenCalled()
  })

  it("keeps the empty folder list's identity across renders", () => {
    // It is forwarded to every memoized row; a fresh [] per render re-rendered
    // all of them.
    liveQueryMock.mockReturnValue(undefined)
    const { result, rerender } = renderHook(() => useSessions())
    const folders = result.current.folders
    rerender()
    expect(result.current.folders).toBe(folders)
  })

  it("exposes folder CRUD that delegates to the folders data layer", async () => {
    const { result } = renderHook(() => useSessions())
    await act(async () => {
      await result.current.createFolder("Work")
      await result.current.renameFolder("f1", "Renamed")
      await result.current.deleteFolder("f1")
      await result.current.assignToFolder("s1", "f1")
      await result.current.assignToFolder("s1", null)
    })
    expect(createFolderDbMock).toHaveBeenCalledWith("Work")
    expect(renameFolderDbMock).toHaveBeenCalledWith("f1", "Renamed")
    expect(deleteFolderDbMock).toHaveBeenCalledWith("f1")
    expect(assignSessionToFolderMock).toHaveBeenCalledWith("s1", "f1")
    expect(assignSessionToFolderMock).toHaveBeenCalledWith("s1", null)
  })
})

describe("encrypted list projection mode", () => {
  it("uses only the projection accessor for navigation and keeps pending panes empty", async () => {
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-a"
    chatStoreState.activeSessionId = "active"
    listMessagesMock.mockReturnValue(new Promise(() => {}))
    const queries: Array<() => Promise<unknown>> = []
    liveQueryMock.mockImplementation((query) => {
      queries.push(query)
      return queries.length === 1
        ? [{ id: "active", title: "Projected", projectId: "project-a" }]
        : undefined
    })
    const { result } = renderHook(() => useSessions({ listOnly: true }))
    expect(result.current.activeSession).toBeNull()
    expect(result.current.activeSessionState).toBe("pending")
    expect(result.current.paneSessions).toEqual([])
    await queries[0]!()
    expect(listSessionListRowsMock).toHaveBeenCalledWith("project-a", expect.any(WeakMap))
    await queries[0]!()
    expect(listSessionListRowsMock.mock.calls[0][1]).toBe(listSessionListRowsMock.mock.calls[1][1])
    expect(listSessionsMock).not.toHaveBeenCalled()
    expect(listAllSessionsMock).not.toHaveBeenCalled()
  })

  it("hydrates only active and open split panes and rejects stale workspace results", async () => {
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-a"
    chatStoreState.activeSessionId = "active"
    chatStoreState.splitSessionId = "split"
    chatStoreState.openSessionIds = ["active", "split", "background"]
    listMessagesMock.mockReturnValue(new Promise(() => {}))
    getSessionMock.mockImplementation(async (id: string) => ({
      id,
      title: id,
      projectId: "project-a",
      systemPrompt: `prompt-${id}`,
      executionPolicy: { maxTurns: 12 },
    }))
    const fullResult: { current?: unknown } = {}
    const queries: Array<() => Promise<unknown>> = []
    liveQueryMock.mockImplementation((query) => {
      const slot = queries.length % 3
      queries.push(query)
      return slot === 0
        ? [{ id: "active", title: "Projected", projectId: "project-a" }]
        : slot === 1
          ? fullResult.current
          : []
    })
    const { result, rerender } = renderHook(() => useSessions({ listOnly: true }))
    // The transcript loader reads each visible revision before starting its
    // read transaction. Verify that read and the pane-row query separately.
    expect(getSessionMock.mock.calls.map(([id]) => id)).toEqual(["active", "split"])
    getSessionMock.mockClear()
    fullResult.current = await queries[1]!()
    rerender()
    expect(getSessionMock.mock.calls.map(([id]) => id)).toEqual(["active", "split"])
    expect(result.current.activeSession?.systemPrompt).toBe("prompt-active")
    expect(result.current.paneSessions).toHaveLength(2)
    expect(result.current.paneSessions[1]?.executionPolicy).toEqual({ maxTurns: 12 })
    const snapshot = fullResult.current
    getSessionMock.mockImplementation(async (id: string) => ({
      id,
      title: id,
      projectId: "project-a",
      systemPrompt: `prompt-${id}`,
      executionPolicy: { maxTurns: 12 },
      transcriptRevision: 99,
    }))
    expect(await queries[1]!()).toBe(snapshot)
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {})
    getSessionMock.mockRejectedValue(new Error("temporary read failure"))
    await expect(queries[1]!()).resolves.toBe(snapshot)
    mockProjectState.activeProjectId = "project-b"
    rerender()
    expect(result.current.activeSessionState).toBe("pending")
    expect(result.current.paneSessions).toEqual([])
    await expect(queries.at(-2)!()).resolves.toBeUndefined()
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("resolve active session failed"),
      expect.anything(),
      expect.objectContaining({ error: expect.objectContaining({ name: "Error" }) })
    )
    warning.mockRestore()
  })

  it("does not read projections or full panes when disabled", async () => {
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "project-a"
    const queries: Array<() => Promise<unknown>> = []
    liveQueryMock.mockImplementation((query) => {
      queries.push(query)
      return undefined
    })
    renderHook(() => useSessions({ listOnly: true, enabled: false }))
    await queries[0]!()
    await queries[1]!()
    expect(listSessionListRowsMock).not.toHaveBeenCalled()
    expect(getSessionMock).not.toHaveBeenCalled()
  })
})

describe("runtime scope and remote message refresh", () => {
  it("retries workspace hydration when no active project could be loaded", () => {
    mockProjectState.loaded = true
    mockProjectState.loadFailed = true
    mockProjectState.activeProjectId = null
    mockProjectState.load.mockClear()
    const { result } = renderHook(() => useSessions({ listOnly: true }))
    expect(result.current.isLoadingSessions).toBe(false)
    act(() => result.current.retrySessionList?.())
    expect(mockProjectState.load).toHaveBeenCalledTimes(1)
    expect(listSessionListRowsMock).not.toHaveBeenCalled()
  })

  it.each(["DatabaseClosedError", "AbortError"])(
    "recovers the first sidebar read after %s and keeps watching the reopened database",
    async (name) => {
      mockRealLiveQuery = true
      mockProjectState.loaded = true
      mockProjectState.activeProjectId = "p"
      const db = new Dexie("sidebar-reopen-" + name)
      db.version(1).stores({ sessions: "id" })
      await db.open()
      const table = db.table("sessions")
      await table.put({ id: "s1", projectId: "p", title: "Saved", updatedAt: 1 })
      listSessionListRowsMock
        .mockRejectedValueOnce(Object.assign(new Error("interrupted"), { name }))
        .mockImplementation(() => table.toArray())
      const hook = renderHook(() => useSessions({ listOnly: true }))
      try {
        await waitFor(() => expect(hook.result.current.sessions[0]?.title).toBe("Saved"))
        expect(hook.result.current.isLoadingSessions).toBe(false)
        await act(async () => {
          await table.update("s1", { title: "Renamed", updatedAt: 2 })
        })
        await waitFor(() => expect(hook.result.current.sessions[0]?.title).toBe("Renamed"))
      } finally {
        hook.unmount()
        await db.delete()
      }
    }
  )

  it("stops retrying a persistently aborted sidebar read and offers manual recovery", async () => {
    mockRealLiveQuery = true
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "p"
    listSessionListRowsMock.mockRejectedValue(new DOMException("cancelled", "AbortError"))
    const { result } = renderHook(() => useSessions({ listOnly: true }))
    await waitFor(() => expect(result.current.retrySessionList).toEqual(expect.any(Function)), {
      timeout: 4000,
    })
    expect(listSessionListRowsMock).toHaveBeenCalledTimes(5)
    expect(result.current.isLoadingSessions).toBe(false)
    listSessionListRowsMock.mockResolvedValue([{ id: "s", title: "Saved", projectId: "p" }])
    act(() => result.current.retrySessionList?.())
    await waitFor(() => expect(result.current.sessions[0]?.title).toBe("Saved"))
  })

  it("offers a manual retry when the sidebar read fails without a transient error", async () => {
    mockRealLiveQuery = true
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "p"
    listSessionListRowsMock
      .mockRejectedValueOnce(new Error("read failed"))
      .mockResolvedValue([{ id: "restored", projectId: "p", title: "Restored" }])
    const { result } = renderHook(() => useSessions({ listOnly: true }))
    await waitFor(() => expect(result.current.retrySessionList).toEqual(expect.any(Function)))
    expect(result.current.isLoadingSessions).toBe(false)
    expect(listSessionListRowsMock).toHaveBeenCalledTimes(1)
    act(() => result.current.retrySessionList?.())
    await waitFor(() => expect(result.current.sessions[0]?.title).toBe("Restored"))
    expect(result.current.retrySessionList).toBeUndefined()
  })

  it("rebinds real Dexie subscriptions when Hosts reuse workspace and session IDs", async () => {
    mockRealLiveQuery = true
    const a = new Dexie("session-scope-a"),
      b = new Dexie("session-scope-b")
    a.version(1).stores({ sessions: "id" })
    b.version(1).stores({ sessions: "id" })
    await a.open()
    await b.open()
    let active = a
    mockDatabaseName = a.name
    setActiveRuntimeTargetContext("acct_local", "host-a")
    await a.table("sessions").put({
      id: "s1",
      projectId: "p",
      title: "Host A",
      systemPrompt: "A",
      createdAt: 1,
      updatedAt: 1,
    })
    await b.table("sessions").put({
      id: "s1",
      projectId: "p",
      title: "Host B",
      systemPrompt: "B",
      createdAt: 1,
      updatedAt: 1,
    })
    mockProjectState.loaded = true
    mockProjectState.activeProjectId = "p"
    chatStoreState.activeSessionId = "s1"
    listSessionListRowsMock.mockImplementation(() => active.table("sessions").toArray())
    getSessionMock.mockImplementation((id: string) => active.table("sessions").get(id))
    const hook = renderHook(() => useSessions({ listOnly: true }))
    try {
      await waitFor(() => expect(hook.result.current.activeSession?.systemPrompt).toBe("A"))
      await waitFor(() => expect(hook.result.current.sessions[0]?.title).toBe("Host A"))
      act(() => {
        active = b
        mockDatabaseName = b.name
        a.close()
        setActiveRuntimeTargetContext("acct_local", "host-b")
      })
      expect(hook.result.current.sessions).toEqual([])
      expect(hook.result.current.activeSession).toBeNull()
      await waitFor(() => expect(hook.result.current.activeSession?.systemPrompt).toBe("B"))
      await act(async () => {
        await b.table("sessions").update("s1", { title: "Host B updated" })
      })
      await waitFor(() => expect(hook.result.current.sessions[0]?.title).toBe("Host B updated"))
    } finally {
      hook.unmount()
      a.close()
      b.close()
      await Dexie.delete(a.name)
      await Dexie.delete(b.name)
    }
  })

  it("replays busy invalidations on idle and refreshes both visible panes", async () => {
    chatStoreState.activeSessionId = "s1"
    chatStoreState.splitSessionId = "s2"
    chatStoreState.openSessionIds = ["s1", "s2"]
    chatStoreState.sessions = {
      s1: { messages: [], status: "streaming" },
      s2: { messages: [], status: "idle" },
    }
    listMessagesMock.mockImplementation(async (id) => [
      { id: `message-${id}`, role: "user", parts: [] },
    ])
    const hook = renderHook(() => useSessions({ listOnly: true }))
    await waitFor(() =>
      expect(chatStoreState.setSessionMessages).toHaveBeenCalledWith("s2", expect.any(Array))
    )
    listMessagesMock.mockClear()
    act(() => publishRemoteChanges(new Set(["messages"])))
    await waitFor(() => expect(listMessagesMock).toHaveBeenCalledWith("s2"))
    expect(listMessagesMock).not.toHaveBeenCalledWith("s1")
    act(() => {
      chatStoreState.sessions.s1!.status = "idle"
      hook.rerender()
    })
    await waitFor(() => expect(listMessagesMock).toHaveBeenCalledWith("s1"))
  })

  it("discards old Host message loads even before React handles the scope event", async () => {
    chatStoreState.activeSessionId = "s1"
    setActiveRuntimeTargetContext("acct_local", "host-a")
    let resolve!: (rows: unknown[]) => void
    listMessagesMock.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      })
    )
    const hook = renderHook(() => useSessions())
    // The preview now finishes before the full read starts. Switch while that read is in flight.
    await waitFor(() => expect(listMessagesMock).toHaveBeenCalledWith("s1"))
    await act(async () => {
      setActiveRuntimeTargetContext("acct_local", "host-b")
      resolve([{ id: "old-host", role: "user", parts: [] }])
    })
    expect(chatStoreState.setMessages).not.toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: "old-host" })])
    )
    expect(persistMessagesMock).not.toHaveBeenCalled()
    hook.unmount()
  })
})

it("reloads the pane without focus when it is the one that asked", async () => {
  chatStoreState.activeSessionId = "s1"
  chatStoreState.splitSessionId = "s2"
  chatStoreState.openSessionIds = ["s1", "s2"]
  // A row each: a pane whose revision did not move keeps what it holds.
  getSessionMock.mockImplementation(async (id: string) => ({ id, transcriptRevision: 1 }))
  listMessagesMock.mockImplementation(async (id) => [
    { id: `message-${id}`, role: "user", parts: [] },
  ])
  chatStoreState.sessions = { s1: { messages: [] }, s2: { messages: [] } }
  chatStoreState.setMessages.mockImplementation((rows: Array<{ id: string }>) => {
    chatStoreState.sessions.s1!.messages = rows
  })
  chatStoreState.setSessionMessages.mockImplementation(
    (id: string, rows: Array<{ id: string }>) => {
      chatStoreState.sessions[id]!.messages = rows
    }
  )
  const hook = renderHook(() => useSessions())
  await waitFor(() => expect(chatStoreState.sessions.s1!.messages).toHaveLength(1))
  await waitFor(() => expect(chatStoreState.sessions.s2!.messages).toHaveLength(1))
  listMessagesMock.mockClear()
  act(() => {
    chatStoreState.sessions.s2!.messagesReloadNonce = 1
    hook.rerender()
  })
  await waitFor(() => expect(listMessagesMock).toHaveBeenCalledWith("s2"))
  expect(listMessagesMock).not.toHaveBeenCalledWith("s1")
  chatStoreState.setMessages.mockReset()
  chatStoreState.setSessionMessages.mockReset()
})

it("keeps a busy pane invalidation when the other visible pane changes", async () => {
  chatStoreState.activeSessionId = "s1"
  chatStoreState.splitSessionId = "s2"
  chatStoreState.openSessionIds = ["s1", "s2", "s3"]
  chatStoreState.sessions = {
    s1: { messages: [], status: "streaming" },
    s2: { messages: [], status: "idle" },
    s3: { messages: [], status: "idle" },
  }
  const hook = renderHook(() => useSessions())
  await waitFor(() => expect(listMessagesMock).toHaveBeenCalledWith("s1"))
  act(() => publishRemoteChanges(new Set(["messages"])))
  act(() => {
    chatStoreState.splitSessionId = "s3"
    hook.rerender()
  })
  listMessagesMock.mockClear()
  act(() => {
    chatStoreState.sessions.s1!.status = "idle"
    hook.rerender()
  })
  await waitFor(() => expect(listMessagesMock).toHaveBeenCalledWith("s1"))
})

it("does not fall back to a new Host write after an old Host rename route resolves", async () => {
  setActiveRuntimeTargetContext("acct_local", "host-a")
  let resolve!: (value: null) => void
  enqueueHostStateIntentMock.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  const hook = renderHook(() => useSessions())
  let pending!: Promise<void>
  act(() => {
    pending = hook.result.current.rename("s1", "Old Host title")
  })
  await act(async () => {
    setActiveRuntimeTargetContext("acct_local", "host-b")
    resolve(null)
    await pending
  })
  expect(updateSessionMock).not.toHaveBeenCalled()
})

it("rejects callbacks retained from the previous Host", async () => {
  setActiveRuntimeTargetContext("acct_local", "host-a")
  const hook = renderHook(() => useSessions())
  const previous = hook.result.current
  act(() => setActiveRuntimeTargetContext("acct_local", "host-b"))
  act(() => previous.select("s1"))
  expect(chatStoreState.setActiveSession).not.toHaveBeenCalled()
  await expect(previous.create()).rejects.toThrow("scope changed")
  expect(createSessionMock).not.toHaveBeenCalled()
})
