/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { __enableDbRuntimeForTesting, __resetDbForTesting, getDb } from "@/lib/db/schema"
import {
  claimExecutionRunInterrupt,
  getExecutionRun,
  listExecutionRunEvents,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"

const mockHostEvent = jest.fn(async (_input: unknown) => ({ delivered: true }))
let mockBotPlane = true
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async (id: string) =>
    id === "bot-dispatch" && mockBotPlane ? { hostEvent: mockHostEvent } : null,
}))
jest.mock("@/lib/db/connector-conversation-state", () => ({
  getConnectorConversationState: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/conversation-overrides", () => ({
  readForResolution: jest.fn(async () => undefined),
}))

import { acceptDelegation } from "./delegation"
import { reconcileDelegationRuns } from "./delegation-bridge"
import { installExecutionRunControlHandlers } from "./control-handlers"
import {
  announceDeliveryDecision,
  decideDeliveryDecision,
  DELIVERY_DECISION_DUE_MS,
  deliveryDecisionInterruptId,
  getDeliveryDecision,
  listDeliveryDecisions,
  requestDeliveryDecision,
  type RequestDeliveryDecisionInput,
} from "./delivery-decision"
import { executeRunControlCommand, recoverPendingRunInterrupts } from "./run-control"

const NOTIFY = {
  installationId: "boti_1",
  eventType: "acme.delivery-decision.answered",
  correlationKey: "decision:plan-1",
}

let rootId = ""

function request(over: Partial<RequestDeliveryDecisionInput> = {}) {
  return requestDeliveryDecision({
    runId: rootId,
    requestKey: "plan-1",
    kind: "plan",
    subject: { kind: "plan", id: "p1" },
    subjectRevision: "r1",
    title: "Approve the plan",
    notify: NOTIFY,
    now: 1_000,
    ...over,
  })
}

describe("delivery decisions (ADR-0264 §4)", () => {
  let disableDbRuntime: (() => void) | undefined

  beforeEach(async () => {
    disableDbRuntime = __enableDbRuntimeForTesting()
    await getDb().delete()
    __resetDbForTesting()
    jest.clearAllMocks()
    mockBotPlane = true
    mockHostEvent.mockResolvedValue({ delivered: true })
    rootId = (
      await acceptDelegation({
        delegationId: "deliver-1",
        title: "Deliver",
        initiator: { remoteUserId: "dana" },
        completionObligation: { profile: "merged" },
      })
    ).runId
  })

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    disableDbRuntime?.()
  })

  describe("asking", () => {
    it("persists the question before anything shows it, once per key", async () => {
      const first = await request()
      expect(first.outcome).toBe("requested")
      const row = await getDb().executionRunInterrupts.get(
        deliveryDecisionInterruptId(rootId, "plan-1")
      )
      expect(row).toMatchObject({
        type: "delivery_decision",
        status: "pending",
        expiresAt: 1_000 + DELIVERY_DECISION_DUE_MS,
        deliveryDecision: {
          kind: "plan",
          subject: { kind: "plan", id: "p1" },
          subjectRevision: "r1",
          notify: NOTIFY,
        },
      })
      expect((await request()).outcome).toBe("exists")
      expect(await listDeliveryDecisions(rootId)).toHaveLength(1)
      expect((await getDeliveryDecision(rootId, "plan-1"))?.id).toBe(
        deliveryDecisionInterruptId(rootId, "plan-1")
      )
      expect(await getDeliveryDecision(rootId, "never-asked")).toBeUndefined()
      expect(await getDeliveryDecision("another-root", "plan-1")).toBeUndefined()
      expect(await getDeliveryDecision(rootId, " ")).toBeUndefined()
      await expect(request({ subjectRevision: "r2" })).rejects.toThrow(/another delivery decision/)
    })

    it("refuses a root that is missing, not a delegation, or settled", async () => {
      expect(await request({ runId: "missing" })).toEqual({
        outcome: "refused",
        reason: "run_not_found",
      })
      await runEventJournal.append(rootId, semanticRunEvent("run.cancelled", {}))
      expect(await request({ requestKey: "late" })).toEqual({
        outcome: "refused",
        reason: "terminal",
      })
    })

    it("refuses a malformed question", async () => {
      await expect(request({ kind: "merge" as never })).rejects.toThrow(/kind/)
      await expect(request({ subjectRevision: " " })).rejects.toThrow(/revision/)
      await expect(
        request({ notify: { installationId: "", eventType: "x", correlationKey: "k" } })
      ).rejects.toThrow(/notify/)
    })

    it("retires the pending question about the same subject at an older revision", async () => {
      await request()
      await request({ requestKey: "plan-2", subjectRevision: "r2", now: 2_000 })
      const rows = await listDeliveryDecisions(rootId)
      expect(rows.map((row) => [row.deliveryDecision?.subjectRevision, row.status])).toEqual([
        ["r2", "pending"],
        ["r1", "expired"],
      ])
    })
  })

  describe("answering", () => {
    it("refuses a decider who saw another revision, and a revise without text", async () => {
      const { interrupt } = (await request()) as { interrupt: { id: string } }
      const base = { runId: rootId, interruptId: interrupt.id }
      expect(
        await decideDeliveryDecision({ ...base, outcome: "approve", subjectRevision: "r0" })
      ).toEqual({ decided: false, reason: "stale" })
      expect(
        await decideDeliveryDecision({ ...base, outcome: "revise", subjectRevision: "r1" })
      ).toEqual({ decided: false, reason: "text_required" })
      expect((await getDb().executionRunInterrupts.get(interrupt.id))?.status).toBe("pending")
    })

    it("stores a revise with its redacted text, settles it denied and announces it", async () => {
      const { interrupt } = (await request()) as { interrupt: { id: string } }
      const result = await decideDeliveryDecision({
        runId: rootId,
        interruptId: interrupt.id,
        outcome: "revise",
        text: "Split step 2; mail ops@example.com",
        subjectRevision: "r1",
        actor: { remoteUserId: "dana" },
        now: 2_000,
      })
      expect(result.decided).toBe(true)
      const row = await getDb().executionRunInterrupts.get(interrupt.id)
      expect(row?.status).toBe("denied")
      expect(row?.deliveryDecision?.outcome).toMatchObject({
        outcome: "revise",
        at: 2_000,
        by: { remoteUserId: "dana" },
      })
      expect(row?.deliveryDecision?.outcome?.text).toContain("Split step 2")
      expect(row?.deliveryDecision?.outcome?.text).not.toContain("ops@example.com")
      expect(mockHostEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          installationId: "boti_1",
          type: NOTIFY.eventType,
          correlationKey: NOTIFY.correlationKey,
          sourceRecordId: `delivery-decision:${interrupt.id}:answered`,
          payload: expect.objectContaining({ outcome: "revise", subjectRevision: "r1" }),
        })
      )
      expect(row?.deliveryDecision?.outcome?.notifiedAt).toBeDefined()
      // A second announcement is a no-op.
      expect(await announceDeliveryDecision(interrupt.id)).toBe(false)
      expect(mockHostEvent).toHaveBeenCalledTimes(1)
    })

    it("is decided once: a second answer finds it settled", async () => {
      const { interrupt } = (await request()) as { interrupt: { id: string } }
      const answer = { runId: rootId, interruptId: interrupt.id, subjectRevision: "r1" }
      expect((await decideDeliveryDecision({ ...answer, outcome: "approve" })).decided).toBe(true)
      expect(await decideDeliveryDecision({ ...answer, outcome: "reject" })).toEqual({
        decided: false,
        reason: "not_pending",
      })
      expect((await getDb().executionRunInterrupts.get(interrupt.id))?.status).toBe("approved")
    })

    it("re-announces an answer whose announcement did not land", async () => {
      const { interrupt } = (await request()) as { interrupt: { id: string } }
      mockHostEvent.mockRejectedValueOnce(new Error("bot plane down"))
      const result = await decideDeliveryDecision({
        runId: rootId,
        interruptId: interrupt.id,
        outcome: "approve",
        subjectRevision: "r1",
      })
      expect(result.decided).toBe(true)
      expect(
        (await getDb().executionRunInterrupts.get(interrupt.id))?.deliveryDecision?.outcome
          ?.notifiedAt
      ).toBeUndefined()
      await reconcileDelegationRuns()
      expect(mockHostEvent).toHaveBeenCalledTimes(2)
      expect(
        (await getDb().executionRunInterrupts.get(interrupt.id))?.deliveryDecision?.outcome
          ?.notifiedAt
      ).toBeDefined()
    })

    it("answers from a generic surface approve or reject the pending revision", async () => {
      const { interrupt } = (await request()) as { interrupt: { id: string } }
      const installed = installExecutionRunControlHandlers()
      try {
        const result = await executeRunControlCommand({
          runId: rootId,
          action: "deny",
          interruptId: interrupt.id,
          idempotencyKey: "deny-1",
          expectedRevision: (await getExecutionRun(rootId))!.currentRevision,
          actor: { remoteUserId: "dana" },
        })
        expect(result).toMatchObject({ accepted: true })
      } finally {
        installed.dispose()
      }
      const row = await getDb().executionRunInterrupts.get(interrupt.id)
      expect(row?.status).toBe("denied")
      expect(row?.deliveryDecision?.outcome?.outcome).toBe("reject")
      expect(mockHostEvent).toHaveBeenCalledTimes(1)
    })
  })

  describe("due time", () => {
    it("marks an overdue question once and keeps it pending and answerable", async () => {
      const { interrupt } = (await request({ dueAt: 5_000 })) as { interrupt: { id: string } }
      await recoverPendingRunInterrupts(10_000)
      await recoverPendingRunInterrupts(11_000)
      expect((await getDb().executionRunInterrupts.get(interrupt.id))?.status).toBe("pending")
      const degraded = (await listExecutionRunEvents(rootId)).filter(
        (event) => event.type === "run.degraded"
      )
      expect(degraded).toHaveLength(1)
      expect(degraded[0]?.payload).toMatchObject({
        reason: "decision_overdue",
        interruptId: interrupt.id,
      })
      // Late is not absent: a claim and an answer after the due time still decide it.
      const claimed = await claimExecutionRunInterrupt(rootId, interrupt.id, {
        token: "t",
        action: "approve",
        at: 12_000,
      })
      expect("interrupt" in claimed).toBe(true)
      await getDb().executionRunInterrupts.update(interrupt.id, { decidingClaim: undefined })
      const answered = await decideDeliveryDecision({
        runId: rootId,
        interruptId: interrupt.id,
        outcome: "approve",
        subjectRevision: "r1",
        now: 13_000,
      })
      expect(answered.decided).toBe(true)
      expect((await getDb().executionRunInterrupts.get(interrupt.id))?.status).toBe("approved")
    })

    it("needs no Bot plane to be decided", async () => {
      mockBotPlane = false
      const { interrupt } = (await request()) as { interrupt: { id: string } }
      const answered = await decideDeliveryDecision({
        runId: rootId,
        interruptId: interrupt.id,
        outcome: "approve",
        subjectRevision: "r1",
      })
      expect(answered.decided).toBe(true)
      expect(mockHostEvent).not.toHaveBeenCalled()
    })
  })
})
