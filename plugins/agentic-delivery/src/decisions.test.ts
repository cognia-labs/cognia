import { awaitDecision, consumedAsk, currentAsk, decisionKey, openDecisionKey } from "./decisions"
import { createFakeHost, NOW } from "./delivery.test-helpers"
import { startDelivery } from "./intake"

async function setup() {
  const host = createFakeHost()
  const { run, waits } = host.botRun("r1")
  const env = host.env(run)
  const intake = await startDelivery(env, { issue: "MERC-12" })
  if (intake.outcome !== "started") throw new Error(intake.outcome)
  return { host, env, run, waits, delivery: intake.delivery }
}

const ask = { subject: { kind: "issue", id: "issue-1" }, subjectRevision: "1", title: "Clarify" }

it("numbers request keys per kind", () => {
  const delivery = { id: "d:1", asked: { plan: 2 } }
  expect(currentAsk(delivery, "plan")).toBe(3)
  expect(openDecisionKey(delivery, "plan")).toBe("d:1:plan:3")
  expect(decisionKey(delivery, "recovery", 1)).toBe("d:1:recovery:1")
  expect(consumedAsk({ ...delivery } as never, "plan").asked).toEqual({ plan: 3 })
})

it("asks once with a due time and the installation to tell, then waits on its key", async () => {
  const { host, env, delivery, waits } = await setup()
  const build = jest.fn(() => ask)
  const result = await awaitDecision(env, delivery, "clarification", build)
  expect(result).toEqual({ status: "pending", requestKey: `${delivery.id}:clarification:1` })
  expect(host.pending()[0]).toMatchObject({
    dueAt: NOW + 48 * 3_600_000,
    notify: { installationId: "install-1", eventType: "agentic-delivery.decision" },
  })
  expect(waits).toEqual([`wait:${delivery.id}:clarification:1`])
  const waitInput = (env.run.step.waitForEvent as jest.Mock).mock.calls[0][1]
  expect(waitInput).toEqual({
    triggerId: "decided",
    key: `${delivery.id}:clarification:1`,
    timeoutMs: 21_600_000,
  })

  // A later pass reads the question back without building or asking it again.
  await awaitDecision(env, delivery, "clarification", build)
  expect(build).toHaveBeenCalledTimes(1)
  expect(host.decisions.size).toBe(1)
})

it("takes an answer that is already there without waiting", async () => {
  const { host, env, delivery, waits } = await setup()
  await awaitDecision(env, delivery, "clarification", () => ask)
  host.answer(`${delivery.id}:clarification:1`, "revise", "Only uploads")
  waits.length = 0
  const result = await awaitDecision(env, delivery, "clarification", () => ask)
  expect(result).toMatchObject({
    status: "answered",
    answer: { outcome: "revise", text: "Only uploads" },
  })
  expect(waits).toEqual([])
})

it("reads the answer that arrived while it waited", async () => {
  const { host, env, delivery } = await setup()
  ;(env.run.step.waitForEvent as jest.Mock).mockImplementationOnce(async () => {
    host.answer(`${delivery.id}:clarification:1`, "approve")
    return { eventId: "answer" }
  })
  const result = await awaitDecision(env, delivery, "clarification", () => ask)
  expect(result).toMatchObject({ status: "answered", answer: { outcome: "approve" } })
})

it("reports a root that ended instead of asking", async () => {
  const { host, env, delivery } = await setup()
  host.roots.get(delivery.rootId)!.status = "cancelled"
  expect(await awaitDecision(env, delivery, "plan", () => ask)).toEqual({ status: "root-ended" })
})

it("marks a revision-bound answer superseded when the subject revision moves during waitForEvent", async () => {
  const { host, env, delivery } = await setup()
  let revision = "head-1"
  ;(env.run.step.waitForEvent as jest.Mock).mockImplementationOnce(async () => {
    host.answer(`${delivery.id}:acceptance:1`, "approve")
    revision = "head-2"
    return { eventId: "answer" }
  })
  const result = await awaitDecision(
    env,
    delivery,
    "acceptance",
    () => ({
      subject: { kind: "changeset", id: "cs-1" },
      subjectRevision: revision,
      title: "Accept head",
    }),
    { revisionBound: true }
  )
  expect(result).toMatchObject({
    status: "answered",
    answer: { outcome: "superseded" },
  })
})
