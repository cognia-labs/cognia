/** @jest-environment jsdom */
import {
  AccountContentCipher,
  activateAccountContentCipher,
  __resetAccountContentCipherForTesting,
} from "@/lib/accounts/content-cipher"
import { encryptedAccountDatabaseName } from "@/lib/runtime/account-database-name"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { persistEditorWorkflow } from "./persist-workflow"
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

const mockProjection = jest.fn(async () => ({ ok: true }))
jest.mock("@/lib/workflow/runtime/reconcile-trigger-registrations", () => ({
  projectWorkflowTriggerRegistrations: () => mockProjection(),
}))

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

it("retires a recovered plugin draft before the editor first reports it saved", async () => {
  const original = stored()
  const edited = stored({ name: "Recovered plugin settings" })
  const draft = { workflowId: original.id, workflow: edited, baseDigest: "old", updatedAt: 2 }
  await getDb().workflows.put(original)
  await getDb().workflowUnsavedEdits.put(draft)
  const store = createEditorStore(original)
  restoreUnsavedEdits(store, draft)
  const stop = keepUnsavedEdits(store)
  let observed: ReturnType<typeof readUnsavedEdits> | undefined
  const unsubscribe = store.subscribe((state, previous) => {
    if (previous.dirty && !state.dirty) observed = readUnsavedEdits(original.id)
  })
  try {
    await persistEditorWorkflow(store)
    expect(store.getState().dirty).toBe(false)
    expect(observed).toBeDefined()
    expect(await observed).toBeUndefined()
    expect((await getDb().workflows.get(original.id))?.name).toBe(edited.name)
  } finally {
    unsubscribe()
    stop()
  }
})

it("does not delete another editor's recovery copy when the first saves", async () => {
  const original = stored()
  await getDb().workflows.put(original)
  const first = createEditorStore(original)
  const stop = keepUnsavedEdits(first)
  try {
    first.getState().setName("First window")
    await copyBecomes("First window")
    const other = createEditorStore(original)
    const leave = keepUnsavedEdits(other)
    other.getState().setName("Other window")
    leave()
    await copyBecomes("Other window")
    await persistEditorWorkflow(first)
    expect((await getDb().workflows.get(original.id))?.name).toBe("First window")
    expect((await readUnsavedEdits(original.id))?.workflow.name).toBe("Other window")
  } finally {
    stop()
  }
})

it("keeps edits made during the write against the new saved definition", async () => {
  const original = stored()
  await getDb().workflows.put(original)
  const store = createEditorStore(original)
  const stop = keepUnsavedEdits(store)
  try {
    store.getState().setName("At click")
    const saved = persistEditorWorkflow(store)
    store.getState().setName("Kept typing")
    const result = await saved
    expect(result).toMatchObject({ workflow: { name: "At click" }, editedDuringSave: true })
    expect(store.getState().dirty).toBe(true)
    await copyBecomes("Kept typing")
    const edits = (await readUnsavedEdits(original.id))!
    expect(continuesStored(edits, result.workflow)).toBe(true)
  } finally {
    stop()
  }
})

it("keeps an undo made while a plugin edit is being saved", async () => {
  const original = stored()
  await getDb().workflows.put(original)
  const store = createEditorStore(original)
  const stop = keepUnsavedEdits(store)
  try {
    store.getState().setName("Saved from the plugin editor")
    const saving = persistEditorWorkflow(store)
    store.temporal.getState().undo()
    const revision = store.getState().editRevision
    const result = await saving
    expect(result.editedDuringSave).toBe(true)
    expect(result.workflow.name).toBe("Saved from the plugin editor")
    expect(store.getState()).toMatchObject({
      dirty: true,
      editRevision: revision,
      baseWorkflow: { name: original.name },
    })
    await copyBecomes(original.name)
    const edits = (await readUnsavedEdits(original.id))!
    expect(continuesStored(edits, result.workflow)).toBe(true)
    store.temporal.getState().redo()
    expect(store.getState().dirty).toBe(false)
    await copyBecomes(undefined)
  } finally {
    stop()
  }
})

it("can keep later changes while trigger projection is still pending", async () => {
  const original = stored()
  await getDb().workflows.put(original)
  const store = createEditorStore(original)
  const stop = keepUnsavedEdits(store)
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  mockProjection.mockImplementationOnce(async () => {
    started.resolve()
    await finish.promise
    return { ok: true }
  })
  store.getState().setName("Committed")
  const saving = persistEditorWorkflow(store)
  try {
    await started.promise
    const baseline = (await getDb().workflows.get(original.id))!
    expect(baseline.name).toBe("Committed")
    store.getState().setName("During trigger registration")
    const visibility = jest.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    document.dispatchEvent(new Event("visibilitychange"))
    visibility.mockRestore()
    await copyBecomes("During trigger registration")
    const latest = (await readUnsavedEdits(original.id))!
    expect(continuesStored(latest, baseline)).toBe(true)
  } finally {
    finish.resolve()
    await saving
    stop()
  }
})

it("orders recovery copies by edit time when the windows close in reverse order", async () => {
  const original = stored()
  await getDb().workflows.put(original)
  const a = createEditorStore(original)
  const b = createEditorStore(original)
  const leaveFirst = keepUnsavedEdits(a)
  const leaveSecond = keepUnsavedEdits(b)
  a.getState().setName("Older edit")
  b.getState().setName("Newer edit")
  leaveSecond()
  await copyBecomes("Newer edit")
  leaveFirst()
  await persistEditorWorkflow(a)
  expect((await getDb().workflows.get(original.id))?.name).toBe("Older edit")
  expect((await readUnsavedEdits(original.id))?.workflow.name).toBe("Newer edit")
})

it("cannot flush a departing plugin editor into a newly active account", async () => {
  const account = "acct_plugin_editor_next"
  const nextCipher = await AccountContentCipher.createForTesting(
    account,
    encryptedAccountDatabaseName(account)
  )
  const store = createEditorStore(stored())
  const stop = keepUnsavedEdits(store)
  store.getState().setName("First account")
  stop()
  activateAccountDatabase(account)
  activateAccountContentCipher(nextCipher)
  try {
    const db = getDb()
    await db.open()
    expect(await db.workflowUnsavedEdits.toArray()).toEqual([])
  } finally {
    await getDb().delete()
    clearAccountDatabaseSelection()
    __resetAccountContentCipherForTesting()
  }
})

it("rejects a queued save across a database lock even after the same account returns", async () => {
  const row = stored()
  await getDb().workflows.put(row)
  const store = createEditorStore(row)
  const stop = keepUnsavedEdits(store)
  try {
    store.getState().setName("Before lock")
    const saving = persistEditorWorkflow(store)
    activateAccountDatabase("acct_plugin_editor_other")
    clearAccountDatabaseSelection()
    await expect(saving).rejects.toMatchObject({ name: "DatabaseScopeChangedError" })
    expect(store.getState().dirty).toBe(true)
    expect((await getDb().workflows.get(row.id))?.name).toBe(row.name)
  } finally {
    stop()
    clearAccountDatabaseSelection()
  }
})
