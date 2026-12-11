/**
 * @jest-environment jsdom
 */
import {
  activateAccountStorageLifecycles,
  clearAccountStorageLifecycles,
  purgeAccountStorageLifecycles,
} from "@/lib/accounts/account-storage-registry"
import {
  MAX_RECENT_ITEMS,
  MAX_RECENT_QUERIES,
  RECENT_ITEMS_KEY,
  RECENT_QUERIES_KEY,
  __resetGlobalSearchRecentsScopeForTesting,
  clearAllGlobalSearchRecents,
  clearRecentItems,
  clearRecentQueries,
  getGlobalSearchRecentsRevision,
  listRecentItems,
  listRecentQueries,
  recordRecentItem,
  recordRecentQuery,
  removeRecentItem,
  removeRecentQuery,
  subscribeGlobalSearchRecents,
  toStoredAction,
} from "./recents"
import type { GlobalSearchItem } from "./types"

const item = (id: string, over: Partial<GlobalSearchItem> = {}): GlobalSearchItem => ({
  id,
  kind: "session",
  title: `T ${id}`,
  score: 1,
  action: { type: "open-session", sessionId: id },
  ...over,
})

describe("global-search recents", () => {
  beforeEach(() => {
    __resetGlobalSearchRecentsScopeForTesting()
    window.localStorage.clear()
  })

  afterEach(() => {
    __resetGlobalSearchRecentsScopeForTesting()
  })

  it("records queries newest-first, dedupes, trims and caps", () => {
    recordRecentQuery("a")
    expect(listRecentQueries()).toEqual([])
    recordRecentQuery("  hello ")
    recordRecentQuery("world")
    recordRecentQuery("hello")
    expect(listRecentQueries()).toEqual(["hello", "world"])
    for (let i = 0; i < MAX_RECENT_QUERIES + 3; i++) recordRecentQuery(`q${i}`)
    expect(listRecentQueries()).toHaveLength(MAX_RECENT_QUERIES)
    expect(listRecentQueries()[0]).toBe(`q${MAX_RECENT_QUERIES + 2}`)
    removeRecentQuery(`q${MAX_RECENT_QUERIES + 2}`)
    expect(listRecentQueries()[0]).toBe(`q${MAX_RECENT_QUERIES + 1}`)
    clearRecentQueries()
    expect(listRecentQueries()).toEqual([])
  })

  it("records items, dedupes by id, caps, and skips callback actions", () => {
    recordRecentItem(item("1"), 10)
    recordRecentItem(item("2"), 20)
    recordRecentItem(item("1"), 30)
    expect(listRecentItems().map((r) => r.id)).toEqual(["1", "2"])
    expect(listRecentItems()[0]!.openedAt).toBe(30)
    recordRecentItem(item("cb", { action: { type: "callback", run: () => {} } }))
    expect(listRecentItems().map((r) => r.id)).toEqual(["1", "2"])
    for (let i = 0; i < MAX_RECENT_ITEMS + 2; i++) recordRecentItem(item(`x${i}`))
    expect(listRecentItems()).toHaveLength(MAX_RECENT_ITEMS)
    removeRecentItem(`x${MAX_RECENT_ITEMS + 1}`)
    expect(listRecentItems()).toHaveLength(MAX_RECENT_ITEMS - 1)
    clearRecentItems()
    expect(listRecentItems()).toEqual([])
  })

  it("stores quick actions by id and never stores or lists destructive clear-conversation (C02)", () => {
    expect(
      toStoredAction({
        type: "quick-action",
        entry: { fullId: "p:a" } as never,
      })
    ).toEqual({ type: "quick-action-ref", fullId: "p:a" })
    expect(toStoredAction({ type: "callback", run: () => {} })).toBeNull()
    expect(toStoredAction({ type: "command", id: "clear-conversation" })).toBeNull()
    expect(toStoredAction({ type: "navigate", href: "/x" })).toEqual({
      type: "navigate",
      href: "/x",
    })
    recordRecentItem(
      item("cmd:clear", {
        kind: "action",
        action: { type: "command", id: "clear-conversation" },
      })
    )
    expect(listRecentItems()).toEqual([])
    // Even legacy localStorage records containing clear-conversation are stripped on read.
    window.localStorage.setItem(
      RECENT_ITEMS_KEY,
      JSON.stringify([
        {
          id: "cmd:clear",
          kind: "action",
          title: "Clear chat",
          action: { type: "command", id: "clear-conversation" },
          openedAt: 1,
        },
        {
          id: "s1",
          kind: "session",
          title: "Keep me",
          action: { type: "open-session", sessionId: "s1" },
          openedAt: 2,
        },
      ])
    )
    expect(listRecentItems().map((r) => r.id)).toEqual(["s1"])
  })

  it("ignores malformed storage and notifies subscribers", () => {
    window.localStorage.setItem(RECENT_QUERIES_KEY, "{not json")
    window.localStorage.setItem(RECENT_ITEMS_KEY, JSON.stringify([{ nope: 1 }, "str", null]))
    expect(listRecentQueries()).toEqual([])
    expect(listRecentItems()).toEqual([])
    window.localStorage.setItem(RECENT_QUERIES_KEY, JSON.stringify({ a: 1 }))
    expect(listRecentQueries()).toEqual([])
    const listener = jest.fn()
    const off = subscribeGlobalSearchRecents(listener)
    const r0 = getGlobalSearchRecentsRevision()
    recordRecentQuery("hello")
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getGlobalSearchRecentsRevision()).toBe(r0 + 1)
    clearAllGlobalSearchRecents()
    expect(listener).toHaveBeenCalledTimes(2)
    expect(listRecentQueries()).toEqual([])
    off()
    recordRecentQuery("again")
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("survives a throwing localStorage", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage")!
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("denied")
      },
    })
    try {
      expect(listRecentQueries()).toEqual([])
      expect(() => recordRecentQuery("hello")).not.toThrow()
    } finally {
      Object.defineProperty(window, "localStorage", original)
    }
  })

  it("isolates recent queries and items per local account across clear/switch/purge and omits message snippets (audit A07)", () => {
    activateAccountStorageLifecycles("acct-a")
    recordRecentQuery("secret account-a query")
    recordRecentItem(
      item("msg-1", {
        kind: "message",
        title: "Private conversation",
        subtitle: "sensitive message excerpt that must not persist",
      })
    )
    expect(listRecentQueries()).toEqual(["secret account-a query"])
    expect(listRecentItems()).toEqual([
      expect.objectContaining({
        id: "msg-1",
        kind: "message",
        title: "Private conversation",
      }),
    ])
    expect(listRecentItems()[0]?.subtitle).toBeUndefined()
    expect(JSON.stringify(window.localStorage)).not.toContain("sensitive message excerpt")

    // Clearing account state hides account A's history immediately.
    clearAccountStorageLifecycles()
    expect(listRecentQueries()).toEqual([])
    expect(listRecentItems()).toEqual([])

    // Activating account B sees none of account A's history.
    activateAccountStorageLifecycles("acct-b")
    expect(listRecentQueries()).toEqual([])
    expect(listRecentItems()).toEqual([])
    recordRecentQuery("account-b query")
    expect(listRecentQueries()).toEqual(["account-b query"])

    // Switching back to account A restores A's scoped history until purged.
    activateAccountStorageLifecycles("acct-a")
    expect(listRecentQueries()).toEqual(["secret account-a query"])

    purgeAccountStorageLifecycles("acct-a")
    expect(listRecentQueries()).toEqual([])
    activateAccountStorageLifecycles("acct-a")
    expect(listRecentQueries()).toEqual([])
  })

  it("swallows setItem quota errors", () => {
    const spy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota")
    })
    try {
      expect(() => recordRecentQuery("hello")).not.toThrow()
    } finally {
      spy.mockRestore()
    }
  })
})
