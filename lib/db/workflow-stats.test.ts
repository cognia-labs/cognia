/** @jest-environment jsdom */
import { createWorkflow } from "./workflows"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { getProductionRunStats, getWorkflowInventory } from "./workflow-stats"
import type { WorkflowDeployment } from "@cognia/plugin-contract/types/workflow/deployment"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await Promise.all([
    getDb().workflows.clear(),
    getDb().workflowRuns.clear(),
    getDb().workflowDeployments.clear(),
  ])
})
afterAll(dbFixture.dispose)

const NOW = new Date(2026, 11, 10, 12, 0, 0).getTime()
const HOUR = 60 * 60 * 1000

function run(
  id: string,
  status: WorkflowRunRow["status"],
  finishedHoursAgo: number | null,
  patch: Partial<WorkflowRunRow> = {}
): WorkflowRunRow {
  return {
    id,
    workflowId: "wf",
    status,
    triggerKind: "trigger.cron",
    triggerPayload: {},
    startedAt: NOW - 300 * HOUR,
    ...(finishedHoursAgo === null ? {} : { completedAt: NOW - finishedHoursAgo * HOUR }),
    deploymentId: "prod",
    workflowSnapshot: {
      id: "wf",
      schemaVersion: 2,
      name: "wf",
      createdAt: 0,
      updatedAt: 0,
      nodes: [],
      edges: [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
    },
    ...patch,
  }
}

function deployment(
  id: string,
  workflowId: string,
  patch: Partial<WorkflowDeployment> = {}
): WorkflowDeployment {
  return {
    id,
    accountId: "acc",
    workflowId,
    environment: "production",
    versionId: `v_${id}`,
    revision: 1,
    status: "active",
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  }
}

describe("getProductionRunStats", () => {
  beforeEach(async () => {
    await getDb().workflowDeployments.bulkPut([
      deployment("prod", "wf"),
      deployment("stage", "wf", { environment: "staging" }),
    ])
  })

  it("rates only the production runs that finished in the window (WF63, WT-04)", async () => {
    await getDb().workflowRuns.bulkPut([
      run("ok_1", "succeeded", 1),
      run("ok_2", "succeeded", 100),
      run("ok_3", "succeeded", 101),
      run("lost", "failed", 30),
      // None of these says how production does.
      run("draft", "failed", 1, { deploymentId: undefined }),
      run("staged", "failed", 1, { deploymentId: "stage" }),
      run("cancelled", "cancelled", 1),
      run("waiting", "waiting", null),
      run("before", "failed", 24 * 8),
    ])
    expect(await getProductionRunStats(NOW)).toEqual({
      finished7d: 4,
      successRate: 3 / 4,
      failedToday: 0,
    })
  })

  it("counts a run started by another run with the one that started it (WF63)", async () => {
    await getDb().workflowRuns.bulkPut([
      run("parent", "failed", 1),
      run("child", "failed", 1, { lineage: { rootRunId: "parent", parentRunId: "parent" } }),
    ])
    expect(await getProductionRunStats(NOW)).toMatchObject({ finished7d: 1, failedToday: 1 })
  })

  it("counts today's failures by when they ended, not when they started", async () => {
    await getDb().workflowRuns.bulkPut([
      run("long_wait", "failed", 2),
      run("last_night", "failed", 13, { startedAt: NOW - 14 * HOUR }),
    ])
    expect(await getProductionRunStats(NOW)).toMatchObject({ finished7d: 2, failedToday: 1 })
  })

  it("has no rate while nothing finished", async () => {
    expect(await getProductionRunStats(NOW)).toEqual({
      finished7d: 0,
      successRate: null,
      failedToday: 0,
    })
  })

  it("reads no run row (WF67)", async () => {
    await getDb().workflowRuns.put(run("ok", "succeeded", 1))
    const read = jest.fn((row: WorkflowRunRow) => row)
    getDb().workflowRuns.hook("reading", read)
    try {
      expect(await getProductionRunStats(NOW)).toMatchObject({ finished7d: 1 })
    } finally {
      getDb().workflowRuns.hook("reading").unsubscribe(read)
    }
    expect(read).not.toHaveBeenCalled()
  })
})

it("tells deployed workflows from drafts, and counts no template (WF63)", async () => {
  const [live, stopped, staged] = await Promise.all(
    ["Live", "Stopped", "Staged"].map((name) => createWorkflow({ name, nodes: [], edges: [] }))
  )
  await createWorkflow({ name: "Template", nodes: [], edges: [], isTemplate: true })
  await getDb().workflowDeployments.bulkPut([
    deployment("d1", live.id),
    deployment("d2", stopped.id, { status: "disabled" }),
    deployment("d3", staged.id, { environment: "staging" }),
    deployment("d4", "wf_deleted"),
  ])
  expect(await getWorkflowInventory()).toEqual({ deployed: 1, drafts: 2 })
})
