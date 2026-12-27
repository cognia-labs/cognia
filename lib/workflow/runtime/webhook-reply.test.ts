import type {
  WorkflowNode,
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowInvocation } from "@cognia/plugin-contract/types/workflow/deployment"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  MAX_REPEATED_REPLY_BYTES,
  WEBHOOK_RUN_ENDED_HEADER,
  waitForWebhookReply,
} from "./webhook-reply"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const RUN = "run_1"
let sequence = 0

async function putRun(patch: Partial<WorkflowRunRow> = {}): Promise<void> {
  await getDb().workflowRuns.put({
    id: RUN,
    workflowId: "wf",
    status: "running",
    startedAt: 1,
    trigger: { workflowId: "wf", kind: "trigger.webhook", payload: {}, originAt: 1 },
    workflowSnapshot: {
      id: "wf",
      nodes: [
        { id: "work", type: "flow.set" },
        { id: "reply", type: "io.webhook.respond" },
      ] as WorkflowNode[],
      edges: [],
    },
    ...patch,
  } as WorkflowRunRow)
}

async function completeStep(stepId: string, output: unknown): Promise<void> {
  sequence += 1
  await getDb().workflowRunEvents.put({
    id: `event-${sequence}`,
    runId: RUN,
    stepId,
    type: "step_completed",
    ts: sequence,
    sequence,
    payload: { output },
  } as WorkflowRunEventRow)
}

const written = { status: 201, body: '{"ok":true}', headers: { "x-from": "run" } }

describe("waitForWebhookReply", () => {
  it("gives a repeated delivery the reply the run already wrote", async () => {
    await putRun({ status: "succeeded" })
    await completeStep("work", { status: 500, body: "not a reply", headers: {} })
    await completeStep("reply", { ...written, delivered: true })
    await completeStep("reply", { status: 200, body: "second", headers: {}, delivered: false })
    await expect(waitForWebhookReply(RUN, true)).resolves.toEqual(written)
  })

  it("answers every repeated delivery the moment the run writes its reply", async () => {
    await putRun()
    const waiting = Promise.all([waitForWebhookReply(RUN, true), waitForWebhookReply(RUN, true)])
    await completeStep("reply", { ...written, delivered: true })
    await expect(waiting).resolves.toEqual([written, written])
  })

  it("leaves the first delivery to the reply step while the run goes on", async () => {
    await putRun()
    await completeStep("reply", { ...written, delivered: true })
    await expect(waitForWebhookReply(RUN, false, 30)).resolves.toBeUndefined()
  })

  it("sends a structured body as JSON", async () => {
    await putRun({ status: "succeeded" })
    await completeStep("reply", { status: 200, body: { a: 1 }, headers: {} })
    await expect(waitForWebhookReply(RUN, true)).resolves.toMatchObject({ body: '{"a":1}' })
  })

  it("does not take the failure a reply step was allowed to go on from as a reply", async () => {
    await putRun({ status: "succeeded" })
    await completeStep("reply", { error: { message: "no" } })
    await expect(waitForWebhookReply(RUN, true)).resolves.toMatchObject({
      headers: { [WEBHOOK_RUN_ENDED_HEADER]: RUN },
    })
  })

  it("refuses to send a reply above the size limit again", async () => {
    await putRun({ status: "succeeded" })
    await completeStep("reply", { ...written, body: "a".repeat(MAX_REPEATED_REPLY_BYTES + 1) })
    const reply = await waitForWebhookReply(RUN, true)
    expect(reply?.status).toBe(409)
    expect(JSON.parse(reply!.body)).toMatchObject({ code: "reply-too-large", runId: RUN })
  })

  it("marks a run that ended well without a reply, for either delivery", async () => {
    await putRun()
    const waiting = Promise.all([waitForWebhookReply(RUN, false), waitForWebhookReply(RUN, true)])
    await getDb().workflowRuns.update(RUN, { status: "succeeded" })
    const ended = { status: 200, body: "", headers: { [WEBHOOK_RUN_ENDED_HEADER]: RUN } }
    await expect(waiting).resolves.toEqual([ended, ended])
  })

  it.each([
    ["failed", "run-failed"],
    ["cancelled", "run-cancelled"],
  ] as const)("answers 502 with the run id when the run %s", async (status, code) => {
    await putRun()
    const waiting = waitForWebhookReply(RUN, false)
    await getDb().workflowRuns.update(RUN, { status })
    const reply = await waiting
    expect(reply?.status).toBe(502)
    expect(JSON.parse(reply!.body)).toMatchObject({ code, runId: RUN })
  })

  it("gives up when the wait is over and the run still goes on", async () => {
    await putRun({ status: "waiting" })
    await expect(waitForWebhookReply(RUN, false, 20)).resolves.toBeUndefined()
  })

  it.each([
    ["succeeded", 200, "run-history-deleted"],
    ["failed", 502, "run-failed"],
    [undefined, 410, "run-history-deleted"],
  ] as const)("says how a deleted run ended: %s", async (outcome, status, code) => {
    await getDb().workflowInvocations.put({
      id: "inv",
      accountId: "local",
      entrypoint: "trigger",
      deploymentId: "dep",
      caller: "trigger",
      versionId: "v",
      runId: RUN,
      status: "completed",
      ...(outcome ? { outcome } : {}),
      createdAt: 1,
      updatedAt: 1,
    } as unknown as WorkflowInvocation)
    const reply = await waitForWebhookReply(RUN, true)
    expect(reply?.status).toBe(status)
    expect(JSON.parse(reply!.body)).toMatchObject({ code, runId: RUN })
  })
})
