import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { Character, PendingApproval } from "@cognia/agent-config-types"
import type { PetCardSession } from "@/hooks/pet/use-pet-card-session"
import { PetCardBridgeError } from "@/lib/pet/card/bridge"
import type { PetCardConversationState } from "@/lib/pet/card/protocol"

const transcript = {
  snapshot: {
    mode: "timeline",
    items: [] as unknown[],
    revision: 1 as number | null,
    loading: false,
    loadingOlder: false,
    hasMore: false,
    error: null,
    expandedTurnKeys: new Set<string>(),
    loadingTurnKeys: new Set<string>(),
  },
  getDetail: jest.fn(),
  pageTurn: jest.fn(),
  expandTurn: jest.fn(),
  collapseTurn: jest.fn(),
  loadOlder: jest.fn(),
  retry: jest.fn(),
}
jest.mock("@/hooks/chat/use-transcript-controller", () => ({
  useTranscriptController: () => transcript,
}))
jest.mock("@/hooks/chat/use-message-display", () => ({ useMessageDisplay: () => ({}) }))
jest.mock("@/hooks/chat/session-media-provider", () => ({
  SessionMediaProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
const renderContexts: unknown[] = []
jest.mock("@/components/chat/message-render-context", () => ({
  MessageRenderProvider: ({ value, children }: { value: unknown; children: React.ReactNode }) => {
    renderContexts.push(value)
    return <>{children}</>
  },
}))
jest.mock("@/components/chat/transcript-timeline-surface", () => ({
  TranscriptTimelineSurface: ({
    liveMessages,
    liveStatus,
  }: {
    liveMessages: { id: string }[]
    liveStatus: string
  }) => (
    <div data-testid="surface" data-status={liveStatus}>
      {liveMessages.map((message) => message.id).join(",")}
    </div>
  ),
}))
jest.mock("@/components/chat/decisions/pending-decision-surface", () => ({
  PendingDecisionSurface: ({
    onApprovalRespond,
    onDismiss,
    status,
  }: {
    onApprovalRespond: (decision: string) => void
    onDismiss: () => void
    status: string
  }) => (
    <div data-testid="decision" data-status={status}>
      <button type="button" onClick={() => onApprovalRespond("allow")}>
        allow
      </button>
      <button type="button" onClick={onDismiss}>
        dismiss
      </button>
    </div>
  ),
}))
const toast = { success: jest.fn(), warning: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  get toast() {
    return toast
  },
}))

import { PetCardConversation } from "./pet-card-conversation"

const pet = { id: "pet", name: "Pebble", avatarColor: "red", avatarEmoji: "🐾" } as Character

const state = (overrides: Partial<PetCardConversationState> = {}): PetCardConversationState => ({
  conversationId: "c1",
  status: "idle",
  errorMessage: null,
  queued: [],
  unread: { count: 0, readThrough: 0 },
  revision: 1,
  ...overrides,
})

function session(overrides: Partial<PetCardSession> = {}) {
  const request = jest.fn(async (kind: string) => {
    if (kind === "clear") return { conversationId: "c2", previousConversationKept: false }
    return {}
  })
  const value = {
    phase: "ready",
    attempt: 1,
    snapshot: null,
    state: state(),
    approvals: [],
    tail: [],
    request,
    source: {} as never,
    retry: jest.fn(),
    refresh: jest.fn(),
    reconcileTail: jest.fn(),
    ...overrides,
  } as unknown as PetCardSession
  return value
}

const renderCard = (value: PetCardSession) =>
  render(<PetCardConversation session={value} pet={pet} conversationId="c1" dndUntil={null} />)

beforeEach(() => {
  renderContexts.length = 0
  for (const fn of Object.values(toast)) fn.mockReset()
  transcript.snapshot.items = []
  transcript.snapshot.revision = 1
})

describe("PetCardConversation", () => {
  it("puts the window's buttons in its header and a notice under it", () => {
    render(
      <PetCardConversation
        session={session()}
        pet={pet}
        conversationId="c1"
        dndUntil={null}
        windowControls={<button type="button">window-controls</button>}
        notice={<p>a notice</p>}
      />
    )
    expect(screen.getByRole("button", { name: "window-controls" }).closest("header")).not.toBeNull()
    expect(screen.getByText("a notice").closest("header")).toBeNull()
  })

  it("greets an empty conversation and shows the pet's name and state", () => {
    renderCard(session())
    expect(screen.getByTestId("pet-card-name")).toHaveTextContent("Pebble")
    expect(screen.getByTestId("pet-card-status")).toHaveTextContent("Here")
    expect(screen.getByTestId("pet-card-empty")).toHaveTextContent("Say hello to Pebble.")
  })

  it("draws the transcript store-less, with the running turn below it", () => {
    renderCard(
      session({
        state: state({ status: "running" }),
        tail: [{ id: "m1", role: "assistant", parts: [] }],
      })
    )
    expect(screen.getByTestId("surface")).toHaveTextContent("m1")
    expect(screen.getByTestId("surface")).toHaveAttribute("data-status", "streaming")
    expect(screen.getByTestId("pet-card-status")).toHaveTextContent("Working…")
    expect(renderContexts.at(-1)).toMatchObject({ storeless: true, directCharacter: pet })
  })

  it("sends through the main window, showing the message until the timeline has it", async () => {
    const value = session()
    const { rerender } = renderCard(value)
    fireEvent.change(screen.getByTestId("pet-card-composer-input"), { target: { value: "hi" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-card-send"))
    })
    expect(value.request).toHaveBeenCalledWith(
      "send",
      expect.objectContaining({ conversationId: "c1", text: "hi" })
    )
    expect(screen.getByTestId("pet-card-pending-send")).toHaveTextContent("hi")
    transcript.snapshot.revision = 2
    rerender(<PetCardConversation session={value} pet={pet} conversationId="c1" dndUntil={null} />)
    await waitFor(() => expect(screen.queryByTestId("pet-card-pending-send")).toBeNull())
  })

  it("retries a send whose answer was lost under the same client request id", async () => {
    const request = jest
      .fn()
      .mockRejectedValueOnce(new PetCardBridgeError("timeout"))
      .mockResolvedValue({ accepted: true })
    renderCard(session({ request: request as never }))
    fireEvent.change(screen.getByTestId("pet-card-composer-input"), { target: { value: "hi" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-card-send"))
    })
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(request.mock.calls[0]![1].clientRequestId).toBe(
      request.mock.calls[1]![1].clientRequestId
    )
  })

  it("tells the person why a send was refused and gives the words back", async () => {
    const request = jest.fn().mockRejectedValue(new PetCardBridgeError("busy"))
    renderCard(session({ request: request as never }))
    const input = screen.getByTestId("pet-card-composer-input") as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: "hi" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-card-send"))
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Pebble is finishing a turn. Try again in a moment.")
    )
    expect(input.value).toBe("hi")
    expect(screen.queryByTestId("pet-card-pending-send")).toBeNull()
  })

  it("answers and dismisses approvals through the main window", async () => {
    const ask: PendingApproval = {
      requestId: "a1",
      sessionId: "c1",
      toolUseID: "t",
      toolName: "Bash",
      input: {},
    }
    const value = session({
      state: state({ status: "awaiting-approval" }),
      approvals: [ask, { ...ask, requestId: "a2" }, { ...ask, requestId: "a3" }],
    })
    renderCard(value)
    expect(screen.getByTestId("pet-card-status")).toHaveTextContent("Needs you")
    expect(screen.getByTestId("pet-card-approval-waiting")).toHaveTextContent("2 more are waiting")
    fireEvent.click(within(screen.getByTestId("pet-card-approval")).getByText("allow"))
    await waitFor(() =>
      expect(value.request).toHaveBeenCalledWith("approve", {
        conversationId: "c1",
        approvalRequestId: "a1",
        decision: "allow",
      })
    )
    fireEvent.click(within(screen.getByTestId("pet-card-approval")).getByText("dismiss"))
    expect(value.request).toHaveBeenCalledWith("dismissApproval", {
      conversationId: "c1",
      approvalRequestId: "a1",
    })
  })

  it("marks what it shows as read through the watermark", async () => {
    const value = session({ state: state({ unread: { count: 2, readThrough: 40 } }) })
    renderCard(value)
    await waitFor(() =>
      expect(value.request).toHaveBeenCalledWith("markRead", {
        conversationId: "c1",
        readThrough: 40,
      })
    )
  })

  it("stops the running turn", () => {
    const value = session({ state: state({ status: "running" }) })
    renderCard(value)
    fireEvent.click(screen.getByTestId("pet-card-stop"))
    expect(value.request).toHaveBeenCalledWith("abort", { conversationId: "c1" })
  })

  it("shows a failed turn and the queued follow-ups", () => {
    renderCard(
      session({
        state: state({
          status: "error",
          errorMessage: "Quota exceeded",
          queued: [{ id: "q", text: "and then?" }],
        }),
      })
    )
    expect(screen.getByTestId("pet-card-error")).toHaveTextContent("Quota exceeded")
    expect(screen.getByTestId("pet-card-queued")).toHaveTextContent("Queued: and then?")
  })

  it("clears the conversation after a confirmation and takes a fresh snapshot", async () => {
    const value = session()
    renderCard(value)
    fireEvent.pointerDown(screen.getByTestId("pet-card-menu"), { button: 0, pointerType: "mouse" })
    fireEvent.click(await screen.findByTestId("pet-card-clear"))
    fireEvent.click(await screen.findByTestId("pet-card-clear-confirm"))
    await waitFor(() =>
      expect(value.request).toHaveBeenCalledWith("clear", { conversationId: "c1", confirm: true })
    )
    await waitFor(() => expect(value.refresh).toHaveBeenCalled())
    expect(toast.success).toHaveBeenCalledWith("The conversation with Pebble is empty again.")
  })

  it("refreshes when the conversation changed under a request", async () => {
    const request = jest.fn().mockRejectedValue(new PetCardBridgeError("conversation-changed"))
    const value = session({ request: request as never, state: state({ status: "running" }) })
    renderCard(value)
    fireEvent.click(screen.getByTestId("pet-card-stop"))
    await waitFor(() => expect(value.refresh).toHaveBeenCalled())
  })
})
