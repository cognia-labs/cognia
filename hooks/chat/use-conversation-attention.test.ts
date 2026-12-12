/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"

type Approval = { status?: string }
let mockChat: {
  sessions?: Record<string, { status?: string; pendingApprovals?: Approval[] } | undefined>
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

import { NO_CONVERSATION_ATTENTION } from "@/lib/chat/conversation-attention"

import { useConversationAttention } from "./use-conversation-attention"

beforeEach(() => {
  mockChat = {}
  mockAsk = { active: null, queue: [] }
  mockElicitation = { bySession: {} }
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
})
