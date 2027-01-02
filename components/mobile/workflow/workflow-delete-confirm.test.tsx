/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import { WorkflowDeleteConfirm } from "./workflow-delete-confirm"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const deleteAuthoredWorkflows = jest.fn()
const retryWorkflowDeletions = jest.fn()
jest.mock("@/lib/workflow/remote/host-writes", () => ({
  deleteAuthoredWorkflows: (...args: unknown[]) => deleteAuthoredWorkflows(...args),
  retryWorkflowDeletions: (...args: unknown[]) => retryWorkflowDeletions(...args),
}))
jest.mock("@/lib/workflow/publish/deletion-impact", () => ({
  describeWorkflowDeletion: jest.fn(async () => ({
    environments: [],
    apps: [],
    runs: 0,
    seen: { "wf-1": { definitions: ["seen"], environments: [] } },
  })),
}))

function makeWorkflow(overrides: Partial<WorkflowRow> = {}): WorkflowRow {
  const now = Date.now()
  return {
    id: "wf-1",
    name: "Daily Digest",
    description: "",
    nodes: [],
    edges: [],
    createdAt: now,
    updatedAt: now,
    ...(overrides as object),
  } as unknown as WorkflowRow
}

const seen = { "wf-1": { definitions: ["seen"], environments: [] } }

/** Confirm, once the dialog knows what the delete would stop. */
async function confirm(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(screen.getByTestId("workflow-delete-confirm")).toBeEnabled())
  await user.click(screen.getByTestId("workflow-delete-confirm"))
}

const deleted = { id: "wf-1", name: "Daily Digest", status: "deleted" }

beforeEach(() => {
  jest.clearAllMocks()
  deleteAuthoredWorkflows.mockResolvedValue([deleted])
})

describe("<WorkflowDeleteConfirm />", () => {
  it("deletes the workflow where it belongs, under a readable queue label", async () => {
    const wf = makeWorkflow()
    const onOpenChange = jest.fn()
    const user = userEvent.setup()

    render(<WorkflowDeleteConfirm workflow={wf} open onOpenChange={onOpenChange} />)
    await confirm(user)

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    const [workflows, options] = deleteAuthoredWorkflows.mock.calls[0]
    expect(workflows).toEqual([wf])
    expect(options.seen).toEqual(seen)
    expect(options.label("Daily Digest")).toBe("Delete workflow Daily Digest")
    expect(toast.success).toHaveBeenCalledWith("Deleted Daily Digest.")
  })

  it("says why when the workflow could not be deleted", async () => {
    deleteAuthoredWorkflows.mockRejectedValueOnce(new Error("queue unavailable"))
    const onOpenChange = jest.fn()
    const user = userEvent.setup()
    render(<WorkflowDeleteConfirm workflow={makeWorkflow()} open onOpenChange={onOpenChange} />)
    await confirm(user)
    expect(await screen.findByRole("alert")).toHaveTextContent("queue unavailable")
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("reports success once the clean-up it retried is done", async () => {
    const left = { ...deleted, status: "uncleared", error: "daemon unavailable" }
    deleteAuthoredWorkflows.mockResolvedValueOnce([left])
    retryWorkflowDeletions.mockResolvedValueOnce([deleted])
    const user = userEvent.setup()
    render(<WorkflowDeleteConfirm workflow={makeWorkflow()} open onOpenChange={jest.fn()} />)
    await confirm(user)
    expect(await screen.findByTestId("workflow-delete-unfinished")).toHaveTextContent(
      "daemon unavailable"
    )
    expect(toast.success).not.toHaveBeenCalled()
    await confirm(user)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Deleted Daily Digest."))
    expect(retryWorkflowDeletions).toHaveBeenCalledWith([left], expect.objectContaining({ seen }))
  })
})
