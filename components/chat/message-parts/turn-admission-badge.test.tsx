/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { UIMessage } from "ai"

// The composer module pulls in the whole chat stack; only the append bridge
// matters here.
const dispatchComposerAppendMock = jest.fn()
jest.mock("@/components/chat/composer", () => ({
  __esModule: true,
  dispatchComposerAppend: (detail: unknown) => dispatchComposerAppendMock(detail),
}))

jest.mock("@/lib/execution/chat-lease", () => ({
  isChatTurnQueued: jest.fn(() => false),
  cancelQueuedChatTurn: jest.fn(() => true),
}))

jest.mock("@/hooks/chat/chat-send-bridge", () => ({
  retryChatTurn: jest.fn(() => true),
}))

const mockPersistMessages = jest.fn<Promise<void>, unknown[]>(async () => undefined)
jest.mock("@/lib/db/messages", () => ({
  commitMessageDelta: (...args: unknown[]) => mockPersistMessages(...args),
}))

const mockQueryRunStatus = jest.fn()
const mockRehydrateDecisions = jest.fn<Promise<number>, unknown[]>(async () => 0)
const mockClearPendingRun = jest.fn()
const mockApplyRecoveredOutcome = jest.fn<Promise<boolean>, unknown[]>(async () => true)
jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-run-client", () => ({
  applyRecoveredRemoteRunOutcome: (...args: unknown[]) => mockApplyRecoveredOutcome(...args),
  queryRemoteExternalRunStatus: (...args: unknown[]) => mockQueryRunStatus(...args),
  rehydrateRemotePendingDecisions: (...args: unknown[]) => mockRehydrateDecisions(...args),
  clearPendingRemoteRun: (...args: unknown[]) => mockClearPendingRun(...args),
}))

import { TurnAdmissionBadge } from "./turn-admission-badge"
import { useChatStore, makeSessionSlice, type SessionChatSlice } from "@/stores/chat"
import { cancelQueuedChatTurn, isChatTurnQueued } from "@/lib/execution/chat-lease"
import { retryChatTurn } from "@/hooks/chat/chat-send-bridge"
import type { TurnAdmissionMeta } from "@/lib/chat/turn-admission"

const isQueuedMock = isChatTurnQueued as jest.Mock
const cancelMock = cancelQueuedChatTurn as jest.Mock
const retryMock = retryChatTurn as jest.Mock

const SID = "s1"

function userMessage(id: string, turnAdmission?: TurnAdmissionMeta, text = "run the tests") {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text }],
    ...(turnAdmission ? { metadata: { turnAdmission } } : {}),
  } as unknown as UIMessage
}

function seed(messages: UIMessage[], slice: Partial<SessionChatSlice> = {}) {
  useChatStore.setState({
    activeSessionId: SID,
    sessions: { [SID]: { ...makeSessionSlice(), messages, ...slice } },
  })
}

const queued: TurnAdmissionMeta = {
  state: "queued",
  waitingFor: { reason: "slot", holderKind: "workflow-step", holderLabel: "Ship the refactor" },
  since: 1,
}
const failed: TurnAdmissionMeta = {
  state: "failed",
  code: "initializationFailed",
  detail: "Pi process exited (code 1) before the Cognia extension was ready",
  at: 2,
}

beforeEach(() => {
  useChatStore.setState({ activeSessionId: null, sessions: {} })
  dispatchComposerAppendMock.mockClear()
  isQueuedMock.mockReset().mockReturnValue(false)
  cancelMock.mockClear()
  retryMock.mockClear()
})

describe("TurnAdmissionBadge", () => {
  it("labels a retained Host refusal on legacy surfaces without offering an invalid archive retry", () => {
    const message = {
      ...userMessage("host-state-refused:a1"),
      metadata: {
        hostState: {
          actionId: "a1",
          optimistic: true,
          refusal: { code: "model_access_unavailable", at: 100, messageId: "original" },
        },
      },
    } as UIMessage
    seed([message])
    render(<TurnAdmissionBadge message={message} sessionId={SID} />)
    expect(screen.getByRole("status")).toHaveTextContent("No model access on this shared Host")
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument()
  })
  it("renders nothing for a turn that ran normally", () => {
    const plain = userMessage("u1")
    seed([plain])
    const { container } = render(<TurnAdmissionBadge message={plain} sessionId={SID} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("shows a waiting turn as queued and names what holds the working copy", () => {
    isQueuedMock.mockReturnValue(true)
    const message = userMessage("u1", queued)
    seed([message])
    render(<TurnAdmissionBadge message={message} sessionId={SID} />)
    expect(screen.getByTestId("turn-admission-badge")).toHaveAttribute("data-state", "queued")
    expect(screen.getByTestId("turn-admission-text")).toHaveTextContent(
      "Queued — waiting for a plan or workflow step “Ship the refactor” to finish in this working copy"
    )
    // No retry for a turn that is still going to run.
    expect(screen.queryByTestId("turn-admission-retry")).not.toBeInTheDocument()
  })

  it("withdraws a queued turn, putting the text back in the composer first", () => {
    isQueuedMock.mockReturnValue(true)
    const message = userMessage("u1", queued, "refactor the parser")
    seed([message])
    render(<TurnAdmissionBadge message={message} sessionId={SID} />)
    fireEvent.click(screen.getByTestId("turn-admission-cancel"))
    expect(dispatchComposerAppendMock).toHaveBeenCalledWith({
      text: "refactor the parser",
      sessionId: SID,
    })
    expect(cancelMock).toHaveBeenCalledWith(SID)
    expect(dispatchComposerAppendMock.mock.invocationCallOrder[0]).toBeLessThan(
      cancelMock.mock.invocationCallOrder[0]
    )
  })

  it("says a wait the app did not survive never ran, and offers a retry", () => {
    const message = userMessage("u1", queued)
    seed([message])
    render(<TurnAdmissionBadge message={message} sessionId={SID} />)
    expect(screen.getByTestId("turn-admission-badge")).toHaveAttribute("data-state", "interrupted")
    expect(screen.getByTestId("turn-admission-text")).toHaveTextContent(
      "Not sent — the app closed while this message was waiting"
    )
    fireEvent.click(screen.getByTestId("turn-admission-retry"))
    expect(retryMock).toHaveBeenCalledWith(SID)
  })

  it("marks a turn that failed to start with the localized reason, hint and raw detail", () => {
    const message = userMessage("u1", failed)
    seed([message])
    render(<TurnAdmissionBadge message={message} sessionId={SID} />)
    const text = screen.getByTestId("turn-admission-text")
    expect(text).toHaveTextContent("Didn't run — Agent failed to start")
    expect(text.getAttribute("title")).toContain("never completed its handshake")
    expect(text.getAttribute("title")).toContain(
      "Details: Pi process exited (code 1) before the Cognia extension was ready"
    )
    expect(screen.getByTestId("turn-admission-retry")).toBeInTheDocument()
  })

  it("names a held agent process as a conflict, not a start-up fault", () => {
    const message = userMessage("u1", { ...failed, code: "agentProcessBusy" })
    seed([message])
    render(<TurnAdmissionBadge message={message} sessionId={SID} />)
    expect(screen.getByTestId("turn-admission-text")).toHaveTextContent(
      "Didn't run — Agent already running"
    )
  })

  it("only offers Retry on the last user turn while the session is idle", () => {
    const older = userMessage("u1", failed)
    const newer = userMessage("u2")
    seed([older, newer])
    const { unmount } = render(<TurnAdmissionBadge message={older} sessionId={SID} />)
    expect(screen.queryByTestId("turn-admission-retry")).not.toBeInTheDocument()
    unmount()
    seed([older], { status: "streaming" })
    render(<TurnAdmissionBadge message={older} sessionId={SID} />)
    expect(screen.queryByTestId("turn-admission-retry")).not.toBeInTheDocument()
  })

  it.each([
    ["external_agent_response_too_large", /retained only part/i],
    ["external_agent_run_interrupted", /host was interrupted/i],
  ] as const)("restores the Host warning for %s after reopening", (detail, copy) => {
    const message = userMessage("u", { state: "outcome_unknown", runId: "run", at: 1, detail })
    seed([message])
    render(<TurnAdmissionBadge message={message} sessionId={SID} />)
    expect(screen.getByText(copy)).toBeInTheDocument()
    expect(screen.queryByTestId("turn-admission-retry")).not.toBeInTheDocument()
  })
  it("blocks blind Retry when Host outcome is unknown and checks original runId before allowing retry (F9)", async () => {
    mockQueryRunStatus.mockReset()
    mockRehydrateDecisions.mockReset().mockResolvedValue(0)
    mockClearPendingRun.mockReset()

    const unknownMeta: TurnAdmissionMeta = {
      state: "outcome_unknown",
      runId: "rer_orig_1",
      origin: { kind: "remote", hostId: "original" },
      configId: "eac_1",
      revision: "r1",
      lifecycleGeneration: 2,
      detail: "control_lost",
      at: 10,
    }
    const message = userMessage("u1", unknownMeta)
    seed([message])
    const { rerender } = render(<TurnAdmissionBadge message={message} sessionId={SID} />)

    // Blind Retry must NOT be offered while outcome is unknown.
    expect(screen.getByTestId("turn-admission-badge")).toHaveAttribute(
      "data-state",
      "outcome_unknown"
    )
    expect(screen.queryByTestId("turn-admission-retry")).not.toBeInTheDocument()
    expect(screen.queryByTestId("turn-admission-retry-anyway")).not.toBeInTheDocument()
    expect(screen.getByTestId("turn-admission-check-status")).toBeInTheDocument()

    // 1) Host says original run is still running -> keep Retry blocked.
    mockQueryRunStatus.mockResolvedValueOnce({
      run: { runId: "rer_orig_1", chatSessionId: SID, agentId: "eac_1", state: "running", seq: 3 },
      activeRuns: [],
      pendingDecisions: [],
    })
    fireEvent.click(screen.getByTestId("turn-admission-check-status"))
    expect(await screen.findByText(/still executing on Host/i)).toBeInTheDocument()
    expect(mockQueryRunStatus).toHaveBeenCalledWith(
      expect.objectContaining({ origin: { kind: "remote", hostId: "original" } })
    )
    expect(screen.queryByTestId("turn-admission-retry")).not.toBeInTheDocument()
    expect(retryMock).not.toHaveBeenCalled()

    // 2) Host says original run is unknown (Host restarted) -> offers explicit "Run again anyway".
    mockQueryRunStatus.mockResolvedValueOnce({
      run: { runId: "rer_orig_1", chatSessionId: SID, agentId: "", state: "unknown", seq: 0 },
      activeRuns: [],
      pendingDecisions: [],
    })
    fireEvent.click(screen.getByTestId("turn-admission-check-status"))
    const retryAnyway = await screen.findByTestId("turn-admission-retry-anyway")
    fireEvent.click(retryAnyway)
    await waitFor(() => expect(mockClearPendingRun).toHaveBeenCalledWith(SID, "rer_orig_1"))
    expect(retryMock).toHaveBeenCalledWith(SID)
    expect(useChatStore.getState().sessions[SID].messages[0].metadata).not.toHaveProperty(
      "turnAdmission"
    )
    expect(mockPersistMessages).toHaveBeenCalledWith(
      SID,
      expect.objectContaining({ updateOnlyIds: ["u1"] })
    )

    // 3) Host says original run already completed -> clears badge, never retries.
    retryMock.mockClear()
    const completedMsg = userMessage("u2", { ...unknownMeta, runId: "rer_orig_2" })
    act(() => {
      seed([completedMsg])
    })
    rerender(<TurnAdmissionBadge message={completedMsg} sessionId={SID} />)
    // Switching message.id/runId resets previous outcomeProbe state automatically.
    expect(screen.queryByTestId("turn-admission-retry-anyway")).not.toBeInTheDocument()
    mockApplyRecoveredOutcome.mockClear()
    mockApplyRecoveredOutcome.mockImplementationOnce(async () => {
      useChatStore.getState().replaceSessionMessages(SID, [{ ...userMessage("u2"), metadata: {} }])
      return true
    })
    mockQueryRunStatus.mockResolvedValueOnce({
      run: {
        runId: "rer_orig_2",
        chatSessionId: SID,
        agentId: "eac_1",
        state: "completed",
        seq: 9,
        finalResponse: "Recovered answer",
      },
      activeRuns: [],
      pendingDecisions: [],
    })
    fireEvent.click(screen.getByTestId("turn-admission-check-status"))
    await waitFor(() => expect(mockClearPendingRun).toHaveBeenCalledWith(SID, "rer_orig_2"))
    expect(mockApplyRecoveredOutcome).toHaveBeenCalledWith(
      SID,
      expect.objectContaining({ runId: "rer_orig_2", finalResponse: "Recovered answer" })
    )
    const storedAfterComplete = useChatStore.getState().sessions[SID].messages[0]
    expect(storedAfterComplete.metadata).not.toHaveProperty("turnAdmission")
    expect(retryMock).not.toHaveBeenCalled()

    // 4) Host unreachable or outdated during check -> surfaces explicit "Run again anyway" instead of trapping user.
    const checkFailedMsg = userMessage("u3", { ...unknownMeta, runId: "rer_orig_3" })
    act(() => {
      seed([checkFailedMsg])
    })
    rerender(<TurnAdmissionBadge message={checkFailedMsg} sessionId={SID} />)
    mockQueryRunStatus.mockRejectedValueOnce(new Error("offline"))
    fireEvent.click(screen.getByTestId("turn-admission-check-status"))
    expect(await screen.findByTestId("turn-admission-retry-anyway")).toBeInTheDocument()
  })
})
