import { createFakeHost } from "./delivery.test-helpers"
import { handleDeliveryRun } from "./handler"

function runFor(
  host: ReturnType<typeof createFakeHost>,
  event: Record<string, unknown>,
  runId = "r1"
) {
  return host.botRun(runId, event as never).run
}

it("starts a delivery for a person and queues its first advance", async () => {
  const host = createFakeHost()
  const result = await handleDeliveryRun(
    host.context,
    runFor(host, { triggerId: "start", payload: { issue: "MERC-12" } })
  )
  expect(result).toMatchObject({
    summary: "Started delivering MERC-12",
    output: { status: "started", deliveryId: "d:issue-1:1" },
  })
  expect(host.enqueued).toEqual([
    expect.objectContaining({
      triggerId: "advance",
      eventId: "advance:d:issue-1:1:started",
      payload: { delivery: "d:issue-1:1" },
    }),
  ])
  // Nothing was planned yet: that happens in the queued advance.
  expect(host.agent.run).not.toHaveBeenCalled()
  const advanced = await handleDeliveryRun(
    host.context,
    runFor(host, { triggerId: "advance", payload: { delivery: "d:issue-1:1" } }, "r2")
  )
  expect(advanced).toMatchObject({
    summary: "Delivery waiting at plan",
    output: { outcome: "advanced", stage: "plan", waitingOn: "decision" },
  })
  const again = await handleDeliveryRun(
    host.context,
    runFor(host, { triggerId: "start", payload: { issue: "MERC-12" } }, "r3")
  )
  expect(again).toMatchObject({
    summary: "MERC-12 already has a delivery",
    output: { status: "exists" },
  })
})

it("refuses a start the Bot produced itself, or one without an issue", async () => {
  const host = createFakeHost()
  expect(
    await handleDeliveryRun(
      host.context,
      runFor(host, {
        triggerId: "start",
        payload: { issue: "MERC-12" },
        provenance: { selfProduced: true, depth: 1 },
      })
    )
  ).toMatchObject({ output: { status: "refused", reason: "self-produced" } })
  expect(
    await handleDeliveryRun(host.context, runFor(host, { triggerId: "start", payload: {} }))
  ).toMatchObject({ summary: "Name an issue to deliver", output: { reason: "invalid-input" } })
  expect(
    await handleDeliveryRun(
      host.context,
      runFor(host, { triggerId: "start", payload: { issue: "NOPE-1" } })
    )
  ).toMatchObject({ summary: "No issue matches", output: { reason: "issue-not-found" } })
  expect(host.roots.size).toBe(0)
})

it("advances the named delivery, and says when there is none", async () => {
  const host = createFakeHost()
  await handleDeliveryRun(
    host.context,
    runFor(host, { triggerId: "start", payload: { issue: "MERC-12" } })
  )
  host.botRuns.set("r1", "completed")
  const id = (await host.store.list())[0]!.id
  await handleDeliveryRun(
    host.context,
    runFor(host, { triggerId: "advance", payload: { delivery: id } }, "r1b")
  )
  host.botRuns.set("r1b", "completed")
  host.answer(`${id}:plan:1`, "approve")
  const advanced = await handleDeliveryRun(
    host.context,
    runFor(host, { triggerId: "advance", payload: { delivery: id } }, "r2")
  )
  expect(advanced.output).toMatchObject({ stage: "execute", waitingOn: "run" })
  expect(
    await handleDeliveryRun(
      host.context,
      runFor(host, { triggerId: "advance", payload: { delivery: "nope" } }, "r3")
    )
  ).toMatchObject({ summary: "No such delivery" })
  expect(
    await handleDeliveryRun(host.context, runFor(host, { triggerId: "advance", payload: {} }, "r4"))
  ).toMatchObject({ output: { reason: "invalid-input" } })
})

it("queues an advance for an answer that arrived while nothing waited", async () => {
  const host = createFakeHost()
  await handleDeliveryRun(
    host.context,
    runFor(host, { triggerId: "start", payload: { issue: "MERC-12" } })
  )
  const delivery = (await host.store.list())[0]!
  const decided = await handleDeliveryRun(
    host.context,
    runFor(
      host,
      {
        triggerId: "decided",
        source: "bot",
        type: "agentic-delivery.decision",
        payload: { runId: delivery.rootId, interruptId: "dd-1" },
      },
      "r2"
    )
  )
  expect(decided).toMatchObject({ summary: "Resuming MERC-12", output: { status: "queued" } })
  expect(host.enqueued[1]).toMatchObject({
    triggerId: "advance",
    eventId: `advance:${delivery.id}:decision:dd-1`,
  })

  for (const event of [
    { type: "someone-else.decision", payload: { runId: delivery.rootId } },
    { type: "agentic-delivery.decision", payload: { runId: "other-root" } },
    { type: "agentic-delivery.decision", payload: "junk" },
  ]) {
    expect(
      await handleDeliveryRun(
        host.context,
        runFor(host, { triggerId: "decided", source: "bot", ...event }, "r3")
      )
    ).toMatchObject({ output: { status: "ignored" } })
  }
  // Start's own advance and the answer's; the ignored events queued nothing.
  expect(host.enqueued).toHaveLength(2)
})

it("watches open deliveries", async () => {
  const host = createFakeHost()
  const result = await handleDeliveryRun(
    host.context,
    runFor(host, { triggerId: "watch", source: "schedule" })
  )
  expect(result).toMatchObject({ summary: "0 open, 0 woken", output: { open: 0 } })
})

it("asks for setup when the settings are invalid, and ignores unknown triggers", async () => {
  const host = createFakeHost({ config: { maxAttempts: 0 } })
  expect(
    await handleDeliveryRun(
      host.context,
      runFor(host, { triggerId: "start", payload: { issue: "MERC-12" } })
    )
  ).toMatchObject({
    output: { status: "needs_setup", error: expect.stringContaining("maxAttempts") },
  })
  const ok = createFakeHost()
  expect(await handleDeliveryRun(ok.context, runFor(ok, { triggerId: "mystery" }))).toMatchObject({
    output: { status: "ignored" },
  })
})
