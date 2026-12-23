/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { useSessionDecisionInLine } from "./use-session-decision-in-line"
import { useChatStore } from "@/stores/chat"
import { useLinkedDecisionStore } from "@/stores/chat/linked-decision-store"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"

const targets: Record<string, { remoteDecisionId?: string }> = {}
jest.mock("@/lib/ai/agent/external/session/chat-decision-bridge", () => ({
  getExternalApprovalTarget: (requestId: string) => targets[requestId],
}))

const approval = (requestId: string, status?: "interrupted") =>
  useChatStore.getState().pushApproval({
    sessionId: "s1",
    requestId,
    toolUseID: requestId,
    toolName: "Bash",
    input: {},
    ...(status ? { status } : {}),
  })
const question = (id: string) =>
  useExternalElicitationStore.getState().push({
    chatSessionId: "s1",
    agentId: "a",
    remoteDecisionId: `run:${id}`,
    request: { id } as never,
  })

beforeEach(() => {
  useChatStore.getState().clear()
  useExternalElicitationStore.setState({ bySession: {} })
  useLinkedDecisionStore.setState({ bySession: {} })
  for (const id of Object.keys(targets)) delete targets[id]
})

it("takes the oldest answerable approval, and an interrupted one only when alone", () => {
  approval("gone", "interrupted")
  const { result } = renderHook(() => useSessionDecisionInLine("s1"))
  expect(result.current).toMatchObject({ approval: { requestId: "gone" }, linked: false })
  act(() => approval("open"))
  expect(result.current.approval?.requestId).toBe("open")
})

it("puts the tapped decision first, approval or question", () => {
  targets.two = { remoteDecisionId: "run:two" }
  approval("one")
  approval("two")
  question("q1")
  question("q2")
  const { result } = renderHook(() => useSessionDecisionInLine("s1"))

  act(() => useLinkedDecisionStore.getState().link("s1", "run:two"))
  expect(result.current).toMatchObject({
    approval: { requestId: "two" },
    elicitation: { request: { id: "q1" } },
    linked: true,
  })

  act(() => useLinkedDecisionStore.getState().link("s1", "run:q2"))
  expect(result.current).toMatchObject({
    approval: null,
    elicitation: { request: { id: "q2" } },
    linked: true,
  })

  act(() => useLinkedDecisionStore.getState().link("s1", "run:gone"))
  expect(result.current).toMatchObject({
    approval: { requestId: "one" },
    tap: { decisionId: "run:gone" },
    linked: false,
  })
})
