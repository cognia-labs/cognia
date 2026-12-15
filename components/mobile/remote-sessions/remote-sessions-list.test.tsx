import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { sessionIndexChannel } from "@cognia/agent-config-types/host-state"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { RemoteSessionsList } from "./remote-sessions-list"

interface QueryState {
  data: Array<{ id: string; title?: string }> | null
  lastSyncedAt: number | null
  error: string | null
}

const queryState: QueryState = { data: null, lastSyncedAt: null, error: null }
const useDexieFirstQueryMock = jest.fn((_opts: unknown) => queryState)
jest.mock("@/hooks/data/use-dexie-first-query", () => ({
  useDexieFirstQuery: (opts: unknown) => useDexieFirstQueryMock(opts),
}))

jest.mock("@/hooks/use-runtime-snapshot", () => ({
  useRuntimeSnapshot: () => ({
    target: { id: "host-one" },
    host: { hostStateScope: { runtimeTargetId: "runtime-one" } },
  }),
}))

beforeEach(() => {
  queryState.data = null
  queryState.lastSyncedAt = null
  queryState.error = null
  useDexieFirstQueryMock.mockClear()
})

describe("<RemoteSessionsList />", () => {
  it("paginates and filters the mirror before taking the page, including Host turn status", async () => {
    const db = getDb()
    const rows = Array.from({ length: 51 }, (_, i) => ({
      id: "s" + i,
      title: "Session " + i,
      createdAt: i + 1,
      updatedAt: i + 1,
      ...(i === 0
        ? {
            runtimeRef: { kind: "external" as const, agentId: "codex" },
            workingDir: "/repo/unique",
            hostBinding: { origin: { kind: "remote" as const, hostId: "host-two" } },
          }
        : {}),
    }))
    await db.sessions.bulkPut(rows)
    const channel = sessionIndexChannel("runtime-one")
    await db.hostStateChannels.put({
      channel,
      revision: 1,
      hostGeneration: 1,
      hostSeq: 1,
      updatedAt: 1,
      digest: "d",
      state: {
        kind: "session-index",
        channel,
        revision: 1,
        sessions: [
          {
            sessionId: "s1",
            turn: "awaiting-decision",
            conversation: "present",
            revision: 1,
            transcriptRevision: 1,
          },
        ],
      },
    })
    const user = userEvent.setup()
    queryState.data = []
    const view = render(<RemoteSessionsList onSelect={jest.fn()} />)
    const refresh = async () => {
      const { query } = useDexieFirstQueryMock.mock.calls.at(-1)?.[0] as {
        query: () => Promise<NonNullable<QueryState["data"]>>
      }
      queryState.data = await query()
      view.rerender(<RemoteSessionsList onSelect={jest.fn()} />)
    }
    await refresh()
    expect(screen.queryByTestId("remote-session-row-s0")).not.toBeInTheDocument()
    await user.click(screen.getByTestId("remote-sessions-next"))
    await refresh()
    const row = screen.getByTestId("remote-session-row-s0")
    expect(row).toHaveTextContent("host-two")
    expect(row).toHaveTextContent("codex")
    expect(row).toHaveTextContent("/repo/unique")
    await user.type(screen.getByRole("searchbox"), "host-two")
    await refresh()
    expect(screen.getByTestId("remote-session-row-s0")).toBeInTheDocument()
    expect(screen.queryByTestId("remote-session-row-s1")).not.toBeInTheDocument()
    await user.clear(screen.getByRole("searchbox"))
    await user.selectOptions(screen.getByRole("combobox"), "awaiting-decision")
    await refresh()
    expect(screen.getByTestId("remote-session-row-s1")).toBeInTheDocument()
    expect(screen.queryByTestId("remote-session-row-s0")).not.toBeInTheDocument()
  })

  it("renders a row per session and fires onSelect on click", async () => {
    queryState.data = [
      { id: "s1", title: "Build feature" },
      { id: "s2", title: "Fix bug" },
    ]
    const onSelect = jest.fn()
    const user = userEvent.setup()
    render(<RemoteSessionsList onSelect={onSelect} />)

    const row = await screen.findByTestId("remote-session-row-s1")
    expect(screen.getByText("Build feature")).toBeInTheDocument()
    await user.click(row)
    expect(onSelect).toHaveBeenCalledWith("s1")
  })

  it("joins the sessions into one surface instead of a card per title", () => {
    // A card per session turned a list of one-line titles into a stack of
    // framed boxes, each eight pixels from the next.
    queryState.data = [
      { id: "s1", title: "Build feature" },
      { id: "s2", title: "Fix bug" },
    ]
    const { container } = render(<RemoteSessionsList onSelect={jest.fn()} />)
    expect(container.querySelector('[data-slot="card"]')).toBeNull()
    expect(screen.getByTestId("remote-session-row-s1").className).toMatch(/not-last:border-b/)
  })

  it("shows the empty state when there are no sessions", () => {
    queryState.data = []
    render(<RemoteSessionsList onSelect={jest.fn()} />)
    expect(screen.getByTestId("remote-sessions-empty")).toBeInTheDocument()
  })

  it("shows the loading state until the live query answers", () => {
    render(<RemoteSessionsList onSelect={jest.fn()} />)
    expect(screen.getByTestId("remote-sessions-loading")).toBeInTheDocument()
  })

  /**
   * The rows are local. A failed background pull must not replace them with
   * an error string, which is what the RPC-in-an-effect version did offline.
   */
  it("keeps the synced rows on screen and reports a failed pull beside them", () => {
    queryState.data = [{ id: "s1", title: "Build feature" }]
    queryState.error = "offline"
    render(<RemoteSessionsList onSelect={jest.fn()} />)
    expect(screen.getByTestId("remote-session-row-s1")).toBeInTheDocument()
    expect(screen.getByTestId("remote-sessions-error")).toHaveTextContent(/offline/)
  })

  it("reads the synced sessions table so the list paints from the local mirror", () => {
    queryState.data = []
    render(<RemoteSessionsList onSelect={jest.fn()} />)
    expect(useDexieFirstQueryMock).toHaveBeenCalledWith(
      expect.objectContaining({ table: "sessions" })
    )
  })
})
