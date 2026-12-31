/** @jest-environment jsdom */
import { awaitApproval, resolveApproval } from "@/lib/ai/agent/execution/hitl/approval-registry"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { approvalIsOpen, movedApprovalClosed, movedApprovalKey } from "./moved-approval"

const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const ask = (over: object = {}) =>
  getDb().executionRunInterrupts.put({
    id: "ask",
    runId: "run",
    type: "tool_approval",
    status: "pending",
    title: "Run a command",
    expiresAt: 100,
    createdAt: 1,
    ...over,
  } as never)

it("holds an approval open while its record is pending and in time", async () => {
  const open = (now = 50) => approvalIsOpen({ interruptId: "ask" }, now)
  expect(await open()).toBe(false)
  await ask()
  expect(await open()).toBe(true)
  expect(await open(100)).toBe(false)
  await ask({ status: "resolved" })
  expect(await open()).toBe(false)
})

it("asks the turn that waits when the question has no record", async () => {
  const payload = { sessionId: "chat", requestId: "req" }
  expect(await approvalIsOpen(payload, 1)).toBe(false)
  const waiting = awaitApproval("chat", "req")
  expect(await approvalIsOpen(payload, 1)).toBe(true)
  resolveApproval("chat", "req", { decision: "deny" })
  await waiting
  expect(await approvalIsOpen(payload, 1)).toBe(false)
  expect(await approvalIsOpen(undefined, 1)).toBe(false)
})

it("drops a queued card once its question closed or its buttons went", async () => {
  const key = movedApprovalKey("card")
  expect(await movedApprovalClosed(key, 50)).toBe(true)
  await getDb().connectorCallbackBindings.put({
    id: "bot:b",
    adapterId: "bot",
    actionId: "b",
    surfaceId: "card",
    kind: "tool_approve",
    payload: { interruptId: "ask" },
    createdAt: 1,
  } as never)
  await ask()
  expect(await movedApprovalClosed(key, 50)).toBe(false)
  await ask({ status: "expired" })
  expect(await movedApprovalClosed(key, 50)).toBe(true)
  expect(await movedApprovalClosed("any other key", 50)).toBe(false)
})
