/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { WorkflowDeletionOutcome } from "@/lib/workflow/remote/host-writes"

const mockDescribe = jest.fn()
jest.mock("@/lib/workflow/publish/deletion-impact", () => ({
  describeWorkflowDeletion: (...args: unknown[]) => mockDescribe(...args),
}))

import { WorkflowDeleteAlert, type WorkflowDeleteAlertProps } from "./workflow-delete-alert"

const IDLE = { environments: [], apps: [], runs: 0 }

function renderAlert(overrides: Partial<WorkflowDeleteAlertProps> = {}) {
  const props: WorkflowDeleteAlertProps = {
    open: true,
    workflowIds: ["wf_a", "wf_b"],
    title: "Delete 2 workflows?",
    description: "For good.",
    onOpenChange: jest.fn(),
    onDelete: jest.fn(async () => []),
    onRetry: jest.fn(async () => []),
    ...overrides,
  }
  render(<WorkflowDeleteAlert {...props} />)
  return props
}

beforeEach(() => mockDescribe.mockReset().mockResolvedValue(IDLE))

it("lists what stops with the workflows before they are deleted", async () => {
  mockDescribe.mockResolvedValue({
    environments: ["canary", "production", "staging"],
    apps: ["Review desk", "Intake"],
    runs: 2,
  })
  const { onDelete } = renderAlert()
  const impact = await screen.findByTestId("workflow-delete-impact")
  const lines = within(impact)
    .getAllByRole("listitem")
    .map((item) => item.textContent)
  expect(lines).toEqual([
    "Published to: canary, Production, and Staging",
    "Apps that go offline: Review desk and Intake",
    "2 runs in progress are stopped",
  ])
  expect(mockDescribe).toHaveBeenCalledWith(["wf_a", "wf_b"], "en")
  expect(onDelete).not.toHaveBeenCalled()
})

it("shows no such list for workflows nothing uses, and says when it cannot tell", async () => {
  renderAlert()
  await waitFor(() => expect(mockDescribe).toHaveBeenCalled())
  expect(screen.queryByTestId("workflow-delete-impact")).not.toBeInTheDocument()

  mockDescribe.mockRejectedValue(new Error("closed"))
  renderAlert({ workflowIds: ["wf_c"] })
  expect(await screen.findByText(/Could not check what still uses/)).toBeInTheDocument()
})

it("closes when everything is deleted", async () => {
  const outcome: WorkflowDeletionOutcome = { id: "wf_a", name: "A", status: "deleted" }
  const { onOpenChange } = renderAlert({ onDelete: async () => [outcome] })
  await userEvent.click(screen.getByTestId("workflow-delete-confirm"))
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
})

it("stays open with what is left and hands only that to the retry", async () => {
  const kept: WorkflowDeletionOutcome = { id: "wf_b", name: "B", status: "kept", error: "busy" }
  const { onOpenChange, onRetry } = renderAlert({
    onDelete: async () => [{ id: "wf_a", name: "A", status: "deleted" }, kept],
    onRetry: jest.fn(async () => [{ id: "wf_b", name: "B", status: "deleted" as const }]),
  })
  await userEvent.click(screen.getByTestId("workflow-delete-confirm"))
  expect(await screen.findByTestId("workflow-delete-unfinished")).toHaveTextContent(
    "B was not deleted: busy"
  )
  expect(onOpenChange).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole("button", { name: "Try again" }))
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  expect(onRetry).toHaveBeenCalledWith([kept])
})

it("says why when nothing was deleted, and lets the user try again", async () => {
  const onDelete = jest
    .fn<Promise<WorkflowDeletionOutcome[]>, []>()
    .mockRejectedValueOnce(new Error("queue unavailable"))
    .mockResolvedValueOnce([])
  const { onOpenChange } = renderAlert({ onDelete })
  await userEvent.click(screen.getByTestId("workflow-delete-confirm"))
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Nothing was deleted: queue unavailable"
  )
  await userEvent.click(screen.getByTestId("workflow-delete-confirm"))
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
})
