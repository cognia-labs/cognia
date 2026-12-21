import { attachWorkflowRenderer } from "@/lib/task-workspace/workflow-channel"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { WorkflowWorkspacePicker } from "./workflow-workspace-picker"
import { installWorkflowChoices } from "@/lib/task-workspace/workflow-selection"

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
