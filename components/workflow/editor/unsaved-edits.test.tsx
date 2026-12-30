/** @jest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"

import enMessages from "@/i18n/messages/en.json"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createEditorStore } from "@/lib/workflow/editor/store"
import {
  readUnsavedEdits,
  restoreUnsavedEdits,
  type WorkflowUnsavedEditsRow,
} from "@/lib/workflow/editor/unsaved-edits"
import { workflowDefinitionDigest } from "@/lib/workflow/remote/definition"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { UnsavedEdits } from "./unsaved-edits"

jest.mock("sonner", () => ({ toast: { info: jest.fn(), dismiss: jest.fn() } }))

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  jest.mocked(toast.info).mockClear()
  jest.mocked(toast.dismiss).mockClear()
})
afterAll(dbFixture.dispose)

const workflow = (name: string): VisualWorkflow => ({
  id: "wf_1",
  schemaVersion: 2,
  name,
  createdAt: 1,
  updatedAt: 1,
  nodes: [],
  edges: [],
  settings: DEFAULT_WORKFLOW_SETTINGS,
})

const editsOn = (base: VisualWorkflow): WorkflowUnsavedEditsRow => ({
  workflowId: "wf_1",
  workflow: workflow("Edited"),
  baseDigest: workflowDefinitionDigest(base),
  updatedAt: Date.UTC(2026, 11, 27, 10, 30),
})

function show(store: ReturnType<typeof createEditorStore>, edits?: WorkflowUnsavedEditsRow) {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <UnsavedEdits store={store} edits={edits} />
    </NextIntlClientProvider>
  )
  return userEvent.setup({ pointerEventsCheck: 0 })
}

it("says that edits are back, and lets them be given up (WF59)", async () => {
  const store = createEditorStore(workflow("Stored"))
  const edits = editsOn(workflow("Stored"))
  await getDb().workflowUnsavedEdits.put(edits)
  restoreUnsavedEdits(store, edits)
  show(store, edits)
  expect(toast.info).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole("alertdialog")).toBeNull()

  const { action } = jest.mocked(toast.info).mock.calls[0][1] as unknown as {
    action: { onClick: () => void }
  }
  action.onClick()
  expect(store.getState()).toMatchObject({ dirty: false, baseWorkflow: { name: "Stored" } })
  await waitFor(async () => expect(await readUnsavedEdits("wf_1")).toBeUndefined())
})

it("asks before edits replace a version saved after them", async () => {
  const store = createEditorStore(workflow("Saved since"))
  const edits = editsOn(workflow("Stored"))
  const user = show(store, edits)
  expect(await screen.findByRole("alertdialog")).toHaveTextContent("was saved again after that")
  expect(toast.info).not.toHaveBeenCalled()
  expect(store.getState().baseWorkflow.name).toBe("Saved since")

  await user.click(screen.getByText("Use my changes"))
  expect(store.getState()).toMatchObject({ dirty: true, baseWorkflow: { name: "Edited" } })
  expect(screen.queryByRole("alertdialog")).toBeNull()
})

it("forgets edits that are declined", async () => {
  const store = createEditorStore(workflow("Saved since"))
  const edits = editsOn(workflow("Stored"))
  await getDb().workflowUnsavedEdits.put(edits)
  const user = show(store, edits)
  await user.click(await screen.findByText("Discard changes"))
  await waitFor(async () => expect(await readUnsavedEdits("wf_1")).toBeUndefined())
  expect(store.getState()).toMatchObject({ dirty: false, baseWorkflow: { name: "Saved since" } })
})

it("says nothing when nothing was left unsaved", () => {
  show(createEditorStore(workflow("Stored")))
  expect(toast.info).not.toHaveBeenCalled()
  expect(screen.queryByRole("alertdialog")).toBeNull()
})

it("discards only the recovery copy that was displayed", async () => {
  const store = createEditorStore(workflow("Saved since"))
  const edits = editsOn(workflow("Stored"))
  const user = show(store, edits)
  const button = await screen.findByText("Discard changes")
  const later = { ...edits, workflow: workflow("Edited in another window") }
  await getDb().workflowUnsavedEdits.put(later)
  await user.click(button)
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
  expect(await readUnsavedEdits("wf_1")).toEqual(later)
})

it("expires the restore action when editing continues", () => {
  const store = createEditorStore(workflow("Stored"))
  const edits = editsOn(workflow("Stored"))
  restoreUnsavedEdits(store, edits)
  show(store, edits)
  const { action } = jest.mocked(toast.info).mock.calls[0][1] as unknown as {
    action: { onClick: () => void }
  }
  store.getState().setName("After recovery")
  const history = store.temporal.getState().pastStates.length
  action.onClick()
  expect(store.getState()).toMatchObject({ dirty: true, baseWorkflow: { name: "After recovery" } })
  expect(store.temporal.getState().pastStates).toHaveLength(history)
  expect(toast.dismiss).toHaveBeenCalledWith("workflow-unsaved-edits:wf_1")
  store.temporal.getState().undo()
  store.temporal.getState().undo()
})
