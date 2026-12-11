import { createFakeHost } from "./delivery.test-helpers"
import { deliveryBranch, deliveryId, parseStartInput, startDelivery } from "./intake"

it("reads only an issue reference and a known profile from the form", () => {
  expect(parseStartInput({ issue: " MERC-12 " })).toEqual({ issue: "MERC-12" })
  expect(parseStartInput({ issue: "MERC-12", profile: "merged" })).toEqual({
    issue: "MERC-12",
    profile: "merged",
  })
  expect(parseStartInput({ issue: "MERC-12", profile: "" })).toEqual({ issue: "MERC-12" })
  expect(parseStartInput({ issue: "MERC-12", profile: "released" })).toBeNull()
  expect(parseStartInput({ issue: "" })).toBeNull()
  expect(parseStartInput(null)).toBeNull()
  expect(parseStartInput({ issue: "x".repeat(201) })).toBeNull()
})

it("names branches git accepts", () => {
  expect(deliveryBranch("cognia/delivery/", "MERC-12", 1)).toBe("cognia/delivery/merc-12-1")
  expect(deliveryBranch("", "..Weird Ref!", 3)).toBe("weird-ref-3")
  expect(deliveryBranch("d/", "---", 2)).toBe("d/issue-2")
  expect(deliveryId("i", 2)).toBe("d:i:2")
})

it("creates the root with its obligation and the delivery at readiness", async () => {
  const host = createFakeHost({ config: { profile: "merged" } })
  const { run } = host.botRun("r1")
  const result = await startDelivery(host.env(run), { issue: "MERC-12" })
  expect(result.outcome).toBe("started")
  if (result.outcome !== "started") return
  expect(result.delivery).toMatchObject({
    id: "d:issue-1:1",
    issueIdentifier: "MERC-12",
    projectId: "ws-1",
    cycle: 1,
    profile: "merged",
    stage: "readiness",
    status: "active",
    installationId: "install-1",
    branch: "cognia/delivery/merc-12-1",
  })
  const root = host.roots.get(result.delivery.rootId)!
  expect(root).toMatchObject({
    key: "delivery:issue-1:1",
    projectId: "ws-1",
    completionObligation: { profile: "merged" },
  })
  expect(root.title).toBe("Deliver MERC-12: Add retries to the uploader")
})

it("answers the going delivery instead of starting a second one", async () => {
  const host = createFakeHost()
  const { run } = host.botRun("r1")
  const first = await startDelivery(host.env(run), { issue: "MERC-12" })
  const again = await startDelivery(host.env(host.botRun("r2").run), {
    issue: "issue-1",
    profile: "merged",
  })
  expect(again).toMatchObject({
    outcome: "exists",
    delivery: { id: (first as { delivery: { id: string } }).delivery.id },
  })
  expect(host.roots.size).toBe(1)
})

it("starts the next cycle after the last ended, skipping a root that already ended", async () => {
  const host = createFakeHost()
  const first = await startDelivery(host.env(host.botRun("r1").run), { issue: "MERC-12" })
  if (first.outcome !== "started") throw new Error()
  await host.store.put({ ...first.delivery, status: "stopped" })
  // Cycle 2's root exists and ended (a crash between root and record).
  await host.context.executionRoots.create({ key: "delivery:issue-1:2", title: "x" })
  host.roots.get("root-2")!.status = "cancelled"
  const next = await startDelivery(host.env(host.botRun("r2").run), { issue: "MERC-12" })
  expect(next).toMatchObject({ outcome: "started", delivery: { cycle: 3, id: "d:issue-1:3" } })
})

it("refuses an unknown or finished issue", async () => {
  const host = createFakeHost()
  const env = host.env(host.botRun("r1").run)
  expect(await startDelivery(env, { issue: "NOPE-1" })).toEqual({
    outcome: "refused",
    reason: "issue-not-found",
  })
  host.issues.set("issue-1", {
    ...host.issues.get("issue-1")!,
    statusCategory: "completed",
    status: "done",
  })
  expect(await startDelivery(env, { issue: "MERC-12" })).toEqual({
    outcome: "refused",
    reason: "issue-finished",
  })
  expect(host.roots.size).toBe(0)
})

it("refuses starting a new cycle when a prior stopped cycle still fails to release its hold (R3-M6)", async () => {
  const host = createFakeHost()
  const first = await startDelivery(host.env(host.botRun("r1").run), { issue: "MERC-12" })
  if (first.outcome !== "started") throw new Error("expected started")
  await host.store.put({
    ...first.delivery,
    status: "stopped",
    pendingCleanup: ["release-hold"],
    endedAt: host.env(host.botRun("c").run).now(),
  })
  host.context.issues.releaseCompletion = async () => {
    throw new Error("still locked")
  }

  expect(await startDelivery(host.env(host.botRun("r2").run), { issue: "MERC-12" })).toEqual({
    outcome: "refused",
    reason: "cleanup-pending",
  })
  expect(host.roots.size).toBe(1)
})
