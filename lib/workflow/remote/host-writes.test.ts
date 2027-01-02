import {
  AccountContentCipher,
  activateAccountContentCipher,
  __resetAccountContentCipherForTesting,
} from "@/lib/accounts/content-cipher"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { claimNext, markSent, recordFailure } from "@/lib/db/mobile-outbound-queue"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { describeWorkflowDeletion } from "@/lib/workflow/publish/deletion-impact"
import type { VisualWorkflow, WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

let writeAuthority: "local" | "host" = "host"
jest.mock("./write-authority", () => ({ workflowWriteAuthority: () => writeAuthority }))
const mockUnsync = jest.fn<Promise<void>, [{ id: string }]>()
jest.mock("@/lib/workflow/runtime/webhook-bridge", () => ({
  syncWorkflowTriggers: jest.fn(async () => undefined),
  unsyncWorkflowTriggers: (workflow: { id: string }) => mockUnsync(workflow),
}))

import {
  awaitWorkflowHostWritesSettled,
  createAuthoredFolder,
  createAuthoredWorkflow,
  createAuthoredWorkflows,
  deleteAuthoredFolder,
  deleteAuthoredWorkflows,
  duplicateAuthoredWorkflow,
  organizeAuthoredWorkflows,
  renameAuthoredFolder,
  replaceMirroredWorkflows,
  retryWorkflowDeletions,
  saveAuthoredWorkflowAsTemplate,
  pendingWorkflowHostWriteIds,
  queueWorkflowCreateOnHost,
  queueWorkflowSaveOnHost,
  saveWorkflowThroughHost,
  updateAuthoredWorkflow,
  workflowHostChannel,
} from "./host-writes"
import { workflowDefinitionDigest, workflowFieldsDigest } from "./definition"
import { continuesStored } from "@/lib/workflow/editor/unsaved-edits"

const scope = { accountId: "acct_phone", targetId: "host-desktop", routingGeneration: 0 }
const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  activateAccountDatabase(scope.accountId, scope.targetId)
  activateAccountContentCipher(
    await AccountContentCipher.createForTesting(scope.accountId, getDb().name)
  )
  await getDb().mobileOutboundQueue.clear()
  await getDb().workflows.clear()
  await getDb().workflowFolders.clear()
  setActiveRuntimeTargetContext(scope.accountId, scope.targetId)
  writeAuthority = "host"
  mockUnsync.mockReset().mockResolvedValue(undefined)
})
afterEach(async () => {
  __resetRuntimeSnapshotForTesting()
  clearActiveRuntimeTargetContext()
  await getDb().delete()
  clearAccountDatabaseSelection()
  __resetAccountContentCipherForTesting()
})
afterAll(dbFixture.dispose)

function workflow(overrides: Partial<VisualWorkflow> = {}): VisualWorkflow {
  return {
    id: "wf_phone",
    schemaVersion: 2,
    name: "Phone draft",
    createdAt: 1,
    updatedAt: 2,
    nodes: [],
    edges: [],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
    ...overrides,
  }
}

/** Queue a save of a definition the mirror held as `before`. */
const queueSave = (after: VisualWorkflow, before: VisualWorkflow = workflow({ id: after.id })) =>
  queueWorkflowSaveOnHost(after, before)

/** What the user sees of these workflows in the delete dialog. */
const shown = async (...rows: { id: string }[]) =>
  (
    await describeWorkflowDeletion(
      rows.map(({ id }) => id),
      "en"
    )
  ).seen

describe("queued Host writes", () => {
  it("orders a create before the saves that follow it on the workflow's channel", async () => {
    await queueWorkflowCreateOnHost(workflow())
    await queueSave(workflow({ name: "Renamed" }))
    const rows = await getDb().mobileOutboundQueue.toArray()
    expect(rows.every((row) => row.channel === workflowHostChannel("wf_phone"))).toBe(true)

    const first = await claimNext(Date.now(), scope)
    expect(first?.command).toBe("workflow_create")
    expect(first?.payload).toMatchObject({ id: "wf_phone", draft: { name: "Phone draft" } })
    // The save waits behind the create until the Host has answered it.
    expect(await claimNext(Date.now(), scope)).toBeNull()
    await markSent(first!.id)
    const second = await claimNext(Date.now(), scope)
    expect(second?.command).toBe("workflow_update")
    expect(second?.payload).toMatchObject({ id: "wf_phone", patch: { name: "Renamed" } })
  })

  it("drops an unsent or failed older save once a newer one is queued", async () => {
    const stale = await queueSave(workflow({ name: "one" }))
    await getDb().mobileOutboundQueue.update(stale.id, { status: "deadlettered" })
    await queueSave(workflow({ name: "two" }))
    await queueSave(workflow({ name: "three" }))
    const rows = await getDb().mobileOutboundQueue.toArray()
    expect(rows.map((row) => (row.payload.patch as { name: string }).name)).toEqual(["three"])
  })

  it("names every workflow with a write the Host has not applied", async () => {
    await queueSave(workflow({ id: "wf_a" }))
    const sent = await queueSave(workflow({ id: "wf_b" }))
    await markSent(sent.id)
    // Another Host's queue is not this client's to protect.
    await getDb().mobileOutboundQueue.update((await queueSave(workflow({ id: "wf_c" }))).id, {
      targetId: "host-other",
    })
    // Nor is a row another local profile queued (`MobileOutboundJobRow.accountId`).
    await getDb().mobileOutboundQueue.update((await queueSave(workflow({ id: "wf_d" }))).id, {
      accountId: "acct_other",
    })
    expect([...(await pendingWorkflowHostWriteIds())]).toEqual(["wf_a"])
  })
})

describe("awaitWorkflowHostWritesSettled", () => {
  it("is settled with nothing queued and once the newest write was delivered", async () => {
    await expect(awaitWorkflowHostWritesSettled("wf_phone", { timeoutMs: 0 })).resolves.toEqual({
      outcome: "settled",
    })
    const row = await queueSave(workflow())
    await expect(awaitWorkflowHostWritesSettled("wf_phone", { timeoutMs: 0 })).resolves.toEqual({
      outcome: "pending",
    })
    await markSent(row.id)
    await expect(awaitWorkflowHostWritesSettled("wf_phone", { timeoutMs: 0 })).resolves.toEqual({
      outcome: "settled",
    })
  })

  it("reports a write the queue gave up on, so the client does not run a stale copy", async () => {
    const row = await queueWorkflowCreateOnHost(workflow())
    await recordFailure({ id: row.id, error: new Error("400 bad request") })
    await expect(awaitWorkflowHostWritesSettled("wf_phone", { timeoutMs: 0 })).resolves.toEqual({
      outcome: "refused",
      command: "workflow_create",
      reason: "host_write_refused",
      error: "400 bad request",
    })
  })

  it("waits for a pending write to land", async () => {
    const row = await queueSave(workflow())
    setTimeout(() => void markSent(row.id), 30)
    await expect(
      awaitWorkflowHostWritesSettled("wf_phone", { timeoutMs: 2_000, pollMs: 10 })
    ).resolves.toEqual({ outcome: "settled" })
  })
})

describe("createAuthoredWorkflow", () => {
  it("creates only the local row where this process owns its workflows", async () => {
    writeAuthority = "local"
    const row = await createAuthoredWorkflow({ name: "Desktop draft" })
    expect(await getDb().workflows.get(row.id)).toBeDefined()
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })

  it("queues the same row, under the same id, to the Host on a paired client", async () => {
    const row = await createAuthoredWorkflow({ name: "Phone draft" })
    expect(await getDb().workflows.get(row.id)).toBeDefined()
    const [queued] = await getDb().mobileOutboundQueue.toArray()
    expect(queued).toMatchObject({
      command: "workflow_create",
      channel: workflowHostChannel(row.id),
      payload: { id: row.id, draft: { name: "Phone draft" } },
    })
  })

  it("keeps the id a caller already refers to", async () => {
    const row = await createAuthoredWorkflow({ name: "Imported" }, { id: "wf_chosen" })
    expect(row.id).toBe("wf_chosen")
    expect((await getDb().mobileOutboundQueue.toArray())[0].payload).toMatchObject({
      id: "wf_chosen",
    })
  })

  it("creates no mirror row when the Host write cannot be queued", async () => {
    // Outside any routed Host the queue refuses to take the job.
    clearActiveRuntimeTargetContext()
    await expect(createAuthoredWorkflow({ name: "Orphan" })).rejects.toThrow()
    expect(await getDb().workflows.count()).toBe(0)
  })
})

describe("createAuthoredWorkflows", () => {
  it.each(["local", "host"] as const)(
    "creates none of a group when one cannot be created (%s)",
    async (authority) => {
      writeAuthority = authority
      await createAuthoredWorkflow({ name: "Taken" }, { id: "wf_taken" })
      const [rowsBefore, jobsBefore] = await Promise.all([
        getDb().workflows.count(),
        getDb().mobileOutboundQueue.count(),
      ])
      await expect(
        createAuthoredWorkflows([
          { id: "wf_parent", draft: { name: "Parent" } },
          { id: "wf_taken", draft: { name: "Child" } },
        ])
      ).rejects.toThrow()
      expect(await getDb().workflows.count()).toBe(rowsBefore)
      expect(await getDb().mobileOutboundQueue.count()).toBe(jobsBefore)
    }
  )
})

describe("copying a workflow", () => {
  const source = workflow({
    id: "wf_builtin_z",
    name: "Original",
    complexity: "intermediate",
    variables: { REGION: "us" },
    pinData: { n1: { sample: 1 } },
    staticData: { cursor: 3 },
    interface: { inputSchema: { type: "object" } },
    tags: ["x"],
    nodes: [
      {
        id: "n1",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Start", params: {} },
      },
    ],
  })

  it.each([
    [duplicateAuthoredWorkflow, { name: "Original (copy)", isTemplate: false }],
    [saveAuthoredWorkflowAsTemplate, { name: "Original (template)", isTemplate: true }],
  ])(
    "makes an ordinary, unpublished workflow of any other, and tells the Host",
    async (copy, as) => {
      await getDb().workflows.put({
        ...source,
        isBuiltIn: true,
        isTemplate: !as.isTemplate,
        readOnly: true,
        published: { at: 1, toolName: "wf_original" },
      })
      const made = await copy(source.id)
      expect(made).toMatchObject({
        ...as,
        isBuiltIn: false,
        complexity: source.complexity,
        variables: source.variables,
        pinData: source.pinData,
        staticData: source.staticData,
        interface: source.interface,
        tags: source.tags,
        nodes: source.nodes,
      })
      expect(made.id).not.toBe(source.id)
      expect(made.published).toBeUndefined()
      expect(made.readOnly).toBeUndefined()
      expect(await getDb().workflows.get(made.id)).toBeDefined()
      expect((await getDb().mobileOutboundQueue.toArray())[0]).toMatchObject({
        command: "workflow_create",
        payload: { id: made.id },
      })
    }
  )

  it("refuses a workflow that is not there", async () => {
    await expect(duplicateAuthoredWorkflow("wf_missing")).rejects.toThrow(/not found/)
  })
})

const jobs = () => getDb().mobileOutboundQueue.toCollection().sortBy("clientSeq")

describe("saveWorkflowThroughHost", () => {
  it("moves the mirror and queues the same definition", async () => {
    const row = await createAuthoredWorkflow({ name: "Phone draft" })
    const saved = await saveWorkflowThroughHost({ ...row, name: "Renamed" }, { base: row })
    expect(saved.workflow.updatedAt).toBeGreaterThan(row.updatedAt)
    expect((await getDb().workflows.get(row.id))?.name).toBe("Renamed")
    const queued = await getDb().mobileOutboundQueue.toArray()
    expect(queued.map((job) => job.command).sort()).toEqual(["workflow_create", "workflow_update"])
    expect(queued.find((job) => job.command === "workflow_update")?.payload).toMatchObject({
      id: row.id,
      patch: { name: "Renamed" },
    })
  })

  // The mirror used to move alone, so the retry conflicted with its own save.
  it("leaves the mirror as it was when the write cannot be queued, so the same save can be retried", async () => {
    const row = await createAuthoredWorkflow({ name: "Phone draft" })
    const save = () => saveWorkflowThroughHost({ ...row, name: "Renamed" }, { base: row })

    // Outside any routed Host the queue refuses to take the job.
    clearActiveRuntimeTargetContext()
    await expect(save()).rejects.toThrow()
    expect(await getDb().workflows.get(row.id)).toMatchObject({
      name: "Phone draft",
      updatedAt: row.updatedAt,
    })

    setActiveRuntimeTargetContext(scope.accountId, scope.targetId)
    await expect(save()).resolves.toMatchObject({ workflow: { name: "Renamed" } })
  })

  // The Host stamps the save with its own clock, and the pull writes that row.
  it("saves again after the pull that confirms the save before it", async () => {
    const row = await createAuthoredWorkflow({ name: "Phone draft" })
    const { workflow: saved } = await saveWorkflowThroughHost(
      { ...row, name: "One" },
      { base: row }
    )
    await getDb().workflows.put({
      ...JSON.parse(JSON.stringify(saved)),
      createdAt: 5,
      updatedAt: saved.updatedAt + 60_000,
    })
    await expect(
      saveWorkflowThroughHost({ ...saved, name: "Two" }, { base: saved })
    ).resolves.toMatchObject({ workflow: { name: "Two" } })
  })

  it("refuses to write over a definition saved elsewhere, and queues nothing", async () => {
    const row = await createAuthoredWorkflow({ name: "Phone draft" })
    const elsewhere = { ...row, description: "From the desktop", updatedAt: row.updatedAt + 5 }
    await getDb().workflows.put(elsewhere)
    const mirrored = await getDb().workflows.get(row.id)
    expect(mirrored).toEqual(elsewhere)
    await getDb().mobileOutboundQueue.clear()
    await expect(
      saveWorkflowThroughHost({ ...row, name: "Mine" }, { base: row })
    ).rejects.toMatchObject({
      name: "WorkflowSaveConflictError",
      currentWorkflow: mirrored,
    })
    expect(await getDb().workflows.get(row.id)).toEqual(elsewhere)
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })
})

describe("the library's changes to a workflow", () => {
  it("stay in this process where it owns its workflows", async () => {
    writeAuthority = "local"
    const row = await createAuthoredWorkflow({ name: "Desktop draft" })
    await updateAuthoredWorkflow(row.id, { name: "Renamed" })
    await organizeAuthoredWorkflows([row.id], { tags: ["x"] })
    expect(await getDb().workflows.get(row.id)).toMatchObject({ name: "Renamed", tags: ["x"] })
    await deleteAuthoredWorkflows([row], { seen: await shown(row) })
    expect(await getDb().workflows.get(row.id)).toBeUndefined()
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })

  it("answer for each workflow of a delete, and retry only what is left of it", async () => {
    writeAuthority = "local"
    const [gone, kept, uncleared] = await createAuthoredWorkflows([
      { draft: { name: "Gone" } },
      { draft: { name: "Kept" } },
      { draft: { name: "Uncleared" } },
    ])
    await getDb().workflows.update(kept.id, { isBuiltIn: true })
    mockUnsync.mockImplementation(async ({ id }) => {
      if (id === uncleared.id) throw new Error("daemon unavailable")
    })
    const outcomes = await deleteAuthoredWorkflows([gone, kept, uncleared], {
      seen: await shown(gone, kept, uncleared),
    })
    expect(outcomes).toMatchObject([
      { id: gone.id, name: "Gone", status: "deleted" },
      { id: kept.id, name: "Kept", status: "kept", error: expect.stringMatching(/Built-in/) },
      { id: uncleared.id, name: "Uncleared", status: "uncleared", error: "daemon unavailable" },
    ])
    expect(await getDb().workflows.toCollection().primaryKeys()).toEqual([kept.id])

    await getDb().workflows.update(kept.id, { isBuiltIn: false })
    mockUnsync.mockReset().mockResolvedValue(undefined)
    const unfinished = outcomes.filter(({ status }) => status !== "deleted")
    expect(await retryWorkflowDeletions(unfinished, { seen: await shown(kept) })).toEqual([
      { id: kept.id, name: "Kept", status: "deleted" },
      { id: uncleared.id, name: "Uncleared", status: "deleted" },
    ])
    expect(mockUnsync.mock.calls.map(([{ id }]) => id).sort()).toEqual(
      [kept.id, uncleared.id].sort()
    )
    expect(await getDb().workflows.count()).toBe(0)
  })

  // Each of these used to change the mirror alone, and the next pull undid it.
  it("reach the Host as the fields that changed, after the saves queued before", async () => {
    const row = await createAuthoredWorkflow({ name: "Phone draft", description: "Old" })
    await queueSave({ ...row, name: "Edited" })
    await updateAuthoredWorkflow(row.id, { name: "Renamed", description: undefined })
    await organizeAuthoredWorkflows([row.id], { folderId: "wff_a" })
    expect(await getDb().workflows.get(row.id)).toMatchObject({
      name: "Renamed",
      folderId: "wff_a",
    })
    const [, save, rename, move] = await jobs()
    expect(save.payload).toMatchObject({ patch: { name: "Edited", nodes: [] } })
    expect(rename).toMatchObject({
      command: "workflow_update",
      channel: workflowHostChannel(row.id),
      payload: { id: row.id, patch: { name: "Renamed", description: null } },
    })
    expect(move.payload).toMatchObject({ id: row.id, patch: { folderId: "wff_a" } })
  })

  it("answer undefined for a workflow that is gone, and queue nothing", async () => {
    await expect(updateAuthoredWorkflow("wf_missing", { name: "x" })).resolves.toBeUndefined()
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })

  it("send only the rows a function changed, and no built-in", async () => {
    const tagged = await createAuthoredWorkflow({ name: "Tagged", tags: ["shared"] })
    const plain = await createAuthoredWorkflow({ name: "Plain" })
    await getDb().workflows.put(workflow({ id: "wf_builtin", isBuiltIn: true, tags: [] }))
    await getDb().mobileOutboundQueue.clear()
    await organizeAuthoredWorkflows([tagged.id, plain.id, "wf_builtin"], ({ tags }) =>
      tags?.includes("shared") ? undefined : { tags: [...(tags ?? []), "shared"] }
    )
    expect((await getDb().workflows.get("wf_builtin"))?.tags).toEqual(["shared"])
    expect((await jobs()).map((job) => job.payload)).toMatchObject([
      { id: plain.id, patch: { tags: ["shared"] } },
    ])
  })

  it("delete all of a selection or none, and drop the saves a delete makes moot", async () => {
    const [a, b] = await createAuthoredWorkflows([
      { draft: { name: "A" } },
      { draft: { name: "B" } },
    ])
    await queueSave(a)
    await deleteAuthoredWorkflows([a, b], {
      seen: await shown(a, b),
      label: (name) => `Delete ${name}`,
    })
    expect(await getDb().workflows.count()).toBe(0)
    const queued = await jobs()
    for (const { id, name } of [a, b]) {
      const forOne = queued.filter((job) => job.channel === workflowHostChannel(id))
      expect(forOne.map(({ command, payload, label }) => [command, payload.id, label])).toEqual([
        ["workflow_create", id, name],
        ["workflow_delete", id, `Delete ${name}`],
      ])
    }
  })

  it("keep every mirror row when one delete cannot be queued", async () => {
    const [a, b] = await createAuthoredWorkflows([
      { draft: { name: "A" } },
      { draft: { name: "B" } },
    ])
    const seen = await shown(a, b)
    clearActiveRuntimeTargetContext()
    await expect(deleteAuthoredWorkflows([a, b], { seen })).rejects.toThrow()
    expect(await getDb().workflows.count()).toBe(2)
  })
})

describe("library folders", () => {
  it("stay in this process where it owns its workflows", async () => {
    writeAuthority = "local"
    const folder = await createAuthoredFolder({ name: "Reports" })
    await renameAuthoredFolder(folder.id, "Weekly")
    expect((await getDb().workflowFolders.get(folder.id))?.name).toBe("Weekly")
    await deleteAuthoredFolder(folder.id)
    expect(await getDb().workflowFolders.count()).toBe(0)
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })

  it("reach the Host in the order they were changed, each as it then is", async () => {
    const folder = await createAuthoredFolder({ name: "Reports" })
    await renameAuthoredFolder(folder.id, "Weekly")
    await deleteAuthoredFolder(folder.id)
    const queued = await jobs()
    expect(new Set(queued.map((job) => job.channel)).size).toBe(1)
    expect(queued.map(({ command, payload }) => [command, payload])).toEqual([
      ["workflow_folder_upsert", { id: folder.id, name: "Reports", parentFolderId: "root" }],
      ["workflow_folder_upsert", { id: folder.id, name: "Weekly", parentFolderId: "root" }],
      ["workflow_folder_delete", { id: folder.id }],
    ])
    // Held back from the pull until the Host has them.
    expect([...(await pendingWorkflowHostWriteIds())]).toEqual([folder.id])
  })

  it("queue nothing for a folder that is gone", async () => {
    await renameAuthoredFolder("wff_missing", "x")
    await deleteAuthoredFolder("wff_missing")
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })
})

it("commits recovery cleanup with the paired mirror and its outgoing save", async () => {
  const original = await createAuthoredWorkflow({ name: "Original" })
  const db = getDb()
  const copy = {
    workflowId: original.id,
    workflow: { ...original, name: "Draft" },
    baseDigest: "base",
    updatedAt: 3,
  }
  await db.workflowUnsavedEdits.put(copy)
  const save = () =>
    saveWorkflowThroughHost({ ...original, name: "After" }, { base: original, recovery: copy })
  clearActiveRuntimeTargetContext()
  await expect(save()).rejects.toThrow()
  expect(await db.workflowUnsavedEdits.get(original.id)).toEqual(copy)
  expect((await db.workflows.get(original.id))?.name).toBe("Original")
  setActiveRuntimeTargetContext(scope.accountId, scope.targetId)
  const failEnqueue = () => {
    throw new Error("Could not queue workflow save")
  }
  db.mobileOutboundQueue.hook("creating", failEnqueue)
  try {
    await expect(save()).rejects.toThrow("Could not queue workflow save")
  } finally {
    db.mobileOutboundQueue.hook("creating").unsubscribe(failEnqueue)
  }
  expect(await db.workflowUnsavedEdits.get(original.id)).toEqual(copy)
  expect((await db.workflows.get(original.id))?.name).toBe("Original")
  expect((await db.mobileOutboundQueue.toArray()).map((row) => row.command)).toEqual([
    "workflow_create",
  ])
  await save()
  expect(await db.workflowUnsavedEdits.get(original.id)).toBeUndefined()
  expect((await db.workflows.get(original.id))?.name).toBe("After")
  expect(await db.mobileOutboundQueue.count()).toBe(2)
})

it("does not reroute a pending paired save to the next target", async () => {
  const row = await createAuthoredWorkflow({ name: "Original" })
  const pending = saveWorkflowThroughHost(
    { ...row, name: "Edit for the first target" },
    { base: row }
  )
  setActiveRuntimeTargetContext(scope.accountId, "host-other")
  await expect(pending).rejects.toThrow("outbound_queue_scope_changed")
  expect((await getDb().workflows.get(row.id))?.name).toBe("Original")
  expect((await getDb().mobileOutboundQueue.toArray()).map((item) => item.command)).toEqual([
    "workflow_create",
  ])
})

// A Host that moved on while the client was away used to be overwritten.
describe("what a queued change was made from", () => {
  const bases = (row: { payload: Record<string, unknown> }) => row.payload.baseDigests as string[]
  const digest = workflowDefinitionDigest

  it("is the definition the save replaced, and of an earlier save that may have landed", async () => {
    const row = await createAuthoredWorkflow({ name: "Seen" })
    await getDb().mobileOutboundQueue.clear()
    const { workflow: first } = await saveWorkflowThroughHost(
      { ...row, name: "First" },
      { base: row }
    )
    expect(bases((await jobs())[0])).toEqual([digest(row)])

    // Nobody knows whether the first save got through: either is no surprise.
    const { workflow: second } = await saveWorkflowThroughHost(
      { ...first, name: "Second" },
      { base: first }
    )
    const [only, ...rest] = await jobs()
    expect(rest).toEqual([])
    expect(only.payload.patch).toMatchObject({ name: "Second" })
    expect(bases(only).sort()).toEqual([digest(row), digest(first)].sort())
    expect(bases(only)).not.toContain(digest(second))
  })

  it("stays known through a save on the wire and one the queue gave up on", async () => {
    const row = await createAuthoredWorkflow({ name: "Seen" })
    await getDb().mobileOutboundQueue.clear()
    for (const status of ["sending", "deadlettered"] as const) {
      const base = (await getDb().workflows.get(row.id))!
      await saveWorkflowThroughHost({ ...base, name: `Before ${status}` }, { base })
      const newest = (await jobs()).at(-1)!
      await getDb().mobileOutboundQueue.update(newest.id, { status })
    }
    const base = (await getDb().workflows.get(row.id))!
    await saveWorkflowThroughHost({ ...base, name: "Last" }, { base })
    expect(bases((await jobs()).at(-1)!)).toContain(digest(row))
  })

  it("is the changed fields for a change of some of them", async () => {
    const row = await createAuthoredWorkflow({ name: "Seen", description: "Old" })
    await updateAuthoredWorkflow(row.id, { name: "Renamed" })
    await organizeAuthoredWorkflows([row.id], { folderId: "wff_a" })
    const [, rename, move] = await jobs()
    expect(bases(rename)).toEqual([workflowFieldsDigest(row, ["name"]), digest(row)])
    expect(bases(move)).toContain(workflowFieldsDigest(row, ["folderId"]))
  })

  it("uses only the current mirror's exact publication pointer before the Host answers", async () => {
    const row = await createAuthoredWorkflow({ name: "Published while online" })
    const db = getDb()
    const published = {
      toolName: "offline",
      at: 1,
      deploymentId: "host-prod",
      versionId: "v1",
      deploymentRevision: 4,
    }
    const deployment = {
      id: published.deploymentId,
      accountId: "acct_host",
      workflowId: row.id,
      environment: "production",
      versionId: published.versionId,
      revision: published.deploymentRevision,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    } as const
    await db.workflowDeployments.bulkPut([
      deployment,
      { ...deployment, id: "stage", environment: "staging" },
      { ...deployment, id: "foreign", accountId: "acct_unrelated", environment: "other" },
    ])
    await db.workflows.update(row.id, { published })
    const select = (id: string) =>
      setRuntimeSnapshot({
        target: { kind: "companion", id, platform: "mobile", hostKind: "desktop" },
        connectionState: "offline",
        vaultState: "unlocked",
      })
    const environments = async () => (await shown(row))[row.id].environments
    select("another-host")
    expect(await environments()).toEqual([])
    select(scope.targetId)
    expect(await environments()).toEqual(["production", "staging"])
    for (const stale of [
      { ...published, deploymentId: "missing" },
      { ...published, versionId: "changed" },
      { ...published, deploymentRevision: 3 },
    ]) {
      await db.workflows.update(row.id, { published: stale })
      expect(await environments()).toEqual([])
    }
    await db.workflows.update(row.id, { published })
    await deleteAuthoredWorkflows([row], { seen: await shown(row) })
    expect((await db.workflowDeployments.get("host-prod"))?.status).toBe("disabled")
    expect((await db.workflowDeployments.get("stage"))?.status).toBe("disabled")
    expect((await db.workflowDeployments.get("foreign"))?.status).toBe("active")
  })

  it.each(["mobile", "web"] as const)(
    "shows and disables only the paired Host's deployment when %s goes offline",
    async (platform) => {
      const row = await createAuthoredWorkflow({ name: "Remote release" })
      const deployments = getDb().workflowDeployments
      const deployment = {
        id: "published",
        accountId: "acct_host",
        workflowId: row.id,
        environment: "production",
        versionId: "v1",
        revision: 1,
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      } as const
      await deployments.bulkPut([
        deployment,
        { ...deployment, id: "local", accountId: scope.accountId, environment: "staging" },
        { ...deployment, id: "other", accountId: "acct_other", environment: "staging" },
      ])
      setRuntimeSnapshot({
        target: { kind: "companion", platform, hostKind: "desktop", id: scope.targetId },
        vaultState: "unlocked",
        connectionState: "offline",
        host: {
          compatible: true,
          operations: [],
          hostStateScope: { accountId: deployment.accountId, runtimeTargetId: "local-host" },
        },
      })
      const seen = await shown(row)
      expect(seen[row.id].environments).toEqual(["production"])
      await deleteAuthoredWorkflows([row], { seen })
      expect((await jobs()).at(-1)).toMatchObject({
        command: "workflow_delete",
        payload: { id: row.id, environments: ["production"], baseDigests: [digest(row)] },
        accountId: scope.accountId,
        targetId: scope.targetId,
      })
      expect(await deployments.get("published")).toMatchObject({ status: "disabled", revision: 2 })
      for (const id of ["local", "other"]) {
        expect(await deployments.get(id)).toMatchObject({ status: "active", revision: 1 })
      }
    }
  )

  it("names the definition and the environments a delete was decided on", async () => {
    const row = await createAuthoredWorkflow({ name: "Seen" })
    await getDb().workflowDeployments.put({
      id: "dep",
      accountId: getActiveAccountId(),
      workflowId: row.id,
      environment: "staging",
      versionId: "v1",
      revision: 1,
      status: "active",
    } as never)
    await deleteAuthoredWorkflows([row], { seen: await shown(row) })
    expect((await jobs()).at(-1)).toMatchObject({
      command: "workflow_delete",
      payload: { id: row.id, baseDigests: [digest(row)], environments: ["staging"] },
    })
  })
})

describe("a workflow that is no longer what the delete dialog showed", () => {
  const run = (id: string, workflowId: string) =>
    ({
      id,
      workflowId,
      status: "running",
      startedAt: 1,
      workflowSnapshot: workflow({ id: workflowId }),
    }) as never

  it.each(["local", "host"] as const)(
    "is kept, and only after another look deleted (%s)",
    async (authority) => {
      const [busy, idle] = await createAuthoredWorkflows([
        { draft: { name: "Busy" } },
        { draft: { name: "Idle" } },
      ])
      await getDb().mobileOutboundQueue.clear()
      writeAuthority = authority
      const seen = await shown(busy, idle)
      await getDb().workflowRuns.put(run("r1", busy.id))

      const outcomes = await deleteAuthoredWorkflows([busy, idle], { seen })
      expect(outcomes).toEqual([
        { id: busy.id, name: "Busy", status: "changed" },
        { id: idle.id, name: "Idle", status: "deleted" },
      ])
      expect(await getDb().workflows.toCollection().primaryKeys()).toEqual([busy.id])
      const queued = (await jobs()).map(({ payload }) => payload.id)
      expect(queued).toEqual(authority === "host" ? [idle.id] : [])

      await getDb().workflowRuns.clear()
      await getDb().workflowRuns.put(run("r1", busy.id))
      const again = outcomes.filter(({ status }) => status === "changed")
      expect(await retryWorkflowDeletions(again, { seen: await shown(busy) })).toEqual([
        { id: busy.id, name: "Busy", status: "deleted" },
      ])
      expect(await getDb().workflows.count()).toBe(0)
    }
  )

  it("is kept when nothing of it was shown", async () => {
    writeAuthority = "local"
    const row = await createAuthoredWorkflow({ name: "Unseen" })
    expect(await deleteAuthoredWorkflows([row], { seen: {} })).toMatchObject([
      { status: "changed" },
    ])
    expect(await getDb().workflows.count()).toBe(1)
  })
})

describe("a save the Host refused", () => {
  const REFUSED = "draft_changed: Workflow on this Host is not the definition the caller has"

  async function refusedSave() {
    const row = await createAuthoredWorkflow({ name: "Seen" })
    await getDb().mobileOutboundQueue.clear()
    await saveWorkflowThroughHost({ ...row, name: "Mine" }, { base: row })
    const [save] = await jobs()
    await getDb().mobileOutboundQueue.update(save.id, {
      status: "deadlettered",
      lastError: REFUSED,
    })
    const mine = (await getDb().workflows.get(row.id))!
    const theirs: WorkflowRow = { ...row, name: "Theirs", updatedAt: mine.updatedAt + 1 }
    return { row, mine, theirs, save }
  }

  it("keeps both versions: the Host's in the mirror, this one as unsaved edits", async () => {
    const { mine, theirs } = await refusedSave()
    await expect(
      awaitWorkflowHostWritesSettled(theirs.id, { timeoutMs: 0 })
    ).resolves.toMatchObject({ outcome: "refused", reason: "draft_changed" })

    await replaceMirroredWorkflows([theirs])
    expect(await getDb().workflows.get(theirs.id)).toEqual(theirs)
    const edits = await getDb().workflowUnsavedEdits.get(theirs.id)
    expect(edits?.workflow).toEqual(mine)
    // The editor asks, because they were not made on the Host's version.
    expect(continuesStored(edits!, theirs)).toBe(false)
    // The save it stood for is done with, and the two agree again.
    expect(await jobs()).toEqual([])
    await expect(awaitWorkflowHostWritesSettled(theirs.id, { timeoutMs: 0 })).resolves.toEqual({
      outcome: "settled",
    })
  })

  it("never replaces edits that were made on top of it", async () => {
    const { mine, theirs, save } = await refusedSave()
    const newer = {
      workflowId: mine.id,
      workflow: { ...mine, name: "Mine, and more" },
      baseDigest: workflowDefinitionDigest(mine),
      updatedAt: save.createdAt + 1,
    }
    await getDb().workflowUnsavedEdits.put(newer)
    await replaceMirroredWorkflows([theirs])
    expect(await getDb().workflowUnsavedEdits.get(mine.id)).toEqual(newer)
  })

  it("leaves nothing behind when the Host has it after all", async () => {
    const { mine } = await refusedSave()
    await replaceMirroredWorkflows([{ ...mine, updatedAt: mine.updatedAt + 1 }])
    expect(await getDb().workflowUnsavedEdits.count()).toBe(0)
    expect(await jobs()).toEqual([])
  })

  it("blocks nothing once the Host's row replaced a refused rename or delete", async () => {
    const row = await createAuthoredWorkflow({ name: "Seen" })
    await getDb().mobileOutboundQueue.clear()
    await updateAuthoredWorkflow(row.id, { name: "Mine" })
    await getDb().mobileOutboundQueue.toCollection().modify({
      status: "deadlettered",
      lastError: REFUSED,
    })
    const settled = () => awaitWorkflowHostWritesSettled(row.id, { timeoutMs: 0 })
    await expect(settled()).resolves.toMatchObject({ outcome: "refused" })
    await replaceMirroredWorkflows([{ ...row, name: "Theirs" }])
    await expect(settled()).resolves.toEqual({ outcome: "settled" })
    // A rename is a small thing to do again; only a whole definition is kept.
    expect(await getDb().workflowUnsavedEdits.count()).toBe(0)
  })
})
