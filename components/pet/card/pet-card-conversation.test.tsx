import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { Character, PendingApproval } from "@cognia/agent-config-types"
import type { PetCardSession } from "@/hooks/pet/use-pet-card-session"
import { PetCardBridgeError } from "@/lib/pet/card/bridge"
import { useChatViewportStore } from "@/stores/chat/chat-viewport-store"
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

const capturePetCardScreen = jest.fn()
jest.mock("@/lib/tauri/pet-card-window", () => ({
  capturePetCardScreen: () => capturePetCardScreen(),
}))
const startPetCardDictation = jest.fn()
jest.mock("@/lib/pet/card/dictation-client", () => ({
  PET_CARD_TRANSCRIPT_TIMEOUT_MS: 100_000,
  startPetCardDictation: (...args: unknown[]) => startPetCardDictation(...args),
}))
let dictated: React.ComponentProps<typeof import("./pet-card-dictation").PetCardDictation>
jest.mock("./pet-card-dictation", () => ({
  PetCardDictation: (props: typeof dictated) => {
    dictated = props
    return null
  },
}))

import { PetCardConversation } from "./pet-card-conversation"
import { NO_PET_ACTIVITY } from "@/lib/pet/activity/tray"
import type { PetCardCall, PetCardCallOptions } from "@/hooks/pet/use-pet-card-call"
import type { ReactNode } from "react"

const dictation = { source: "local", language: "en-US", ready: true, autoFormat: true } as const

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
    activity: NO_PET_ACTIVITY,
    tail: [],
    request,
    source: {} as never,
    retry: jest.fn(),
    refresh: jest.fn(),
    reconcileTail: jest.fn(),
    subscribeAttachments: jest.fn(() => () => {}),
    subscribeCall: () => () => {},
    subscribeDictation: jest.fn(() => () => {}),
    ...overrides,
  } as unknown as PetCardSession
  return value
}

let call: PetCardCall
let callOptions: PetCardCallOptions
jest.mock("@/hooks/pet/use-pet-card-call", () => ({
  usePetCardCall: (options: PetCardCallOptions) => {
    callOptions = options
    return call
  },
}))
jest.mock("./pet-card-call", () => ({
  PetCardCall: ({ approval, onOpenTasks }: { approval?: ReactNode; onOpenTasks(): void }) => (
    <div data-testid="pet-card-call">
      {approval}
      <button onClick={onOpenTasks}>tasks of the call</button>
    </div>
  ),
}))
beforeEach(() => {
  call = { active: false, start: jest.fn() } as unknown as PetCardCall
})

const card = (value: PetCardSession, focusRequest?: number) => (
  <PetCardConversation
    session={value}
    pet={pet}
    conversationId="c1"
    dndUntil={null}
    dictation={dictation}
    callAvailability="ready"
    focusRequest={focusRequest}
  />
)

const renderCard = (value: PetCardSession) => render(card(value))

beforeEach(() => {
  renderContexts.length = 0
  for (const fn of Object.values(toast)) fn.mockReset()
  transcript.snapshot.items = []
  transcript.snapshot.revision = 1
})

it("waits for the timeline and jumps to the selected message again on a repeated reveal", async () => {
  const request = jest
    .fn()
    .mockResolvedValueOnce({ messageId: "m1" })
    .mockResolvedValueOnce({ messageId: "m2" })
  const value = session({ request })
  const { rerender, unmount } = render(card(value, 1))
  expect(request).not.toHaveBeenCalled()
  const jump = jest.fn(async () => true)
  let remove: () => void = () => {}
  act(() => {
    remove = useChatViewportStore.getState().registerSessionAsyncJump("c1", jump)
  })
  try {
    await waitFor(() => expect(jump).toHaveBeenCalledWith("m1"))
    expect(request).toHaveBeenCalledWith("takeMessageTarget", { conversationId: "c1" })
    rerender(card(value, 2))
    await waitFor(() => expect(jump).toHaveBeenCalledWith("m2"))
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    unmount()
    remove()
  }
})

it("defers the selected message and its read watermark while a call covers the timeline", async () => {
  const request = jest.fn().mockResolvedValue({ messageId: "delivery" })
  const value = session({ request, state: state({ unread: { count: 1, readThrough: 40 } }) })
  const jump = jest.fn(async () => true)
  const remove = useChatViewportStore.getState().registerSessionAsyncJump("c1", jump)
  call = { ...call, active: true }
  const { rerender, unmount } = render(card(value, 1))
  try {
    expect(request).not.toHaveBeenCalled()
    call = { ...call, active: false }
    rerender(card(value, 1))
    await waitFor(() => expect(jump).toHaveBeenCalledWith("delivery"))
    expect(request).toHaveBeenCalledWith("markRead", { conversationId: "c1", readThrough: 40 })
  } finally {
    unmount()
    remove()
  }
})

it("keeps the latest selected message when a previous reveal answers late", async () => {
  const first = Promise.withResolvers<{ messageId: string }>()
  const request = jest
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ messageId: "new" })
  const value = session({ request })
  const jump = jest.fn(async () => true)
  const remove = useChatViewportStore.getState().registerSessionAsyncJump("c1", jump)
  const { rerender, unmount } = render(card(value, 1))
  try {
    rerender(card(value, 2))
    await waitFor(() => expect(jump).toHaveBeenCalledWith("new"))
    await act(async () => first.resolve({ messageId: "old" }))
    expect(jump).toHaveBeenCalledTimes(1)
  } finally {
    unmount()
    remove()
  }
})

it("retains a taken target while its timeline remounts", async () => {
  const target = Promise.withResolvers<{ messageId: string }>()
  const request = jest.fn().mockReturnValue(target.promise)
  const jump = jest.fn(async () => true)
  let remove = useChatViewportStore.getState().registerSessionAsyncJump("c1", jump)
  const { unmount } = render(card(session({ request }), 1))
  try {
    act(remove)
    await act(async () => target.resolve({ messageId: "chosen" }))
    expect(jump).not.toHaveBeenCalled()
    act(() => {
      remove = useChatViewportStore.getState().registerSessionAsyncJump("c1", jump)
    })
    await waitFor(() => expect(jump).toHaveBeenCalledWith("chosen"))
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    unmount()
    remove()
  }
})

describe("PetCardConversation", () => {
  it("puts the window's buttons in its header and a notice under it", () => {
    render(
      <PetCardConversation
        dictation={dictation}
        callAvailability="ready"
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
    rerender(
      <PetCardConversation
        session={value}
        pet={pet}
        conversationId="c1"
        dndUntil={null}
        dictation={dictation}
        callAvailability="ready"
      />
    )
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

  describe("with files", () => {
    const pdf = () => new File(["hello"], "a.pdf", { type: "application/pdf" })
    /** Stage one file, which the main window reports ready, then press Send. */
    const sendWithFile = async (request: jest.Mock, name = "a.pdf") => {
      renderCard(session({ request: request as never }))
      await act(async () => {
        fireEvent.change(screen.getByTestId("pet-card-file-input"), { target: { files: [pdf()] } })
      })
      await waitFor(() =>
        expect(screen.getByTestId("pet-card-attachment")).toHaveAttribute("data-status", "ready")
      )
      expect(screen.getByTestId("pet-card-attachment")).toHaveTextContent(name)
      await act(async () => {
        fireEvent.click(screen.getByTestId("pet-card-send"))
      })
    }
    const answering = (send: jest.Mock) =>
      jest.fn(async (kind: string, body: unknown) => {
        if (kind === "attachmentChunk") return { state: { status: "ready" } }
        if (kind === "send") return send(body)
        return {}
      })

    it("sends the prepared file, then unstages it", async () => {
      const send = jest.fn(async () => ({ accepted: true }))
      const request = answering(send)
      await sendWithFile(request)
      const { uploadId } = request.mock.calls.find(([kind]) => kind === "attachmentChunk")![1] as {
        uploadId: string
      }
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ text: "", attachments: [uploadId] })
      )
      expect(screen.getByTestId("pet-card-pending-send")).toHaveTextContent("1 file")
      await waitFor(() => expect(screen.queryByTestId("pet-card-attachment")).toBeNull())
    })

    it("hands the file over again when the main window lost it", async () => {
      const send = jest
        .fn()
        .mockRejectedValueOnce(new PetCardBridgeError("attachment-missing"))
        .mockResolvedValue({ accepted: true })
      const request = answering(send)
      await sendWithFile(request)
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
      expect(request.mock.calls.filter(([kind]) => kind === "attachmentChunk")).toHaveLength(2)
      expect(toast.error).not.toHaveBeenCalled()
    })

    it("asks before a large attachment goes, and keeps the file on a no", async () => {
      const send = jest.fn().mockRejectedValue(new PetCardBridgeError("attachments-large", "24000"))
      await sendWithFile(answering(send))
      expect(await screen.findByText(/24k tokens/)).toBeInTheDocument()
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
      })
      expect(send).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId("pet-card-attachment")).toBeInTheDocument()
      expect(screen.queryByTestId("pet-card-pending-send")).toBeNull()
    })

    it("sends a large attachment once confirmed", async () => {
      const send = jest
        .fn()
        .mockRejectedValueOnce(new PetCardBridgeError("attachments-large", "24000"))
        .mockResolvedValue({ accepted: true })
      await sendWithFile(answering(send))
      await act(async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Send anyway" }))
      })
      await waitFor(() =>
        expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ confirmedLarge: true }))
      )
    })

    it("does not send while a file cannot go, and says so", async () => {
      const request = jest.fn(async (kind: string) =>
        kind === "attachmentChunk" ? { state: { status: "rejected", reason: "parse-failed" } } : {}
      )
      renderCard(session({ request: request as never }))
      await act(async () => {
        fireEvent.change(screen.getByTestId("pet-card-file-input"), { target: { files: [pdf()] } })
      })
      expect(await screen.findByText("Couldn't parse this file")).toBeInTheDocument()
      await act(async () => {
        fireEvent.click(screen.getByTestId("pet-card-send"))
      })
      expect(toast.error).toHaveBeenCalled()
      expect(request.mock.calls.some(([kind]) => kind === "send")).toBe(false)
    })

    it("stages dropped files, leaves dragged text alone and names a refused recording", async () => {
      renderCard(session({ request: answering(jest.fn()) as never }))
      const card = screen.getByTestId("pet-card-conversation")
      fireEvent.dragEnter(card, { dataTransfer: { types: ["text/plain"] } })
      expect(screen.queryByTestId("pet-card-drop")).toBeNull()
      fireEvent.dragEnter(card, { dataTransfer: { types: ["Files"] } })
      expect(screen.getByTestId("pet-card-drop")).toBeInTheDocument()
      const files = [pdf(), new File(["x"], "memo.mp3", { type: "audio/mpeg" })]
      await act(async () => {
        fireEvent.drop(card, { dataTransfer: { types: ["Files"], files, items: [] } })
      })
      expect(screen.queryByTestId("pet-card-drop")).toBeNull()
      await waitFor(() => expect(screen.getAllByTestId("pet-card-attachment")).toHaveLength(1))
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("main window"))
    })
  })

  it("answers for the pet's own messages through the main window", async () => {
    const request = jest.fn(async (kind: string) =>
      kind === "watchTopic" ? { standing: "watching" } : {}
    )
    transcript.snapshot.items = [{}]
    renderCard(session({ request: request as never }))
    const { petCompanion } = renderContexts.at(-1) as {
      petCompanion: import("@/types/modules/ports/pet-companion").PetCompanionPort
    }
    petCompanion.openSettings("pushes")
    expect(request).toHaveBeenCalledWith("openInMain", { target: "pet-pushes" })
    await expect(petCompanion.topicStanding("x")).resolves.toBe("watching")
    petCompanion.openSettings("deliveries")
    expect(request).toHaveBeenCalledWith("openInMain", { target: "pet-deliveries" })
    const from = { kind: "plugin", id: "p", name: "P" } as const
    await petCompanion.openSource(from)
    await petCompanion.stopSource(from)
    expect(request).toHaveBeenCalledWith("deliverySource", { from, action: "open" })
    expect(request).toHaveBeenCalledWith("deliverySource", { from, action: "stop" })
    await petCompanion.answerTopic("x", true)
    expect(request).toHaveBeenLastCalledWith("watchTopic", { topic: "x", watch: true })
  })

  it("stages a screenshot, or says why there is none", async () => {
    const shot = new File(["x"], "screenshot-1.png", { type: "image/png" })
    capturePetCardScreen
      .mockResolvedValueOnce({ ok: true, file: shot })
      .mockResolvedValueOnce({ ok: false, reason: "permission" })
      .mockResolvedValueOnce({ ok: false, reason: "failed" })
    URL.createObjectURL = jest.fn(() => "blob:shot")
    URL.revokeObjectURL = jest.fn()
    renderCard(session())
    const press = () =>
      act(async () => {
        fireEvent.click(screen.getByTestId("pet-card-screenshot"))
      })
    await press()
    expect(await screen.findByTestId("pet-card-attachment")).toHaveTextContent("screenshot-1.png")
    await press()
    expect(toast.error).toHaveBeenLastCalledWith(expect.stringContaining("Screen Recording"))
    await press()
    expect(toast.error).toHaveBeenLastCalledWith("The screenshot didn't work. Try again.")
  })

  it("dictates and tidies through the main window", async () => {
    const request = jest
      .fn()
      .mockResolvedValueOnce({ text: "Hello." })
      .mockRejectedValueOnce(new PetCardBridgeError("dictation", "pii"))
    renderCard(session({ request: request as never }))
    const speech = { signal: new AbortController().signal } as never
    void dictated.start(speech)
    expect(startPetCardDictation).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "c1" }),
      speech
    )
    const input = screen.getByTestId("pet-card-composer-input") as HTMLTextAreaElement
    const dictate = async () => {
      act(() => dictated.onListeningChange(true))
      act(() => dictated.onTranscription("hello"))
      await act(async () => dictated.onEnd())
    }
    await dictate()
    expect(request).toHaveBeenCalledWith(
      "dictationFormat",
      { conversationId: "c1", text: "hello" },
      { timeoutMs: 100_000 }
    )
    expect(input.value).toBe("Hello.")
    await dictate()
    expect(toast.error).toHaveBeenCalled()
    expect(input.value).toContain("hello")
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

  describe("calling the pet", () => {
    it("starts a call, and says why one did not work", () => {
      renderCard(session())
      fireEvent.click(screen.getByRole("button", { name: "Call Pebble" }))
      expect(call.start).toHaveBeenCalled()
      callOptions.onFailed("busy")
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Another live voice call"))
      const retry = jest.fn()
      callOptions.onUnsaved(retry)
      const [, options] = toast.error.mock.lastCall!
      ;(options!.action as { onClick: () => void }).onClick()
      expect(retry).toHaveBeenCalled()
    })

    it("turns into the call, keeping the draft and the approval", () => {
      const approval = {
        requestId: "realtime-tool:t",
        sessionId: "c1",
        toolUseID: "t",
        toolName: "search",
        input: {},
      }
      call = { ...call, active: true }
      const request = jest.fn(async () => ({}))
      renderCard(session({ approvals: [approval] as never, request: request as never }))
      const view = screen.getByTestId("pet-card-call")
      expect(view).toContainElement(screen.getByTestId("pet-card-approval"))
      expect(screen.queryByTestId("pet-card-call-start")).toBeNull()
      fireEvent.click(screen.getByRole("button", { name: "tasks of the call" }))
      expect(request).toHaveBeenCalledWith("openInMain", { target: "call-tasks" })
      // Still there, only out of sight.
      expect(screen.getByRole("textbox", { hidden: true }).closest(".hidden")).not.toBeNull()
    })

    it.each([
      ["off", null],
      ["missing-credential", "Add an API key"],
    ] as const)("with live voice %s", (callAvailability, reason) => {
      render(
        <PetCardConversation
          session={session()}
          pet={pet}
          conversationId="c1"
          dndUntil={null}
          dictation={dictation}
          callAvailability={callAvailability}
        />
      )
      const button = screen.queryByTestId("pet-card-call-start")
      if (reason === null) {
        expect(button).toBeNull()
        return
      }
      expect(button).toHaveAttribute("aria-disabled", "true")
      fireEvent.click(button!)
      expect(call.start).not.toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining(reason))
    })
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
