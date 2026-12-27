import "fake-indexeddb/auto"

import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { settleRunInvocation } from "./workflow-invocations"
import type { WorkflowInvocation } from "@cognia/plugin-contract/types/workflow/deployment"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflowInvocations.clear()
})
afterAll(dbFixture.dispose)

const invocation = (status: WorkflowInvocation["status"]): WorkflowInvocation => ({
  id: "inv",
  accountId: "acc",
  versionId: "ver",
  deploymentId: "dep",
  deploymentRevision: 1,
  entrypoint: "http",
  caller: "test",
  runId: "run",
  status,
  createdAt: 1,
  updatedAt: 1,
})
const run = (status: WorkflowRunRow["status"], invocationId = "inv") => ({
  status,
  executionBinding: {
    invocationId,
    versionId: "ver",
    deploymentId: "dep",
    deploymentRevision: 1,
    entrypoint: "http" as const,
    caller: "test",
  },
})

it.each(["admitted", "running"] as const)("settles an %s invocation", async (status) => {
  await getDb().workflowInvocations.put(invocation(status))
  await settleRunInvocation(run("failed"), 9)
  expect(await getDb().workflowInvocations.get("inv")).toMatchObject({
    status: "completed",
    outcome: "failed",
    updatedAt: 9,
  })
})

it("keeps the first outcome", async () => {
  await getDb().workflowInvocations.put(invocation("running"))
  await settleRunInvocation(run("cancelled"), 9)
  await settleRunInvocation(run("succeeded"), 10)
  expect(await getDb().workflowInvocations.get("inv")).toMatchObject({
    outcome: "cancelled",
    updatedAt: 9,
  })
})

it("ignores a draft run and an invocation that is not here", async () => {
  await settleRunInvocation({ status: "succeeded" }, 9)
  await settleRunInvocation(run("succeeded", "elsewhere"), 9)
  expect(await getDb().workflowInvocations.count()).toBe(0)
})
