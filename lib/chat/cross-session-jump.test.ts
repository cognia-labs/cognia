/**
 * @jest-environment jsdom
 */

import type { UIMessage } from "ai"

type Listener = () => void

interface ChatStateLike {
  activeSessionId: string | null
  messages: UIMessage[]
  messagesLoading: boolean
  sessions: Record<string, { messages: UIMessage[]; messagesLoading: boolean }>
  setActiveSession: jest.Mock
}

const chatListeners = new Set<Listener>()
const chatState: ChatStateLike = {
  activeSessionId: null,
  sessions: {},
  messages: [],
  messagesLoading: false,
  setActiveSession: jest.fn((id: string) => {
    chatState.activeSessionId = id
    chatState.messagesLoading = true
    notifyChat()
  }),
}
function notifyChat() {
  for (const listener of [...chatListeners]) listener()
}

const viewportListeners = new Set<Listener>()
const viewportState: {
  jumpToMessage: jest.Mock | null
  sessionJumps: Record<string, jest.Mock>
  sessionAsyncJumps: Record<string, jest.Mock>
} = { jumpToMessage: null, sessionJumps: {}, sessionAsyncJumps: {} }
function notifyViewport() {
  for (const listener of [...viewportListeners]) listener()
}

const historyModes = new Map<string, "timeline" | "local">()
const modeListeners = new Set<Listener>()
jest.mock("@/lib/sync/session-history", () => ({
  getSessionHistoryMode: (id: string) => historyModes.get(id) ?? null,
  subscribeSessionHistoryMode: (_id: string, listener: Listener) => {
    modeListeners.add(listener)
    return () => modeListeners.delete(listener)
  },
}))

/** What the message table holds: id → its conversation. */
const storedMessages = new Map<string, string>()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    messages: {
      get: async (id: string) =>
        storedMessages.has(id) ? { id, sessionId: storedMessages.get(id) } : undefined,
    },
  }),
}))

jest.mock("@/stores/chat", () => ({
  useChatStore: {
    getState: () => chatState,
    subscribe: (listener: Listener) => {
      chatListeners.add(listener)
      return () => chatListeners.delete(listener)
    },
  },
}))

jest.mock("@/stores/chat/chat-viewport-store", () => ({
  useChatViewportStore: {
    getState: () => viewportState,
    subscribe: (listener: Listener) => {
      viewportListeners.add(listener)
      return () => viewportListeners.delete(listener)
    },
  },
}))

import {
  CROSS_SESSION_JUMP_TIMEOUT_MS,
  JUMP_REFUSAL_SETTLE_MS,
  jumpToSessionMessage,
  jumpToSessionMessageOutcome,
} from "./cross-session-jump"

function message(id: string): UIMessage {
  return { id, role: "assistant", parts: [{ type: "text", text: id }] } as UIMessage
}

/** The target session's history arrives and its pane registers a jump for it. */
function hydrate(sessionId: string, messages: UIMessage[], jump: jest.Mock) {
  chatState.messages = messages
  chatState.messagesLoading = false
  viewportState.sessionJumps[sessionId] = jump
  notifyViewport()
  notifyChat()
}

/** Let the stored-message check (a dynamic import) settle under fake timers. */
async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
  await jest.runOnlyPendingTimersAsync()
}

beforeEach(() => {
  jest.useFakeTimers()
  chatListeners.clear()
  viewportListeners.clear()
  chatState.activeSessionId = null
  chatState.messages = []
  chatState.messagesLoading = false
  chatState.setActiveSession.mockClear()
  viewportState.jumpToMessage = null
  viewportState.sessionJumps = {}
  viewportState.sessionAsyncJumps = {}
  chatState.sessions = {}
  historyModes.clear()
  modeListeners.clear()
  storedMessages.clear()
})

afterEach(() => {
  jest.useRealTimers()
})

describe("jumpToSessionMessage", () => {
  it("focuses the target conversation before anything else", () => {
    void jumpToSessionMessage("other", "m1")
    expect(chatState.setActiveSession).toHaveBeenCalledWith("other")
  })

  it("jumps straight away when the row is already renderable", async () => {
    const jump = jest.fn().mockReturnValue(true)
    chatState.activeSessionId = "here"
    chatState.messages = [message("m1")]
    viewportState.sessionJumps.here = jump

    await expect(jumpToSessionMessage("here", "m1", { align: "center" })).resolves.toBe(true)
    expect(jump).toHaveBeenCalledWith("m1", undefined, { align: "center" })
    expect(chatState.setActiveSession).not.toHaveBeenCalled()
  })

  it("waits for the parent's history instead of firing one frame later", async () => {
    // The whole point: `setActiveSession` only STARTS the load, and the pane
    // that registers the jump has not mounted yet. A single requestAnimationFrame
    // reported "not found" for a message that was about to render.
    const jump = jest.fn().mockReturnValue(true)
    const pending = jumpToSessionMessage("parent", "m2")
    expect(jump).not.toHaveBeenCalled()

    hydrate("parent", [message("m1"), message("m2")], jump)
    await expect(pending).resolves.toBe(true)
    expect(jump).toHaveBeenCalledWith("m2", undefined, undefined)
  })

  it("keeps waiting while history is loading even if the id is already present", async () => {
    const jump = jest.fn().mockReturnValue(true)
    const pending = jumpToSessionMessage("parent", "m2")

    chatState.messages = [message("m2")]
    viewportState.sessionJumps.parent = jump
    notifyChat()
    expect(jump).not.toHaveBeenCalled()

    chatState.messagesLoading = false
    notifyChat()
    await expect(pending).resolves.toBe(true)
  })

  it("keeps waiting until a list has registered its jump", async () => {
    const pending = jumpToSessionMessage("parent", "m2")
    chatState.messages = [message("m2")]
    chatState.messagesLoading = false
    notifyChat()

    const jump = jest.fn().mockReturnValue(true)
    viewportState.sessionJumps.parent = jump
    notifyViewport()
    await expect(pending).resolves.toBe(true)
  })

  it("reports failure when the row never arrives, rather than waiting forever", async () => {
    const pending = jumpToSessionMessage("parent", "ghost")
    jest.advanceTimersByTime(CROSS_SESSION_JUMP_TIMEOUT_MS + 1)
    await flush()
    await expect(pending).resolves.toBe(false)
  })

  it("says a message that is no longer stored is missing", async () => {
    const pending = jumpToSessionMessageOutcome("parent", "ghost")
    jest.advanceTimersByTime(CROSS_SESSION_JUMP_TIMEOUT_MS + 1)
    await flush()
    await expect(pending).resolves.toBe("missing")
  })

  it("says a stored message whose history never arrived is unavailable", async () => {
    storedMessages.set("old", "parent")
    const pending = jumpToSessionMessageOutcome("parent", "old")
    jest.advanceTimersByTime(CROSS_SESSION_JUMP_TIMEOUT_MS + 1)
    await flush()
    await expect(pending).resolves.toBe("unavailable")
  })

  it("reports a refusal once nothing changes for a moment", async () => {
    storedMessages.set("m2", "parent")
    const jump = jest.fn().mockReturnValue(false)
    const pending = jumpToSessionMessageOutcome("parent", "m2")
    hydrate("parent", [message("m2")], jump)
    jest.advanceTimersByTime(JUMP_REFUSAL_SETTLE_MS + 1)
    await flush()
    await expect(pending).resolves.toBe("unavailable")
  })

  // The store can hold a row the list has not committed yet.
  it("retries a refusal when the list catches up", async () => {
    const jump = jest.fn().mockReturnValueOnce(false).mockReturnValue(true)
    const pending = jumpToSessionMessageOutcome("parent", "m2")
    hydrate("parent", [message("m2")], jump)
    notifyChat()
    await expect(pending).resolves.toBe("landed")
  })

  it("gives up if the user navigates somewhere else while waiting", async () => {
    const pending = jumpToSessionMessageOutcome("parent", "m2")
    chatState.activeSessionId = "somewhere-else"
    notifyChat()
    await expect(pending).resolves.toBe("left")
  })

  it("leaves no timer or subscription behind once it settles", async () => {
    const jump = jest.fn().mockReturnValue(true)
    const pending = jumpToSessionMessage("parent", "m2")
    hydrate("parent", [message("m2")], jump)
    await pending
    expect(chatListeners.size).toBe(0)
    expect(viewportListeners.size).toBe(0)
    expect(modeListeners.size).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
  })

  // The bug: right after a switch the primary list is still the previous
  // conversation's. Its "not found" ended the wait, and the right list
  // registering a moment later was never tried.
  it("never asks the previous conversation's list, and lands once the right one registers", async () => {
    chatState.activeSessionId = "previous"
    const previousList = jest.fn().mockReturnValue(false)
    viewportState.jumpToMessage = previousList
    viewportState.sessionJumps.previous = previousList
    const pending = jumpToSessionMessageOutcome("cached", "m2")
    // A cached conversation: its rows are in the store at once.
    chatState.messages = [message("m2")]
    chatState.messagesLoading = false
    notifyChat()
    expect(previousList).not.toHaveBeenCalled()

    const cachedList = jest.fn().mockReturnValue(true)
    viewportState.sessionJumps.cached = cachedList
    notifyViewport()
    await expect(pending).resolves.toBe("landed")
    expect(previousList).not.toHaveBeenCalled()
  })

  describe("through the conversation's locator", () => {
    it("pages to a message the loaded history does not hold yet", async () => {
      const locate = jest.fn().mockResolvedValue(true)
      const pending = jumpToSessionMessageOutcome("remote", "older", { align: "center" })
      chatState.messagesLoading = false
      viewportState.sessionAsyncJumps.remote = locate
      notifyViewport()
      await expect(pending).resolves.toBe("landed")
      expect(locate).toHaveBeenCalledTimes(1)
      expect(locate).toHaveBeenCalledWith("older", { align: "center" })
    })

    it("uses the locator for a Host timeline even when the row is loaded", async () => {
      const locate = jest.fn().mockResolvedValue(true)
      const list = jest.fn().mockReturnValue(true)
      const pending = jumpToSessionMessageOutcome("remote", "m1")
      historyModes.set("remote", "timeline")
      viewportState.sessionAsyncJumps.remote = locate
      hydrate("remote", [message("m1")], list)
      await expect(pending).resolves.toBe("landed")
      expect(list).not.toHaveBeenCalled()
    })

    it("says missing when the locator cannot find it", async () => {
      const pending = jumpToSessionMessageOutcome("remote", "gone")
      viewportState.sessionAsyncJumps.remote = jest.fn().mockResolvedValue(false)
      notifyViewport()
      await expect(pending).resolves.toBe("missing")
    })

    it("says left when the person moved on while it located", async () => {
      let answer: (landed: boolean) => void = () => {}
      const pending = jumpToSessionMessageOutcome("remote", "older")
      viewportState.sessionAsyncJumps.remote = jest.fn(
        () => new Promise<boolean>((resolve) => (answer = resolve))
      )
      notifyViewport()
      chatState.activeSessionId = "elsewhere"
      answer(true)
      await expect(pending).resolves.toBe("left")
    })
  })
})

it("waits for aside hydration and its own list while the parent stays active", async () => {
  chatState.activeSessionId = "parent"
  const mainJump = jest.fn(() => true)
  viewportState.jumpToMessage = mainJump
  const pending = jumpToSessionMessage("aside", "target", {
    activeSessionId: "parent",
    align: "center",
  })
  const asideJump = jest.fn(() => true)
  chatState.sessions.aside = { messages: [message("target")], messagesLoading: false }
  notifyChat()
  expect(mainJump).not.toHaveBeenCalled()
  viewportState.sessionJumps.aside = asideJump
  notifyViewport()
  await expect(pending).resolves.toBe(true)
  expect(asideJump).toHaveBeenCalledWith("target", undefined, { align: "center" })
  expect(chatState.activeSessionId).toBe("parent")
  expect(chatState.setActiveSession).not.toHaveBeenCalled()
})

it("cancels a pending aside jump when the consumer unmounts", async () => {
  chatState.activeSessionId = "parent"
  const controller = new AbortController()
  const pending = jumpToSessionMessage("aside", "target", {
    activeSessionId: "parent",
    signal: controller.signal,
  })
  controller.abort()
  await expect(pending).resolves.toBe(false)
  await expect(
    jumpToSessionMessageOutcome("aside", "target", {
      activeSessionId: "parent",
      signal: controller.signal,
    })
  ).resolves.toBe("left")
  expect(chatListeners.size).toBe(0)
  expect(viewportListeners.size).toBe(0)
  expect(jest.getTimerCount()).toBe(0)
})
