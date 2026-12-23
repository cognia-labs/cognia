import { act, fireEvent, render as rtlRender, screen } from "@testing-library/react"
import type { ReactElement } from "react"
import { TooltipProvider } from "@/components/ui/tooltip"

import userEvent from "@testing-library/user-event"

import { RemoteSessionDetail } from "./remote-session-detail"
import {
  __resetRuntimeSnapshotForTesting,
  runtimeHostSnapshotFromManifest,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { buildLocalHostFeatureManifest } from "@/lib/platform/host-feature-manifest"
import { useConnectionState } from "@/hooks/companion/use-connection-state"
import type { RemoteSessionStream } from "@/hooks/data/use-remote-session-stream"
import type { ConnectionState } from "@/lib/tauri/transport-companion"

// `TooltipProvider` is mounted once by the app runtime; the follow-up control assumes it.
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TooltipProvider })

const messageDisplayMock = jest.fn((_override?: unknown) => ({
  preset: "balanced",
  motion: "restrained",
}))
const liveQueryMock = jest.fn((..._args: unknown[]): unknown => undefined)

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (...args: unknown[]) => liveQueryMock(...args),
}))
jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn() }))

const timelineSurfaceMock = jest.fn((..._args: unknown[]) => (
  <div data-testid="remote-timeline-surface" />
))
// The context each surface render sees, as its rows would read it.
const renderContexts: Array<Record<string, unknown>> = []
jest.mock("@/components/chat/transcript-timeline-surface", () => ({
  TranscriptTimelineSurface: function TranscriptTimelineSurface(props: unknown) {
    const { useMessageRenderContext } = jest.requireActual(
      "@/components/chat/message-render-context"
    ) as typeof import("@/components/chat/message-render-context")
    renderContexts.push(useMessageRenderContext() as Record<string, unknown>)
    return timelineSurfaceMock(props)
  },
}))

const alice = { id: "char_alice", name: "Alice", systemPrompt: "" }
const host = { id: "char_host", name: "Host agent", systemPrompt: "" }
jest.mock("@/lib/data-hooks/context", () => ({
  useCharacters: () => [alice],
  useCharacter: (id: string | null | undefined) => (id === "char_host" ? host : undefined),
}))

const refusedMock = jest.fn(() => ({ messages: [] as unknown[], hiddenIds: new Set<string>() }))
jest.mock("@/hooks/chat/use-refused-host-messages", () => ({
  useRefusedHostMessages: () => refusedMock(),
}))
jest.mock("@/components/chat/refused-host-messages", () => ({
  RefusedHostMessages: ({ messages }: { messages: Array<{ id: string }> }) => (
    <div data-testid="refused-host-messages">{messages.map((message) => message.id).join(",")}</div>
  ),
}))

const toastSuccess = jest.fn()
jest.mock("sonner", () => ({
  toast: Object.assign(jest.fn(), {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
  }),
}))

const transcriptControllerMock = jest.fn()
jest.mock("@/hooks/chat/use-transcript-controller", () => ({
  useTranscriptController: () => transcriptControllerMock(),
}))

// A member agent's live reply (P6e): the test plays the Host's frames.
const liveListeners = new Set<(frame: unknown) => void>()
jest.mock("@/lib/chat/transcript/source", () => ({
  createRemoteTranscriptSource: () => ({
    subscribeLive: (_sessionId: string, listener: (frame: unknown) => void) => {
      liveListeners.add(listener)
      return () => liveListeners.delete(listener)
    },
  }),
}))

const streamMock = jest.fn()
jest.mock("@/hooks/data/use-remote-session-stream", () => ({
  useRemoteSessionStream: (...args: unknown[]) => streamMock(...args),
}))

jest.mock("@/hooks/companion/use-connection-state", () => ({
  useConnectionState: jest.fn(() => null),
}))
jest.mock("@/hooks/chat/use-message-display", () => ({
  useMessageDisplay: (override: unknown) => messageDisplayMock(override),
}))

const changesPanelMock = jest.fn()
jest.mock("./session-changes-panel", () => ({
  SessionChangesPanel: (props: { sessionId: string }) => {
    changesPanelMock(props)
    return <div data-testid="session-changes-panel" />
  },
}))

const testsPanelMock = jest.fn()
jest.mock("./session-tests-panel", () => ({
  SessionTestsPanel: (props: { sessionId: string }) => {
    testsPanelMock(props)
    return <div data-testid="session-tests-panel" />
  },
}))

// The Router + Fusion run client is a dynamic import behind the host's answer;
// here it stands in for the outbound queue the run is written to.
const mockEnqueueFusionRun = jest.fn()
jest.mock("@/lib/router-fusion/api/companion-run-client", () => ({
  enqueueCompanionFusionRun: (...args: unknown[]) => mockEnqueueFusionRun(...args),
  readBackCompanionFusionRun: jest.fn(() => new Promise(() => undefined)),
  followCompanionFusionRun: jest.fn(() => new Promise(() => undefined)),
  cancelCompanionFusionRun: jest.fn(),
  companionRunSummaryOf: jest.fn(),
  companionRunAnswerOf: jest.fn(() => null),
}))

// The shell's OfflineBanner is the one connection report; the detail view no
// longer mounts a second copy of it under its own header. Mocked so a
// regression that re-adds it is caught below.
jest.mock("@/components/mobile/offline-banner", () => ({
  OfflineBanner: () => <div data-testid="offline-banner-stub" />,
}))

const connectionMock = useConnectionState as jest.MockedFunction<typeof useConnectionState>

function setConnection(state: ConnectionState | null) {
  connectionMock.mockReturnValue(state)
}

function baseStream(overrides: Partial<RemoteSessionStream> = {}): RemoteSessionStream {
  return {
    messages: [],
    status: "idle",
    pendingApproval: null,
    approvalsWaiting: 0,
    linkedDecision: null,
    dismissApproval: jest.fn(),
    canControl: true,
    attachDowngrade: null,
    sessionEnded: false,
    notFound: false,
    send: jest.fn().mockResolvedValue(undefined),
    steer: jest.fn().mockResolvedValue(true),
    regenerate: jest.fn().mockResolvedValue(undefined),
    editResend: jest.fn().mockResolvedValue(undefined),
    interrupt: jest.fn().mockResolvedValue(undefined),
    respond: jest.fn().mockResolvedValue(undefined),
    reconcileTranscript: jest.fn(),
    ...overrides,
  }
}

describe("<RemoteSessionDetail />", () => {
  beforeEach(() => {
    window.localStorage.clear()
    connectionMock.mockReturnValue(null)
    liveQueryMock.mockReturnValue(undefined)
    messageDisplayMock.mockClear()
    transcriptControllerMock.mockReturnValue({
      snapshot: {
        mode: "unknown",
        items: [],
        revision: 0,
        loading: false,
        loadingOlder: false,
        hasMore: false,
        expandedTurnKeys: new Set(),
        loadingTurnKeys: new Set(),
        error: null,
      },
      getDetail: jest.fn(),
      loadOlder: jest.fn(),
      expandTurn: jest.fn(),
      pageTurn: jest.fn(),
      collapseTurn: jest.fn(),
      retry: jest.fn(),
    })
  })

  it("uses the folded timeline", () => {
    transcriptControllerMock.mockReturnValue({
      snapshot: {
        mode: "timeline",
        items: [{ kind: "system", itemKey: "s" }],
        revision: 1,
        loading: false,
        loadingOlder: false,
        hasMore: false,
        expandedTurnKeys: new Set(),
        loadingTurnKeys: new Set(),
        error: null,
      },
      getDetail: jest.fn(),
      loadOlder: jest.fn(),
      expandTurn: jest.fn(),
      pageTurn: jest.fn(),
      collapseTurn: jest.fn(),
      retry: jest.fn(),
    })
    streamMock.mockReturnValue(baseStream())

    render(<RemoteSessionDetail sessionId="s1" />)

    expect(screen.getByTestId("remote-timeline-surface")).toBeInTheDocument()
    const props = timelineSurfaceMock.mock.calls.at(-1)?.[0] as { onPageTurn: (key: string, direction: string) => void }
    props.onPageTurn("turn:u1", "previous")
    expect(transcriptControllerMock().pageTurn).toHaveBeenCalledWith("turn:u1", "previous")
  })

  it("leaves the connection banner to the shell instead of mounting a second one", () => {
    streamMock.mockReturnValue(baseStream())
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.queryByTestId("offline-banner-stub")).not.toBeInTheDocument()
  })

  it("resolves a synced host session override when the remote session row is available", () => {
    liveQueryMock.mockReturnValue({ messageDisplayOverride: { preset: "inspector" } })
    streamMock.mockReturnValue(baseStream())

    render(<RemoteSessionDetail sessionId="s1" />)

    expect(messageDisplayMock).toHaveBeenCalledWith({ preset: "inspector" })
  })

  it("releases completed live messages after a timeline revision is rendered", () => {
    const reconcileTranscript = jest.fn()
    transcriptControllerMock.mockReturnValue({
      snapshot: {
        mode: "timeline",
        items: [],
        revision: 7,
        loading: false,
        loadingOlder: false,
        hasMore: false,
        expandedTurnKeys: new Set(),
        loadingTurnKeys: new Set(),
        error: null,
      },
      getDetail: jest.fn(),
      loadOlder: jest.fn(),
      expandTurn: jest.fn(),
      pageTurn: jest.fn(),
      collapseTurn: jest.fn(),
      retry: jest.fn(),
    })
    streamMock.mockReturnValue(baseStream({ reconcileTranscript }))

    render(<RemoteSessionDetail sessionId="s1" />)

    expect(reconcileTranscript).toHaveBeenCalledTimes(1)
  })

  it("renders streamed messages as the live turn of the timeline", () => {
    const messages = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "text", text: "hi there" },
          { type: "reasoning", text: "checking" },
        ],
      },
    ] as never
    transcriptControllerMock.mockReturnValue({
      snapshot: {
        mode: "timeline",
        items: [],
        revision: 1,
        loading: false,
        loadingOlder: false,
        hasMore: false,
        expandedTurnKeys: new Set(),
        loadingTurnKeys: new Set(),
        error: null,
      },
      getDetail: jest.fn(),
      loadOlder: jest.fn(),
      expandTurn: jest.fn(),
      pageTurn: jest.fn(),
      collapseTurn: jest.fn(),
      retry: jest.fn(),
    })
    streamMock.mockReturnValue(
      baseStream({
        messages,
        status: "streaming",
      })
    )
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-timeline-surface")).toBeInTheDocument()
    expect(timelineSurfaceMock.mock.calls.at(-1)?.[0]).toMatchObject({
      liveMessages: messages,
      liveStatus: "streaming",
    })
    expect(renderContexts.at(-1)).toMatchObject({
      messageDisplay: { preset: "balanced", motion: "restrained" },
    })
  })

  it("draws a member agent's live reply in place of the timeline's older copy (D12)", () => {
    const timelineSnapshot = (items: unknown[]) => ({
      snapshot: {
        mode: "timeline",
        items,
        revision: 3,
        loading: false,
        loadingOlder: false,
        hasMore: false,
        expandedTurnKeys: new Set(),
        loadingTurnKeys: new Set(),
        error: null,
      },
      getDetail: jest.fn(),
      loadOlder: jest.fn(),
      expandTurn: jest.fn(),
      pageTurn: jest.fn(),
      collapseTurn: jest.fn(),
      retry: jest.fn(),
    })
    transcriptControllerMock.mockReturnValue(
      timelineSnapshot([
        {
          kind: "completed-turn",
          itemKey: "turn:u1",
          turnKey: "turn:u1",
          revision: 3,
          detailRevision: 1,
          status: "completed",
          userMessages: [{ id: "u1", role: "user", text: "question", createdAt: 1 }],
          finalResponse: { id: "a1", role: "assistant", text: "partial", createdAt: 2 },
          collapsed: { exists: true, messageCount: 2, trailingCount: 0, mediaCount: 0 },
          startedAt: 1,
        },
      ])
    )
    streamMock.mockReturnValue(baseStream({ messages: [], status: "idle" }))
    render(<RemoteSessionDetail sessionId="s1" />)
    act(() => {
      for (const listener of liveListeners) {
        listener({
          sessionId: "s1",
          messageId: "a1",
          replyTo: "u1",
          seq: 1,
          base: 0,
          keyframe: true,
          state: "streaming",
          parts: [{ type: "text", text: "partial and more" }],
        })
      }
    })
    const props = timelineSurfaceMock.mock.calls.at(-1)?.[0] as {
      items: Array<{ finalResponse?: unknown; userMessages: unknown[] }>
      liveMessages: Array<{ id: string }>
      liveStatus: string
    }
    expect(props.liveMessages).toEqual([
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "partial and more" }] },
    ])
    expect(props.liveStatus).toBe("streaming")
    expect(props.items[0].finalResponse).toBeUndefined()
    expect(props.items[0].userMessages).toHaveLength(1)
  })

  it("draws the stream's in-flight turn once, not also from the timeline", () => {
    transcriptControllerMock.mockReturnValue({
      snapshot: {
        mode: "timeline",
        items: [
          {
            kind: "completed-turn",
            itemKey: "turn:u1",
            turnKey: "turn:u1",
            revision: 3,
            detailRevision: 1,
            status: "completed",
            userMessages: [{ id: "u1", role: "user", text: "question", createdAt: 1 }],
            finalResponse: { id: "a1", role: "assistant", text: "partial", createdAt: 2 },
            collapsed: { exists: true, messageCount: 2, trailingCount: 0, mediaCount: 0 },
            startedAt: 1,
          },
        ],
        revision: 3,
        loading: false,
        loadingOlder: false,
        hasMore: false,
        expandedTurnKeys: new Set(),
        loadingTurnKeys: new Set(),
        error: null,
      },
      getDetail: jest.fn(),
      loadOlder: jest.fn(),
      expandTurn: jest.fn(),
      pageTurn: jest.fn(),
      collapseTurn: jest.fn(),
      retry: jest.fn(),
    })
    const tail = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "question" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "partial, newer" }] },
    ]
    streamMock.mockReturnValue(baseStream({ messages: tail as never, status: "streaming" }))
    render(<RemoteSessionDetail sessionId="s1" />)
    const props = timelineSurfaceMock.mock.calls.at(-1)?.[0] as {
      items: unknown[]
      liveMessages: unknown[]
    }
    expect(props.items).toEqual([])
    expect(props.liveMessages).toBe(tail)
  })

  it.each(["host", "external"])("routes a %s follow-up to the original agent chat", (kind) => {
    liveQueryMock.mockReturnValue({ runtimeRef: { kind } })
    streamMock.mockReturnValue(baseStream())
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.queryByTestId("remote-composer-input")).not.toBeInTheDocument()
    expect(screen.getByRole("link")).toHaveAttribute("href", "/?session=s1")
  })

  it("uses the live attachment's owner even before the session mirror catches up", () => {
    liveQueryMock.mockReturnValue({ runtimeRef: { kind: "builtin", engine: "ai-sdk" } })
    streamMock.mockReturnValue(baseStream({ sourceHostAgent: true }))
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.queryByTestId("remote-composer-input")).not.toBeInTheDocument()
    expect(screen.getByTestId("remote-agent-on-source")).toBeInTheDocument()
  })

  it("does not send a desktop agent follow-up to another device's local agent", () => {
    liveQueryMock.mockReturnValue({ runtimeRef: { kind: "external", agentId: "local" } })
    streamMock.mockReturnValue(baseStream({ sourceHostAgent: true }))
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(screen.getByTestId("remote-agent-on-source")).toBeInTheDocument()
  })

  it("leaves an agent local to the source desktop under its control", () => {
    liveQueryMock.mockReturnValue({ sourceHostAgent: true })
    streamMock.mockReturnValue(baseStream())
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.queryByTestId("remote-composer-input")).not.toBeInTheDocument()
    expect(screen.getByTestId("remote-agent-on-source")).toBeInTheDocument()
  })

  it("sends a follow-up via the composer", async () => {
    const send = jest.fn().mockResolvedValue(undefined)
    streamMock.mockReturnValue(baseStream({ send }))
    const user = userEvent.setup()
    render(<RemoteSessionDetail sessionId="s1" />)
    await user.type(screen.getByTestId("remote-composer-input"), "do it")
    await user.click(screen.getByTestId("remote-send"))
    expect(send).toHaveBeenCalledWith("do it", [], expect.any(Object))
  })

  it("recalls previously sent follow-ups with ArrowUp/ArrowDown", async () => {
    const send = jest.fn().mockResolvedValue(undefined)
    streamMock.mockReturnValue(baseStream({ send }))
    const user = userEvent.setup()
    render(<RemoteSessionDetail sessionId="recall-1" />)
    const input = screen.getByTestId("remote-composer-input")
    await user.type(input, "first cmd{Enter}")
    await user.type(input, "second cmd{Enter}")
    expect(send).toHaveBeenCalledTimes(2)
    expect(input).toHaveValue("") // cleared after send

    await user.keyboard("{ArrowUp}")
    expect(input).toHaveValue("second cmd") // newest first
    await user.keyboard("{ArrowUp}")
    expect(input).toHaveValue("first cmd")
    await user.keyboard("{ArrowDown}")
    expect(input).toHaveValue("second cmd")
    await user.keyboard("{ArrowDown}") // past the newest → stashed (empty) draft
    expect(input).toHaveValue("")
  })

  it("shows the interrupt control while streaming", () => {
    streamMock.mockReturnValue(baseStream({ status: "streaming" }))
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-interrupt")).toBeInTheDocument()
    expect(screen.getByTestId("remote-streaming-badge")).toBeInTheDocument()
  })

  it("renders the approval card when a request is pending and controllable", () => {
    streamMock.mockReturnValue(
      baseStream({
        pendingApproval: {
          sessionId: "s1",
          requestId: "r1",
          toolUseID: "tu1",
          toolName: "bash",
          input: {},
        },
      })
    )
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-approval-card")).toBeInTheDocument()
  })

  it("dismisses an interrupted card through the stream, by its request", async () => {
    const dismissApproval = jest.fn()
    streamMock.mockReturnValue(
      baseStream({
        pendingApproval: {
          sessionId: "s1",
          requestId: "r-dead",
          toolUseID: "tu1",
          toolName: "bash",
          input: {},
          status: "interrupted",
        },
        approvalsWaiting: 1,
        dismissApproval,
      })
    )
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-approval-waiting-behind")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /dismiss/i }))
    expect(dismissApproval).toHaveBeenCalledWith("r-dead")
  })

  // Hiding the card from an observer made a run blocked on a decision look
  // idle. They see it, redacted and without the buttons only control gets.
  it("shows an observer the pending decision without a way to answer it", () => {
    streamMock.mockReturnValue(
      baseStream({
        canControl: false,
        pendingApproval: {
          sessionId: "s1",
          requestId: "r1",
          toolUseID: "tu1",
          toolName: "bash",
          input: {},
        },
      })
    )
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-approval-card")).toBeInTheDocument()
    expect(screen.queryByTestId("decision-allow")).not.toBeInTheDocument()
    expect(screen.queryByTestId("decision-deny")).not.toBeInTheDocument()
  })

  it("drops a pending decision once the session has ended", () => {
    streamMock.mockReturnValue(
      baseStream({
        sessionEnded: true,
        pendingApproval: {
          sessionId: "s1",
          requestId: "r1",
          toolUseID: "tu1",
          toolName: "bash",
          input: {},
        },
      })
    )
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.queryByTestId("remote-approval-card")).not.toBeInTheDocument()
  })

  // jsdom does no layout, so this pins the classes that let the badges drop
  // to a second line on a phone instead of running off the edge.
  it("lets the header's badges wrap rather than overflow", () => {
    streamMock.mockReturnValue(
      baseStream({ canControl: false, attachDowngrade: "missing-capability" })
    )
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-session-header")).toHaveClass("flex-wrap")
    expect(screen.getByTestId("remote-observe-only")).toHaveClass("whitespace-normal")
  })

  it("hides the composer and shows observe-only when control is denied", () => {
    streamMock.mockReturnValue(baseStream({ canControl: false }))
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.queryByTestId("remote-composer-input")).not.toBeInTheDocument()
    expect(screen.getByTestId("remote-observe-only")).toHaveTextContent(
      "Observe only"
    )
  })

  /**
   * The two reasons need different actions from the user: a missing grant stays
   * until someone turns remote control on for this device, while a stream that
   * has not caught up clears itself on reconnect. An undifferentiated
   * "Observe only" tells them to do nothing in both cases.
   */
  it("says why the session is read-only when the host reported a reason", () => {
    streamMock.mockReturnValue(
      baseStream({ canControl: false, attachDowngrade: "missing-capability" })
    )
    const { unmount } = render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-observe-only")).toHaveTextContent(
      "Observe only — remote control is off for this device"
    )
    unmount()

    streamMock.mockReturnValue(
      baseStream({ canControl: false, attachDowngrade: "event-plane-not-ready" })
    )
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-observe-only")).toHaveTextContent(
      "Observe only — reconnecting to the session"
    )
  })

  it("locks the composer and shows an ended notice when the session ends", () => {
    streamMock.mockReturnValue(baseStream({ sessionEnded: true }))
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-session-ended")).toBeInTheDocument()
    expect(screen.getByTestId("remote-ended-badge")).toBeInTheDocument()
    expect(screen.queryByTestId("remote-composer-input")).not.toBeInTheDocument()
  })

  it("shows a not-found notice when the session no longer exists", () => {
    streamMock.mockReturnValue(baseStream({ notFound: true, canControl: false }))
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-session-not-found")).toBeInTheDocument()
    expect(screen.queryByTestId("remote-composer-input")).not.toBeInTheDocument()
  })

  it("renders the connection pill from the transport state", () => {
    setConnection("reconnecting")
    streamMock.mockReturnValue(baseStream())
    render(<RemoteSessionDetail sessionId="s1" />)
    const pill = screen.getByTestId("remote-connection-pill")
    expect(pill).toHaveAttribute("data-state", "reconnecting")
  })

  it("disables sending while the transport is offline/reconnecting", () => {
    setConnection("offline")
    streamMock.mockReturnValue(baseStream())
    render(<RemoteSessionDetail sessionId="s1" />)
    expect(screen.getByTestId("remote-send")).toBeDisabled()
    expect(screen.getByTestId("remote-offline-hint")).toBeInTheDocument()
  })

  describe("a decision a notification named", () => {
    const pending = {
      sessionId: "s1",
      requestId: "r1",
      toolUseID: "tu1",
      toolName: "bash",
      input: {},
    }

    it("marks the ask it named and asks the stream for it", () => {
      streamMock.mockReturnValue(
        baseStream({ pendingApproval: pending, linkedDecision: "waiting" })
      )
      render(<RemoteSessionDetail sessionId="s1" decisionId="r1" />)
      expect(streamMock).toHaveBeenLastCalledWith("s1", { decisionId: "r1" })
      expect(screen.getByTestId("remote-approval-linked")).toBeInTheDocument()
      expect(screen.queryByTestId("remote-linked-decision")).not.toBeInTheDocument()
    })

    it.each([
      ["settled", "The request in this notification was already handled or timed out."],
      [
        "unconfirmed",
        "The request in this notification isn't here. It may have been handled or timed out, or this device may not have received it.",
      ],
    ] as const)("says when it is %s, and never marks the next ask as it", (state, text) => {
      streamMock.mockReturnValue(baseStream({ pendingApproval: pending, linkedDecision: state }))
      render(<RemoteSessionDetail sessionId="s1" decisionId="r-gone" />)
      expect(screen.getByTestId("remote-linked-decision")).toHaveTextContent(text)
      expect(screen.getByTestId("remote-approval-card")).toBeInTheDocument()
      expect(screen.queryByTestId("remote-approval-linked")).not.toBeInTheDocument()
    })

    it.each([
      ["checking", {}],
      ["answered", {}],
      ["settled", { sessionEnded: true }],
      ["settled", { notFound: true }],
    ] as const)("adds nothing while %s with %j", (state, over) => {
      streamMock.mockReturnValue(baseStream({ linkedDecision: state, ...over }))
      render(<RemoteSessionDetail sessionId="s1" decisionId="r1" />)
      expect(screen.queryByTestId("remote-linked-decision")).not.toBeInTheDocument()
    })
  })

  describe("tabs", () => {
    beforeEach(() => {
      changesPanelMock.mockClear()
      testsPanelMock.mockClear()
    })

    it("opens on the transcript and mounts neither work tab", () => {
      streamMock.mockReturnValue(baseStream())
      render(<RemoteSessionDetail sessionId="s1" />)

      expect(screen.getByTestId("remote-session-tabs")).toBeInTheDocument()
      expect(screen.getByRole("tab", { name: "Transcript" })).toHaveAttribute(
        "aria-selected",
        "true"
      )
      // Radix unmounts inactive tabs, which is what keeps Changes from firing
      // three companion RPCs on every session open.
      expect(changesPanelMock).not.toHaveBeenCalled()
      expect(testsPanelMock).not.toHaveBeenCalled()
    })

    it("mounts the changes panel for this session when its tab is opened", async () => {
      const user = userEvent.setup()
      streamMock.mockReturnValue(baseStream())
      render(<RemoteSessionDetail sessionId="s1" />)

      await user.click(screen.getByRole("tab", { name: "Changes" }))

      expect(screen.getByTestId("session-changes-panel")).toBeInTheDocument()
      expect(changesPanelMock).toHaveBeenCalledWith({ sessionId: "s1" })
      expect(testsPanelMock).not.toHaveBeenCalled()
    })

    it("mounts the tests panel for this session when its tab is opened", async () => {
      const user = userEvent.setup()
      streamMock.mockReturnValue(baseStream())
      render(<RemoteSessionDetail sessionId="s1" />)

      await user.click(screen.getByRole("tab", { name: "Tests" }))

      expect(screen.getByTestId("session-tests-panel")).toBeInTheDocument()
      expect(testsPanelMock).toHaveBeenCalledWith({ sessionId: "s1" })
    })

    it("keeps a pending approval and the composer visible on every tab", async () => {
      const user = userEvent.setup()
      streamMock.mockReturnValue(
        baseStream({
          pendingApproval: {
            sessionId: "s1",
            requestId: "r1",
            toolUseID: "tu1",
            toolName: "bash",
            input: {},
          },
        })
      )
      render(<RemoteSessionDetail sessionId="s1" />)

      await user.click(screen.getByRole("tab", { name: "Changes" }))

      // An approval blocks the session, not the transcript — burying it behind
      // a tab would strand the run waiting on a prompt nobody can see.
      expect(screen.getByTestId("remote-approval-card")).toBeInTheDocument()
      expect(screen.getByTestId("remote-composer-input")).toBeInTheDocument()
    })

    it("opens the linked tab on the linked run, then leaves the tab to the person", async () => {
      const user = userEvent.setup()
      streamMock.mockReturnValue(baseStream())
      const view = render(
        <RemoteSessionDetail sessionId="s1" linkedTab="changes" executionRunId="exec-1" />
      )
      expect(changesPanelMock).toHaveBeenLastCalledWith({
        sessionId: "s1",
        executionRunId: "exec-1",
      })

      await user.click(screen.getByRole("tab", { name: "Tests" }))
      view.rerender(
        <RemoteSessionDetail sessionId="s1" linkedTab="changes" executionRunId="exec-1" />
      )
      expect(screen.getByTestId("session-tests-panel")).toBeInTheDocument()

      view.rerender(
        <RemoteSessionDetail sessionId="s1" linkedTab="changes" executionRunId="exec-2" />
      )
      expect(changesPanelMock).toHaveBeenLastCalledWith({
        sessionId: "s1",
        executionRunId: "exec-2",
      })
    })

    it("offers no tabs at all when the session no longer exists", () => {
      streamMock.mockReturnValue(baseStream({ notFound: true, canControl: false }))
      render(<RemoteSessionDetail sessionId="s1" />)

      expect(screen.queryByTestId("remote-session-tabs")).not.toBeInTheDocument()
      expect(screen.getByTestId("remote-session-not-found")).toBeInTheDocument()
    })
  })

  // ADR-0188 D25: the host's manifest decides whether this screen offers a
  // Router + Fusion run, and a run started from the composer shows up here.
  describe("Router + Fusion runs", () => {
    function hostSays(operationHealth: Record<string, { healthy: boolean; reason?: string }>) {
      setRuntimeSnapshot({
        target: null,
        vaultState: "unlocked",
        connectionState: "online",
        host: runtimeHostSnapshotFromManifest(
          buildLocalHostFeatureManifest({
            platform: "tauri",
            deviceGrants: ["host.observe", "agent.run"],
            operationHealth,
          })
        ),
      })
    }

    beforeEach(() => {
      streamMock.mockReturnValue(baseStream())
      mockEnqueueFusionRun.mockReset()
    })

    afterEach(() => {
      __resetRuntimeSnapshotForTesting()
    })

    it("offers no run while the host's companion switch is off", () => {
      hostSays({
        execution_run_create: { healthy: false, reason: "ROUTER_FUSION_DISABLED" },
        execution_run_get: { healthy: false, reason: "ROUTER_FUSION_DISABLED" },
        execution_run_events: { healthy: false, reason: "ROUTER_FUSION_DISABLED" },
      })
      render(<RemoteSessionDetail sessionId="s1" />)
      expect(screen.getByTestId("remote-composer-input")).toBeInTheDocument()
      expect(screen.queryByTestId("companion-fusion-mode")).toBeNull()
    })

    it("queues a Panel run from the composer and shows it on this screen", async () => {
      const user = userEvent.setup()
      hostSays({})
      mockEnqueueFusionRun.mockImplementation(async (input: { sessionId: string }) => ({
        rowId: "row-1",
        idempotencyKey: "companion-run:k",
        payload: {},
        mode: "panel",
        sessionId: input.sessionId,
        createdAt: 1,
      }))
      const stream = baseStream()
      streamMock.mockReturnValue(stream)
      render(<RemoteSessionDetail sessionId="s1" />)

      await user.click(screen.getByTestId("companion-fusion-mode"))
      await user.click(await screen.findByTestId("companion-fusion-mode-panel"))
      await user.type(screen.getByTestId("remote-composer-input"), "compare the two plans")
      await user.click(screen.getByTestId("remote-send"))

      expect(await screen.findByTestId("companion-fusion-run")).toHaveAttribute(
        "data-stage",
        "queued"
      )
      expect(mockEnqueueFusionRun).toHaveBeenCalledWith({
        sessionId: "s1",
        text: "compare the two plans",
        mode: "panel",
        label: "Router + Fusion Panel run",
      })
      expect(stream.send).not.toHaveBeenCalled()
    })
  })

  describe("message render context (D10)", () => {
    const timeline = (items: unknown[] = []) => ({
      ...transcriptControllerMock(),
      snapshot: { ...transcriptControllerMock().snapshot, mode: "timeline", items },
    })

    it("gives the rows the chat's characters, copy feedback and long-press sheet", async () => {
      liveQueryMock.mockReturnValue({ characterId: "char_host" })
      transcriptControllerMock.mockReturnValue(timeline([{ itemKey: "a" }]))
      streamMock.mockReturnValue(baseStream({ status: "idle" }))
      renderContexts.length = 0
      render(<RemoteSessionDetail sessionId="s1" />)

      const context = renderContexts.at(-1)!
      expect((context.characterById as Map<string, unknown>).get("char_alice")).toBe(alice)
      expect(context.directCharacter).toBe(host)
      const { MessageActionSheet } = jest.requireActual(
        "@/components/mobile/chat/message-action-sheet"
      ) as typeof import("@/components/mobile/chat/message-action-sheet")
      expect(context.actionSheet).toBe(MessageActionSheet)
      ;(context.onCopy as () => void)()
      expect(toastSuccess).toHaveBeenCalled()
      // No Host that branches turns is paired: not offered, not inert.
      expect(context.onRegenerate).toBeUndefined()
      expect(context.onEditResend).toBeUndefined()
      // The transcript is the Host's: nothing that writes it locally is offered.
      expect([...(context.allowedCommands as Set<string>)].sort()).toEqual(
        ["bookmark", "copy", "readAloud", "selectText", "share", "shareCard"].sort()
      )
    })

    describe("with a Host that branches turns", () => {
      beforeEach(() => {
        setRuntimeSnapshot({
          target: null,
          vaultState: "unlocked",
          connectionState: "online",
          host: runtimeHostSnapshotFromManifest(
            buildLocalHostFeatureManifest({
              platform: "tauri",
              deviceGrants: ["host.observe", "agent.run"],
            })
          ),
        })
      })
      afterEach(() => {
        __resetRuntimeSnapshotForTesting()
      })

      const turn = (question: string, text: string) => ({
        kind: "completed-turn",
        itemKey: `turn:${question}`,
        turnKey: `turn:${question}`,
        revision: 1,
        detailRevision: 1,
        status: "completed",
        userMessages: [{ id: question, role: "user", text, createdAt: 1 }],
        collapsed: { exists: false, messageCount: 2, trailingCount: 0, mediaCount: 0 },
        startedAt: 1,
      })

      it("runs edit, resend and regenerate on the Host against the last question", async () => {
        transcriptControllerMock.mockReturnValue(
          timeline([turn("u1", "first"), turn("u2", "second")])
        )
        const stream = baseStream({ status: "idle" })
        streamMock.mockReturnValue(stream)
        renderContexts.length = 0
        render(<RemoteSessionDetail sessionId="s1" />)

        const context = renderContexts.at(-1)!
        expect([...(context.allowedCommands as Set<string>)]).toEqual(
          expect.arrayContaining(["edit", "resend", "regenerate"])
        )
        await act(async () => {
          await (context.onRegenerate as () => Promise<void>)()
        })
        expect(stream.regenerate).toHaveBeenCalledWith({ id: "u2", text: "second" })
        expect(context.onEditResend).toBe(stream.editResend)
      })

      it("offers neither to a device that does not control the conversation", () => {
        transcriptControllerMock.mockReturnValue(timeline([turn("u1", "first")]))
        streamMock.mockReturnValue(baseStream({ canControl: false }))
        renderContexts.length = 0
        render(<RemoteSessionDetail sessionId="s1" />)

        const context = renderContexts.at(-1)!
        expect(context.onRegenerate).toBeUndefined()
        expect(context.onEditResend).toBeUndefined()
        expect(context.allowedCommands as Set<string>).not.toContain("regenerate")
      })
    })

    it("keeps refused sends beside the timeline and out of it", () => {
      const turn = (id: string) => ({
        kind: "completed-turn",
        itemKey: id,
        turnKey: id,
        userMessages: [{ id: `m-${id}`, role: "user", text: id, createdAt: 1 }],
      })
      transcriptControllerMock.mockReturnValue(timeline([turn("kept"), turn("refused")]))
      streamMock.mockReturnValue(baseStream({ status: "idle" }))
      refusedMock.mockReturnValue({
        messages: [{ id: "host-state-refused:x" }],
        hiddenIds: new Set(["m-refused"]),
      })
      render(<RemoteSessionDetail sessionId="s1" />)
      expect(screen.getByTestId("refused-host-messages")).toHaveTextContent("host-state-refused:x")
      const props = timelineSurfaceMock.mock.calls.at(-1)?.[0] as { items: Array<{ itemKey: string }> }
      expect(props.items.map((item) => item.itemKey)).toEqual(["kept"])
      refusedMock.mockReturnValue({ messages: [], hiddenIds: new Set() })
    })
  })
})
