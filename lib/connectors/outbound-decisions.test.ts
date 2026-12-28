import { enqueueOutbound, markDeliveryUnknown, markSending } from "@/lib/db/outbound-jobs"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { decideUnknownDelivery, resendOutboundJob } from "./outbound-decisions"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize, 60_000)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

async function unknownJob() {
  const job = await enqueueOutbound({
    adapterId: "bot",
    conversationKey: "slack:bot:C1",
    request: {
      conversationRef: { platform: "slack", adapterId: "bot" },
      segments: [{ type: "text", text: "hello" }],
      metadata: { idempotencyKey: crypto.randomUUID() },
    },
    source: "manual",
  })
  await markSending(job.id, 1_000)
  await markDeliveryUnknown(job.id, 1_000, "network", "no answer")
  return job.id
}
const stored = (id: string) => getDb().outboundQueue.get(id)
const audited = async () =>
  (await getDb().connectorAudit.toArray()).map(({ kind, fields }) => ({ kind, fields }))

it.each([
  ["delivered", "sent"],
  ["abandoned", "deadlettered"],
] as const)("closes the message as %s", async (decision, status) => {
  const id = await unknownJob()
  await expect(decideUnknownDelivery(id, decision)).resolves.toBe(true)
  expect((await stored(id))?.status).toBe(status)
  await expect(decideUnknownDelivery(id, "resend")).resolves.toBe(false)
  expect((await stored(id))?.status).toBe(status)
})

it("queues it again on a person's word, and records what went wrong before", async () => {
  const id = await unknownJob()
  await expect(decideUnknownDelivery(id, "resend")).resolves.toBe(true)
  expect((await stored(id))?.status).toBe("pending")
  expect(await audited()).toContainEqual({
    kind: "outbound.replayed",
    fields: { jobId: id, lastErrorCode: "network" },
  })
})

it("records nothing for a message that moved on meanwhile", async () => {
  const id = await unknownJob()
  const before = await audited()
  await expect(resendOutboundJob(id, "failed")).resolves.toBe(false)
  expect(await audited()).toEqual(before)
})
