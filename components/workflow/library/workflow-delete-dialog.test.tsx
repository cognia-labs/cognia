/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { WorkflowDeleteDialog } from "./workflow-delete-dialog"
import { createWorkflow, getWorkflow } from "@/lib/db/workflows"
import { getDb } from "@/lib/db/schema"
import { useWorkflowLibraryStore } from "@/stores/workflow"

const mockUnsync = jest.fn<Promise<void>, [{ id: string }]>()
jest.mock("@/lib/workflow/runtime/webhook-bridge", () => ({
  syncWorkflowTriggers: jest.fn(async () => undefined),
  unsyncWorkflowTriggers: (workflow: { id: string }) => mockUnsync(workflow),
}))

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  await getDb().workflows.clear()
  mockUnsync.mockReset().mockResolvedValue(undefined)
  useWorkflowLibraryStore.setState({
    deleteDialogTarget: null,
    selection: new Set<string>(),
  })
})

/** Confirm, once the dialog knows what the delete would stop. */
async function confirm() {
  await waitFor(() => expect(screen.getByTestId("workflow-delete-confirm")).toBeEnabled())
  fireEvent.click(screen.getByTestId("workflow-delete-confirm"))
}

describe("WorkflowDeleteDialog", () => {
  it("deletes the targeted workflows and clears the dialog", async () => {
    const a = await createWorkflow({ name: "A" })
    const b = await createWorkflow({ name: "B" })
    useWorkflowLibraryStore.setState({ deleteDialogTarget: { ids: [a.id, b.id] } })

    render(<WorkflowDeleteDialog />)
    await confirm()

    await waitFor(async () => {
      expect(await getWorkflow(a.id)).toBeUndefined()
      expect(await getWorkflow(b.id)).toBeUndefined()
      expect(useWorkflowLibraryStore.getState().deleteDialogTarget).toBeNull()
    })
  })

  it("skips built-in workflows", async () => {
    const a = await createWorkflow({ name: "A" })
    const builtIn = await createWorkflow({ name: "Builtin" })
    await getDb().workflows.update(builtIn.id, { isBuiltIn: true })
    useWorkflowLibraryStore.setState({ deleteDialogTarget: { ids: [a.id, builtIn.id] } })

    render(<WorkflowDeleteDialog />)
    await confirm()

    await waitFor(async () => {
      expect(await getWorkflow(a.id)).toBeUndefined()
    })
    // Built-in survives.
    expect(await getWorkflow(builtIn.id)).toBeDefined()
  })

  // One failure used to report the whole delete as failed, with most of it done.
  it("keeps only the workflow that needs another try, and tries only that one", async () => {
    const a = await createWorkflow({ name: "Alpha" })
    const b = await createWorkflow({ name: "Beta" })
    mockUnsync.mockImplementation(async ({ id }) => {
      if (id === b.id) throw new Error("daemon unavailable")
    })
    useWorkflowLibraryStore.setState({
      deleteDialogTarget: { ids: [a.id, b.id] },
      selection: new Set([a.id, b.id]),
    })
    render(<WorkflowDeleteDialog />)
    await confirm()

    const unfinished = await screen.findByTestId("workflow-delete-unfinished")
    expect(unfinished).toHaveTextContent("Beta")
    expect(unfinished).toHaveTextContent("daemon unavailable")
    expect(unfinished).not.toHaveTextContent("Alpha")
    expect(await getDb().workflows.count()).toBe(0)
    expect(useWorkflowLibraryStore.getState().selection.size).toBe(0)

    mockUnsync.mockReset().mockResolvedValue(undefined)
    await confirm()
    await waitFor(() => expect(useWorkflowLibraryStore.getState().deleteDialogTarget).toBeNull())
    expect(mockUnsync.mock.calls.map(([{ id }]) => id)).toEqual([b.id])
  })
})
