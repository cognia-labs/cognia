/** @jest-environment jsdom */
// The real gate and the real wait, unlike `tool-approval.test.ts`: a card that
// answers a turn nobody watches has to settle its record, not only its waiter.
import { createUnattendedPark } from "@/lib/ai/agent/execution/permissions/unattended-park"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { installExecutionRunControlHandlers } from "@/lib/execution/control-handlers"
import { answerParkedApproval, type ToolApprovalDecision } from "./tool-approval"

const fixture = createDbTestFixture({ seeded: false })
let handlers: ReturnType<typeof installExecutionRunControlHandlers>
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  handlers = installExecutionRunControlHandlers()
})
afterEach(() => handlers.dispose())
afterAll(fixture.dispose)

async function ask() {
  await getDb().sessions.put({ id: "chat", title: "Chat", createdAt: 1, updatedAt: 1 } as never)
  const park = createUnattendedPark({
    origin: "scheduler",
    sessionId: "chat",
    label: "Nightly",
    deps: { announce: async () => undefined, announceResolved: async () => undefined } as never,
  })
  const outcome = park.park({
    type: "permission_request",
    sessionId: "chat",
    requestId: "req-1",
    toolUseID: "tool-1",
    toolName: "im_send",
    input: {},
  })
  let interrupt
  for (let i = 0; i < 200 && !interrupt; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    interrupt = await getDb().executionRunInterrupts.toCollection().first()
  }
  if (!interrupt) throw new Error("The question was never recorded")
  const { id: interruptId, runId } = interrupt
  const press = (decision: ToolApprovalDecision, triggerId: string, denyReason?: string) =>
    answerParkedApproval({
      runId,
      interruptId,
      decision,
      triggerId,
      actor: { remoteUserId: "ou_owner", platformIdentityId: "pi_owner" },
      ...(denyReason ? { denyReason } : {}),
    })
  return {
    outcome,
    press,
    status: async () => (await getDb().executionRunInterrupts.get(interruptId))?.status,
  }
}

it("approves the waiting turn and its record in one step, once", async () => {
  const { outcome, press, status } = await ask()
  await expect(press("allow", "click-1")).resolves.toEqual({ granted: true, resolved: true })
  await expect(outcome).resolves.toMatchObject({
    kind: "approved",
    decision: { decision: "allow" },
  })
  expect(await status()).toBe("approved")
  await expect(press("deny", "click-2")).resolves.toEqual({ granted: false, resolved: false })
  expect(await status()).toBe("approved")
})

it("hands the person's reason for a refusal to the turn", async () => {
  const { outcome, press } = await ask()
  await expect(press("deny", "click-1", "wrong room")).resolves.toEqual({
    granted: false,
    resolved: true,
  })
  await expect(outcome).resolves.toEqual({ kind: "denied", message: "wrong room" })
})

it("answers nothing for a run that is gone", async () => {
  await expect(
    answerParkedApproval({
      runId: "gone",
      interruptId: "ask",
      decision: "allow",
      triggerId: "click",
      actor: {},
    })
  ).resolves.toEqual({ granted: false, resolved: false })
})
