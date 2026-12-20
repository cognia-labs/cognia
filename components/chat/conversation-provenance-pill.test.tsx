/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"
import type { BacklinkSummary, MessageBacklinkSummary } from "@/lib/chat/mentions/backlinks"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

const getSessionMock = jest.fn(async () => ({ id: "parent", title: "Original plan" }))
const listSessionBranchesMock = jest.fn(async () => [] as ChatSession[])
jest.mock("@/lib/db/sessions", () => ({
  __esModule: true,
  getSession: (...args: unknown[]) => getSessionMock(...(args as [])),
  listSessionBranches: (...args: unknown[]) => listSessionBranchesMock(...(args as [])),
}))

jest.mock("dexie-react-hooks", () => ({
  __esModule: true,
  useLiveQuery: (fn: () => unknown) => {
    const [value, setValue] = jest.requireActual("react").useState(undefined)
    jest.requireActual("react").useEffect(() => {
      void Promise.resolve(fn()).then(setValue)
    }, [])
    return value
  },
}))

const jumpToSessionMessageMock = jest.fn(async () => true)
jest.mock("@/lib/chat/cross-session-jump", () => ({
  __esModule: true,
  jumpToSessionMessage: (...args: unknown[]) => jumpToSessionMessageMock(...(args as [])),
}))

const openCitingTurnMock = jest.fn()
const mockUseBacklinks = jest.fn<BacklinkSummary, []>(() => ({
  total: 0,
  conversations: 0,
  groups: [],
}))
const mockUseMessageBacklinks = jest.fn<MessageBacklinkSummary, []>(() => ({
  cited: 0,
  turns: 0,
  conversations: 0,
  messages: [],
}))
jest.mock("@/components/chat/mention-backlinks-chip", () => ({
  __esModule: true,
  useBacklinks: () => mockUseBacklinks(),
  useMessageBacklinks: () => mockUseMessageBacklinks(),
  useOpenCitingTurn: () => openCitingTurnMock,
}))

jest.mock("@/components/chat/imported-origin-chip", () => ({
  __esModule: true,
  ImportedOriginChip: () => <span data-testid="imported-origin-stub">Imported</span>,
}))

jest.mock("@/components/chat/scheduled-origin-chip", () => ({
  __esModule: true,
  ScheduledOriginChip: () => <span data-testid="scheduled-origin-stub">Scheduled</span>,
}))

const toastErrorMock = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastErrorMock(...args) } }))

import { ConversationProvenancePill } from "./conversation-provenance-pill"
import { useChatStore } from "@/stores/chat"

function mkSession(extra: Partial<ChatSession> = {}): ChatSession {
  return {
    id: "sess_1",
    title: "Perf refactor",
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  } as ChatSession
}

beforeEach(() => {
  jest.clearAllMocks()
  getSessionMock.mockResolvedValue({ id: "parent", title: "Original plan" })
  listSessionBranchesMock.mockResolvedValue([])
  mockUseBacklinks.mockReturnValue({ total: 0, conversations: 0, groups: [] })
  mockUseMessageBacklinks.mockReturnValue({ cited: 0, turns: 0, conversations: 0, messages: [] })
  jumpToSessionMessageMock.mockResolvedValue(true)
  useChatStore.setState({ activeSessionId: "sess_1" })
})

describe("ConversationProvenancePill", () => {
  it("renders nothing for a plain conversation without provenance", () => {
    const { container } = render(<ConversationProvenancePill session={mkSession()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("handles legacy import:* sessions without importSource and only flags importDiverged (not importFrozen)", async () => {
    const { rerender } = render(
      <ConversationProvenancePill
        session={mkSession({ id: "import:legacy-1", importFrozen: true, importDiverged: false })}
      />
    )
    const pill = await screen.findByTestId("conversation-provenance-pill")
    expect(pill).toHaveTextContent('provenanceLabel:{"count":1}')
    expect(pill).not.toHaveAttribute("data-diverged")

    rerender(
      <ConversationProvenancePill
        session={mkSession({ id: "import:legacy-1", importDiverged: true })}
      />
    )
    const divergedPill = await screen.findByTestId("conversation-provenance-pill")
    expect(divergedPill).toHaveAttribute("data-diverged", "true")
    expect(divergedPill).toHaveAttribute("aria-label", 'provenanceDivergedAria:{"count":1}')
  })

  it("consolidates parent, children, backlinks, cited messages + citing turns, imported & scheduled origins", async () => {
    listSessionBranchesMock.mockResolvedValue([
      mkSession({ id: "child_1", title: "Branch A" }),
      mkSession({ id: "child_2", title: "Branch B" }),
    ])
    mockUseBacklinks.mockReturnValue({
      total: 2,
      conversations: 1,
      groups: [
        {
          sessionId: "other_1",
          messageId: "m_9",
          sessionTitle: "Release notes",
          count: 2,
          createdAt: 0,
        },
      ],
    })
    mockUseMessageBacklinks.mockReturnValue({
      cited: 1,
      turns: 1,
      conversations: 1,
      messages: [
        {
          messageId: "m_2",
          title: "Benchmark numbers",
          citedBy: {
            total: 1,
            conversations: 1,
            groups: [
              {
                sessionId: "citer_1",
                messageId: "m_citer_7",
                sessionTitle: "Perf postmortem",
                count: 1,
                createdAt: 0,
              },
            ],
          },
        },
      ],
    })

    render(
      <ConversationProvenancePill
        session={mkSession({
          parentSessionId: "parent",
          branchedFromMessageId: "m_anchor",
          importSource: "claude-code",
          importDiverged: true,
          origin: { kind: "scheduled-task", taskId: "t1", taskName: "Nightly", runId: "r1" },
        })}
      />
    )

    // 1 parent + 2 children + 1 imported + 1 scheduled + 1 backlink + 1 cited message = 7
    const pill = await screen.findByTestId("conversation-provenance-pill")
    expect(pill).toHaveTextContent('provenanceLabel:{"count":7}')
    expect(pill).toHaveAttribute("data-diverged", "true")

    fireEvent.click(pill)
    expect(screen.getByTestId("conversation-provenance-popover")).toBeInTheDocument()
    expect(screen.getByTestId("imported-origin-stub")).toBeInTheDocument()
    expect(screen.getByTestId("scheduled-origin-stub")).toBeInTheDocument()
    expect(screen.getAllByTestId("provenance-child-row")).toHaveLength(2)

    const parentRow = screen.getByTestId("provenance-parent-row")
    expect(parentRow).toHaveAttribute("aria-label", 'ariaLineage:{"title":"Original plan"}')

    // Jump to citing conversation under a cited message
    fireEvent.click(screen.getByTestId("provenance-cited-by-row"))
    expect(openCitingTurnMock).toHaveBeenCalledWith("citer_1", "m_citer_7")

    // Reopen and jump to parent anchor
    fireEvent.click(pill)
    fireEvent.click(screen.getByTestId("provenance-parent-row"))
    await waitFor(() => {
      expect(jumpToSessionMessageMock).toHaveBeenCalledWith("parent", "m_anchor", {
        align: "center",
      })
    })
  })

  it("handles missing parent anchor toast, parent switch without anchor, backlinks, and child branch switching", async () => {
    jumpToSessionMessageMock.mockResolvedValueOnce(false)
    listSessionBranchesMock.mockResolvedValue([mkSession({ id: "child_1", title: "Branch A" })])
    mockUseBacklinks.mockReturnValue({
      total: 1,
      conversations: 1,
      groups: [
        {
          sessionId: "ref_1",
          messageId: "m_5",
          sessionTitle: "Design review",
          count: 1,
          createdAt: 0,
        },
      ],
    })

    const { rerender } = render(
      <ConversationProvenancePill
        session={mkSession({ parentSessionId: "parent", branchedFromMessageId: "m_gone" })}
      />
    )
    fireEvent.click(await screen.findByTestId("conversation-provenance-pill"))
    fireEvent.click(screen.getByTestId("provenance-parent-row"))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("lineageAnchorMissing"))

    fireEvent.click(screen.getByTestId("conversation-provenance-pill"))
    fireEvent.click(screen.getByTestId("provenance-backlink-row"))
    expect(openCitingTurnMock).toHaveBeenCalledWith("ref_1", "m_5")

    fireEvent.click(screen.getByTestId("conversation-provenance-pill"))
    fireEvent.click(screen.getByTestId("provenance-child-row"))
    expect(useChatStore.getState().activeSessionId).toBe("child_1")

    // Parent without anchor switches active session directly
    rerender(<ConversationProvenancePill session={mkSession({ parentSessionId: "parent" })} />)
    fireEvent.click(await screen.findByTestId("conversation-provenance-pill"))
    fireEvent.click(screen.getByTestId("provenance-parent-row"))
    expect(useChatStore.getState().activeSessionId).toBe("parent")
  })
})
