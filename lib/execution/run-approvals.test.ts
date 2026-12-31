/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { __resetApprovalRegistryForTesting } from "@/lib/ai/agent/execution/hitl/approval-registry"
import { createUnattendedPark } from "@/lib/ai/agent/execution/permissions/unattended-park"
import { createExecutionRun, runEventJournal, semanticRunEvent } from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { installExecutionRunControlHandlers } from "./control-handlers"
import {
  createRunInterrupt,
  executeRunControlCommand,
  recoverPendingRunInterrupts,
} from "./run-control"
import {
  RUN_APPROVAL_DETAIL_MAX_CHARS,
  RUN_APPROVAL_PAGE_SIZE_MAX,
  RunApprovalListRequestError,
  listRunApprovals,
  parseRunApprovalListRequest,
  respondRunApproval,
} from "./run-approvals"

jest.mock("@/lib/companion/host-event-publisher", () => ({
  publishHostEvent: jest.fn(async () => undefined),
}))

const NOW = 1_700_000_000_000

async function seedRun(id: string, kind: "bot" | "agent-turn" | "delegation", sessionId?: string) {
  await createExecutionRun({
    id,
    kind,
    sourceId: id,
    ...(sessionId ? { sessionId } : {}),
    title: kind === "bot" ? "Bot: Release notes" : "Scheduled task: Digest",
    status: "running",
    currentRevision: 0,
    startedAt: NOW,
    updatedAt: NOW,
  })
}

describe("run approvals", () => {
  let dispose: (() => void) | undefined

  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    __resetApprovalRegistryForTesting()
    dispose = installExecutionRunControlHandlers().dispose
  })
  afterEach(() => dispose?.())

  it("lists pending tool and Bot approvals with their run, oldest first", async () => {
    await seedRun("bot-run", "bot")
    await seedRun("turn-run", "agent-turn", "s1")
    await createRunInterrupt({
      id: "b1",
      runId: "bot-run",
      type: "bot_approval",
      status: "pending",
      title: "Publish release notes",
      approvalMessage: "Post to #releases?",
      approvalRisk: "medium",
      approvalDetail: { channel: "#releases" },
      createdAt: NOW + 2,
      expiresAt: Date.now() + 60_000,
    })
    await createRunInterrupt({
      id: "t1",
      runId: "turn-run",
      type: "tool_approval",
      status: "pending",
      title: "Approve im_send (outbound message)",
      toolName: "im_send",
      permissionClass: "outbound",
      requestDigest: "req-1",
      createdAt: NOW + 1,
      expiresAt: Date.now() + 60_000,
    })
    // Neither another kind, an answered one, nor an expired one is listed.
    await createRunInterrupt({
      id: "w1",
      runId: "turn-run",
      type: "workflow_approval",
      status: "pending",
      title: "Workflow",
      createdAt: NOW,
      expiresAt: Date.now() + 60_000,
    })
    await createRunInterrupt({
      id: "old",
      runId: "turn-run",
      type: "tool_approval",
      status: "pending",
      title: "Stale",
      createdAt: NOW,
      expiresAt: 1,
    })

    const { items: approvals, nextPageToken } = await listRunApprovals()
    expect(nextPageToken).toBeUndefined()
    expect(approvals.map((a) => a.interruptId)).toEqual(["t1", "b1"])
    expect(approvals[0]).toEqual({
      interruptId: "t1",
      runId: "turn-run",
      type: "tool_approval",
      title: "Approve im_send (outbound message)",
      runTitle: "Scheduled task: Digest",
      runKind: "agent-turn",
      toolName: "im_send",
      permissionClass: "outbound",
      createdAt: NOW + 1,
      expiresAt: expect.any(Number),
    })
    expect(approvals[1]).toMatchObject({
      type: "bot_approval",
      message: "Post to #releases?",
      risk: "medium",
      detail: { channel: "#releases" },
    })
  })

  it("keeps an oversized Bot proposal off the phone", async () => {
    await seedRun("bot-run", "bot")
    await createRunInterrupt({
      id: "b1",
      runId: "bot-run",
      type: "bot_approval",
      status: "pending",
      title: "Publish",
      approvalDetail: { body: "x".repeat(RUN_APPROVAL_DETAIL_MAX_CHARS) },
      createdAt: NOW,
      expiresAt: Date.now() + 60_000,
    })
    const [approval] = (await listRunApprovals()).items
    expect(approval).not.toHaveProperty("detail")
    expect(approval?.detailTruncated).toBe(true)
  })

  it("pages by token, oldest first, and ends without a token", async () => {
    await seedRun("bot-run", "bot")
    for (let i = 0; i < 5; i++) {
      await createRunInterrupt({
        id: `b${i}`,
        runId: "bot-run",
        type: "bot_approval",
        status: "pending",
        title: `Step ${i}`,
        createdAt: NOW + i,
        expiresAt: Date.now() + 60_000,
      })
    }
    const first = await listRunApprovals({ pageSize: 2 })
    expect(first.items.map((a) => a.interruptId)).toEqual(["b0", "b1"])
    expect(first.nextPageToken).toEqual(expect.any(String))
    const second = await listRunApprovals({ pageSize: 2, pageToken: first.nextPageToken })
    expect(second.items.map((a) => a.interruptId)).toEqual(["b2", "b3"])
    const last = await listRunApprovals({ pageSize: 2, pageToken: second.nextPageToken })
    expect(last.items.map((a) => a.interruptId)).toEqual(["b4"])
    expect(last).not.toHaveProperty("nextPageToken")
  })

  describe("with many of them (D01, E01)", () => {
    const seed = async (n: number) => {
      await seedRun("bot-run", "bot")
      await getDb().executionRunInterrupts.bulkPut(
        Array.from({ length: n }, (_, i) => ({
          id: `b${String(i).padStart(3, "0")}`,
          runId: "bot-run",
          type: "bot_approval" as const,
          status: "pending" as const,
          title: `Step ${i}`,
          // Several in one millisecond, as when a run asks for a batch.
          createdAt: NOW + Math.floor(i / 10),
          expiresAt: Date.now() + 60_000,
        }))
      )
    }

    it("misses none when some are answered while the pages are read", async () => {
      await seed(30)
      const seen: string[] = []
      let pageToken: string | undefined
      do {
        const page = await listRunApprovals({ pageSize: 8, ...(pageToken ? { pageToken } : {}) })
        seen.push(...page.items.map((a) => a.interruptId))
        // What was just shown is answered, which used to shift the next page past others.
        await getDb().executionRunInterrupts.bulkDelete(page.items.map((a) => a.interruptId))
        pageToken = page.nextPageToken
      } while (pageToken)
      expect(seen).toHaveLength(30)
      expect(new Set(seen).size).toBe(30)
    })

    it("looks up the runs of its own page only, and passes over one whose run is gone", async () => {
      await seed(30)
      await getDb().executionRunInterrupts.update("b001", { runId: "gone" })
      const single = jest.spyOn(getDb().executionRuns, "get")
      const bulk = jest.spyOn(getDb().executionRuns, "bulkGet")
      const page = await listRunApprovals({ pageSize: 5 })
      expect(page.items.map((a) => a.interruptId)).toEqual(["b000", "b002", "b003", "b004", "b005"])
      expect(single).not.toHaveBeenCalled()
      expect(bulk.mock.calls.flatMap(([ids]) => ids)).toHaveLength(6)
      single.mockRestore()
      bulk.mockRestore()
    })

    it("answers one by its id while it waits", async () => {
      await seed(3)
      const one = async () => (await listRunApprovals({ interruptId: "b002" })).items
      expect((await one()).map((a) => a.interruptId)).toEqual(["b002"])
      await getDb().executionRunInterrupts.update("b002", { status: "approved" })
      expect(await one()).toEqual([])
      expect(await listRunApprovals({ interruptId: "never" })).toEqual({ items: [] })
    })
  })

  it("refuses a page size out of range and a token it never issued", () => {
    expect(parseRunApprovalListRequest({})).toEqual({ pageSize: 50 })
    expect(() => parseRunApprovalListRequest({ pageSize: 0 })).toThrow(RunApprovalListRequestError)
    expect(() => parseRunApprovalListRequest({ pageSize: RUN_APPROVAL_PAGE_SIZE_MAX + 1 })).toThrow(
      RunApprovalListRequestError
    )
    expect(() => parseRunApprovalListRequest({ pageToken: "o2" })).toThrow(
      "pageToken is not a token this host issued"
    )
    for (const pageToken of ["ra:-1", "ra:5", "ra:5:", "ra:x:id", 5]) {
      expect(() => parseRunApprovalListRequest({ pageToken })).toThrow(RunApprovalListRequestError)
    }
    expect(() => parseRunApprovalListRequest({ interruptId: "" })).toThrow(
      RunApprovalListRequestError
    )
    expect(parseRunApprovalListRequest({ pageToken: "ra:5:a:b" })).toMatchObject({
      after: { createdAt: 5, id: "a:b" },
    })
  })

  it("refuses a malformed answer before reading anything", async () => {
    await expect(respondRunApproval({ decision: "approve", callerDeviceId: "d" })).resolves.toEqual(
      { ok: false, reason: "invalid-payload", field: "interruptId" }
    )
    await expect(
      respondRunApproval({ interruptId: "i", decision: "maybe", callerDeviceId: "d" })
    ).resolves.toEqual({ ok: false, reason: "invalid-payload", field: "decision" })
    await expect(respondRunApproval({ interruptId: "i", decision: "deny" })).resolves.toEqual({
      ok: false,
      reason: "invalid-payload",
      field: "callerDeviceId",
    })
  })

  it("answers only pending approvals of the two kinds it serves", async () => {
    await seedRun("turn-run", "agent-turn", "s1")
    await createRunInterrupt({
      id: "w1",
      runId: "turn-run",
      type: "workflow_approval",
      status: "pending",
      title: "Workflow",
      createdAt: NOW,
      expiresAt: Date.now() + 60_000,
    })
    const execute = jest.fn()
    await expect(
      respondRunApproval(
        { interruptId: "w1", decision: "approve", callerDeviceId: "phone-1" },
        { execute }
      )
    ).resolves.toEqual({ ok: false, reason: "gone" })
    await expect(
      respondRunApproval(
        { interruptId: "missing", decision: "approve", callerDeviceId: "phone-1" },
        { execute }
      )
    ).resolves.toEqual({ ok: false, reason: "gone" })
    expect(execute).not.toHaveBeenCalled()
  })

  it("approves a Bot step through the control gate as the calling device", async () => {
    await seedRun("bot-run", "bot")
    await createRunInterrupt({
      id: "b1",
      runId: "bot-run",
      type: "bot_approval",
      status: "pending",
      title: "Publish",
      createdAt: NOW,
      expiresAt: Date.now() + 60_000,
    })
    const announceResolved = jest.fn(async () => undefined)
    await expect(
      respondRunApproval(
        { interruptId: "b1", decision: "approve", callerDeviceId: "phone-1", deviceName: "Pixel" },
        { announceResolved }
      )
    ).resolves.toEqual({ ok: true, status: "approved" })
    const row = await getDb().executionRunInterrupts.get("b1")
    expect(row).toMatchObject({
      status: "approved",
      resolvedBy: { remoteUserId: "phone-1", displayName: "Pixel" },
    })
    expect(announceResolved).toHaveBeenCalledWith({
      interruptId: "b1",
      runId: "bot-run",
      status: "approved",
    })
    // A second answer finds nothing to answer.
    await expect(
      respondRunApproval({ interruptId: "b1", decision: "deny", callerDeviceId: "phone-1" })
    ).resolves.toEqual({ ok: false, reason: "gone" })
  })

  it("answers a request between two agents, and says so to the other devices at once", async () => {
    await seedRun("peer-run", "delegation")
    await createRunInterrupt({
      id: "p1",
      runId: "peer-run",
      type: "delegation_approval",
      status: "pending",
      title: "Planners → Reviewers: Review",
      createdAt: NOW,
      expiresAt: Date.now() + 60_000,
    })
    const announceResolved = jest.fn(async () => undefined)
    await expect(
      respondRunApproval(
        { interruptId: "p1", decision: "deny", callerDeviceId: "phone-1" },
        { announceResolved }
      )
    ).resolves.toEqual({ ok: true, status: "denied" })
    expect(announceResolved).toHaveBeenCalledWith({
      interruptId: "p1",
      runId: "peer-run",
      status: "denied",
    })
  })

  it("answers a retry after a revision conflict instead of replaying the refusal (B01)", async () => {
    await seedRun("bot-run", "bot")
    await createRunInterrupt({
      id: "b1",
      runId: "bot-run",
      type: "bot_approval",
      status: "pending",
      title: "Publish",
      createdAt: NOW,
      expiresAt: Date.now() + 60_000,
    })
    // The run moves between the phone reading its revision and the gate
    // checking it: the first press meets a revision conflict.
    let raced = false
    const execute: typeof executeRunControlCommand = async (command, options) => {
      if (!raced) {
        raced = true
        await runEventJournal.append(
          "bot-run",
          semanticRunEvent("step.progress", { note: "still working" }, { sourceEventId: "race" })
        )
      }
      return executeRunControlCommand(command, options)
    }
    const announceResolved = jest.fn(async () => undefined)
    await expect(
      respondRunApproval(
        { interruptId: "b1", decision: "approve", callerDeviceId: "phone-1" },
        { execute, announceResolved }
      )
    ).resolves.toEqual({ ok: false, reason: "revision_conflict" })
    expect((await getDb().executionRunInterrupts.get("b1"))?.status).toBe("pending")

    // The same decision pressed again is a new attempt at the new revision.
    await expect(
      respondRunApproval(
        { interruptId: "b1", decision: "approve", callerDeviceId: "phone-1" },
        { execute, announceResolved }
      )
    ).resolves.toEqual({ ok: true, status: "approved" })
    expect((await getDb().executionRunInterrupts.get("b1"))?.status).toBe("approved")
  })

  it("dedups a redelivered press made at the same revision", async () => {
    await seedRun("bot-run", "bot")
    await createRunInterrupt({
      id: "b1",
      runId: "bot-run",
      type: "bot_approval",
      status: "pending",
      title: "Publish",
      createdAt: NOW,
      expiresAt: Date.now() + 60_000,
    })
    const revision = (await getDb().executionRuns.get("bot-run"))!.currentRevision
    const execute = jest.fn(executeRunControlCommand)
    await respondRunApproval(
      { interruptId: "b1", decision: "approve", callerDeviceId: "phone-1" },
      { execute, announceResolved: jest.fn(async () => undefined) }
    )
    const command = execute.mock.calls[0]![0]
    expect(command.idempotencyKey).toBe(`run-approval:b1:approve:r${revision}`)
    // The gate replays a redelivery of that exact press as a duplicate.
    await expect(
      executeRunControlCommand(command, execute.mock.calls[0]![1])
    ).resolves.toMatchObject({ accepted: true, duplicate: true })
  })

  it("stops listing a tool approval whose waiter a Host restart lost, and keeps a Bot's (B04)", async () => {
    await seedRun("turn-run", "agent-turn", "s1")
    await seedRun("bot-run", "bot")
    await createRunInterrupt({
      id: "t1",
      runId: "turn-run",
      type: "tool_approval",
      status: "pending",
      title: "Approve im_send (outbound message)",
      toolName: "im_send",
      requestDigest: "req-1",
      createdAt: NOW,
      expiresAt: Date.now() + 60_000,
    })
    await createRunInterrupt({
      id: "b1",
      runId: "bot-run",
      type: "bot_approval",
      status: "pending",
      title: "Publish",
      createdAt: NOW + 1,
      expiresAt: Date.now() + 60_000,
    })

    await recoverPendingRunInterrupts()

    expect((await listRunApprovals()).items.map((a) => a.interruptId)).toEqual(["b1"])
    await expect(
      respondRunApproval({ interruptId: "t1", decision: "approve", callerDeviceId: "phone-1" })
    ).resolves.toEqual({ ok: false, reason: "gone" })
    expect((await getDb().executionRuns.get("turn-run"))?.status).toBe("recovery_required")
  })

  it("wakes a parked unattended turn with the phone's approval", async () => {
    const park = createUnattendedPark({
      origin: "scheduler",
      sessionId: "s1",
      label: "Scheduled task: Digest",
    })
    const parked = park.park({
      type: "permission_request",
      sessionId: "s1",
      requestId: "req-1",
      toolUseID: "tu-1",
      toolName: "im_send",
      input: {},
      permissionClass: "outbound",
    })
    let approval: Awaited<ReturnType<typeof listRunApprovals>>["items"][number] | undefined
    for (let i = 0; i < 50 && !approval; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      approval = (await listRunApprovals()).items[0]
    }
    expect(approval).toMatchObject({
      type: "tool_approval",
      runTitle: "Scheduled task: Digest",
      permissionClass: "outbound",
    })

    await expect(
      respondRunApproval({
        interruptId: approval!.interruptId,
        decision: "approve",
        callerDeviceId: "phone-1",
      })
    ).resolves.toEqual({ ok: true, status: "approved" })
    await expect(parked).resolves.toEqual({ kind: "approved", decision: { decision: "allow" } })
    expect((await getDb().executionRunInterrupts.get(approval!.interruptId))?.status).toBe(
      "approved"
    )
    await park.finish("completed")
    expect((await getDb().executionRuns.get(park.runId()!))?.status).toBe("completed")
  })

  describe("a parked outbound request (ADR-0239)", () => {
    const named = { kind: "conversation", channel: "bot-a", recipient: "conv:lark:bot-a:oc_1" }
    const parkOutbound = (
      targets: Array<{ kind: string; channel: string; recipient: string }>,
      requestId = "send-1"
    ) => {
      const park = createUnattendedPark({
        origin: "scheduler",
        sessionId: "s1",
        label: "Scheduled task: Digest",
      })
      const parked = park.park({
        type: "permission_request",
        sessionId: "s1",
        requestId,
        toolUseID: requestId,
        toolName: "im_broadcast",
        input: {},
        permissionClass: "outbound",
        outbound: { enforced: true, targets, unauthorized: targets } as never,
      })
      return { park, parked }
    }
    async function firstApproval() {
      for (let i = 0; i < 50; i++) {
        const [approval] = (await listRunApprovals()).items
        if (approval) return approval
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      throw new Error("nothing parked")
    }

    it("names the recipients, offers the request, and hands the person's choice to the run", async () => {
      const { park, parked } = parkOutbound([named])
      const approval = await firstApproval()
      expect(approval.outbound).toEqual({ recipients: [named], allowForRequest: true })
      await expect(
        respondRunApproval({
          interruptId: approval.interruptId,
          decision: "approve",
          forRequest: true,
          callerDeviceId: "phone-1",
        })
      ).resolves.toEqual({ ok: true, status: "approved" })
      await expect(parked).resolves.toEqual({
        kind: "approved",
        decision: { decision: "allow", forRequest: true },
      })
      // The wait is over: the recipients are no longer held.
      expect((await listRunApprovals()).items).toEqual([])
      await park.finish("completed")
    })

    it("offers only this call when a recipient cannot be named", async () => {
      const { park } = parkOutbound([
        named,
        { kind: "public", channel: "tool:deploy_site", recipient: "public:deploy_site" },
      ])
      expect((await firstApproval()).outbound?.allowForRequest).toBe(false)
      await park.finish("cancelled")
    })

    it("offers the request for a GitHub repository, and only this call for an unnamed one (ADR-0239 phase 2)", async () => {
      const repository = {
        kind: "repository" as const,
        channel: "github",
        recipient: "github:github.com/acme/web",
        thread: "12",
      }
      const first = parkOutbound([repository])
      expect((await firstApproval()).outbound).toEqual({
        recipients: [repository],
        allowForRequest: true,
      })
      await first.park.finish("cancelled")
    })

    it("refuses a malformed forRequest, and never sends it with a deny", async () => {
      const { park, parked } = parkOutbound([named])
      const approval = await firstApproval()
      await expect(
        respondRunApproval({
          interruptId: approval.interruptId,
          decision: "approve",
          forRequest: "yes",
          callerDeviceId: "phone-1",
        })
      ).resolves.toEqual({ ok: false, reason: "invalid-payload", field: "forRequest" })
      await expect(
        respondRunApproval({
          interruptId: approval.interruptId,
          decision: "deny",
          forRequest: true,
          callerDeviceId: "phone-1",
        })
      ).resolves.toEqual({ ok: true, status: "denied" })
      await expect(parked).resolves.toEqual({ kind: "denied" })
      await park.finish("completed")
    })
  })
})
