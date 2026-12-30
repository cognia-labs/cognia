// CRUD coverage for the workflows table — list/get/create/update/replace/
// delete plus duplicate and seed.

import {
  createWorkflow,
  deleteWorkflow,
  ActiveWorkflowRunDeleteError,
  clearTerminalRunsForWorkflow,
  deleteWorkflowRun,
  deleteTerminalWorkflowRuns,
  finishWorkflowDeletion,
  listChildWorkflowRuns,
  listFilteredWorkflowRuns,
  queryWorkflowRunListPage,
  summarizeWorkflowRunHistory,
  WorkflowCleanupError,
  WorkflowSaveConflictError,
  acknowledgeRun,
  getLastRunStatuses,
  getRecentlyFailedWorkflowIds,
  getRunCounts,
  getWorkflow,
  getWorkflowRun,
  listDeadLetters,
  listTemplateWorkflows,
  listUserWorkflows,
  listWorkflows,
  listWorkflowsByUpdated,
  listWorkflowsInFolder,
  listWorkflowRuns,
  organizeWorkflows,
  putDerivedWorkflow,
  replaceWorkflow,
  seedBuiltInWorkflows,
  updateWorkflow,
} from "./workflows"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { ROOT_FOLDER_ID } from "@/types/workflow/folder"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import type { RunListFilters } from "@/lib/workflow/runs/run-list-filter"
import type {
  WorkflowWaitEvent,
  WorkflowWaitpoint,
} from "@cognia/plugin-contract/types/workflow/waitpoint"

jest.mock("@/lib/workflow/runtime/webhook-bridge", () => ({
  syncWorkflowTriggers: jest.fn(async () => undefined),
  unsyncWorkflowTriggers: jest.fn(async () => undefined),
}))

const deleteUnusedHttpCredentialsMock = jest.fn(
  async (_removed: readonly { id: string }[]) => undefined
)
jest.mock("@/lib/workflow/credentials/unused-credentials", () => ({
  deleteUnusedHttpCredentials: (removed: readonly { id: string }[]) =>
    deleteUnusedHttpCredentialsMock(removed),
}))

const triggerProjectionMocks = jest.requireMock("@/lib/workflow/runtime/webhook-bridge") as {
  syncWorkflowTriggers: jest.Mock
  unsyncWorkflowTriggers: jest.Mock
}
const syncWorkflowTriggersMock = triggerProjectionMocks.syncWorkflowTriggers
const unsyncWorkflowTriggersMock = triggerProjectionMocks.unsyncWorkflowTriggers

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflows.clear()
  await getDb().workflowFolders.clear()
  await getDb().workflowRuns.clear()
  syncWorkflowTriggersMock.mockReset().mockResolvedValue(undefined)
  unsyncWorkflowTriggersMock.mockClear()
})
afterAll(dbFixture.dispose)

function manualNode(id: string, x = 0): VisualWorkflow["nodes"][number] {
  return {
    id,
    type: "trigger.manual",
    typeVersion: 1,
    position: { x, y: 0 },
    data: { label: "Run", params: {} },
  }
}

describe("listWorkflowRuns pagination", () => {
  async function seedHistory() {
    const workflowSnapshot = await createWorkflow({ name: "History" })
    await getDb().workflowRuns.bulkPut(
      [
        { id: "r-a", workflowId: "selected", startedAt: 20 },
        { id: "r-b", workflowId: "selected", startedAt: 20 },
        { id: "r-c", workflowId: "selected", startedAt: 0 },
        { id: "r-d", workflowId: "selected", startedAt: -1 },
        { id: "r-other", workflowId: "other", startedAt: 30 },
      ].map((row) => ({
        ...row,
        status: "succeeded" as const,
        triggerKind: "trigger.manual" as const,
        triggerPayload: { input: row.id },
        workflowSnapshot,
      }))
    )
  }

  it("pages only the selected workflow and preserves descending primary-key ties", async () => {
    await seedHistory()
    const rows = await listWorkflowRuns({ workflowId: "selected", offset: 1, limit: 2 })
    expect(rows.map((row) => row.id)).toEqual(["r-a", "r-c"])
    expect(rows[0].triggerPayload).toEqual({ input: "r-a" })
    expect(rows[0].workflowSnapshot.name).toBe("History")
    expect((await listWorkflowRuns({ workflowId: "selected" })).map((row) => row.id)).toEqual([
      "r-b",
      "r-a",
      "r-c",
      "r-d",
    ])
    expect(await listWorkflowRuns({ workflowId: "missing" })).toEqual([])
    expect(await listWorkflowRuns({ workflowId: "selected", offset: 10 })).toEqual([])
  })

  it.each([
    { offset: 0, limit: 0, ids: [] },
    { offset: -2, limit: 10, ids: ["r-c", "r-d"] },
    { offset: 0, limit: -1, ids: ["r-b", "r-a", "r-c"] },
    { offset: 1.5, limit: 2, ids: ["r-a", "r-c"] },
    { offset: 0, limit: Number.POSITIVE_INFINITY, ids: ["r-b", "r-a", "r-c", "r-d"] },
  ])(
    "preserves slice semantics for offset=$offset limit=$limit",
    async ({ offset, limit, ids }) => {
      await seedHistory()
      expect(
        (await listWorkflowRuns({ workflowId: "selected", offset, limit })).map((row) => row.id)
      ).toEqual(ids)
    }
  )

  it("retains legacy rows missing the compound-index timestamp", async () => {
    await seedHistory()
    const legacy = await getDb().workflowRuns.get("r-a")
    await getDb().workflowRuns.put({
      ...legacy!,
      id: "legacy",
      workflowId: "legacy",
      startedAt: undefined,
    } as unknown as NonNullable<typeof legacy>)
    expect(
      (await listWorkflowRuns({ workflowId: "legacy", limit: 1 })).map((row) => row.id)
    ).toEqual(["legacy"])
    await getDb().workflowRuns.put({ ...legacy!, id: "legacy-timed", workflowId: "legacy" })
    expect(
      (await listWorkflowRuns({ workflowId: "legacy", offset: 1, limit: 1 })).map((row) => row.id)
    ).toEqual(["legacy"])
  })

  it("keeps empty workflow ids on the existing global listing path", async () => {
    await seedHistory()
    const query = { offset: 1, limit: 2 }
    expect(await listWorkflowRuns({ ...query, workflowId: "" })).toEqual(
      await listWorkflowRuns(query)
    )
  })
})

describe("createWorkflow", () => {
  it("inserts a row with sensible defaults and returns the new shape", async () => {
    const wf = await createWorkflow({ name: "  Daily digest  " })
    expect(wf.id).toMatch(/^wf_/)
    expect(wf.name).toBe("Daily digest")
    expect(wf.schemaVersion).toBe(2)
    expect(wf.isBuiltIn).toBe(false)
    expect(wf.isTemplate).toBe(false)
    expect(wf.tags).toEqual([])
    expect(wf.nodes).toEqual([])
    expect(wf.edges).toEqual([])
    expect(wf.settings.errorPolicy).toBe("stop")
    // New workflows default to parallel ready-set scheduling. Regression for
    // the field-enumerated cloneSettings dropping maxConcurrency.
    expect(wf.settings.maxConcurrency).toBe(4)
    expect(wf.viewport).toEqual({ x: 0, y: 0, zoom: 1 })
    expect(wf.createdAt).toBe(wf.updatedAt)
  })

  // ── ADR-0070 Phase 3 — migration stamp ─────────────────────────────────
  it("stamps riskGating on new workflows", async () => {
    const wf = await createWorkflow({ name: "X" })
    expect(wf.settings.riskGating).toBe(true)
  })

  it("stamps riskGating even when the caller supplies its own settings", async () => {
    // The stamp merges over draft.settings rather than living in the defaults,
    // so a seeded/templated workflow is gated too.
    const wf = await createWorkflow({
      name: "X",
      settings: {
        errorPolicy: "continue",
        timeoutMs: 1000,
        concurrency: 5,
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 500 },
      },
    })
    expect(wf.settings.riskGating).toBe(true)
    expect(wf.settings.errorPolicy).toBe("continue")
  })

  it("creates under a caller-held id, and a replay of that create returns the same row", async () => {
    const first = await createWorkflow({ name: "From phone" }, { id: "wf_phone_abc123" })
    expect(first.id).toBe("wf_phone_abc123")
    const replay = await createWorkflow({ name: "Replayed" }, { id: "wf_phone_abc123" })
    expect(replay.name).toBe("From phone")
    expect(await getDb().workflows.count()).toBe(1)
    await expect(createWorkflow({ name: "x" }, { id: "../etc" })).rejects.toThrow(
      /invalid workflow id/
    )
  })

  it("falls back to 'Untitled workflow' on empty name", async () => {
    const wf = await createWorkflow({ name: "   " })
    expect(wf.name).toBe("Untitled workflow")
  })

  it("preserves caller-supplied nodes/edges/settings/viewport", async () => {
    const wf = await createWorkflow({
      name: "X",
      nodes: [manualNode("n1")],
      edges: [],
      tags: ["seed"],
      settings: {
        errorPolicy: "continue",
        timeoutMs: 1000,
        concurrency: 5,
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 500 },
      },
      viewport: { x: 100, y: 200, zoom: 1.5 },
    })
    expect(wf.nodes).toHaveLength(1)
    expect(wf.tags).toEqual(["seed"])
    expect(wf.settings.errorPolicy).toBe("continue")
    expect(wf.settings.concurrency).toBe(5)
    expect(wf.viewport?.zoom).toBe(1.5)
  })

  it("preserves every content field supplied by a complete draft", async () => {
    const wf = await createWorkflow({
      name: "Complete",
      complexity: "advanced",
      variables: { REGION: "eu" },
      pinData: { n1: { preview: true } },
      staticData: { cursor: 7 },
      interface: { inputSchema: { type: "object" }, outputSchema: { type: "string" } },
      settings: {
        ...DEFAULT_WORKFLOW_SETTINGS,
        riskGating: false,
        onFailure: { runCatchNodes: false, notify: true },
      },
    })

    expect(wf).toMatchObject({
      complexity: "advanced",
      variables: { REGION: "eu" },
      pinData: { n1: { preview: true } },
      staticData: { cursor: 7 },
      interface: { inputSchema: { type: "object" }, outputSchema: { type: "string" } },
    })
    expect(wf.settings.riskGating).toBe(false)
    expect(wf.settings.onFailure).toEqual({ runCatchNodes: false, notify: true })
  })

  it("never accepts publication state through the ordinary create boundary", async () => {
    const wf = await createWorkflow({
      name: "Cannot bypass publish",
      published: { at: 100, toolName: "wf_bypass" },
    } as Parameters<typeof createWorkflow>[0] & {
      published: { at: number; toolName: string }
    })

    expect(wf.published).toBeUndefined()
  })

  it("keeps draft triggers unregistered until the workflow is deployed", async () => {
    const wf = await createWorkflow({ name: "Projected", nodes: [manualNode("trigger-a")] })

    expect(syncWorkflowTriggersMock).not.toHaveBeenCalled()
    expect(unsyncWorkflowTriggersMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: wf.id, nodes: wf.nodes }),
      undefined
    )
  })

  it("keeps the database write when trigger projection fails", async () => {
    const onTriggerRegistration = jest.fn()
    unsyncWorkflowTriggersMock.mockRejectedValueOnce(new Error("native runtime unavailable"))

    const wf = await createWorkflow(
      { name: "Still persisted", nodes: [manualNode("trigger-a")] },
      { onTriggerRegistration }
    )

    expect((await getWorkflow(wf.id))?.name).toBe("Still persisted")
    expect(onTriggerRegistration).toHaveBeenCalledWith({
      ok: false,
      error: "native runtime unavailable",
    })
  })
})

describe("listWorkflows / listWorkflowsByUpdated", () => {
  it("returns rows ordered by name ascending", async () => {
    await createWorkflow({ name: "Charlie" })
    await createWorkflow({ name: "Alpha" })
    await createWorkflow({ name: "Bravo" })
    const rows = await listWorkflows()
    expect(rows.map((r) => r.name)).toEqual(["Alpha", "Bravo", "Charlie"])
  })

  it("orders by updatedAt newest-first when requested", async () => {
    const a = await createWorkflow({ name: "A" })
    await new Promise((r) => setTimeout(r, 5))
    const b = await createWorkflow({ name: "B" })
    await new Promise((r) => setTimeout(r, 5))
    await updateWorkflow(a.id, { description: "touch" })
    const rows = await listWorkflowsByUpdated()
    expect(rows[0].id).toBe(a.id)
    expect(rows[1].id).toBe(b.id)
  })
})

describe("listTemplateWorkflows / listUserWorkflows", () => {
  it("filters templates and built-ins out of the user list", async () => {
    const userOne = await createWorkflow({ name: "User one" })
    await createWorkflow({ name: "Template one", isTemplate: true })
    await seedBuiltInWorkflows([
      {
        ...userOne,
        id: "wf_builtin_seed",
        name: "Seed built-in",
        isBuiltIn: true,
        isTemplate: false,
      },
    ])
    const templates = await listTemplateWorkflows()
    const userOnes = await listUserWorkflows()
    expect(templates.map((w) => w.name)).toEqual(["Template one"])
    expect(userOnes.map((w) => w.name)).toEqual(["User one"])
  })
})

it("returns registration failure after committing an editor save", async () => {
  const wf = await createWorkflow({ name: "Saved", nodes: [manualNode("t")] })
  unsyncWorkflowTriggersMock.mockRejectedValueOnce(new Error("native runtime unavailable"))
  const result = await replaceWorkflow({ ...wf, name: "Saved despite registration failure" })
  expect(result.triggerRegistration).toEqual({ ok: false, error: "native runtime unavailable" })
  expect((await getWorkflow(wf.id))?.name).toBe("Saved despite registration failure")
})

describe("updateWorkflow / replaceWorkflow", () => {
  it("merges patch and bumps updatedAt", async () => {
    const wf = await createWorkflow({ name: "A" })
    const before = wf.updatedAt
    await new Promise((r) => setTimeout(r, 5))
    await updateWorkflow(wf.id, { description: "patched" })
    const fresh = await getWorkflow(wf.id)
    expect(fresh?.description).toBe("patched")
    expect(fresh?.updatedAt).toBeGreaterThan(before)
  })

  it("replaces the full row but refuses missing ids", async () => {
    const wf = await createWorkflow({ name: "A" })
    const replacement = { ...wf, name: "Renamed", nodes: [manualNode("n_new")] }
    await replaceWorkflow(replacement)
    const fresh = await getWorkflow(wf.id)
    expect(fresh?.name).toBe("Renamed")
    expect(fresh?.nodes).toHaveLength(1)
    await expect(replaceWorkflow({ ...wf, id: "wf_missing" })).rejects.toThrow(/not found/)
  })

  it("keeps complete post-update and replacement draft snapshots unregistered", async () => {
    const wf = await createWorkflow({ name: "A" })
    unsyncWorkflowTriggersMock.mockClear()

    await updateWorkflow(wf.id, { nodes: [manualNode("updated-trigger")] })
    expect(unsyncWorkflowTriggersMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: wf.id, nodes: [manualNode("updated-trigger")] }),
      undefined
    )

    const replacement = {
      ...(await getWorkflow(wf.id))!,
      nodes: [manualNode("replacement-trigger")],
    }
    await replaceWorkflow(replacement)
    expect(unsyncWorkflowTriggersMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: wf.id, nodes: [manualNode("replacement-trigger")] }),
      undefined
    )
  })

  it("rejects protected metadata injected through an ordinary update patch", async () => {
    const initialInterface = {
      inputSchema: { type: "object" },
      outputSchema: { type: "string" },
    }
    const wf = await createWorkflow({ name: "Protected", interface: initialInterface })
    const canonicalUpdatedAt = wf.updatedAt + 500
    const now = jest.spyOn(Date, "now").mockReturnValue(canonicalUpdatedAt)

    try {
      const updated = await updateWorkflow(wf.id, {
        id: "wf_injected",
        createdAt: 0,
        updatedAt: 0,
        schemaVersion: 999,
        interface: {
          inputSchema: { type: "array" },
          outputSchema: { type: "number" },
        },
        published: { at: 1, toolName: "wf_injected" },
        description: "Allowed",
      } as Parameters<typeof updateWorkflow>[1] & Record<string, unknown>)

      if (!updated) throw new Error("updated workflow was not returned")
      expect(updated).toMatchObject({
        id: wf.id,
        createdAt: wf.createdAt,
        updatedAt: canonicalUpdatedAt,
        schemaVersion: wf.schemaVersion,
        interface: initialInterface,
        description: "Allowed",
      })
      expect(updated.published).toBeUndefined()
      expect(await getWorkflow("wf_injected")).toBeUndefined()
    } finally {
      now.mockRestore()
    }
  })
})

describe("deleteWorkflow", () => {
  it("keeps the workflow and its triggers if the deletion cannot be mirrored", async () => {
    const wf = await createWorkflow({ name: "A", nodes: [manualNode("n_manual")] })
    unsyncWorkflowTriggersMock.mockClear()
    const fail = jest
      .spyOn(getDb().syncTombstones, "bulkPut")
      .mockRejectedValueOnce(new Error("write failed"))
    try {
      await expect(deleteWorkflow(wf.id)).rejects.toThrow("write failed")
      expect(await getWorkflow(wf.id)).toBeDefined()
      expect(unsyncWorkflowTriggersMock).not.toHaveBeenCalled()
    } finally {
      fail.mockRestore()
    }
  })

  it("removes a user-created row", async () => {
    const wf = await createWorkflow({ name: "A" })
    await deleteWorkflow(wf.id)
    expect(await getWorkflow(wf.id)).toBeUndefined()
  })

  it("unregisters trigger nodes after deleting the workflow row and Skill atomically", async () => {
    const wf = await createWorkflow({ name: "A", nodes: [manualNode("n_manual")] })

    await deleteWorkflow(wf.id)

    expect(unsyncWorkflowTriggersMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: wf.id, nodes: wf.nodes })
    )
    expect(await getWorkflow(wf.id)).toBeUndefined()
  })

  it("keeps triggers registered when the atomic workflow and Skill delete rolls back", async () => {
    const wf = await createWorkflow({ name: "A", nodes: [manualNode("n_manual")] })
    const publication = await publishWorkflow(wf.id, 10)
    unsyncWorkflowTriggersMock.mockClear()
    const skillDelete = jest
      .spyOn(getDb().skills, "delete")
      .mockRejectedValueOnce(new Error("skill delete failed"))

    try {
      await expect(deleteWorkflow(wf.id)).rejects.toThrow("skill delete failed")

      expect(unsyncWorkflowTriggersMock).not.toHaveBeenCalled()
      expect(await getWorkflow(wf.id)).toBeDefined()
      expect(await getDb().skills.get(publication.skillId)).toBeDefined()
    } finally {
      skillDelete.mockRestore()
    }
  })

  // Convergence 0b B2: the delete is committed before triggers are
  // unregistered, so a failed unregister must not skip the tombstone.
  it("still records the tombstone when unregistering its triggers fails, then reports it", async () => {
    const wf = await createWorkflow({ name: "A", nodes: [manualNode("n_manual")] })
    unsyncWorkflowTriggersMock.mockRejectedValueOnce(new Error("daemon unavailable"))

    await expect(deleteWorkflow(wf.id)).rejects.toThrow("daemon unavailable")

    expect(await getWorkflow(wf.id)).toBeUndefined()
    const ids = (await getDb().syncTombstones.where("table").equals("workflows").toArray()).map(
      (t) => t.id
    )
    expect(ids).toContain(wf.id)
  })

  it("hands the deleted row to the cleanup of its HTTP keys", async () => {
    const wf = await createWorkflow({ name: "A" })
    await deleteWorkflow(wf.id)
    expect(deleteUnusedHttpCredentialsMock).toHaveBeenCalledWith([
      expect.objectContaining({ id: wf.id, name: "A" }),
    ])
  })

  it("does the whole clean-up, says what failed, and can do it again", async () => {
    const wf = await createWorkflow({ name: "A", nodes: [manualNode("n_manual")] })
    await getDb().workflowRuns.bulkAdd([
      { id: "run_done", workflowId: wf.id, status: "succeeded", startedAt: 1 },
      { id: "run_waiting", workflowId: wf.id, status: "waiting", startedAt: 2 },
    ] as WorkflowRunRow[])
    unsyncWorkflowTriggersMock.mockRejectedValueOnce(new Error("daemon unavailable"))
    deleteUnusedHttpCredentialsMock.mockRejectedValueOnce(new Error("keyring locked"))

    const failure = await deleteWorkflow(wf.id).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(WorkflowCleanupError)
    expect(failure).toMatchObject({
      message: "daemon unavailable; keyring locked",
      workflow: { id: wf.id },
    })
    // The steps in between ran: the waiting run was stopped, and both went.
    expect(await getDb().workflowRuns.count()).toBe(0)
    unsyncWorkflowTriggersMock.mockClear()
    await finishWorkflowDeletion((failure as WorkflowCleanupError).workflow)
    expect(unsyncWorkflowTriggersMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: wf.id, nodes: wf.nodes })
    )
  })

  it("records a tombstone so the deletion mirrors to phones (v61)", async () => {
    const wf = await createWorkflow({ name: "A" })
    await deleteWorkflow(wf.id)
    const ids = (await getDb().syncTombstones.where("table").equals("workflows").toArray()).map(
      (t) => t.id
    )
    expect(ids).toEqual([wf.id])
  })

  it("rejects deletion of built-ins", async () => {
    const wf = await createWorkflow({ name: "Built-in source" })
    await seedBuiltInWorkflows([{ ...wf, id: "wf_builtin_x" }])
    await expect(deleteWorkflow("wf_builtin_x")).rejects.toThrow(/Built-in/)
  })

  it("is a no-op on missing ids", async () => {
    await expect(deleteWorkflow("wf_missing")).resolves.toBeUndefined()
  })

  it("cascades to drop orphan fan-out subscriptions", async () => {
    const { createFanoutSubscription, listForWorkflow } =
      await import("@/lib/db/workflow-fanout-subscriptions")
    const wf = await createWorkflow({ name: "ToDelete" })
    await createFanoutSubscription({
      workflowId: wf.id,
      adapterId: "lark:a",
      conversationKey: "lark:lark:a:c1",
      createdBy: "settings-ui",
    })
    expect(await listForWorkflow(wf.id, { includeDisabled: true })).toHaveLength(1)
    await deleteWorkflow(wf.id)
    expect(await listForWorkflow(wf.id, { includeDisabled: true })).toHaveLength(0)
  })
})

describe("putDerivedWorkflow", () => {
  const derivedFrom = {
    kind: "playbook" as const,
    skillId: "review",
    contentHash: "h1",
    compilerVersion: 1,
    compiledAt: 10,
  }

  function derived(overrides: Partial<VisualWorkflow> = {}): VisualWorkflow {
    return {
      id: "wf_playbook_review",
      schemaVersion: 2,
      name: "Review",
      createdAt: 10,
      updatedAt: 10,
      nodes: [manualNode("pb__trigger")],
      edges: [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
      derivedFrom,
      readOnly: true,
      ...overrides,
    }
  }

  it("writes the row", async () => {
    const row = await putDerivedWorkflow(derived())
    expect(row.folderId).toBe(ROOT_FOLDER_ID)
    expect(await getWorkflow("wf_playbook_review")).toEqual(row)
  })

  it("keeps creation time and folder across a recompile", async () => {
    await putDerivedWorkflow(derived())
    await organizeWorkflows(["wf_playbook_review"], { folderId: "folder-a" })
    const recompiled = await putDerivedWorkflow(
      derived({
        name: "Review v2",
        createdAt: 99,
        updatedAt: 99,
        derivedFrom: { ...derivedFrom, contentHash: "h2", compiledAt: 99 },
      })
    )
    expect(recompiled).toMatchObject({
      name: "Review v2",
      createdAt: 10,
      updatedAt: 99,
      folderId: "folder-a",
      derivedFrom: { contentHash: "h2" },
    })
  })

  it("keeps the tags a person added, and lets them be changed", async () => {
    await putDerivedWorkflow(derived({ tags: ["playbook"] }))
    await organizeWorkflows(["wf_playbook_review"], { tags: ["playbook", "release"] })
    expect((await getWorkflow("wf_playbook_review"))?.tags).toEqual(["playbook", "release"])
    const recompiled = await putDerivedWorkflow(derived({ tags: ["playbook"] }))
    expect(recompiled.tags).toEqual(["playbook", "release"])
  })

  it("refuses a row that is not read-only and derived", async () => {
    await expect(putDerivedWorkflow(derived({ readOnly: undefined }))).rejects.toThrow(
      /not a read-only derived row/
    )
    await expect(putDerivedWorkflow(derived({ derivedFrom: undefined }))).rejects.toThrow(
      /not a read-only derived row/
    )
  })

  it("never overwrites an ordinary workflow that holds the id", async () => {
    const own = await createWorkflow({ name: "Mine" })
    await expect(putDerivedWorkflow(derived({ id: own.id }))).rejects.toThrow(/ordinary workflow/)
    expect((await getWorkflow(own.id))?.name).toBe("Mine")
  })
})

describe("seedBuiltInWorkflows", () => {
  it("is idempotent — repeat calls don't duplicate rows", async () => {
    const sample = await createWorkflow({ name: "Source" })
    await getDb().workflows.clear()
    const builtIn: VisualWorkflow = {
      ...sample,
      id: "wf_builtin_seed_a",
      name: "Seed A",
      isBuiltIn: true,
    }
    await seedBuiltInWorkflows([builtIn])
    await seedBuiltInWorkflows([builtIn])
    const all = await listWorkflows()
    expect(all.filter((w) => w.isBuiltIn).length).toBe(1)
  })

  it("ignores empty input", async () => {
    await seedBuiltInWorkflows([])
    expect(await listWorkflows()).toEqual([])
  })
})

describe("folder organization", () => {
  it("createWorkflow defaults folderId to the root sentinel", async () => {
    const wf = await createWorkflow({ name: "A" })
    expect(wf.folderId).toBe(ROOT_FOLDER_ID)
  })

  it("createWorkflow honors a caller-supplied folderId", async () => {
    const wf = await createWorkflow({ name: "A", folderId: "wff_x" })
    expect(wf.folderId).toBe("wff_x")
  })

  it("files and tags the workflows named, and answers with the rows it changed", async () => {
    const a = await createWorkflow({ name: "A" })
    const b = await createWorkflow({ name: "B" })
    const changed = await organizeWorkflows([a.id, b.id, "wf_missing"], {
      folderId: "wff_bulk",
      tags: ["x"],
    })
    expect(changed.map(({ row }) => row.id)).toEqual([a.id, b.id])
    expect((await listWorkflowsInFolder("wff_bulk")).map((w) => w.id).sort()).toEqual(
      [a.id, b.id].sort()
    )
    expect(await getWorkflow(a.id)).toMatchObject({ folderId: "wff_bulk", tags: ["x"] })
  })

  it("lets the caller decide per row, and leaves alone what it decides nothing for", async () => {
    const a = await createWorkflow({ name: "A", tags: ["x"] })
    const b = await createWorkflow({ name: "B", tags: ["shared"] })
    const changed = await organizeWorkflows([a.id, b.id], ({ tags = [] }) =>
      tags.includes("shared") ? undefined : { tags: [...tags, "shared"] }
    )
    expect(changed).toEqual([
      { row: await getWorkflow(a.id), placement: { tags: ["x", "shared"] } },
    ])
    expect(await getWorkflow(b.id)).toEqual(b)
  })
})

describe("getRunCounts", () => {
  it("counts runs per workflow via the workflowId index", async () => {
    const a = await createWorkflow({ name: "A" })
    const b = await createWorkflow({ name: "B" })
    await getDb().workflowRuns.bulkPut([
      { id: "r1", workflowId: a.id, status: "success", startedAt: 1 },
      { id: "r2", workflowId: a.id, status: "error", startedAt: 2 },
      { id: "r3", workflowId: b.id, status: "success", startedAt: 3 },
    ] as never)
    const counts = await getRunCounts([a.id, b.id])
    expect(counts.get(a.id)).toBe(2)
    expect(counts.get(b.id)).toBe(1)
  })

  // A process-wide memo answered the next folder with this one's counts.
  it("answers for the workflows asked about, with runs added since", async () => {
    const a = await createWorkflow({ name: "A" })
    const b = await createWorkflow({ name: "B" })
    const run = (id: string, workflowId: string) =>
      getDb().workflowRuns.put({ id, workflowId, status: "succeeded", startedAt: 1 } as never)
    await run("r1", a.id)
    expect(await getRunCounts([a.id])).toEqual(new Map([[a.id, 1]]))
    await run("r2", b.id)
    expect(await getRunCounts([b.id])).toEqual(new Map([[b.id, 1]]))
    await run("r3", a.id)
    expect(await getRunCounts([a.id])).toEqual(new Map([[a.id, 2]]))
  })

  it("returns an empty map for empty input", async () => {
    expect((await getRunCounts([])).size).toBe(0)
  })
})

/** How many whole rows a table hands out while `run` queries it. */
async function rowsRead(
  table: { hook(event: "reading", handler: (row: unknown) => unknown): void } & {
    hook: { reading: { unsubscribe(handler: (row: unknown) => unknown): void } }
  },
  run: () => Promise<void>
): Promise<number> {
  let count = 0
  const onRead = (row: unknown) => {
    if (row !== undefined) count += 1
    return row
  }
  table.hook("reading", onRead)
  try {
    await run()
  } finally {
    table.hook.reading.unsubscribe(onRead)
  }
  return count
}

describe("getRecentlyFailedWorkflowIds", () => {
  it("collects workflow ids with a failed run at or after the cutoff", async () => {
    const a = await createWorkflow({ name: "A" })
    const b = await createWorkflow({ name: "B" })
    await getDb().workflowRuns.bulkPut([
      { id: "r1", workflowId: a.id, status: "failed", startedAt: 1000 },
      { id: "r2", workflowId: a.id, status: "succeeded", startedAt: 2000 },
      { id: "r3", workflowId: b.id, status: "failed", startedAt: 100 },
    ] as never)
    // a failed at 1000 ≥ 500, b at 100 < 500. The index alone answers it.
    const read = await rowsRead(getDb().workflowRuns, async () => {
      expect(await getRecentlyFailedWorkflowIds(500)).toEqual(new Set([a.id]))
      expect(await getRecentlyFailedWorkflowIds(1000)).toEqual(new Set([a.id]))
      expect(await getRecentlyFailedWorkflowIds(1001)).toEqual(new Set())
    })
    expect(read).toBe(0)
  })
})

describe("schemaVersion 2 funnel", () => {
  it("createWorkflow stamps schemaVersion 2", async () => {
    const wf = await createWorkflow({ name: "fresh" })
    expect(wf.schemaVersion).toBe(2)
  })

  it("getWorkflow migrates a stored v1 row to v2 on read", async () => {
    const legacy: VisualWorkflow = {
      id: "wf_legacy",
      schemaVersion: 2,
      name: "old",
      createdAt: 1,
      updatedAt: 1,
      nodes: [],
      edges: [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
    }
    await getDb().workflows.put(legacy)
    const out = await getWorkflow("wf_legacy")
    expect(out?.schemaVersion).toBe(2)
  })

  it("listWorkflows and listWorkflowsByUpdated migrate v1 rows on read", async () => {
    const legacy: VisualWorkflow = {
      id: "wf_legacy_list",
      schemaVersion: 2,
      name: "old-list",
      createdAt: 1,
      updatedAt: 1,
      nodes: [],
      edges: [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
    }
    await getDb().workflows.put(legacy)
    const byName = await listWorkflows()
    const byUpdated = await listWorkflowsByUpdated()
    expect(byName.find((w) => w.id === "wf_legacy_list")?.schemaVersion).toBe(2)
    expect(byUpdated.find((w) => w.id === "wf_legacy_list")?.schemaVersion).toBe(2)
  })

  it("replaceWorkflow writes schemaVersion 2", async () => {
    const wf = await createWorkflow({ name: "rw" })
    await replaceWorkflow({ ...wf, schemaVersion: 2, name: "rw2" })
    const out = await getWorkflow(wf.id)
    expect(out?.schemaVersion).toBe(2)
    expect(out?.name).toBe("rw2")
  })

  describe("dead-letter queue (A3)", () => {
    async function seedRun(
      id: string,
      patch: Partial<import("@cognia/plugin-contract/types/workflow/visual").WorkflowRunRow> = {}
    ): Promise<void> {
      const snapshot: VisualWorkflow = {
        id: "wf_dl",
        schemaVersion: 2,
        name: "dl",
        createdAt: 0,
        updatedAt: 0,
        nodes: [],
        edges: [],
        settings: DEFAULT_WORKFLOW_SETTINGS,
      }
      await getDb().workflowRuns.put({
        id,
        workflowId: "wf_dl",
        status: "failed",
        triggerKind: "trigger.manual",
        triggerPayload: {},
        startedAt: 1,
        workflowSnapshot: snapshot,
        ...patch,
      })
    }

    const ids = async (limit = 50) =>
      (await listDeadLetters("wf_dl", limit)).rows.map((row) => row.id)

    it("lists the unacknowledged failed runs of one workflow, newest first", async () => {
      await seedRun("r1", { startedAt: 10 })
      await seedRun("r2", { startedAt: 20 })
      await seedRun("r3", { startedAt: 30, status: "succeeded" })
      await seedRun("r4", { startedAt: 40, acknowledgedAt: 41 })
      await seedRun("r5", { startedAt: 50, workflowId: "other" })
      expect(await ids()).toEqual(["r2", "r1"])
      expect(await listDeadLetters("missing", 50)).toEqual({ rows: [], total: 0 })
    })

    it("reads only the rows it returns, however many failures were dismissed", async () => {
      for (let i = 0; i < 40; i++) await seedRun(`old${i}`, { startedAt: i, acknowledgedAt: 1 })
      for (let i = 0; i < 6; i++) await seedRun(`open${i}`, { startedAt: 100 + i })
      const read = await rowsRead(getDb().workflowRuns, async () => {
        const page = await listDeadLetters("wf_dl", 2)
        expect(page.rows.map((row) => row.id)).toEqual(["open5", "open4"])
        expect(page.total).toBe(6)
      })
      expect(read).toBe(2)
    })

    it("acknowledgeRun removes a run from the queue", async () => {
      await seedRun("r1")
      await acknowledgeRun("r1")
      expect(await ids()).toEqual([])
      expect((await getDb().workflowRuns.get("r1"))?.acknowledgedAt).toBeGreaterThan(0)
    })

    it("getWorkflowRun returns a single run row, or undefined when absent", async () => {
      await seedRun("r1")
      expect((await getWorkflowRun("r1"))?.id).toBe("r1")
      expect(await getWorkflowRun("missing")).toBeUndefined()
    })
  })

  describe("run deletion", () => {
    async function seedRun(
      id: string,
      workflowId = "wf_run",
      patch: Partial<import("@cognia/plugin-contract/types/workflow/visual").WorkflowRunRow> = {}
    ): Promise<void> {
      const snapshot: VisualWorkflow = {
        id: workflowId,
        schemaVersion: 2,
        name: "r",
        createdAt: 0,
        updatedAt: 0,
        nodes: [],
        edges: [],
        settings: DEFAULT_WORKFLOW_SETTINGS,
      }
      await getDb().workflowRuns.put({
        id,
        workflowId,
        status: "succeeded",
        triggerKind: "trigger.manual",
        triggerPayload: {},
        startedAt: 1,
        workflowSnapshot: snapshot,
        ...patch,
      })
    }
    async function seedEvent(id: string, runId: string): Promise<void> {
      await getDb().workflowRunEvents.put({ id, runId, ts: 1, type: "step_started", stepId: "s1" })
    }

    it("deleteWorkflowRun removes the run and cascades its events", async () => {
      await seedRun("r1")
      await seedEvent("e1", "r1")
      await seedEvent("e2", "r1")
      await deleteWorkflowRun("r1")
      expect(await getDb().workflowRuns.get("r1")).toBeUndefined()
      expect(await getDb().workflowRunEvents.where("runId").equals("r1").count()).toBe(0)
    })

    it("deleteWorkflowRun records a workflowRuns sync tombstone for the run", async () => {
      await getDb().syncTombstones.clear()
      await seedRun("r1")
      await seedRun("r2")
      await deleteWorkflowRun("r1")
      const tombs = await getDb().syncTombstones.where("table").equals("workflowRuns").toArray()
      expect(tombs.map((t) => t.id)).toEqual(["r1"])
      expect(tombs[0]?.deletedAt).toEqual(expect.any(Number))
    })

    it("deleteWorkflowRun is a no-op for empty/unknown ids", async () => {
      await seedRun("r1")
      await expect(deleteWorkflowRun("")).resolves.toBeUndefined()
      await expect(deleteWorkflowRun("missing")).resolves.toBeUndefined()
      expect(await getDb().workflowRuns.get("r1")).toBeDefined()
    })

    it("deleteTerminalWorkflowRuns removes many runs and their events and records sync tombstones (R02-04)", async () => {
      await getDb().syncTombstones.clear()
      await seedRun("r1")
      await seedRun("r2")
      await seedRun("r3")
      await seedEvent("e1", "r1")
      await seedEvent("e2", "r2")
      expect(await deleteTerminalWorkflowRuns(["r1", "r2", "", "r2"])).toEqual({
        deletedIds: ["r1", "r2"],
        skippedActiveIds: [],
      })
      expect((await getDb().workflowRuns.toArray()).map((r) => r.id)).toEqual(["r3"])
      expect(await getDb().workflowRunEvents.count()).toBe(0)
      const tombIds = (await getDb().syncTombstones.where("table").equals("workflowRuns").toArray())
        .map((t) => t.id)
        .sort()
      expect(tombIds).toEqual(["r1", "r2"])
    })

    it("deletes a run's waits, and frees an event none of them was decided by (WF61)", async () => {
      const wait = (id: string, runId: string, decidedBy?: string): WorkflowWaitpoint => ({
        id,
        kind: "event_wait",
        status: decidedBy ? "resolved" : "pending",
        runId,
        workflowId: "wf_run",
        stepId: "s1",
        key: "order.paid",
        createdAt: 1,
        notBefore: 1,
        updatedAt: 1,
        ...(decidedBy
          ? {
              resolution: {
                outcome: "event",
                respondedBy: "shop",
                resolvedAt: 2,
                eventId: decidedBy,
              },
            }
          : {}),
      })
      const event = (id: string, consumedByWaitpointId: string): WorkflowWaitEvent => ({
        id,
        key: "order.paid",
        source: "shop",
        emittedAt: 1,
        expiresAt: 9,
        consumedByWaitpointId,
        consumedAt: 2,
      })
      await seedRun("r1")
      await seedRun("r2")
      await getDb().workflowWaitpoints.bulkPut([
        wait("used", "r1", "ev_used"),
        wait("open", "r1"),
        wait("other", "r2"),
      ])
      await getDb().workflowWaitEvents.bulkPut([
        event("ev_used", "used"),
        event("ev_claimed", "open"),
        event("ev_other", "other"),
      ])

      await deleteWorkflowRun("r1")

      expect(await getDb().workflowWaitpoints.toCollection().primaryKeys()).toEqual(["other"])
      const events = await getDb().workflowWaitEvents.bulkGet(["ev_used", "ev_claimed", "ev_other"])
      expect(events.map((row) => row?.consumedByWaitpointId)).toEqual(["used", undefined, "other"])
      expect(events[1]).not.toHaveProperty("consumedAt")
    })

    it.each(["pending", "running", "waiting", "paused"] as const)(
      "refuses to delete active (%s) runs across single, bulk, and clear-history paths (R02-01)",
      async (activeStatus) => {
        await getDb().syncTombstones.clear()
        await seedRun("r_active", "wf_a", { status: activeStatus })
        await seedRun("r_done", "wf_a", { status: "succeeded" })
        await seedEvent("e_active", "r_active")
        await seedEvent("e_done", "r_done")

        // Single delete rejects active run without touching row or events.
        await expect(deleteWorkflowRun("r_active")).rejects.toBeInstanceOf(
          ActiveWorkflowRunDeleteError
        )
        expect(await getDb().workflowRuns.get("r_active")).toBeDefined()
        expect(await getDb().workflowRunEvents.where("runId").equals("r_active").count()).toBe(1)

        // A bulk delete keeps the active run, names it, and deletes the finished one.
        expect(await deleteTerminalWorkflowRuns(["r_active", "r_done"])).toEqual({
          deletedIds: ["r_done"],
          skippedActiveIds: ["r_active"],
        })
        expect(await getDb().workflowRuns.get("r_active")).toBeDefined()
        expect(await getDb().workflowRuns.get("r_done")).toBeUndefined()
        expect(await getDb().workflowRunEvents.where("runId").equals("r_active").count()).toBe(1)

        // Clear history keeps active run & its events intact and deletes only finished runs.
        await seedRun("r_done2", "wf_a", { status: "cancelled" })
        const cleared = await clearTerminalRunsForWorkflow("wf_a")
        expect(cleared).toEqual({ deletedCount: 1, skippedActiveCount: 1 })
        expect(await getDb().workflowRuns.get("r_active")).toBeDefined()
        expect(await getDb().workflowRunEvents.where("runId").equals("r_active").count()).toBe(1)
      }
    )

    const ALL_RUNS = { status: "all", triggerKind: "all", window: "all", query: "" } as const

    it("pages the run list newest first and counts every match (R02-06)", async () => {
      for (let i = 0; i < 12; i += 1) {
        await seedRun(`r_${i}`, "wf_page", {
          status: i % 3 === 0 ? "failed" : "succeeded",
          triggerKind: i % 2 === 0 ? "trigger.cron" : "trigger.manual",
          startedAt: 1_000 + i * 10,
          completedAt: 1_005 + i * 10,
        })
      }
      await seedRun("other", "wf_page_other", { startedAt: 5_000 })
      const list = async (filters: Partial<RunListFilters>, limit = 2) => {
        const page = await queryWorkflowRunListPage({
          workflowId: "wf_page",
          filters: { ...ALL_RUNS, ...filters },
          now: 10_000,
          limit,
        })
        expect(page.totalForWorkflow).toBe(12)
        return [page.visible.map(({ id }) => id), page.matchedTotal]
      }
      expect(await list({}, 3)).toEqual([["r_11", "r_10", "r_9"], 12])
      expect(await list({ status: "failed" })).toEqual([["r_9", "r_6"], 4])
      expect(await list({ triggerKind: "trigger.cron" })).toEqual([["r_10", "r_8"], 6])
      expect(await list({ status: "failed", triggerKind: "trigger.cron" })).toEqual([
        ["r_6", "r_0"],
        2,
      ])
      expect(await list({ query: "r_1" })).toEqual([["r_11", "r_10"], 3])
      expect(await list({ status: "running" })).toEqual([[], 0])
    })

    it("limits the list to a time window (WF66)", async () => {
      const now = 40 * 24 * 60 * 60 * 1000
      const hour = 60 * 60 * 1000
      await seedRun("recent_failed", "wf_window", { status: "failed", startedAt: now - hour })
      await seedRun("recent", "wf_window", { startedAt: now - 2 * hour })
      await seedRun("old_failed", "wf_window", { status: "failed", startedAt: now - 100 * hour })
      const list = async (filters: Partial<RunListFilters>) =>
        (
          await queryWorkflowRunListPage({
            workflowId: "wf_window",
            filters: { ...ALL_RUNS, ...filters },
            now,
            limit: 50,
          })
        ).visible.map(({ id }) => id)
      expect(await list({ window: "24h" })).toEqual(["recent_failed", "recent"])
      expect(await list({ window: "24h", status: "failed" })).toEqual(["recent_failed"])
      expect(await list({ window: "7d", status: "failed" })).toEqual([
        "recent_failed",
        "old_failed",
      ])
    })

    it("summarizes the whole history, not the rows a page shows (WF62)", async () => {
      await seedRun("slow", "wf_sum", {
        triggerKind: "trigger.cron",
        startedAt: 1_000,
        completedAt: 1_900,
      })
      await seedRun("quick", "wf_sum", { startedAt: 2_000, completedAt: 2_100 })
      await seedRun("lost", "wf_sum", { status: "failed", startedAt: 3_000, completedAt: 3_200 })
      await seedRun("waiting", "wf_sum", { status: "waiting", startedAt: 4_000 })
      const summarize = (filters: Partial<RunListFilters>) =>
        summarizeWorkflowRunHistory({
          workflowId: "wf_sum",
          filters: { ...ALL_RUNS, ...filters },
          now: 10_000,
        })

      // A run that is not finished counts, but in neither the rate nor the mean (WT-04).
      expect(await summarize({})).toEqual({
        summary: { total: 4, succeeded: 2, failed: 1, successRate: 2 / 3, avgDurationMs: 400 },
        triggerKinds: ["trigger.cron", "trigger.manual"],
      })
      // The filter options stay what the history offers.
      expect(await summarize({ status: "failed" })).toEqual({
        summary: { total: 1, succeeded: 0, failed: 1, successRate: 0, avgDurationMs: 200 },
        triggerKinds: ["trigger.cron", "trigger.manual"],
      })
      expect(
        (
          await summarizeWorkflowRunHistory({
            workflowId: "wf_none",
            filters: ALL_RUNS,
            now: 0,
          })
        ).summary.avgDurationMs
      ).toBeNull()
    })

    it("reads the rows of unfinished runs only to summarize (WF62, WF66)", async () => {
      await seedRun("done", "wf_keys", { startedAt: 1_000, completedAt: 1_100 })
      await seedRun("busy", "wf_keys", { status: "running", startedAt: 2_000 })
      const read: string[] = []
      const observe = (row: WorkflowRunRow) => {
        read.push(row.id)
        return row
      }
      getDb().workflowRuns.hook("reading", observe)
      try {
        await summarizeWorkflowRunHistory({ workflowId: "wf_keys", filters: ALL_RUNS, now: 5_000 })
      } finally {
        getDb().workflowRuns.hook("reading").unsubscribe(observe)
      }
      expect(read).toEqual(["busy"])
    })

    it("exports every run the filters match, newest first", async () => {
      for (const id of ["a", "b", "c"]) {
        await seedRun(id, "wf_export", {
          status: id === "b" ? "failed" : "succeeded",
          startedAt: id.charCodeAt(0),
        })
      }
      const ids = async (filters: Partial<RunListFilters>) =>
        (
          await listFilteredWorkflowRuns({
            workflowId: "wf_export",
            filters: { ...ALL_RUNS, ...filters },
            now: 10_000,
          })
        ).map(({ id }) => id)
      expect(await ids({})).toEqual(["c", "b", "a"])
      expect(await ids({ status: "succeeded" })).toEqual(["c", "a"])
    })

    it("lists the runs a run started, whenever they ran (R02-08, WF61)", async () => {
      const lineage = { rootRunId: "parent_1", parentRunId: "parent_1", parentStepId: "sub" }
      await seedRun("parent_1", "wf_parent", { startedAt: 5_000, completedAt: 6_000 })
      await seedRun("child_late", "wf_child", { startedAt: 900_000, lineage })
      await seedRun("child_1", "wf_child", { startedAt: 5_100, completedAt: 5_500, lineage })
      await seedRun("unrelated", "wf_other", { startedAt: 5_200 })

      expect((await listChildWorkflowRuns("parent_1")).map(({ id }) => id)).toEqual([
        "child_1",
        "child_late",
      ])
    })

    it("rejects stale concurrent replaceWorkflow writes via optimistic expectedUpdatedAt (ADV-06)", async () => {
      const created = await createWorkflow({ name: "Original", nodes: [], edges: [] })
      // Editor A saves from the initial revision.
      const savedByA = await replaceWorkflow(
        { ...created, name: "Renamed by A" },
        { expectedUpdatedAt: created.updatedAt }
      )
      expect(savedByA.workflow.updatedAt).toBeGreaterThan(created.updatedAt)

      // Editor B attempts to save from the stale initial revision -> rejected, A's rename preserved.
      await expect(
        replaceWorkflow(
          { ...created, name: "Original", description: "Stale B edit" },
          { expectedUpdatedAt: created.updatedAt }
        )
      ).rejects.toBeInstanceOf(WorkflowSaveConflictError)

      const persisted = await getWorkflow(created.id)
      expect(persisted?.name).toBe("Renamed by A")
      expect(persisted?.description).toBeUndefined()
    })

    it("clearTerminalRunsForWorkflow clears one workflow's runs and tombstones exactly those", async () => {
      await getDb().syncTombstones.clear()
      await seedRun("r1", "wf_a")
      await seedRun("r2", "wf_a")
      await seedRun("r3", "wf_b")
      await seedEvent("e1", "r1")
      await seedEvent("e2", "r3")
      expect(await clearTerminalRunsForWorkflow("wf_a")).toEqual({
        deletedCount: 2,
        skippedActiveCount: 0,
      })
      expect((await getDb().workflowRuns.toArray()).map((r) => r.id)).toEqual(["r3"])
      expect((await getDb().workflowRunEvents.toArray()).map((e) => e.id)).toEqual(["e2"])
      const tombs = await getDb().syncTombstones.where("table").equals("workflowRuns").toArray()
      expect(tombs.map((t) => t.id).sort()).toEqual(["r1", "r2"])
    })

    it("clearTerminalRunsForWorkflow writes nothing when no run matches", async () => {
      await getDb().syncTombstones.clear()
      await seedRun("r3", "wf_b")
      for (const id of ["wf_a", ""]) {
        expect(await clearTerminalRunsForWorkflow(id)).toEqual({
          deletedCount: 0,
          skippedActiveCount: 0,
        })
      }
      expect(await getDb().syncTombstones.where("table").equals("workflowRuns").count()).toBe(0)
    })

    it("deleteWorkflow takes what the editor kept for it", async () => {
      const [gone, kept] = await Promise.all([
        createWorkflow({ name: "gone" }),
        createWorkflow({ name: "kept" }),
      ])
      for (const wf of [gone, kept]) {
        await getDb().workflowUnsavedEdits.put({
          workflowId: wf.id,
          workflow: wf,
          baseDigest: "",
          updatedAt: 1,
        })
        await getDb().workflowViewportBookmarks.put({
          id: `vb_${wf.id}`,
          workflowId: wf.id,
          name: "View",
          viewport: { x: 0, y: 0, zoom: 1 },
          createdAt: 1,
        })
        await getDb().workflowTargetGrants.put({
          id: `grant_${wf.id}`,
          workflowId: wf.id,
          versionId: `v_${wf.id}`,
          pluginId: "p",
          targetId: "phone",
          label: "Phone",
          askedAt: 1,
          allowedAt: 1,
        })
      }
      await deleteWorkflow(gone.id)
      expect(await getDb().workflowTargetGrants.toCollection().primaryKeys()).toEqual([
        `grant_${kept.id}`,
      ])
      expect(await getDb().workflowUnsavedEdits.toCollection().primaryKeys()).toEqual([kept.id])
      expect(await getDb().workflowViewportBookmarks.toCollection().primaryKeys()).toEqual([
        `vb_${kept.id}`,
      ])
    })

    it("deleteWorkflow cascades the run history + event log", async () => {
      const wf = await createWorkflow({ name: "with runs" })
      await seedRun("r1", wf.id)
      await seedEvent("e1", "r1")
      await deleteWorkflow(wf.id)
      expect(await getWorkflow(wf.id)).toBeUndefined()
      expect(await getDb().workflowRuns.where("workflowId").equals(wf.id).count()).toBe(0)
      expect(await getDb().workflowRunEvents.where("runId").equals("r1").count()).toBe(0)
    })
  })

  describe("getLastRunStatuses", () => {
    async function seedRun(
      id: string,
      workflowId: string,
      startedAt: number,
      status: import("@cognia/plugin-contract/types/workflow/visual").RunStatus
    ): Promise<void> {
      const snapshot: VisualWorkflow = {
        id: workflowId,
        schemaVersion: 2,
        name: "s",
        createdAt: 0,
        updatedAt: 0,
        nodes: [],
        edges: [],
        settings: DEFAULT_WORKFLOW_SETTINGS,
      }
      await getDb().workflowRuns.put({
        id,
        workflowId,
        status,
        triggerKind: "trigger.manual",
        triggerPayload: {},
        startedAt,
        workflowSnapshot: snapshot,
      })
    }

    it("returns the newest run's status per workflow, omitting run-less ids", async () => {
      await seedRun("a1", "wf_a", 10, "failed")
      await seedRun("a2", "wf_a", 20, "succeeded")
      await seedRun("b1", "wf_b", 5, "running")
      const map = await getLastRunStatuses(["wf_a", "wf_b", "wf_none"])
      expect(map.get("wf_a")).toBe("succeeded")
      expect(map.get("wf_b")).toBe("running")
      expect(map.has("wf_none")).toBe(false)
    })

    it("returns an empty map for no ids", async () => {
      expect((await getLastRunStatuses([])).size).toBe(0)
    })
  })
})

it("keeps the committed save and exposes a registration chunk-load failure", async () => {
  const wf = await createWorkflow({ name: "Before chunk failure", nodes: [manualNode("t")] })
  jest.doMock("@/lib/workflow/runtime/reconcile-trigger-registrations", () => {
    throw new Error("runtime chunk unavailable")
  })
  try {
    const result = await replaceWorkflow({ ...wf, name: "Saved after chunk failure" })
    expect(result.triggerRegistration).toEqual({ ok: false, error: "runtime chunk unavailable" })
    expect((await getWorkflow(wf.id))?.name).toBe("Saved after chunk failure")
  } finally {
    jest.dontMock("@/lib/workflow/runtime/reconcile-trigger-registrations")
  }
})

it("forwards a failed update projection without rolling back the authoritative patch", async () => {
  const wf = await createWorkflow({ name: "Before update" })
  const onTriggerRegistration = jest.fn()
  unsyncWorkflowTriggersMock.mockRejectedValueOnce(new Error("native runtime unavailable"))
  const result = await updateWorkflow(wf.id, { name: "After update" }, { onTriggerRegistration })
  expect(result?.name).toBe("After update")
  expect((await getWorkflow(wf.id))?.name).toBe("After update")
  expect(onTriggerRegistration).toHaveBeenCalledWith({
    ok: false,
    error: "native runtime unavailable",
  })
})

it("rolls back a saved definition if its matching recovery copy cannot be removed", async () => {
  const wf = await createWorkflow({ name: "Before" })
  const db = getDb()
  const copy = {
    workflowId: wf.id,
    workflow: { ...wf, name: "Draft" },
    baseDigest: "base",
    updatedAt: 1,
  }
  await db.workflowUnsavedEdits.put(copy)
  const rejectDelete = () => {
    throw new Error("draft removal failed")
  }
  db.workflowUnsavedEdits.hook("deleting", rejectDelete)
  try {
    await expect(
      replaceWorkflow({ ...wf, name: "After" }, { expectedUpdatedAt: wf.updatedAt, recovery: copy })
    ).rejects.toThrow("draft removal failed")
  } finally {
    db.workflowUnsavedEdits.hook("deleting").unsubscribe(rejectDelete)
  }
  expect((await db.workflows.get(wf.id))?.name).toBe("Before")
  expect(await db.workflowUnsavedEdits.get(wf.id)).toEqual(copy)
})
