/**
 * @jest-environment jsdom
 */

import { renderHook, act } from "@testing-library/react"

const mockIsTauri = jest.fn(() => true)
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockIsTauri() }))

const mockListAdapters = jest.fn()
jest.mock("@/lib/connectors/bus", () => ({
  getBus: () => ({ listAdapters: () => mockListAdapters() }),
}))

const mockFindSession = jest.fn()
const mockInsert = jest.fn()
jest.mock("@/lib/connectors/runtime", () => ({
  findSessionByConversationKey: (...args: unknown[]) => mockFindSession(...args),
  insertInboundMessage: (...args: unknown[]) => mockInsert(...args),
}))

const mockGetSession = jest.fn()
const mockToArray = jest.fn()
const mockGetConversationState = jest.fn()
type StoredRow = { platformMessageId?: string; createdAt: number; sessionId?: string }
type RowTest = (row: StoredRow) => boolean
/** Rows a query took out of storage, whether it kept them or not. */
let mockRowsRead = 0
async function mockStoredRows(): Promise<StoredRow[]> {
  const rows = (await mockToArray()) as StoredRow[]
  return rows.map((row) => ({ sessionId: "sess-1", ...row }))
}
const mockReads = (keep: RowTest) => (row: StoredRow) => {
  mockRowsRead++
  return keep(row)
}
const mockMessages = {
  where: (_index: string) => ({
    between: ([sessionId]: [string, number]) => ({
      filter: (keep: RowTest) => ({
        first: async () =>
          (await mockStoredRows())
            .filter((row) => row.sessionId === sessionId)
            .sort((a, b) => a.createdAt - b.createdAt)
            .find(mockReads(keep)),
      }),
    }),
    anyOf: (ids: string[]) => ({
      filter: (keep: RowTest) => ({
        toArray: async () =>
          (await mockStoredRows())
            .filter((row) => ids.includes(row.platformMessageId ?? ""))
            .filter(mockReads(keep)),
      }),
    }),
  }),
}
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    sessions: { get: (...args: unknown[]) => mockGetSession(...args) },
    messages: mockMessages,
    connectorConversationStates: { get: (...args: unknown[]) => mockGetConversationState(...args) },
  }),
}))

import { HISTORY_PAGE_MAX, useHistoryHydration } from "./use-history-hydration"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function* gen(events: any[]) {
  for (const e of events) yield e
}

function makeEvent(messageId: string, timestamp: number) {
  return {
    messageId,
    timestamp,
    kind: "create",
    conversationKey: "k",
    segments: [],
    plainText: messageId,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockIsTauri.mockReturnValue(true)
  mockFindSession.mockResolvedValue({
    id: "sess-1",
    platformBinding: { conversationKey: "k", adapterId: "adp" },
  })
  mockToArray.mockResolvedValue([])
  mockGetConversationState.mockResolvedValue(undefined)
  mockInsert.mockResolvedValue(undefined)
})

describe("useHistoryHydration", () => {
  it("uses the persisted target and typed timestamp cursor for page-based adapters", async () => {
    mockToArray.mockResolvedValue([{ platformMessageId: "m-old", createdAt: 100 }])
    const deliveryTarget = {
      address: {
        conversationKey: "k",
        platform: "lark",
        adapterId: "adp",
        scopeKind: "thread",
        containerId: "oc-1",
        topicId: "omt-1",
      },
      conversationRef: { platform: "lark", adapterId: "adp", channelId: "oc-1" },
      refreshedAt: 100,
    }
    mockGetConversationState.mockResolvedValue({ deliveryTarget })
    const fetchHistoryPage = jest
      .fn()
      .mockResolvedValueOnce({
        events: [makeEvent("m-older", 50)],
        nextCursor: { kind: "timestamp", beforeTimestamp: 100, pageToken: "next" },
      })
      .mockResolvedValueOnce({ events: [] })
    mockListAdapters.mockReturnValue([{ id: "adp", fetchHistoryPage }])

    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    await act(async () => {
      await result.current.hydrate()
    })

    expect(fetchHistoryPage).toHaveBeenNthCalledWith(
      1,
      deliveryTarget,
      { kind: "timestamp", beforeTimestamp: 100 },
      { max: HISTORY_PAGE_MAX }
    )
    expect(fetchHistoryPage).toHaveBeenNthCalledWith(
      2,
      deliveryTarget,
      { kind: "timestamp", beforeTimestamp: 100, pageToken: "next" },
      { max: HISTORY_PAGE_MAX - 1 }
    )
  })

  describe("a walk that ends before a new message is found", () => {
    const cursorAt = (pageToken: string) => ({
      kind: "timestamp" as const,
      beforeTimestamp: 100,
      pageToken,
    })
    const boundary = { kind: "timestamp", beforeTimestamp: 100 }
    let fetchHistoryPage: jest.Mock
    beforeEach(() => {
      mockToArray.mockResolvedValue([{ platformMessageId: "m-old", createdAt: 100 }])
      mockGetConversationState.mockResolvedValue({ deliveryTarget: { address: {} } })
      let n = 0
      fetchHistoryPage = jest.fn(async () => ({ events: [], nextCursor: cursorAt(`p${++n}`) }))
      mockListAdapters.mockReturnValue([{ id: "adp", fetchHistoryPage }])
    })
    const cursors = () => fetchHistoryPage.mock.calls.map(([, cursor]) => cursor)

    it("continues from its last page on the next call", async () => {
      const { result } = renderHook(() => useHistoryHydration("k", "adp"))
      await act(async () => void (await result.current.hydrate()))
      expect(cursors()).toHaveLength(20)
      expect(cursors()[0]).toEqual(boundary)
      expect(result.current).toMatchObject({ lastCount: 0, hasMore: true })
      fetchHistoryPage.mockClear()
      fetchHistoryPage.mockResolvedValueOnce({ events: [] })
      await act(async () => void (await result.current.hydrate()))
      expect(cursors()).toEqual([cursorAt("p20")])
      expect(result.current).toMatchObject({ lastCount: 0, hasMore: false })
    })

    it.each([
      ["a failed page", () => fetchHistoryPage.mockRejectedValueOnce(new Error("expired")), true],
      [
        "rows removed since",
        () => mockToArray.mockResolvedValue([{ platformMessageId: "m-new", createdAt: 200 }]),
        false,
      ],
    ])("starts again at the boundary after %s", async (_label, change, extraCall) => {
      const { result } = renderHook(() => useHistoryHydration("k", "adp"))
      await act(async () => void (await result.current.hydrate()))
      change()
      if (extraCall) {
        await act(async () => void (await result.current.hydrate()))
        expect(result.current.error).toBe("failed")
      }
      fetchHistoryPage.mockClear()
      await act(async () => void (await result.current.hydrate()))
      expect(cursors()[0]).toEqual({ ...boundary, beforeTimestamp: extraCall ? 100 : 200 })
    })
  })

  it("inserts new history events with their original timestamp", async () => {
    let captured: { before?: string; max?: number } | undefined
    mockListAdapters.mockReturnValue([
      {
        id: "adp",
        fetchHistory: (_key: string, opts: { before?: string; max?: number }) => {
          captured = opts
          return gen([makeEvent("m1", 1000), makeEvent("m2", 2000)])
        },
      },
    ])

    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    let count = 0
    await act(async () => {
      count = await result.current.hydrate()
    })

    expect(count).toBe(2)
    expect(mockInsert).toHaveBeenCalledTimes(2)
    expect(mockInsert).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "m1" }),
      "sess-1",
      1000
    )
    expect(mockInsert).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "m2" }),
      "sess-1",
      2000
    )
    // No stored messages → no before cursor on the first load.
    expect(captured?.before).toBeUndefined()
    expect(result.current.lastCount).toBe(2)
  })

  it("uses the oldest timestamp for timestamp-cursor adapters and dedups", async () => {
    mockToArray.mockResolvedValue([
      { platformMessageId: "m-old", createdAt: 100 },
      { platformMessageId: "m-new", createdAt: 500 },
    ])
    let captured: { before?: string } | undefined
    mockListAdapters.mockReturnValue([
      {
        id: "adp",
        historyCursorKind: "timestamp",
        fetchHistory: (_key: string, opts: { before?: string }) => {
          captured = opts
          // m-old is already stored → skipped; m-older is new → inserted.
          return gen([makeEvent("m-old", 100), makeEvent("m-older", 50)])
        },
      },
    ])

    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    let count = 0
    await act(async () => {
      count = await result.current.hydrate()
    })

    expect(captured?.before).toBe("100")
    expect(count).toBe(1)
    expect(mockInsert).toHaveBeenCalledTimes(1)
    expect(mockInsert).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "m-older" }),
      "sess-1",
      50
    )
  })

  it("reads the oldest stored message and the page's own ids, not the whole session (F07)", async () => {
    mockToArray.mockResolvedValue([
      { createdAt: 10 },
      ...Array.from({ length: 500 }, (_, i) => ({
        platformMessageId: `m${i}`,
        createdAt: 100 + i,
      })),
      // Another conversation of the same bot can use the same id.
      { platformMessageId: "older", createdAt: 5, sessionId: "sess-2" },
    ])
    mockGetConversationState.mockResolvedValue({ deliveryTarget: { address: {} } })
    const fetchHistoryPage = jest
      .fn()
      .mockResolvedValue({ events: [makeEvent("m0", 100), makeEvent("older", 50)] })
    mockListAdapters.mockReturnValue([{ id: "adp", fetchHistoryPage }])
    mockRowsRead = 0
    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    await act(async () => void (await result.current.hydrate()))

    expect(fetchHistoryPage.mock.calls[0][1]).toEqual({ kind: "timestamp", beforeTimestamp: 100 })
    expect(mockInsert.mock.calls.map(([event]) => event.messageId)).toEqual(["older"])
    expect(mockRowsRead).toBe(4)
  })

  it("drops an adapter history event that belongs to another conversation scope", async () => {
    mockListAdapters.mockReturnValue([
      {
        id: "adp",
        fetchHistory: () => gen([{ ...makeEvent("wrong", 1), conversationKey: "another-topic" }]),
      },
    ])
    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    await act(async () => {
      await result.current.hydrate()
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it("skips edit/delete/system events", async () => {
    mockListAdapters.mockReturnValue([
      {
        id: "adp",
        fetchHistory: () => gen([{ ...makeEvent("e1", 1), kind: "edit" }, makeEvent("m1", 2)]),
      },
    ])
    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    let count = 0
    await act(async () => {
      count = await result.current.hydrate()
    })
    expect(count).toBe(1)
    expect(mockInsert).toHaveBeenCalledTimes(1)
  })

  it("is a no-op with an unsupported error in web mode", async () => {
    mockIsTauri.mockReturnValue(false)
    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    let count = 0
    await act(async () => {
      count = await result.current.hydrate()
    })
    expect(count).toBe(0)
    expect(result.current.canHydrate).toBe(false)
    expect(result.current.error).toBe("unsupported")
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it("reports unsupported when the adapter has no fetchHistory", async () => {
    mockListAdapters.mockReturnValue([{ id: "adp" }])
    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    await act(async () => {
      await result.current.hydrate()
    })
    expect(result.current.error).toBe("unsupported")
  })

  it("returns 0 when there is no session for the conversation", async () => {
    mockFindSession.mockResolvedValue(undefined)
    mockListAdapters.mockReturnValue([{ id: "adp", fetchHistory: () => gen([makeEvent("m1", 1)]) }])
    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    let count = 0
    await act(async () => {
      count = await result.current.hydrate()
    })
    expect(count).toBe(0)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it("surfaces a failed error when fetchHistory throws", async () => {
    mockListAdapters.mockReturnValue([
      {
        id: "adp",

        fetchHistory: async function* () {
          throw new Error("network")
        },
      },
    ])
    const { result } = renderHook(() => useHistoryHydration("k", "adp"))
    await act(async () => {
      await result.current.hydrate()
    })
    expect(result.current.error).toBe("failed")
  })
})

it("hydrates the explicitly opened older session instead of the latest binding", async () => {
  mockGetSession.mockResolvedValue({
    id: "old",
    platformBinding: { conversationKey: "k", adapterId: "adp" },
  })
  mockListAdapters.mockReturnValue([{ id: "adp", fetchHistory: () => gen([makeEvent("m", 1)]) }])
  const { result } = renderHook(() => useHistoryHydration("k", "adp", "old"))
  await act(async () => {
    await result.current.hydrate()
  })
  expect(mockGetSession).toHaveBeenCalledWith("old")
  expect(mockFindSession).not.toHaveBeenCalled()
  expect(mockInsert).toHaveBeenCalledWith(expect.objectContaining({ messageId: "m" }), "old", 1)
})

it.each([
  undefined,
  { id: "old", platformBinding: { conversationKey: "other", adapterId: "adp" } },
  { id: "old", platformBinding: { conversationKey: "k", adapterId: "other" } },
])("rejects missing or foreign exact session targets without falling back", async (session) => {
  mockGetSession.mockResolvedValue(session)
  const fetchHistory = jest.fn(() => gen([makeEvent("m", 1)]))
  mockListAdapters.mockReturnValue([{ id: "adp", fetchHistory }])
  const { result } = renderHook(() => useHistoryHydration("k", "adp", "old"))
  await act(async () => {
    await result.current.hydrate()
  })
  expect(mockFindSession).not.toHaveBeenCalled()
  expect(fetchHistory).not.toHaveBeenCalled()
  expect(mockInsert).not.toHaveBeenCalled()
})
