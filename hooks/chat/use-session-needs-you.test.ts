/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"
import { useSessionMessages, useSessionPendingApprovals } from "@/stores/chat"

import {
  messagesForToolCalls,
  useSessionNeedsYou,
  useSessionPendingRequests,
} from "./use-session-needs-you"

jest.mock("ai", () => {
  throw new Error("Session indicators must not load the AI runtime")
})

jest.mock("@/stores/chat", () => ({
  useSessionPendingApprovals: jest.fn(() => []),
  useSessionMessages: jest.fn(() => []),
}))

const question = (id: string, sessionId: string | undefined, text: string, toolUseId?: string) => ({
  id,
  sessionId,
  ...(toolUseId ? { toolUseId } : {}),
  request: { question: text, options: [], multiSelect: false, allowText: true },
  resolve: jest.fn(),
})

const toolCall = (toolCallId: string) =>
  ({
    type: "dynamic-tool",
    toolName: "ask_user",
    toolCallId,
    state: "input-available",
    input: {},
  }) as const

beforeEach(() => {
  jest.mocked(useSessionPendingApprovals).mockReturnValue([])
  jest.mocked(useSessionMessages).mockReturnValue([])
  useAskUserStore.setState({ active: null, queue: [] })
  useExternalElicitationStore.setState({ bySession: {} })
})

it("finds declared and dynamic tools and prefers the latest matching turn", () => {
  const found = messagesForToolCalls(
    [
      {
        id: "old",
        role: "assistant",
        parts: [
          { type: "tool-read", toolCallId: "read", state: "input-available", input: {} },
          toolCall("ask"),
        ],
      },
      {
        id: "new",
        role: "assistant",
        parts: [{ type: "text", text: "read" }, toolCall("ask")],
      },
    ],
    new Set(["read", "ask"])
  )
  expect(found).toEqual(
    new Map([
      ["read", "old"],
      ["ask", "new"],
    ])
  )
})

it("lists approvals, this session's questions and elicitations in that order", () => {
  jest.mocked(useSessionPendingApprovals).mockReturnValue([
    { requestId: "a1", toolName: "Bash", displayName: "Run command", status: "pending" },
    { requestId: "a2", toolName: "Write", status: "interrupted" },
    { requestId: "a3", toolName: "Edit", title: "Edit app.ts" },
  ] as never)
  useAskUserStore.setState({
    active: question("q1", "other", "Not mine"),
    queue: [question("q2", "s1", "Which branch?")],
  })
  useExternalElicitationStore.setState({
    bySession: { s1: [{ request: { id: "e1", message: "Sign in to continue" } }] },
  } as never)

  const { result } = renderHook(() => useSessionNeedsYou("s1"))

  expect(result.current.items).toEqual([
    { kind: "approval", id: "a1", label: "Run command", messageId: null },
    { kind: "approval", id: "a3", label: "Edit app.ts", messageId: null },
    { kind: "question", id: "q2", label: "Which branch?", messageId: null },
    { kind: "elicitation", id: "e1", label: "Sign in to continue", messageId: null },
  ])
})

it("falls back to the tool name when an approval has no title", () => {
  jest
    .mocked(useSessionPendingApprovals)
    .mockReturnValue([{ requestId: "a1", toolName: "Bash" }] as never)
  const { result } = renderHook(() => useSessionNeedsYou("s1"))
  expect(result.current.items[0].label).toBe("Bash")
})

// A12: the jump follows the request's own tool call, not the newest message.
it("points the jump at the message holding the waiting request's tool call", () => {
  jest
    .mocked(useSessionPendingApprovals)
    .mockReturnValue([
      { requestId: "a1", toolUseID: "call-approval", toolName: "Bash", status: "pending" },
    ] as never)
  jest.mocked(useSessionMessages).mockReturnValue([
    { id: "waiting-turn", role: "assistant", parts: [toolCall("call-approval")] },
    { id: "unrelated-update", role: "assistant", parts: [] },
  ] as never)
  const { result } = renderHook(() => useSessionNeedsYou("s1"))
  expect(result.current.items[0].messageId).toBe("waiting-turn")
  expect(result.current.jumpMessageId).toBe("waiting-turn")
})

it("places a question and an elicitation by the tool call they name", () => {
  useAskUserStore.setState({ active: question("q1", "s1", "Which env?", "call-ask") })
  useExternalElicitationStore.setState({
    bySession: { s1: [{ request: { id: "e1", message: "Sign in", toolCallId: "call-mcp" } }] },
  } as never)
  jest.mocked(useSessionMessages).mockReturnValue([
    { id: "asked", role: "assistant", parts: [toolCall("call-ask")] },
    { id: "elicited", role: "assistant", parts: [toolCall("call-mcp")] },
  ] as never)
  const { result } = renderHook(() => useSessionNeedsYou("s1"))
  expect(result.current.items.map((item) => item.messageId)).toEqual(["asked", "elicited"])
  expect(result.current.jumpMessageId).toBe("asked")
})

it("never guesses: a request whose call is not in the history has no target", () => {
  useAskUserStore.setState({ active: question("q1", "s1", "Which env?", "call-missing") })
  jest
    .mocked(useSessionMessages)
    .mockReturnValue([
      { id: "unrelated-update", role: "assistant", parts: [toolCall("someone-else")] },
    ] as never)
  const { result } = renderHook(() => useSessionNeedsYou("s1"))
  expect(result.current.items[0].messageId).toBeNull()
  expect(result.current.jumpMessageId).toBeNull()
})

it("skips an unplaceable request and jumps to the next one that has a message", () => {
  jest
    .mocked(useSessionPendingApprovals)
    .mockReturnValue([
      { requestId: "a1", toolUseID: "", toolName: "Bash", status: "pending" },
    ] as never)
  useAskUserStore.setState({ active: question("q1", "s1", "Which env?", "call-ask") })
  jest
    .mocked(useSessionMessages)
    .mockReturnValue([{ id: "asked", role: "assistant", parts: [toolCall("call-ask")] }] as never)
  const { result } = renderHook(() => useSessionNeedsYou("s1"))
  expect(result.current.items.map((item) => item.messageId)).toEqual([null, "asked"])
  expect(result.current.jumpMessageId).toBe("asked")
})

it("has no jump target before the assistant has replied", () => {
  const { result } = renderHook(() => useSessionNeedsYou("s1"))
  expect(result.current).toEqual({ items: [], jumpMessageId: null })
})

it("updates when a question for the session is queued", () => {
  const { result } = renderHook(() => useSessionNeedsYou("s1"))
  expect(result.current.items).toEqual([])
  act(() => useAskUserStore.setState({ active: question("q1", "s1", "Proceed?") }))
  expect(result.current.items).toEqual([
    { kind: "question", id: "q1", label: "Proceed?", messageId: null },
  ])
})

it("lists what a session waits for without reading its messages", () => {
  jest.mocked(useSessionPendingApprovals).mockReturnValue([
    { requestId: "a1", toolUseID: "call-1", toolName: "Bash", status: "pending" },
    { requestId: "a2", toolUseID: "call-2", toolName: "Bash", status: "interrupted" },
  ] as never)
  useAskUserStore.setState({ active: question("q1", "other", "Not this one") })
  jest.mocked(useSessionMessages).mockClear()
  const { result } = renderHook(() => useSessionPendingRequests("s1"))
  expect(result.current).toEqual([
    { kind: "approval", id: "a1", label: "Bash", toolCallId: "call-1" },
  ])
  expect(useSessionMessages).not.toHaveBeenCalled()
})
