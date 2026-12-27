/** @jest-environment jsdom */
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { DEFAULT_WORKFLOW_SETTINGS } from "@cognia/plugin-contract/types/workflow/visual"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { createEditorStore } from "./store"
import {
  continuesStored,
  keepUnsavedEdits,
  readUnsavedEdits,
  restoreUnsavedEdits,
  UNSAVED_EDITS_WRITE_MS,
} from "./unsaved-edits"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const stored = (patch: Partial<VisualWorkflow> = {}): VisualWorkflow => ({
  id: "wf_1",
  schemaVersion: 2,
  name: "Stored",
  createdAt: 1,
  updatedAt: 1,
  nodes: [],
  edges: [],
  settings: DEFAULT_WORKFLOW_SETTINGS,
  ...patch,
})

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Reads until the copy is as expected; the writes behind it are not awaited. */
async function copyBecomes(name: string | undefined): Promise<void> {
  for (let tries = 0; tries < 60; tries += 1) {
    if ((await readUnsavedEdits("wf_1"))?.workflow.name === name) return
    await pause(25)
  }
  expect((await readUnsavedEdits("wf_1"))?.workflow.name).toBe(name)
}

it("keeps unsaved edits when the editor is left, and drops them when they are saved (WF59)", async () => {
  const store = createEditorStore(stored())
  const stop = keepUnsavedEdits(store)
  store.getState().setName("Edited")
  expect(await readUnsavedEdits("wf_1")).toBeUndefined()
  // Leaving does not wait for the next write to be due.
  stop()
  await copyBecomes("Edited")

  const reopened = createEditorStore(stored())
  const edits = (await readUnsavedEdits("wf_1"))!
  expect(continuesStored(edits, stored())).toBe(true)
  restoreUnsavedEdits(reopened, edits)
  expect(reopened.getState()).toMatchObject({ dirty: true, baseWorkflow: { name: "Edited" } })
  const stopAgain = keepUnsavedEdits(reopened)
  reopened.getState().markSaved(stored({ name: "Edited", updatedAt: 2 }))
  await copyBecomes(undefined)
  stopAgain()
})

it("writes while the edits go on, and when the page is hidden", async () => {
  const store = createEditorStore(stored())
  const stop = keepUnsavedEdits(store)
  store.getState().setName("First")
  await pause(UNSAVED_EDITS_WRITE_MS)
  await copyBecomes("First")

  store.getState().setName("Second")
  const visibility = jest.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
  document.dispatchEvent(new Event("visibilitychange"))
  visibility.mockRestore()
  await copyBecomes("Second")
  stop()
})

it("drops the copy when the edits are undone or given up", async () => {
  const store = createEditorStore(stored())
  const stop = keepUnsavedEdits(store)
  store.getState().setName("Edited")
  await copyBecomes("Edited")
  store.getState().loadWorkflow(stored())
  await copyBecomes(undefined)
  stop()
})

it("restores the edits as one step that undo takes back, on what is stored now", () => {
  const published = {
    at: 5,
    toolName: "t",
    versionId: "v2",
    deploymentId: "d",
    deploymentRevision: 2,
  }
  const store = createEditorStore(stored({ updatedAt: 9, published, folderId: "folder" }))
  restoreUnsavedEdits(store, {
    workflowId: "wf_1",
    workflow: stored({ name: "Edited" }),
    baseDigest: "",
    updatedAt: 3,
  })
  expect(store.getState().toWorkflow()).toMatchObject({
    name: "Edited",
    updatedAt: 9,
    published,
    folderId: "folder",
  })
  store.temporal.getState().undo()
  expect(store.getState()).toMatchObject({ dirty: false, baseWorkflow: { name: "Stored" } })
})

it("tells a later save from a publication, which changes nothing in the workflow", async () => {
  const store = createEditorStore(stored())
  const stop = keepUnsavedEdits(store)
  store.getState().setName("Edited")
  stop()
  await copyBecomes("Edited")
  const edits = (await readUnsavedEdits("wf_1"))!
  expect(continuesStored(edits, stored({ updatedAt: 7 }))).toBe(true)
  expect(continuesStored(edits, stored({ name: "Saved elsewhere" }))).toBe(false)
})
