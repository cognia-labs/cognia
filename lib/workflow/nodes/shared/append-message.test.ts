/** @jest-environment jsdom */
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { commitMessageDelta, listMessages } from "@/lib/db/messages"
import { appendWorkflowMessage } from "./append-message"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  await getDb().sessions.put({ id: "s", title: "S", createdAt: 1, updatedAt: 1 } as never)
})
afterAll(fixture.dispose)

const step = { runId: "r", stepId: "a", stepKey: "a" }

it("adds its message after the last one, whatever that one's time", async () => {
  const ahead = Date.now() + 60_000
  await commitMessageDelta("s", {
    upserts: [{ id: "m1", role: "user", parts: [], metadata: { createdAt: ahead } }],
  })
  await expect(appendWorkflowMessage(step, "s", { role: "assistant", text: "done" })).resolves.toBe(
    "msg_wf_r_a"
  )
  const rows = await listMessages("s")
  expect(rows.map((row) => row.id)).toEqual(["m1", "msg_wf_r_a"])
  expect(rows[1].metadata).toMatchObject({
    automatedTurn: { producer: "workflow" },
    createdAt: ahead + 1,
  })
})

it("writes a replayed step's message again in its place", async () => {
  await appendWorkflowMessage(step, "s", { role: "user", text: "one" })
  await appendWorkflowMessage({ ...step, stepKey: "b" }, "s", { role: "user", text: "two" })
  await appendWorkflowMessage(step, "s", { role: "user", text: "one, again" })
  const rows = await listMessages("s")
  expect(rows.map((row) => row.id)).toEqual(["msg_wf_r_a", "msg_wf_r_b"])
  expect(rows[0].parts).toEqual([{ type: "text", text: "one, again" }])
  expect((await getDb().sessions.get("s"))?.lastMessagePreview).toBe("two")
})
