import { attachWorkflowRenderer } from "@/lib/task-workspace/workflow-channel"
import * as desktop from "@/lib/task-workspace/workflow-desktop"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { WorkflowWorkspacePicker } from "./workflow-workspace-picker"
import { installWorkflowChoices } from "@/lib/task-workspace/workflow-selection"

jest.mock("@/lib/task-workspace/workflow-desktop", () => ({
  desktopWorkflowChoices: jest.fn(async () => []),
  selectDesktopWorkflow: jest.fn(),
}))
jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string, values?: { tool?: string }) => {
    if (namespace === "chat.toolApproval") {
      const messages = jest.requireActual("@/i18n/messages/en/chat.json")
      return messages.toolApproval[key].replace("{tool}", values?.tool ?? "")
    }
    const m = jest.requireActual("@/i18n/messages/en/worktreeWorkflow.json")
    return namespace === "worktreeWorkflow" ? m[key] : m.workflowReview[key]
  },
}))
jest.mock("@/lib/task-workspace/remote-workflow", () => ({ remoteWorkflowSession: jest.fn() }))
it("checks consent before creating a session for an installed package", async () => {
  const option = {
    id: "p",
    label: "Example",
    providerId: "example",
    propose: false,
    packageSha256: "a".repeat(64),
  }
  jest.mocked(desktop.desktopWorkflowChoices).mockResolvedValueOnce([option])
  const create = jest.fn(async () => "fresh")
  render(<WorkflowWorkspacePicker disabled={false} createSession={create} />)
  const picker = await screen.findByRole("combobox")
  fireEvent.change(picker, { target: { value: "p" } })
  expect(await screen.findByRole("dialog")).toHaveTextContent(option.packageSha256)
  fireEvent.click(screen.getByText("Cancel"))
  expect(create).not.toHaveBeenCalled()
  fireEvent.change(picker, { target: { value: "p" } })
  fireEvent.click(await screen.findByText("Trust and connect"))
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
  jest.mocked(desktop.selectDesktopWorkflow).mockClear()
})
it.each([false, true])(
  "opens a scoped workspace before sending the first message (squad: %s)",
  async (team) => {
    const option = { id: "remote", providerId: "external", label: "Demo", propose: false }
    jest.mocked(desktop.desktopWorkflowChoices).mockResolvedValueOnce([option])
    const select = jest.mocked(desktop.selectDesktopWorkflow)
    const createSession = jest.fn(async () => "fresh")
    try {
      render(
        <WorkflowWorkspacePicker
          disabled={false}
          createSession={createSession}
          squads={[
            { id: "a", name: "Alpha", memberCount: 2 },
            { id: "b", name: "Solo", memberCount: 1 },
          ]}
        />
      )
      const picker = await screen.findByRole("combobox")
      expect(screen.queryByRole("option", { name: /Solo/ })).toBeNull()
      const row = screen.getByRole("option", {
        name: team ? /Alpha/ : /^Demo/,
      }) as HTMLOptionElement
      fireEvent.change(picker, { target: { value: row.value } })
      await waitFor(() =>
        expect(select).toHaveBeenCalledWith(
          { sessionId: "fresh", squadId: team ? "a" : undefined },
          option,
          expect.any(Function)
        )
      )
      if (team) {
        const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
        expect(await select.mock.calls[0]![2]()).toBe(useAgentTeamStore.getState())
      }
      expect(createSession).toHaveBeenCalledTimes(1)
    } finally {
      select.mockClear()
    }
  }
)
it("stays hidden without a catalog", () => {
  render(<WorkflowWorkspacePicker sessionId="chat" disabled={false} />)
  expect(screen.queryByRole("combobox")).toBeNull()
})
it.each([
  ["plain", undefined, "Propose changes"],
  ["team", "squad", "Read only"],
])("selects the opaque workspace id in %s", async (sessionId, squadId, mode) => {
  const controller = new AbortController()
  const open = jest.fn(async () => {
    throw new Error("no provider")
  })
  installWorkflowChoices(
    { choices: [{ id: "one", label: "Workspace", providerId: "external", propose: true }], open },
    controller.signal
  )
  const view = render(
    <WorkflowWorkspacePicker sessionId={sessionId!} squadId={squadId} disabled={false} />
  )
  const select = screen.getByRole("combobox")
  expect(screen.getByRole("option", { name: new RegExp(mode!) })).toBeInTheDocument()
  fireEvent.change(select, { target: { value: "one" } })
  await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument())
  expect(open).toHaveBeenCalledWith("one", { sessionId, squadId })
  view.unmount()
  controller.abort()
})

it("displays both snapshots and requires a separate rollback decision", async () => {
  let receive!: (v: unknown) => void
  const send = jest.fn()
  attachWorkflowRenderer(
    {
      send,
      listen(fn) {
        receive = fn
        return () => {}
      },
    },
    { sessionId: "review" }
  )
  receive({
    sessionId: "review",
    kind: "state",
    state: "ready",
    ticket: "one",
    choices: [],
    selected: "r",
    review: {
      reviewId: "i",
      proposalId: "p",
      action: "rollback",
      before: "new graph",
      after: "original graph",
      beforeSha256: "a",
      afterSha256: "b",
      headOid: "c",
      spaceId: "2113",
      runId: "r",
      workflowId: "f",
      path: "file",
    },
  })
  render(<WorkflowWorkspacePicker sessionId="review" disabled={false} />)
  expect(screen.getByRole("dialog", { name: "Review rollback" })).toHaveTextContent(
    "original graph"
  )
  expect(screen.getByText("new graph")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Approve rollback" }))
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "decision", approved: true, reviewId: "i" })
  )
})

it("offers one scoped tool approval independently from the proposal review", () => {
  const sessionId = "permission-ui",
    send = jest.fn()
  let receive!: (v: unknown) => void
  let close!: () => void
  attachWorkflowRenderer(
    {
      send,
      listen(fn, d) {
        receive = fn
        close = d
        return jest.fn()
      },
    },
    { sessionId }
  )
  receive({
    sessionId,
    kind: "state",
    state: "ready",
    ticket: "one",
    choices: [],
    permission: {
      id: "r",
      tool: "wf_read_graph",
      workflowId: "test",
      child: false,
      input: { workflowId: "test" },
    },
  })
  const { unmount } = render(<WorkflowWorkspacePicker sessionId={sessionId} disabled />)
  try {
    expect(screen.getByRole("dialog")).toHaveTextContent("wf_read_graph")
    expect(screen.queryByRole("button", { name: "Allow always" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }))
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "permit", approved: true, id: "r", ticket: "one" })
    )
  } finally {
    unmount()
    close()
  }
})
