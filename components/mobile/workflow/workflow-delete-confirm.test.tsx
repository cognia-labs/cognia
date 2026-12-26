/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import { WorkflowDeleteConfirm } from "./workflow-delete-confirm"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    const name = vars?.name ?? ""
    const map: Record<string, string> = {
      title: `Delete ${name}?`,
      body: "Removes the workflow here and on the paired desktop.",
      cancel: "Cancel",
      confirm: "Delete",
      queueLabel: `Delete workflow ${name}`,
      toast: `Deleted ${name}.`,
    }
    return map[key] ?? key
  },
}))

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const deleteAuthoredWorkflows = jest.fn()
jest.mock("@/lib/workflow/remote/host-writes", () => ({
  deleteAuthoredWorkflows: (...args: unknown[]) => deleteAuthoredWorkflows(...args),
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

beforeEach(() => {
  jest.clearAllMocks()
})

describe("<WorkflowDeleteConfirm />", () => {
  it("deletes the workflow where it belongs, under a readable queue label", async () => {
    const wf = makeWorkflow()
    const onOpenChange = jest.fn()
    const user = userEvent.setup()

    render(<WorkflowDeleteConfirm workflow={wf} open onOpenChange={onOpenChange} />)
    await user.click(screen.getByTestId("workflow-delete-confirm-button"))

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    const [workflows, label] = deleteAuthoredWorkflows.mock.calls[0]
    expect(workflows).toEqual([wf])
    expect(label("Daily Digest")).toBe("Delete workflow Daily Digest")
    expect(toast.success).toHaveBeenCalledWith("Deleted Daily Digest.")
  })

  it("says why when the workflow could not be deleted", async () => {
    deleteAuthoredWorkflows.mockRejectedValueOnce(new Error("queue unavailable"))
    const user = userEvent.setup()
    render(<WorkflowDeleteConfirm workflow={makeWorkflow()} open onOpenChange={jest.fn()} />)
    await user.click(screen.getByTestId("workflow-delete-confirm-button"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("queue unavailable"))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("renders the confirm dialog shell even when workflow is null", () => {
    render(<WorkflowDeleteConfirm workflow={null} open onOpenChange={jest.fn()} />)
    expect(screen.getByTestId("workflow-delete-confirm")).toBeInTheDocument()
  })
})
