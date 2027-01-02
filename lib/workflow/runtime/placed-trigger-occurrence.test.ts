/** Placement of one occurrence against the real ledger and handoff queue (WF38). */

import "../nodes/triggers"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import { createWorkflow, updateWorkflow } from "@/lib/db/workflows"
import {
  publishWorkflow,
  publishWorkflowToStaging,
  unpublishWorkflow,
} from "@/lib/workflow/publish/publish-workflow"
import { setWorkflowTriggerPaused } from "./trigger-pauses"
import type { TriggerEvent } from "@cognia/plugin-contract/types/workflow/visual"
import {
  dispatchPlacedWorkflowTrigger,
  type DispatchPlacedWorkflowTriggerInput,
  type PlacedTriggerDeps,
  type WorkflowAdmissionReceipt,
} from "./placed-trigger"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const SLOT = 1_700_000_000_000

/** A published `auto` workflow, and a second Host with one run of it and room for more. */
async function autoPlaced() {
  const workflow = await createWorkflow({
    name: "Placed",
    nodes: [
      {
        id: "cron",
        type: "trigger.cron",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Every minute", params: { cron: "* * * * *" } },
      },
    ],
    edges: [],
  })
  await updateWorkflow(workflow.id, {
    settings: { ...workflow.settings, runOn: { mode: "auto" }, concurrency: 1 },
  })
  await publishWorkflow(workflow.id, SLOT)
  const event: TriggerEvent = {
    workflowId: workflow.id,
    kind: "trigger.cron",
    triggerId: "cron",
    originAt: SLOT,
    payload: {},
  }
  const deliver = async (
    load: number,
    overrides: Partial<PlacedTriggerDeps> = {},
    asked: Pick<DispatchPlacedWorkflowTriggerInput, "environment" | "expectedVersionId"> = {}
  ) => {
    const receipts: WorkflowAdmissionReceipt[] = []
    await dispatchPlacedWorkflowTrigger(
      {
        event,
        idempotencyKey: `slot:${SLOT}`,
        triggeredBy: { source: "trigger" },
        ...asked,
        onAdmitted: (receipt) => receipts.push(receipt),
      },
      {
        getLocalActiveUnits: async () => load,
        listRemoteHosts: () => [{ ref: "other-host" }],
        probeRemote: async (_ref, { expectedVersionDigest }) => ({
          compatible: true,
          deploymentDigest: expectedVersionDigest,
          activeUnits: 1,
          maxUnits: 8,
        }),
        ...overrides,
      }
    )
    return receipts
  }
  const admitted = async () => ({
    runs: await getDb().workflowRuns.where("workflowId").equals(workflow.id).count(),
    handoffs: await getDb().hostDispatchQueue.where({ domain: "schedule-handoff" }).count(),
  })
  return { workflow, deliver, admitted }
}

it("answers a redelivery from this Host once it ran here, however busy it is now", async () => {
  const { deliver, admitted } = await autoPlaced()
  const [first] = await deliver(0)
  expect(first).toMatchObject({ kind: "run" })

  const probeRemote = jest.fn()
  await expect(deliver(5, { probeRemote })).resolves.toEqual([{ ...first, reused: true }])
  expect(probeRemote).not.toHaveBeenCalled()
  await expect(admitted()).resolves.toEqual({ runs: 1, handoffs: 0 })
})

it("answers a redelivery with the handoff once it was handed over, however idle this Host is", async () => {
  const { deliver, admitted } = await autoPlaced()
  const [first] = await deliver(5)
  expect(first).toEqual({
    kind: "handoff",
    dispatchId: expect.any(String),
    targetRef: "other-host",
  })

  await expect(deliver(0)).resolves.toEqual([{ ...first, reused: true }])
  await expect(admitted()).resolves.toEqual({ runs: 0, handoffs: 1 })
})

it.each([
  ["here first", 0, 5],
  ["elsewhere first", 5, 0],
])("admits an occurrence delivered twice at once in one place (%s)", async (_name, one, other) => {
  const { deliver, admitted } = await autoPlaced()
  // Both have looked for an earlier admission and found none before either one
  // is placed.
  let waiting = 0
  let release = () => {}
  const bothPlacing = new Promise<void>((resolve) => (release = resolve))
  const listRemoteHosts = async () => {
    if (++waiting === 2) release()
    await bothPlacing
    return [{ ref: "other-host" }]
  }
  const [first, second] = await Promise.all([
    deliver(one, { listRemoteHosts }),
    deliver(other, { listRemoteHosts }),
  ])

  const { runs, handoffs } = await admitted()
  expect(runs + handoffs).toBe(1)
  expect([...first, ...second].filter((receipt) => !receipt.reused)).toHaveLength(1)
  expect(new Set([...first, ...second].map((receipt) => receipt.kind)).size).toBe(1)
})

/** Every other Host's load is asked for between picking the version and the handoff. */
const meanwhile = (change: () => Promise<unknown>): Partial<PlacedTriggerDeps> => ({
  probeRemote: async (_ref, { expectedVersionDigest }) => {
    await change()
    return {
      compatible: true,
      deploymentDigest: expectedVersionDigest,
      activeUnits: 1,
      maxUnits: 8,
    }
  },
})

it.each([
  ["paused", (id: string) => setWorkflowTriggerPaused(id, "cron", true), "trigger-paused"],
  ["unpublished", (id: string) => unpublishWorkflow(id), "deployment-not-found"],
])("hands nothing over once the workflow was %s (W21)", async (_name, change, code) => {
  const { workflow, deliver, admitted } = await autoPlaced()
  await expect(
    deliver(
      5,
      meanwhile(() => change(workflow.id))
    )
  ).rejects.toMatchObject({ code })
  await expect(admitted()).resolves.toEqual({ runs: 0, handoffs: 0 })
})

it("hands over the version that was published meanwhile (W21)", async () => {
  const { workflow, deliver } = await autoPlaced()
  let published: string | undefined
  await deliver(
    5,
    meanwhile(async () => {
      if (published) return
      await updateWorkflow(workflow.id, { name: "Placed again" })
      const { versionId } = await publishWorkflow(workflow.id, SLOT + 1)
      published = (await getDb().workflowVersions.get(versionId))!.digest
    })
  )
  const handoffs = await getDb().hostDispatchQueue.toArray()
  expect(handoffs.map((row) => row.payload)).toEqual([
    expect.objectContaining({ expectedVersionDigest: published }),
  ])
})

it("hands nothing over once another version is published than the one somebody saw (W04)", async () => {
  const { workflow, deliver, admitted } = await autoPlaced()
  const seen = (await resolveWorkflowDeployment(workflow.id))!.version.id
  await expect(
    deliver(
      5,
      meanwhile(async () => {
        await updateWorkflow(workflow.id, { name: "Placed again" })
        await publishWorkflow(workflow.id, SLOT + 1)
      }),
      { expectedVersionId: seen }
    )
  ).rejects.toMatchObject({ code: "deployment-changed" })
  await expect(admitted()).resolves.toEqual({ runs: 0, handoffs: 0 })
})

it("keeps a run of another environment on this Host, whatever its Run Policy says", async () => {
  const { workflow, deliver, admitted } = await autoPlaced()
  await expect(deliver(5, {}, { environment: "staging" })).rejects.toMatchObject({
    code: "deployment-not-found",
  })
  await publishWorkflowToStaging(workflow.id, SLOT + 1)
  await expect(deliver(5, {}, { environment: "staging" })).resolves.toMatchObject([{ kind: "run" }])
  await expect(admitted()).resolves.toEqual({ runs: 1, handoffs: 0 })
})
