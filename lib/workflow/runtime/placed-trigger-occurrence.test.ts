/** Placement of one occurrence against the real ledger and handoff queue (WF38). */

import "../nodes/triggers"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow, updateWorkflow } from "@/lib/db/workflows"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import type { TriggerEvent } from "@cognia/plugin-contract/types/workflow/visual"
import {
  dispatchPlacedWorkflowTrigger,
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
  const deliver = async (load: number, overrides: Partial<PlacedTriggerDeps> = {}) => {
    const receipts: WorkflowAdmissionReceipt[] = []
    await dispatchPlacedWorkflowTrigger(
      {
        event,
        idempotencyKey: `slot:${SLOT}`,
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
    handoffs: await getDb().hostDispatchQueue.count(),
  })
  return { deliver, admitted }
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
