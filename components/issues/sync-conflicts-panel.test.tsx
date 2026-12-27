/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

const mockList = jest.fn(async (): Promise<unknown[]> => [])
const mockResolve = jest.fn(async (..._a: unknown[]): Promise<unknown> => ({ status: "resolved" }))
const mockWaiting = jest.fn(async (): Promise<unknown[]> => [])
jest.mock("@/lib/issues/sync/conflicts", () => ({
  listWorkspaceSyncConflicts: (...a: unknown[]) => mockList(...(a as [])),
  listWaitingRemoteChanges: () => mockWaiting(),
  resolveSyncConflict: (...a: unknown[]) => mockResolve(...a),
}))
jest.mock("@/hooks/data", () => ({
  useClientLiveQuery: (query: () => Promise<unknown>, _deps: unknown[], initial: unknown) => {
    const React = jest.requireActual("react") as typeof import("react")
    const [value, setValue] = React.useState(initial)
    React.useEffect(() => {
      void query().then(setValue)
    }, [query])
    return value
  },
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import type { OpenSyncConflict } from "@/lib/issues/sync/conflicts"
import { SyncConflictsPanel } from "./sync-conflicts-panel"

const conflict: OpenSyncConflict = {
  eventId: "e1",
  issueId: "iss_1",
  ts: 1,
  provider: "github",
  field: "title",
  winner: "remote",
  localValue: "Mine",
  remoteValue: "Theirs",
}

describe("SyncConflictsPanel", () => {
  beforeEach(() => {
    mockList.mockReset()
    mockResolve.mockClear()
    mockWaiting.mockReset()
    mockWaiting.mockResolvedValue([])
  })

  it("renders nothing without a workspace or without conflicts", async () => {
    mockList.mockResolvedValue([])
    const { container } = render(<SyncConflictsPanel projectId="w1" />)
    await act(async () => {})
    expect(container).toBeEmptyDOMElement()
    const none = render(<SyncConflictsPanel projectId={null} />)
    expect(none.container).toBeEmptyDOMElement()
  })

  it("lists both values with the identifier and resolves either way", async () => {
    mockList.mockResolvedValue([conflict])
    const onOpenIssue = jest.fn()
    render(
      <SyncConflictsPanel
        projectId="w1"
        identifiersById={new Map([["iss_1", "MERC-4"]])}
        onOpenIssue={onOpenIssue}
      />
    )
    expect(await screen.findByTestId("sync-conflict-e1")).toHaveTextContent("MERC-4")
    expect(screen.getByTestId("sync-conflict-e1")).toHaveTextContent("Mine")
    expect(screen.getByTestId("sync-conflict-e1")).toHaveTextContent("Theirs")
    expect(screen.getByTestId("sync-conflict-e1")).toHaveTextContent("kept.remote")
    fireEvent.click(screen.getByText("MERC-4"))
    expect(onOpenIssue).toHaveBeenCalledWith("iss_1")
    await act(async () => {
      fireEvent.click(screen.getByTestId("sync-conflict-keep-local-e1"))
    })
    expect(mockResolve).toHaveBeenCalledWith(conflict, "local", { kind: "human" }, undefined)
    await act(async () => {
      fireEvent.click(screen.getByTestId("sync-conflict-keep-remote-e1"))
    })
    expect(mockResolve).toHaveBeenLastCalledWith(conflict, "remote", { kind: "human" }, undefined)
  })

  it("keeps a refused resolution listed and says why", async () => {
    mockList.mockResolvedValue([conflict])
    mockResolve.mockResolvedValueOnce({ status: "refused", reason: "runtime-owned" })
    render(<SyncConflictsPanel projectId="w1" />)
    await screen.findByTestId("sync-conflict-e1")
    await act(async () => {
      fireEvent.click(screen.getByTestId("sync-conflict-keep-local-e1"))
    })
    expect(screen.getByRole("status")).toHaveTextContent(
      'failed:{"reason":"refused.runtime-owned"}'
    )
    expect(screen.getByTestId("sync-conflict-e1")).toBeInTheDocument()
    expect(screen.getByTestId("sync-conflict-keep-local-e1")).toBeEnabled()
  })

  it("shows what the field holds now when it was edited since, and asks again", async () => {
    mockList.mockResolvedValue([conflict])
    mockResolve.mockResolvedValueOnce({ status: "changed", currentValue: "Edited later" })
    render(<SyncConflictsPanel projectId="w1" />)
    await screen.findByTestId("sync-conflict-e1")
    await act(async () => {
      fireEvent.click(screen.getByTestId("sync-conflict-keep-local-e1"))
    })
    expect(screen.getByTestId("sync-conflict-changed-e1")).toHaveTextContent("changedSince")
    expect(screen.getByTestId("sync-conflict-changed-e1")).toHaveTextContent("Edited later")
    await act(async () => {
      fireEvent.click(screen.getByTestId("sync-conflict-keep-current-e1"))
    })
    expect(mockResolve).toHaveBeenLastCalledWith(
      conflict,
      "current",
      { kind: "human" },
      { currentValue: "Edited later" }
    )
    expect(screen.queryByTestId("sync-conflict-changed-e1")).toBeNull()
  })

  it("says so when another window answered first", async () => {
    mockList.mockResolvedValue([conflict])
    mockResolve.mockResolvedValueOnce({ status: "already-resolved" })
    render(<SyncConflictsPanel projectId="w1" />)
    await screen.findByTestId("sync-conflict-e1")
    await act(async () => {
      fireEvent.click(screen.getByTestId("sync-conflict-keep-remote-e1"))
    })
    expect(screen.getByRole("status")).toHaveTextContent("alreadyResolved")
  })

  it("reads an assignee by its label", async () => {
    mockList.mockResolvedValue([
      {
        ...conflict,
        field: "assignee",
        localValue: { kind: "agent", id: "c1", label: "Bot" },
        remoteValue: { kind: "human", id: "github:octocat", label: "octocat" },
      },
    ])
    render(<SyncConflictsPanel projectId="w1" />)
    const row = await screen.findByTestId("sync-conflict-e1")
    expect(row).toHaveTextContent("Bot")
    expect(row).toHaveTextContent("octocat")
    expect(row).not.toHaveTextContent("github:octocat")
  })

  it("lists remote changes the board refused, once, beside any open conflict", async () => {
    const waiting = {
      issueId: "iss_2",
      provider: "github",
      label: "o/r#2",
      field: "status",
      value: "done",
      reason: "acceptance-required",
      since: 1,
    }
    mockList.mockResolvedValue([])
    mockWaiting.mockResolvedValue([waiting])
    const { unmount } = render(
      <SyncConflictsPanel projectId="w1" identifiersById={new Map([["iss_2", "MERC-5"]])} />
    )
    const section = await screen.findByTestId("sync-waiting-changes")
    expect(section).toHaveTextContent("MERC-5")
    expect(section).toHaveTextContent(
      'waitingChange:{"field":"field.status","value":"done","source":"o/r#2"}'
    )
    expect(section).toHaveTextContent("refused.acceptance-required")
    unmount()
    // The conflict on the same field already asks about it.
    mockList.mockResolvedValue([{ ...conflict, issueId: "iss_2", field: "status" }])
    render(<SyncConflictsPanel projectId="w1" />)
    await screen.findByTestId("sync-conflict-e1")
    expect(screen.queryByTestId("sync-waiting-changes")).toBeNull()
  })

  it("surfaces a failed resolution", async () => {
    mockList.mockResolvedValue([conflict])
    mockResolve.mockRejectedValueOnce(new Error("boom"))
    render(<SyncConflictsPanel projectId="w1" />)
    await screen.findByTestId("sync-conflict-e1")
    await act(async () => {
      fireEvent.click(screen.getByTestId("sync-conflict-keep-local-e1"))
    })
    expect(screen.getByRole("status")).toHaveTextContent('failed:{"reason":"boom"}')
  })
})
