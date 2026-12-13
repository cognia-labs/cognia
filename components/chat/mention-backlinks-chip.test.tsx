/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

const loadBacklinksMock = jest.fn()
const loadMessageBacklinksMock = jest.fn()
jest.mock("@/lib/chat/mentions/backlinks", () => {
  const actual = jest.requireActual("@/lib/chat/mentions/backlinks")
  return {
    ...actual,
    loadBacklinks: (...args: unknown[]) => loadBacklinksMock(...args),
    loadMessageBacklinks: (...args: unknown[]) => loadMessageBacklinksMock(...args),
  }
})

const jumpMock = jest.fn()
jest.mock("@/lib/chat/cross-session-jump", () => ({
  jumpToSessionMessageOutcome: (...args: unknown[]) => jumpMock(...args),
}))

const focusMock = jest.fn()
jest.mock("@/lib/chat/focus-session", () => ({
  CHAT_ROUTE: "/",
  isOnChatRoute: (pathname: string | null) => (pathname ?? "/") === "/",
  focusSessionInItsWorkspace: (...args: unknown[]) => focusMock(...args),
}))

const pushMock = jest.fn()
let mockPathname = "/memory"
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
  usePathname: () => mockPathname,
}))

const trackEventMock = jest.fn()
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...args: unknown[]) => trackEventMock(...args),
}))

const toastErrorMock = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (m: string) => toastErrorMock(m) } }))

const indexListeners = new Set<() => void>()
jest.mock("@/lib/chat/search/indexer", () => ({
  onSearchIndexProgress: (listener: () => void) => {
    indexListeners.add(listener)
    return () => indexListeners.delete(listener)
  },
}))

import {
  CitedMessagesChip,
  MentionBacklinksChip,
  MentionBacklinksPanel,
} from "./mention-backlinks-chip"
import { entityBacklinkTarget } from "@/lib/chat/mentions/backlinks"

const target = entityBacklinkTarget("memory", "mem_1")

const group = (over = {}) => ({
  sessionId: "s1",
  sessionTitle: "Indexing work",
  messageId: "m1",
  createdAt: 1_000,
  count: 1,
  ...over,
})

beforeEach(() => {
  loadBacklinksMock.mockReset().mockResolvedValue({ groups: [], conversations: 0, total: 0 })
  loadMessageBacklinksMock
    .mockReset()
    .mockResolvedValue({ messages: [], cited: 0, turns: 0, conversations: 0 })
  jumpMock.mockReset().mockResolvedValue("landed")
  focusMock.mockReset().mockResolvedValue(undefined)
  pushMock.mockReset()
  toastErrorMock.mockReset()
  trackEventMock.mockReset()
  mockPathname = "/memory"
  indexListeners.clear()
})

/** A summary as `loadBacklinks` returns it: every conversation counted. */
const summaryOf = (groups: ReturnType<typeof group>[], total = groups.length) => ({
  groups,
  conversations: groups.length,
  total,
})

describe("MentionBacklinksChip", () => {
  // A provenance chip that costs nothing when there is nothing to say — the
  // rule the whole chat-header chip family follows.
  it("renders nothing for a record nothing has referenced", async () => {
    const { container } = render(<MentionBacklinksChip target={target} />)
    await waitFor(() => expect(loadBacklinksMock).toHaveBeenCalled())
    expect(container.firstChild).toBeNull()
  })

  it("counts the conversations, not the turns", async () => {
    loadBacklinksMock.mockResolvedValue(
      summaryOf([group(), group({ sessionId: "s2", count: 4 })], 5)
    )
    render(<MentionBacklinksChip target={target} />)
    const chip = await screen.findByTestId("mention-backlinks-chip")
    expect(chip.textContent).toContain('"count":2')
  })

  it("passes the excluded conversation through to the read", async () => {
    render(<MentionBacklinksChip target={target} excludeSessionId="s1" />)
    await waitFor(() =>
      expect(loadBacklinksMock).toHaveBeenCalledWith(
        { refKind: "entity", refId: "memory:mem_1" },
        { excludeSessionId: "s1" }
      )
    )
  })

  // It is an extra; failing loudly would be worse than not showing it.
  it("stays silent when the index cannot be read", async () => {
    loadBacklinksMock.mockRejectedValue(new Error("db closed"))
    const { container } = render(<MentionBacklinksChip target={target} />)
    await waitFor(() => expect(loadBacklinksMock).toHaveBeenCalled())
    expect(container.firstChild).toBeNull()
  })
})

describe("MentionBacklinksPanel", () => {
  it("renders nothing when there are no backlinks", async () => {
    const { container } = render(<MentionBacklinksPanel target={target} />)
    await waitFor(() => expect(loadBacklinksMock).toHaveBeenCalled())
    expect(container.firstChild).toBeNull()
  })

  it("lists each citing conversation", async () => {
    loadBacklinksMock.mockResolvedValue(
      summaryOf([group(), group({ sessionId: "s2", sessionTitle: "Other chat" })])
    )
    render(<MentionBacklinksPanel target={target} />)
    await waitFor(() => expect(screen.getAllByTestId("mention-backlink-row")).toHaveLength(2))
    expect(screen.getByText("Indexing work")).toBeInTheDocument()
  })

  it("says how many turns in a conversation cited it, when more than one did", async () => {
    loadBacklinksMock.mockResolvedValue(summaryOf([group({ count: 3 })], 3))
    render(<MentionBacklinksPanel target={target} />)
    const row = await screen.findByTestId("mention-backlink-row")
    expect(row.textContent).toContain('"count":3')
  })

  it("says nothing extra for a conversation that cited it once", async () => {
    loadBacklinksMock.mockResolvedValue(summaryOf([group({ count: 1 })]))
    render(<MentionBacklinksPanel target={target} />)
    const row = await screen.findByTestId("mention-backlink-row")
    expect(row.textContent).not.toContain("timesInConversation")
  })

  // The point of the list is to show what someone said about it — not to drop
  // you at the conversation's tail.
  it("lands on the exact citing turn", async () => {
    loadBacklinksMock.mockResolvedValue(summaryOf([group()]))
    render(<MentionBacklinksPanel target={target} />)
    fireEvent.click(await screen.findByTestId("mention-backlink-row"))
    await waitFor(() => expect(jumpMock).toHaveBeenCalledWith("s1", "m1", { align: "center" }))
    expect(toastErrorMock).not.toHaveBeenCalled()
    // G04: whether a citation could be traced back, by outcome only.
    await waitFor(() =>
      expect(trackEventMock).toHaveBeenCalledWith("chat.reference.jumped", {
        via: "backlink",
        outcome: "landed",
      })
    )
  })

  // The bug: from /memory or /issues the click only switched the store's
  // conversation and left the page where it was.
  it("follows the conversation into its workspace and comes to the chat page", async () => {
    loadBacklinksMock.mockResolvedValue(summaryOf([group()]))
    render(<MentionBacklinksPanel target={target} />)
    fireEvent.click(await screen.findByTestId("mention-backlink-row"))
    await waitFor(() => expect(jumpMock).toHaveBeenCalled())
    expect(focusMock).toHaveBeenCalledWith("s1")
    expect(pushMock).toHaveBeenCalledWith("/")
    expect(focusMock.mock.invocationCallOrder[0]).toBeLessThan(
      jumpMock.mock.invocationCallOrder[0]!
    )
  })

  it("stays on the chat page when it is already there", async () => {
    mockPathname = "/"
    loadBacklinksMock.mockResolvedValue(summaryOf([group()]))
    render(<MentionBacklinksPanel target={target} />)
    fireEvent.click(await screen.findByTestId("mention-backlink-row"))
    await waitFor(() => expect(jumpMock).toHaveBeenCalled())
    expect(pushMock).not.toHaveBeenCalled()
  })

  it.each([
    ["missing", "jumpMissing"],
    ["unavailable", "jumpUnavailable"],
  ])("says why a %s turn could not be shown", async (outcome, key) => {
    jumpMock.mockResolvedValue(outcome)
    loadBacklinksMock.mockResolvedValue(summaryOf([group()]))
    render(<MentionBacklinksPanel target={target} />)
    fireEvent.click(await screen.findByTestId("mention-backlink-row"))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(key))
  })

  it("says nothing when the person moved on before it landed", async () => {
    jumpMock.mockResolvedValue("left")
    loadBacklinksMock.mockResolvedValue(summaryOf([group()]))
    render(<MentionBacklinksPanel target={target} />)
    fireEvent.click(await screen.findByTestId("mention-backlink-row"))
    await waitFor(() => expect(jumpMock).toHaveBeenCalled())
    await act(async () => {})
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  // Counted after grouping, however many the list shows.
  it("counts every citing conversation, not only the listed ones", async () => {
    loadBacklinksMock.mockResolvedValue({ groups: [group()], conversations: 7, total: 9 })
    render(<MentionBacklinksPanel target={target} />)
    const panel = await screen.findByTestId("mention-backlinks-panel")
    expect(panel.textContent).toContain('"count":7')
  })

  // A citation indexed after the panel opened used to stay invisible until
  // the panel was opened again.
  it("re-reads when the index finishes a pass", async () => {
    render(<MentionBacklinksPanel target={target} />)
    await waitFor(() => expect(loadBacklinksMock).toHaveBeenCalledTimes(1))
    loadBacklinksMock.mockResolvedValue(summaryOf([group()]))
    act(() => {
      for (const listener of indexListeners) listener()
    })
    expect(await screen.findByTestId("mention-backlink-row")).toBeInTheDocument()
    expect(loadBacklinksMock).toHaveBeenCalledTimes(2)
  })

  it("re-reads when the target changes", async () => {
    const { rerender } = render(<MentionBacklinksPanel target={target} />)
    await waitFor(() => expect(loadBacklinksMock).toHaveBeenCalledTimes(1))
    rerender(<MentionBacklinksPanel target={entityBacklinkTarget("issue", "iss_1")} />)
    await waitFor(() => expect(loadBacklinksMock).toHaveBeenCalledTimes(2))
  })
})

describe("CitedMessagesChip", () => {
  const cited = {
    messages: [
      {
        messageId: "a1",
        title: "assistant: Use a write-through cache.",
        citedBy: summaryOf([group({ sessionId: "x", sessionTitle: "Caching review" })]),
      },
    ],
    cited: 1,
    turns: 1,
    conversations: 1,
  }

  it("renders nothing when no message was cited elsewhere", async () => {
    const { container } = render(<CitedMessagesChip sessionId="src" />)
    await waitFor(() => expect(loadMessageBacklinksMock).toHaveBeenCalledWith("src"))
    expect(container).toBeEmptyDOMElement()
  })

  it("counts the cited messages", async () => {
    loadMessageBacklinksMock.mockResolvedValue({ ...cited, cited: 4 })
    render(<CitedMessagesChip sessionId="src" />)
    expect(await screen.findByTestId("cited-messages-chip")).toHaveTextContent(
      'messagesChipLabel:{"count":4}'
    )
  })

  it("re-reads when the index finishes a pass", async () => {
    render(<CitedMessagesChip sessionId="src" />)
    await waitFor(() => expect(loadMessageBacklinksMock).toHaveBeenCalledTimes(1))
    loadMessageBacklinksMock.mockResolvedValue(cited)
    act(() => indexListeners.forEach((listener) => listener()))
    expect(await screen.findByTestId("cited-messages-chip")).toBeInTheDocument()
  })

  it("stays silent when the index cannot be read", async () => {
    loadMessageBacklinksMock.mockRejectedValue(new Error("db closed"))
    const { container } = render(<CitedMessagesChip sessionId="src" />)
    await waitFor(() => expect(loadMessageBacklinksMock).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })
})
