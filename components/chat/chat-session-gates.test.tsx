import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useChatStore } from "@/stores/chat"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"
import { useLinkedDecisionStore } from "@/stores/chat/linked-decision-store"
import { toast } from "sonner"
import { ChatSessionGates } from "./chat-session-gates"

jest.mock("sonner", () => ({ toast: { info: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-run-client", () => ({
  ...jest.requireActual("@/lib/ai/agent/external/runtimes/remote/remote-run-client"),
  recoverRemoteExternalRun: jest.fn().mockResolvedValue({ status: "none", restoredDecisions: 0 }),
}))
const deliver = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const hostApproval = jest.fn(async () => undefined)
const companionApproval = jest.fn(async () => undefined)
const companionShell = jest.fn(() => false)
const mockCancelSubagent = jest.fn<Promise<void>, unknown[]>(async () => undefined)
let mockApprovalResponse: (decision: string) => void
let mockElicitationResponse: (response: unknown) => Promise<void>
jest.mock("@/lib/ai/agent/execution/delegation/cancel-subagent", () => ({
  cancelSubagentRun: (...args: unknown[]) => mockCancelSubagent(...args),
}))
jest.mock("@/lib/chat/room/runner-host", () => ({
  getHostRoomRunner: () => ({ respondToApproval: hostApproval }),
  getCompanionRoomProjector: () => ({ runner: { respondToApproval: companionApproval } }),
}))
jest.mock("@/lib/chat/room/shell", () => ({ isCompanionShell: () => companionShell() }))
jest.mock("@/lib/ai/agent/external/session/chat-decision-bridge", () => ({
  deliverExternalElicitation: (...args: unknown[]) => deliver(...args),
}))
jest.mock("./tool-approval-dialog", () => ({
  ToolApprovalDialog: ({
    approval,
    onRespond,
    onDismiss,
    onCancelRun,
  }: {
    approval: { toolName: string; status?: string } | null
    onRespond: (decision: string) => void
    onDismiss: () => void
    onCancelRun: (runId: string) => void
  }) => {
    mockApprovalResponse = onRespond
    return (
      approval && (
        <div role="dialog" aria-label={approval.toolName}>
          <button onClick={() => onCancelRun("run-1")}>Cancel run</button>
          {approval.status === "interrupted" ? (
            <button onClick={onDismiss}>Dismiss</button>
          ) : (
            <button onClick={() => onRespond("allow")}>Allow</button>
          )}
        </div>
      )
    )
  },
}))
jest.mock("@/components/agent/external-agent/elicitation-dialog", () => ({
  ExternalAgentElicitationDialog: ({
    request,
    onRespond,
  }: {
    request: { id: string; message: string } | null
    onRespond: (answer: unknown) => Promise<void>
  }) => {
    mockElicitationResponse = onRespond
    return (
      request && (
        <button
          onClick={() => {
            void onRespond({
              requestId: request.id,
              action: "accept",
              content: { ok: true },
            }).catch(() => undefined)
          }}
        >
          {request.message}
        </button>
      )
    )
  },
}))

beforeEach(() => {
  useChatStore.getState().clear()
  useExternalElicitationStore.setState({ bySession: {} })
  jest.clearAllMocks()
  companionShell.mockReturnValue(false)
  deliver.mockResolvedValue(undefined)
})

it("answers only the bound session's live tool request, ahead of interrupted requests", async () => {
  const respondToApproval = jest.fn(async () => undefined)
  useChatStore.getState().pushApproval({
    sessionId: "a",
    requestId: "old",
    toolUseID: "old-tool",
    toolName: "Old",
    input: {},
    status: "interrupted",
  })
  const ask = {
    sessionId: "a",
    requestId: "new",
    toolUseID: "new-tool",
    toolName: "Write",
    input: {},
  }
  useChatStore.getState().pushApproval(ask)
  useChatStore.getState().pushApproval({
    sessionId: "b",
    requestId: "other",
    toolUseID: "other-tool",
    toolName: "Delete",
    input: {},
  })
  render(<ChatSessionGates sessionId="a" respondToApproval={respondToApproval} />)
  expect(screen.getByRole("dialog", { name: "Write" })).toBeInTheDocument()
  expect(screen.queryByRole("dialog", { name: "Delete" })).toBeNull()
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Allow" })))
  expect(respondToApproval).toHaveBeenCalledWith(expect.objectContaining(ask), "allow")
})

it("dismisses an interrupted request without answering it", () => {
  const respondToApproval = jest.fn()
  useChatStore.getState().pushApproval({
    sessionId: "a",
    requestId: "old",
    toolUseID: "old-tool",
    toolName: "Old",
    input: {},
    status: "interrupted",
  })
  render(<ChatSessionGates sessionId="a" respondToApproval={respondToApproval} />)
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(respondToApproval).not.toHaveBeenCalled()
})

it("delivers an elicitation strictly to the asking agent before removing it", async () => {
  const pending = {
    chatSessionId: "a",
    agentId: "agent-z",
    request: { id: "q1", mode: "form" as const, message: "Choose a value", raw: {} },
  }
  useExternalElicitationStore.getState().push(pending)
  render(<ChatSessionGates sessionId="a" respondToApproval={jest.fn()} />)
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Choose a value" })))
  expect(deliver).toHaveBeenCalledWith(
    pending,
    { requestId: "q1", action: "accept", content: { ok: true } },
    { strict: true }
  )
  expect(screen.queryByRole("button", { name: "Choose a value" })).toBeNull()
})

it("keeps an elicitation pending during delivery and after failure, then clears only after retry succeeds", async () => {
  const pending = {
    chatSessionId: "a",
    agentId: "agent-z",
    request: { id: "q1", mode: "form" as const, message: "Choose a value", raw: {} },
  }
  let fail!: (reason: unknown) => void
  deliver.mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = reject
    })
  )
  useExternalElicitationStore.getState().push(pending)
  render(<ChatSessionGates sessionId="a" respondToApproval={jest.fn()} />)
  fireEvent.click(screen.getByRole("button", { name: "Choose a value" }))
  await waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
  expect(useExternalElicitationStore.getState().bySession.a).toEqual([pending])
  await act(async () => fail(new Error("offline")))
  expect(screen.getByRole("button", { name: "Choose a value" })).toBeInTheDocument()
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Choose a value" })))
  expect(deliver).toHaveBeenCalledTimes(2)
  expect(useExternalElicitationStore.getState().bySession.a).toBeUndefined()
})

it.each([false, true])(
  "routes a team member sub-session approval through the room runner on companion=%s",
  async (companion) => {
    companionShell.mockReturnValue(companion)
    const respondToApproval = jest.fn(async () => undefined)
    const approval = {
      sessionId: "team::char::member::turn",
      requestId: "team-request",
      toolUseID: "team-tool",
      toolName: "Write",
      input: {},
    }
    useChatStore.getState().pushApproval(approval)
    render(<ChatSessionGates sessionId="team" respondToApproval={respondToApproval} />)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Allow" })))
    expect(companion ? companionApproval : hostApproval).toHaveBeenCalledWith(
      expect.objectContaining(approval),
      "allow"
    )
    expect(companion ? hostApproval : companionApproval).not.toHaveBeenCalled()
    expect(respondToApproval).not.toHaveBeenCalled()
  }
)

it("cancels the selected run through the shared cancellation path", async () => {
  useChatStore.getState().pushApproval({
    sessionId: "a",
    requestId: "r",
    toolUseID: "r-tool",
    toolName: "Write",
    input: {},
  })
  render(<ChatSessionGates sessionId="a" respondToApproval={jest.fn()} />)
  fireEvent.click(screen.getByRole("button", { name: "Cancel run" }))
  await waitFor(() => expect(mockCancelSubagent).toHaveBeenCalledWith("run-1"))
})

it("ignores response callbacks when their request is no longer present", async () => {
  const response = jest.fn()
  render(<ChatSessionGates sessionId="empty" respondToApproval={response} />)
  await act(async () => {
    mockApprovalResponse("allow")
    await mockElicitationResponse({ requestId: "gone", action: "cancel" })
  })
  expect(response).not.toHaveBeenCalled()
  expect(deliver).not.toHaveBeenCalled()
})

it("keeps the active run when opening a delayed link and preserves its live subscription on a failed lookup", async () => {
  const client = await import("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
  const stop = jest.fn()
  client.recordPendingRemoteRun({
    chatSessionId: "latest",
    runId: "new",
    agentId: "a",
    origin: { kind: "local" },
    stamp: { configId: "a", revision: "r", lifecycleGeneration: 1 },
    startedAt: 1,
  })
  const recover = jest
    .mocked(client.recoverRemoteExternalRun)
    .mockResolvedValueOnce({ status: "running", restoredDecisions: 0, stop })
    .mockRejectedValueOnce(new Error("offline"))
  try {
    client.stashPendingExternalDecisionLink("latest", { decisionId: "old:one", runId: "old" })
    const view = render(<ChatSessionGates sessionId="latest" respondToApproval={jest.fn()} />)
    await waitFor(() =>
      expect(recover).toHaveBeenCalledWith("latest", expect.objectContaining({ runId: "new" }))
    )
    fireEvent(document, new Event("visibilitychange"))
    await waitFor(() => expect(recover).toHaveBeenCalledTimes(2))
    expect(stop).not.toHaveBeenCalled()
    act(() => useChatStore.getState().setSessionStatus("latest", "streaming"))
    recover.mockResolvedValueOnce({
      status: "completed",
      restoredDecisions: 0,
      pendingRun: client.getPendingRemoteRun("latest")!,
    })
    fireEvent(document, new Event("visibilitychange"))
    await waitFor(() => expect(useChatStore.getState().sessions.latest.status).toBe("idle"))
    view.unmount()
    expect(stop).toHaveBeenCalledTimes(1)
  } finally {
    recover.mockReset()
    client.clearPendingRemoteRun("latest")
  }
})

describe("a decision a notification named", () => {
  const stamp = { configId: "a", revision: "r", lifecycleGeneration: 1 }
  const inspect = (over: Record<string, unknown>) => ({
    status: "running" as const,
    restoredDecisions: 0,
    inspection: { activeRuns: [], pendingDecisions: [], ...over } as never,
  })

  async function open(sessionId: string, answer: ReturnType<typeof inspect>) {
    const client = await import("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
    client.recordPendingRemoteRun({
      chatSessionId: sessionId,
      runId: "run-1",
      agentId: "a",
      origin: { kind: "local" },
      stamp,
      startedAt: 1,
    })
    const recover = jest.mocked(client.recoverRemoteExternalRun).mockResolvedValue(answer)
    client.stashPendingExternalDecisionLink(sessionId, {
      decisionId: "run-1:req-1",
      runId: "run-1",
    })
    const view = render(
      <ChatSessionGates sessionId={sessionId} respondToApproval={jest.fn()} presentation="dock" />
    )
    await waitFor(() => expect(recover).toHaveBeenCalled())
    await act(async () => {})
    return {
      reopen: async () => {
        fireEvent(document, new Event("visibilitychange"))
        await waitFor(() => expect(recover).toHaveBeenCalledTimes(2))
        await act(async () => {})
      },
      done: () => {
        view.unmount()
        recover.mockReset().mockResolvedValue({ status: "none", restoredDecisions: 0 })
        client.clearPendingRemoteRun(sessionId)
      },
    }
  }

  beforeEach(() => {
    jest.mocked(toast.info).mockClear()
    useLinkedDecisionStore.setState({ bySession: {} })
  })

  it("is recorded for the conversation and left alone while it waits", async () => {
    const opened = await open(
      "tap-waiting",
      inspect({
        run: { runId: "run-1", state: "running" },
        pendingDecisions: [{ decisionId: "run-1:req-1" }],
      })
    )
    expect(useLinkedDecisionStore.getState().bySession["tap-waiting"]).toEqual({
      decisionId: "run-1:req-1",
    })
    expect(toast.info).not.toHaveBeenCalled()
    opened.done()
  })

  it("is said to be over, once, when the Host no longer waits for it", async () => {
    const opened = await open("tap-over", inspect({ run: { runId: "run-1", state: "running" } }))
    await opened.reopen()
    expect(toast.info).toHaveBeenCalledTimes(1)
    expect(toast.info).toHaveBeenCalledWith(
      "The request in this notification was already handled or timed out."
    )
    opened.done()
  })

  it.each([undefined, { runId: "run-1", state: "unknown" }])(
    "is not claimed to be over when the Host knows nothing of its run (%j)",
    async (run) => {
      const opened = await open("tap-unknown", inspect({ run }))
      expect(toast.info).toHaveBeenCalledWith(
        expect.stringContaining("isn't here. It may have been handled")
      )
      opened.done()
    }
  )
})
