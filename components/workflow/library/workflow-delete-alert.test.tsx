/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { WorkflowDeletionOutcome } from "@/lib/workflow/remote/host-writes"

const mockDescribe = jest.fn()
jest.mock("@/lib/workflow/publish/deletion-impact", () => ({
  describeWorkflowDeletion: (...args: unknown[]) => mockDescribe(...args),
}))
let mockAuthority: "local" | "host" = "local"
jest.mock("@/lib/workflow/remote/write-authority", () => ({
  workflowWriteAuthority: () => mockAuthority,
}))

import { WorkflowDeleteAlert, type WorkflowDeleteAlertProps } from "./workflow-delete-alert"

const SEEN = { wf_a: { definitions: ["a"], environments: [] } }
const IDLE = { environments: [], apps: [], runs: 0, seen: SEEN }

/** Confirm, once the dialog knows what the delete would stop. */
async function confirm() {
  await waitFor(() => expect(screen.getByTestId("workflow-delete-confirm")).toBeEnabled())
  await userEvent.click(screen.getByTestId("workflow-delete-confirm"))
}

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

beforeEach(() => {
  mockAuthority = "local"
  mockDescribe.mockReset().mockResolvedValue(IDLE)
})

it("lists what stops with the workflows before they are deleted", async () => {
  mockDescribe.mockResolvedValue({
    environments: ["canary", "production", "staging"],
    apps: ["Review desk", "Intake"],
    runs: 2,
    seen: SEEN,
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

// Confirmed early, the delete stopped things nobody had been told about.
it("cannot be confirmed before it knows, and hands over what it showed", async () => {
  let answer: (impact: unknown) => void = () => {}
  mockDescribe.mockReturnValue(new Promise((resolve) => (answer = resolve)))
  const { onDelete } = renderAlert()
  expect(await screen.findByRole("status")).toHaveTextContent("Checking what still uses it")
  expect(screen.getByTestId("workflow-delete-confirm")).toBeDisabled()
  await act(async () => answer(IDLE))
  await confirm()
  expect(onDelete).toHaveBeenCalledWith(SEEN)
})

it("shows no such list for workflows nothing uses", async () => {
  const { onDelete } = renderAlert()
  await waitFor(() => expect(screen.getByTestId("workflow-delete-confirm")).toBeEnabled())
  expect(screen.queryByTestId("workflow-delete-impact")).not.toBeInTheDocument()
  expect(onDelete).not.toHaveBeenCalled()
})

it("does not delete what it could not check, and checks again when asked", async () => {
  mockDescribe.mockRejectedValueOnce(new Error("closed"))
  renderAlert()
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not check what still uses")
  expect(screen.getByTestId("workflow-delete-confirm")).toBeDisabled()
  await userEvent.click(screen.getByRole("button", { name: "Check again" }))
  await waitFor(() => expect(screen.getByTestId("workflow-delete-confirm")).toBeEnabled())
})

it("asks again about a workflow that changed, with what it is used for now", async () => {
  const changed: WorkflowDeletionOutcome = { id: "wf_b", name: "B", status: "changed" }
  const now = { ...IDLE, runs: 1, seen: { wf_b: { definitions: ["b"], environments: [] } } }
  const { onRetry, onOpenChange } = renderAlert({
    onDelete: async () => {
      mockDescribe.mockResolvedValue(now)
      return [{ id: "wf_a", name: "A", status: "deleted" }, changed]
    },
    onRetry: jest.fn(async () => [{ id: "wf_b", name: "B", status: "deleted" as const }]),
  })
  await confirm()
  expect(await screen.findByTestId("workflow-delete-unfinished")).toHaveTextContent(
    "B was not deleted: it changed since you looked."
  )
  expect(await screen.findByTestId("workflow-delete-impact")).toHaveTextContent(
    /1 runs? in progress/
  )
  expect(mockDescribe).toHaveBeenLastCalledWith(["wf_b"], "en")
  expect(screen.getByTestId("workflow-delete-confirm")).toHaveTextContent("Delete")
  await confirm()
  expect(onRetry).toHaveBeenCalledWith([changed], now.seen)
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
})

it("says on a paired device what it cannot see of the host", async () => {
  mockAuthority = "host"
  renderAlert()
  expect(await screen.findByText(/apps on the host go offline/)).toBeInTheDocument()
})

it("closes when everything is deleted", async () => {
  const outcome: WorkflowDeletionOutcome = { id: "wf_a", name: "A", status: "deleted" }
  const { onOpenChange } = renderAlert({ onDelete: async () => [outcome] })
  await confirm()
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
})

it("stays open with what is left and hands only that to the retry", async () => {
  const kept: WorkflowDeletionOutcome = { id: "wf_b", name: "B", status: "kept", error: "busy" }
  const { onOpenChange, onRetry } = renderAlert({
    onDelete: async () => [{ id: "wf_a", name: "A", status: "deleted" }, kept],
    onRetry: jest.fn(async () => [{ id: "wf_b", name: "B", status: "deleted" as const }]),
  })
  await confirm()
  expect(await screen.findByTestId("workflow-delete-unfinished")).toHaveTextContent(
    "B was not deleted: busy"
  )
  expect(onOpenChange).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled())
  await userEvent.click(screen.getByRole("button", { name: "Try again" }))
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  expect(onRetry).toHaveBeenCalledWith([kept], SEEN)
})

it("says why when nothing was deleted, and lets the user try again", async () => {
  const onDelete = jest
    .fn<Promise<WorkflowDeletionOutcome[]>, []>()
    .mockRejectedValueOnce(new Error("queue unavailable"))
    .mockResolvedValueOnce([])
  const { onOpenChange } = renderAlert({ onDelete })
  await confirm()
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Nothing was deleted: queue unavailable"
  )
  await confirm()
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
})
