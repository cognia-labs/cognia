/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

type Approval = { status?: string }
let mockChat: {
  sessions?: Record<
    string,
    { status?: string; pendingApprovals?: Approval[]; errorAt?: number | null } | undefined
  >
} = {}
let mockAsk: {
  active: { sessionId?: string } | null
  queue: Array<{ sessionId?: string }>
} = { active: null, queue: [] }
let mockElicitation: { bySession: Record<string, unknown[]> } = { bySession: {} }

jest.mock("@/stores/chat", () => ({
  useChatStore: <T>(selector: (s: typeof mockChat) => T): T => selector(mockChat),
}))
jest.mock("@/stores/agent/ask-user-store", () => ({
  useAskUserStore: <T>(selector: (s: typeof mockAsk) => T): T => selector(mockAsk),
}))
jest.mock("@/stores/agent/external-elicitation-store", () => ({
  useExternalElicitationStore: <T>(selector: (s: typeof mockElicitation) => T): T =>
    selector(mockElicitation),
}))
// The `sessionState` rows the live query answers with, and the ids it was asked for.
let mockStates: Array<Record<string, unknown>> = []
const askedFor: string[][] = []
jest.mock("@/lib/db/session-state", () => ({
  getSessionStates: (ids: readonly string[]) => {
    askedFor.push([...ids])
    return Promise.resolve([])
  },
}))
jest.mock("@/hooks/data/use-client-live-query", () => ({
  useClientLiveQuery: (query: () => unknown) => {
    query()
    return mockStates
  },
}))

import { NO_CONVERSATION_ATTENTION } from "@/lib/chat/conversation-attention"

import { useConversationAttention } from "./use-conversation-attention"

beforeEach(() => {
  mockChat = {}
  mockAsk = { active: null, queue: [] }
  mockElicitation = { bySession: {} }
  mockStates = []
  askedFor.length = 0
})

describe("useConversationAttention", () => {
  it("reads approvals, questions, elicitations and errors from their stores", () => {
    mockChat = {
      sessions: {
        approve: { status: "awaiting_approval", pendingApprovals: [{ status: "pending" }] },
        denied: { status: "idle", pendingApprovals: [{ status: "interrupted" }] },
        broken: { status: "error" },
        run: { status: "streaming" },
        quiet: { status: "idle" },
      },
    }
    mockAsk = {
      active: { sessionId: "ask" },
      queue: [{ sessionId: "ask" }, { sessionId: "later" }, {}],
    }
    mockElicitation = { bySession: { elicit: [{}], drained: [] } }

    const { result } = renderHook(() => useConversationAttention())

    expect(Object.fromEntries(result.current.needsYou)).toEqual({
      approve: ["approval"],
      ask: ["question"],
      later: ["question"],
      elicit: ["elicitation"],
      broken: ["error"],
    })
    expect([...result.current.working]).toEqual(["run"])
  })

  it("is the shared empty value while nothing waits or runs", () => {
    mockChat = { sessions: { quiet: { status: "idle" } } }
    const { result } = renderHook(() => useConversationAttention())
    expect(result.current).toBe(NO_CONVERSATION_ATTENTION)
  })

  it("keeps its value while the signals stay the same", () => {
    mockChat = { sessions: { run: { status: "streaming" } } }
    const { result, rerender } = renderHook(() => useConversationAttention())
    const first = result.current
    mockChat = { sessions: { run: { status: "streaming" } } }
    rerender()
    expect(result.current).toBe(first)
  })

  // ADR-0270 §4.
  it("asks sessionState only about the conversations a signal names", () => {
    mockChat = {
      sessions: {
        run: { status: "streaming" },
        quiet: { status: "idle" },
        broken: { status: "error", errorAt: 50 },
      },
    }
    renderHook(() => useConversationAttention())
    expect(askedFor.at(-1)).toEqual(["broken", "run"])
  })

  it("keeps a handled error and a snoozed row out of the band", () => {
    mockChat = {
      sessions: {
        broken: { status: "error", errorAt: 50 },
        run: { status: "streaming" },
      },
    }
    mockStates = [
      { sessionId: "broken", errorsHandledThrough: 60 },
      { sessionId: "run", snoozedUntil: Date.now() + 60_000 },
    ]
    const { result } = renderHook(() => useConversationAttention())
    expect(result.current.needsYou.size).toBe(0)
    expect(result.current.working.size).toBe(0)
    expect([...result.current.snoozed]).toEqual(["run"])
  })

  it("lets a snoozed row back when its snooze ends", () => {
    jest.useFakeTimers()
    try {
      const start = Date.now()
      mockChat = { sessions: { run: { status: "streaming" } } }
      mockStates = [{ sessionId: "run", snoozedUntil: start + 1_000 }]
      const { result } = renderHook(() => useConversationAttention())
      expect(result.current.working.has("run")).toBe(false)
      act(() => {
        jest.advanceTimersByTime(1_000)
      })
      expect(result.current.working.has("run")).toBe(true)
      expect(result.current.wakeAt).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })
})
