import { render, screen } from "@testing-library/react"
import type { UIMessage } from "ai"

import { CompanionTranscriptMessages } from "./companion-transcript-messages"

const mockPageTurn = jest.fn()
const mockTimeline: { items: unknown[]; revision: number | null } = { items: [], revision: null }
const mockLiveReply: { current: unknown } = { current: null }
const mockRefusedMessages: Array<{ id: string }> = []
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => mockRefusedMessages }))

const surfaceProps: Array<Record<string, unknown>> = []
// The message render context each surface render sees (D10).
const surfaceContexts: Array<Record<string, unknown>> = []
// Whether the rows could start the select-messages mode.
const surfaceSelectionHosts: unknown[] = []

jest.mock("./transcript-timeline-surface", () => ({
  TranscriptTimelineSurface: function TranscriptTimelineSurface(props: Record<string, unknown>) {
    const { useMessageRenderContext } = jest.requireActual(
      "./message-render-context"
    ) as typeof import("./message-render-context")
    const { useTranscriptSelectionHost } = jest.requireActual(
      "@/hooks/chat/use-transcript-selection"
    ) as typeof import("@/hooks/chat/use-transcript-selection")
    surfaceProps.push(props)
    surfaceContexts.push(useMessageRenderContext() as Record<string, unknown>)
    surfaceSelectionHosts.push(useTranscriptSelectionHost())
    return (
      <div data-testid="timeline-surface">
        <div data-msg-id="a1">done</div>
      </div>
    )
  },
}))

const toolbarProps: Array<{
  sessionId: string
  containerRef: { current: HTMLElement | null }
  allowAside?: boolean
}> = []
jest.mock("./message-selection-toolbar", () => ({
  MessageSelectionToolbar: (props: (typeof toolbarProps)[number]) => {
    toolbarProps.push(props)
    return null
  },
}))

let mockAsideIdentity: unknown = null
jest.mock("@/hooks/chat/use-session-aside-identity", () => ({
  useSessionAsideIdentity: () => mockAsideIdentity,
}))

jest.mock("./refused-host-messages", () => ({
  RefusedHostMessages: () => <aside aria-label="refused-messages" />,
}))

jest.mock("@/hooks/chat/session-media-provider", () => ({
  SessionMediaProvider: ({ children }: { children: React.ReactNode }) => children,
}))

jest.mock("@/hooks/chat/use-transcript-controller", () => ({
  useTranscriptController: () => ({
    snapshot: {
      items: mockTimeline.items,
      revision: mockTimeline.revision,
      expandedTurnKeys: new Set(),
      loadingTurnKeys: new Set(["turn:u1"]),
      hasMore: false,
      loading: false,
      loadingOlder: false,
      error: null,
    },
    getDetail: jest.fn(),
    expandTurn: jest.fn(),
    pageTurn: mockPageTurn,
    collapseTurn: jest.fn(),
    loadOlder: jest.fn(),
    retry: jest.fn(),
  }),
}))

jest.mock("@/hooks/chat/use-transcript-live-turn", () => ({
  useTranscriptLiveTurn: () => mockLiveReply.current,
}))

jest.mock("@/lib/data-hooks/context", () => ({ useCharacters: () => [] }))
jest.mock("@/hooks/data/use-stable-character-by-id", () => ({
  useStableCharacterById: () => new Map(),
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: jest.fn(), subscribe: jest.fn() },
}))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

const messages: UIMessage[] = [
  { id: "u1", role: "user", parts: [{ type: "text", text: "old" }] },
  { id: "a1", role: "assistant", parts: [{ type: "text", text: "done" }] },
  { id: "u2", role: "user", parts: [{ type: "text", text: "new" }] },
  { id: "a2", role: "assistant", parts: [{ type: "text", text: "typing" }] },
]

describe("<CompanionTranscriptMessages />", () => {
  it("keeps local refused messages mounted even while the confirmed transcript is idle", () => {
    render(
      <CompanionTranscriptMessages sessionId="s1" messages={[]} status="idle" onCopy={jest.fn()} />
    )
    expect(screen.getByRole("complementary", { name: "refused-messages" })).toBeVisible()
  })
  beforeEach(() => {
    surfaceProps.splice(0)
    surfaceContexts.splice(0)
    mockTimeline.items = []
    mockTimeline.revision = null
    mockLiveReply.current = null
    mockRefusedMessages.length = 0
  })

  it("does not present a refused legacy Host placeholder as a confirmed user message", () => {
    mockRefusedMessages.push({ id: "u2" })
    mockTimeline.items = [
      {
        kind: "completed-turn",
        itemKey: "turn:u2",
        turnKey: "turn:u2",
        revision: 1,
        detailRevision: 1,
        status: "completed",
        userMessages: [{ id: "u2", role: "user", text: "refused", createdAt: 1 }],
        collapsed: { exists: false, messageCount: 1, trailingCount: 0, mediaCount: 0 },
        startedAt: 1,
      },
    ]
    render(
      <CompanionTranscriptMessages sessionId="s1" messages={[]} status="idle" onCopy={jest.fn()} />
    )
    expect(surfaceProps[0]?.items).toEqual([])
  })

  const liveReply = (state: "streaming" | "settled") => ({
    sessionId: "s1",
    messageId: "assistant-x",
    replyTo: "u2",
    seq: 4,
    parts: [{ type: "text", text: "live words" }],
    state,
    stale: false,
  })

  it("p6e draws a member agent's live reply in place of the timeline's older copy", () => {
    mockTimeline.items = [
      {
        kind: "completed-turn",
        itemKey: "turn:u2",
        turnKey: "turn:u2",
        revision: 5,
        detailRevision: 5,
        status: "completed",
        userMessages: [{ id: "u2", role: "user", text: "new", createdAt: 1 }],
        finalResponse: { id: "assistant-x", role: "assistant", text: "live", createdAt: 2 },
        collapsed: { exists: true, messageCount: 2, trailingCount: 0, mediaCount: 0 },
        startedAt: 1,
      },
    ]
    mockLiveReply.current = liveReply("streaming")
    render(
      <CompanionTranscriptMessages
        sessionId="s1"
        messages={messages}
        status="streaming"
        onCopy={jest.fn()}
      />
    )
    const [turn] = surfaceProps[0]?.items as Array<Record<string, unknown>>
    expect(turn?.userMessages).toEqual([{ id: "u2", role: "user", text: "new", createdAt: 1 }])
    expect(turn?.finalResponse).toBeUndefined()
    expect(surfaceProps[0]?.liveMessages).toEqual([
      { id: "assistant-x", role: "assistant", parts: [{ type: "text", text: "live words" }] },
    ])
  })

  it("p6e keeps a finished live reply after the turn settles, and drops a streaming one", () => {
    mockLiveReply.current = liveReply("settled")
    render(
      <CompanionTranscriptMessages
        sessionId="s1"
        messages={messages}
        status="idle"
        onCopy={jest.fn()}
      />
    )
    // The timeline has not read this turn yet: the store's tail draws the user side.
    expect((surfaceProps[0]?.liveMessages as UIMessage[]).map((message) => message.id)).toEqual([
      "u2",
      "a2",
      "assistant-x",
    ])
    surfaceProps.splice(0)
    surfaceContexts.splice(0)
    // A reply still marked streaming once the Host says the turn ended is stale.
    mockLiveReply.current = liveReply("streaming")
    render(
      <CompanionTranscriptMessages
        sessionId="s1"
        messages={messages}
        status="idle"
        onCopy={jest.fn()}
      />
    )
    expect(surfaceProps[0]?.liveMessages).toEqual([])
  })

  it("keeps an external agent's reply on screen until the timeline has read it", () => {
    const external = messages.map((message) =>
      message.id === "a2" ? { ...message, metadata: { run: { providerId: "external" } } } : message
    )
    mockTimeline.revision = 1
    const props = { sessionId: "s1", messages: external, onCopy: jest.fn() }
    const { rerender } = render(<CompanionTranscriptMessages {...props} status="streaming" />)
    rerender(<CompanionTranscriptMessages {...props} status="idle" />)
    const drawn = () =>
      (surfaceProps.at(-1)?.liveMessages as UIMessage[]).map((message) => message.id)
    expect(drawn()).toEqual(["u2", "a2"])

    mockTimeline.items = [
      {
        kind: "completed-turn",
        itemKey: "turn:u2",
        turnKey: "turn:u2",
        revision: 2,
        detailRevision: 2,
        status: "completed",
        userMessages: [{ id: "u2", role: "user", text: "new", createdAt: 1 }],
        finalResponse: { id: "a2", role: "assistant", text: "typing", createdAt: 2 },
        collapsed: { exists: false, messageCount: 2, trailingCount: 0, mediaCount: 0 },
        startedAt: 1,
      },
    ]
    rerender(<CompanionTranscriptMessages {...props} messages={[...external]} status="idle" />)
    expect(drawn()).toEqual([])
    expect(surfaceProps.at(-1)?.items).toEqual(mockTimeline.items)
  })

  it("leaves AI rewrite actions absent when the conversation does not support them", () => {
    render(
      <CompanionTranscriptMessages
        sessionId="platform-session"
        messages={messages}
        status="idle"
        onCopy={jest.fn()}
      />
    )

    expect(surfaceContexts[0]?.onRegenerate).toBeUndefined()
    expect(surfaceContexts[0]?.onEditResend).toBeUndefined()
  })

  // D10: the capsule that acts on selected text reads the timeline's rows.
  it("acts on text selected in the timeline, and nothing outside it", () => {
    toolbarProps.length = 0
    render(
      <CompanionTranscriptMessages
        sessionId="s1"
        messages={messages}
        status="idle"
        onCopy={jest.fn()}
      />
    )
    const toolbar = toolbarProps.at(-1)!
    expect(toolbar.sessionId).toBe("s1")
    expect(toolbar.allowAside).toBe(true)
    const container = toolbar.containerRef.current!
    expect(container).toContainElement(screen.getByTestId("timeline-surface"))
    expect(container.querySelector('[data-msg-id="a1"]')).not.toBeNull()
    expect(container).not.toContainElement(screen.getByLabelText("refused-messages"))
  })

  it("offers no aside from a timeline that is an aside", () => {
    toolbarProps.length = 0
    mockAsideIdentity = { parentSessionId: "p" }
    try {
      render(
        <CompanionTranscriptMessages
          sessionId="aside"
          messages={messages}
          status="idle"
          onCopy={jest.fn()}
        />
      )
      expect(toolbarProps.at(-1)!.allowAside).toBe(false)
    } finally {
      mockAsideIdentity = null
    }
  })

  // Ticking whole messages needs their bodies, which a folded page does not
  // have here: the rows must not offer a mode nothing provides.
  it("offers no select-messages mode on the timeline", () => {
    surfaceSelectionHosts.length = 0
    render(
      <CompanionTranscriptMessages
        sessionId="s1"
        messages={messages}
        status="idle"
        onCopy={jest.fn()}
      />
    )
    expect(surfaceSelectionHosts.length).toBeGreaterThan(0)
    expect(surfaceSelectionHosts.every((host) => host === null)).toBe(true)
  })

  it("wires the bounded transcript surface with active-turn messages and local actions", () => {
    const onCopy = jest.fn()
    const onRegenerate = jest.fn()
    const onEditResend = jest.fn()

    render(
      <CompanionTranscriptMessages
        sessionId="s1"
        messages={messages}
        status="streaming"
        onCopy={onCopy}
        onRegenerate={onRegenerate}
        onEditResend={onEditResend}
        messageDisplayOverride={{ preset: "focused" }}
      />
    )

    expect(screen.getByTestId("timeline-surface")).toBeInTheDocument()
    ;(surfaceProps[0].onPageTurn as (key: string, direction: string) => void)("turn:u1", "next")
    expect(mockPageTurn).toHaveBeenCalledWith("turn:u1", "next")
    expect(surfaceProps[0].loadingTurnKeys).toEqual(new Set(["turn:u1"]))
    expect((surfaceProps[0]?.liveMessages as UIMessage[]).map((message) => message.id)).toEqual([
      "u2",
      "a2",
    ])
    const context = surfaceContexts[0]!
    expect(context).toMatchObject({
      onCopy,
      onRegenerate,
      onEditResend,
      messageDisplay: { preset: "focused" },
    })
    // Only rows in the synced tail may change.
    const canMutate = context.canMutate as (id: string, kind: string) => boolean
    expect(canMutate("a2", "edit")).toBe(true)
    expect(canMutate("not-synced", "edit")).toBe(false)
    expect(canMutate("not-synced", "row")).toBe(false)
  })
})
