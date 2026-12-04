import { startPetTaskListPublisher, type PetTaskChatState } from "./publisher"
import type { PetTaskList, PetTaskSessionInfo } from "./task-list"
import type { AttentionItem } from "@/lib/attention/types"
import type { UnreadSessions } from "@/lib/chat/unread-sessions"

function source<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    subscribe: jest.fn((listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }),
    set(next: T) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

const unreadOf = (ids: string[]): UnreadSessions => ({
  sessions: ids.map((id) => ({ id })) as UnreadSessions["sessions"],
  unreadBySession: new Map(ids.map((id) => [id, 1])),
})

function setup(titles: Record<string, string> = {}) {
  const chat = source<PetTaskChatState>({ activeSessionId: null, sessions: {} })
  const attention = source<readonly AttentionItem[]>([])
  const unread = source<UnreadSessions | null>(null)
  const watched: string[][] = []
  const unwatch = jest.fn()
  let titleTable = titles
  let pushTitles: ((info: Map<string, PetTaskSessionInfo>) => void) | null = null
  const watchSessionInfo = jest.fn(
    (ids: readonly string[], next: (info: Map<string, PetTaskSessionInfo>) => void) => {
      watched.push([...ids].sort())
      pushTitles = next
      next(
        new Map(ids.filter((id) => titleTable[id]).map((id) => [id, { title: titleTable[id]! }]))
      )
      return unwatch
    }
  )
  const published: Array<PetTaskList | null> = []
  const stop = startPetTaskListPublisher({
    chat,
    attention,
    unread,
    watchSessionInfo,
    publish: (list) => published.push(list),
    now: () => 1000,
  })
  return {
    chat,
    attention,
    unread,
    watched,
    unwatch,
    published,
    stop,
    last: () => published.at(-1),
    retitle: (next: Record<string, string>) => {
      titleTable = next
      pushTitles?.(new Map(Object.entries(next).map(([id, title]) => [id, { title }])))
    },
  }
}

describe("startPetTaskListPublisher", () => {
  it("publishes an empty list at once, and clears it on stop", () => {
    const t = setup()
    expect(t.published).toEqual([{ rows: [], total: 0 }])
    t.stop()
    expect(t.last()).toBeNull()
    expect(t.chat.listenerCount()).toBe(0)
    expect(t.attention.listenerCount()).toBe(0)
    expect(t.unread.listenerCount()).toBe(0)
  })

  it("lists a running conversation by its title and follows a retitle", () => {
    const t = setup({ s1: "New chat" })
    t.chat.set({
      activeSessionId: null,
      sessions: { s1: { status: "streaming", runTiming: { startedAt: 900 }, runId: 1 } },
    })
    expect(t.last()?.rows).toEqual([
      expect.objectContaining({ id: "chat:s1", state: "running", title: "New chat", at: 900 }),
    ])
    t.retitle({ s1: "Fix the login bug" })
    expect(t.last()?.rows[0]?.title).toBe("Fix the login bug")
    expect(t.watched).toEqual([["s1"]])
  })

  it("ignores streamed tokens that change nothing it reads", () => {
    const t = setup({ s1: "Chat" })
    const slice = { status: "streaming" as const, runTiming: { startedAt: 900 }, runId: 1 }
    t.chat.set({ activeSessionId: null, sessions: { s1: slice } })
    const count = t.published.length
    t.chat.set({ activeSessionId: null, sessions: { s1: { ...slice } } })
    t.chat.set({ activeSessionId: null, sessions: { s1: { ...slice } } })
    expect(t.published).toHaveLength(count)
  })

  it("keeps a failed turn until it is opened, and lists the next failure again", () => {
    const t = setup({ s1: "Migrate" })
    t.chat.set({ activeSessionId: "other", sessions: { s1: { status: "error", runId: 3 } } })
    expect(t.last()?.rows[0]).toMatchObject({ state: "failed", title: "Migrate" })

    // Opened: handled.
    t.chat.set({ activeSessionId: "s1", sessions: { s1: { status: "error", runId: 3 } } })
    expect(t.last()?.rows).toEqual([])
    // Switching away does not bring the handled failure back.
    t.chat.set({ activeSessionId: "other", sessions: { s1: { status: "error", runId: 3 } } })
    expect(t.last()?.rows).toEqual([])

    // A retry that fails again is a new turn.
    t.chat.set({ activeSessionId: "other", sessions: { s1: { status: "error", runId: 4 } } })
    expect(t.last()?.rows[0]).toMatchObject({ state: "failed" })
  })

  it("lists finished conversations with unread replies until they are read", () => {
    const t = setup({ s2: "Write docs" })
    t.unread.set(unreadOf(["s2"]))
    expect(t.last()?.rows[0]).toMatchObject({ state: "done", title: "Write docs" })
    t.unread.set(unreadOf([]))
    expect(t.last()?.rows).toEqual([])
  })

  it("puts a waiting approval first and points the title read at its conversation", () => {
    const t = setup({ s3: "Deploy", s4: "Other" })
    t.unread.set(unreadOf(["s4"]))
    t.attention.set([
      {
        id: "chat:req",
        source: "chat",
        kind: "tool-approval",
        title: "Bash",
        openedAt: 10,
        stale: false,
        sessionId: "s3",
      },
    ])
    expect(t.last()?.rows.map((r) => [r.state, r.title, r.detail])).toEqual([
      ["waiting", "Deploy", "Bash"],
      ["done", "Other", undefined],
    ])
    expect(t.watched.at(-1)).toEqual(["s3", "s4"])
    expect(t.unwatch).toHaveBeenCalled()
  })
})
