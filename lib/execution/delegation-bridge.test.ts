/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { getDb } from "@/lib/db/schema"
import {
  createExecutionRun,
  getExecutionRun,
  listExecutionRunEvents,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import type { ExecutionRunStatus } from "@cognia/plugin-contract/types/execution/run"

import { acceptDelegation, recordDelegationRetry } from "./delegation"
import {
  closeCompletionObligation,
  delegationStepId,
  installDelegationBridge,
  maybeSettleDelegation,
  reconcileDelegationRuns,
  syncDelegationChildren,
} from "./delegation-bridge"

jest.mock("@/lib/db/connector-conversation-state", () => ({
  getConnectorConversationState: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/conversation-overrides", () => ({
  readForResolution: jest.fn(async () => undefined),
}))

async function child(input: {
  id: string
  parentRunId: string
  status: ExecutionRunStatus
  title?: string
  startedAt?: number
}): Promise<void> {
  await createExecutionRun({
    id: input.id,
    parentRunId: input.parentRunId,
    kind: "agent-turn",
    sourceId: input.id,
    title: input.title ?? input.id,
    status: input.status,
    currentRevision: 0,
    startedAt: input.startedAt ?? 1,
    updatedAt: input.startedAt ?? 1,
  })
}

describe("delegation bridge", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    jest.clearAllMocks()
  })

  it("projects every child onto ONE card, in the order work was taken on", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-1", title: "Parent" })
    await child({
      id: "c-2",
      parentRunId: runId,
      status: "completed",
      title: "Second",
      startedAt: 20,
    })
    await child({ id: "c-1", parentRunId: runId, status: "running", title: "First", startedAt: 10 })

    await syncDelegationChildren(runId)

    const snapshot = (await getExecutionRun(runId))?.latestSnapshot
    expect(snapshot?.activeSteps.map((step) => step.title)).toEqual(["First"])
    expect(snapshot?.recentSteps.map((step) => step.title)).toEqual(["Second"])
    // One binding's worth of milestones, not one card per child.
    expect(snapshot?.progress.completed).toBe(1)
  })

  it("emits each child state exactly once no matter how often it reconciles", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-2", title: "Parent" })
    await child({ id: "c-1", parentRunId: runId, status: "running" })

    expect(await syncDelegationChildren(runId)).toBe(1)
    // Replay safety comes from the journal's own idempotency, not from the
    // bridge remembering what it sent — which is what lets it work after a
    // crash it never observed.
    expect(await syncDelegationChildren(runId)).toBe(1)
    const stepEvents = (await listExecutionRunEvents(runId)).filter((event) =>
      event.type.startsWith("step.")
    )
    expect(stepEvents).toHaveLength(1)
    expect(stepEvents[0]?.payload.stepId).toBe(delegationStepId("c-1"))
  })

  it("does not close a delegation parked on a human", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-3", title: "Parent" })
    await child({ id: "c-1", parentRunId: runId, status: "completed" })
    await getDb().executionRunInterrupts.add({
      id: "i-1",
      runId,
      type: "human_handoff",
      status: "pending",
      title: "Handed to Dana",
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    })

    expect(await maybeSettleDelegation(runId)).toBe(false)
    expect((await getExecutionRun(runId))?.status).not.toBe("completed")
  })

  it("closes only when an explicitly linked retry fulfills the failed obligation", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-4", title: "Parent" })
    await child({ id: "c-fail", parentRunId: runId, status: "failed", startedAt: 10 })
    await child({ id: "c-ok", parentRunId: runId, status: "completed", startedAt: 20 })
    await getDb().executionRuns.update("c-fail", { updatedAt: 100 })
    await getDb().executionRuns.update("c-ok", { updatedAt: 200 })
    await recordDelegationRetry({
      parentRunId: runId,
      previousRunId: "c-fail",
      replacementRunId: "c-ok",
      idempotencyKey: "retry",
    })

    expect(await maybeSettleDelegation(runId)).toBe(true)
    expect((await getExecutionRun(runId))?.status).toBe("completed")
  })

  it("keeps an independent failure open even when a later sibling succeeds", async () => {
    const { runId } = await acceptDelegation({ delegationId: "parallel", title: "Both results" })
    await child({ id: "a", parentRunId: runId, status: "failed", startedAt: 10 })
    await child({ id: "b", parentRunId: runId, status: "completed", startedAt: 20 })
    expect(await maybeSettleDelegation(runId)).toBe(false)
    expect((await getExecutionRun(runId))?.status).toBe("recovery_required")
    expect(await maybeSettleDelegation(runId)).toBe(false)
    expect(
      (await listExecutionRunEvents(runId)).filter(
        (event) => event.type === "run.recovery_required"
      )
    ).toHaveLength(1)
  })

  it("stays open while any child can still act", async () => {
    const { runId } = await acceptDelegation({ delegationId: "d-5", title: "Parent" })
    await child({ id: "c-1", parentRunId: runId, status: "completed" })
    await child({ id: "c-2", parentRunId: runId, status: "running" })

    expect(await maybeSettleDelegation(runId)).toBe(false)
    expect((await getExecutionRun(runId))?.status).toBe("running")
  })

  it("closes a withdrawn commitment even when there was never a child to stop", async () => {
    // The delegation control handler cannot settle inline: the control gate
    // still has to append `control.accepted`, and a terminal journal refuses
    // it. So the intent is recorded and read back here — which also survives a
    // crash between the two.
    const { runId } = await acceptDelegation({ delegationId: "d-6", title: "Parent" })
    await runEventJournal.append(
      runId,
      semanticRunEvent("control.accepted", { action: "stop", actorId: "u-1" })
    )

    expect(await maybeSettleDelegation(runId)).toBe(true)
    expect((await getExecutionRun(runId))?.status).toBe("cancelled")
  })

  describe("completion obligation (ADR-0264 §3)", () => {
    const RECEIPT = { kind: "pull-request-merge", ref: "merge-1" }

    async function obligated(delegationId: string) {
      return acceptDelegation({
        delegationId,
        title: "Deliver",
        completionObligation: { profile: "merged" },
        now: 5,
      })
    }

    it("is written with the root, and a repeated accept leaves it alone", async () => {
      const { runId } = await obligated("o-1")
      expect((await getExecutionRun(runId))?.completionObligation).toEqual({
        profile: "merged",
        openedAt: 5,
      })
      const again = await acceptDelegation({ delegationId: "o-1", title: "Deliver" })
      expect(again.created).toBe(false)
      expect((await getExecutionRun(runId))?.completionObligation?.profile).toBe("merged")
    })

    it("keeps the root open after every child completed", async () => {
      const { runId } = await obligated("o-2")
      await child({ id: "c-1", parentRunId: runId, status: "completed" })
      expect(await maybeSettleDelegation(runId)).toBe(false)
      expect((await getExecutionRun(runId))?.status).toBe("running")
      // A later attempt joins the same root.
      await child({ id: "c-2", parentRunId: runId, status: "running", startedAt: 2 })
      expect(await maybeSettleDelegation(runId)).toBe(false)
    })

    it("still raises recovery for a failed child", async () => {
      const { runId } = await obligated("o-3")
      await child({ id: "c-1", parentRunId: runId, status: "failed" })
      expect(await maybeSettleDelegation(runId)).toBe(false)
      expect((await getExecutionRun(runId))?.status).toBe("recovery_required")
    })

    it("is still cancelled by a stop", async () => {
      const { runId } = await obligated("o-4")
      await runEventJournal.append(
        runId,
        semanticRunEvent("control.accepted", { action: "stop", actorId: "u-1" })
      )
      expect(await maybeSettleDelegation(runId)).toBe(true)
      expect((await getExecutionRun(runId))?.status).toBe("cancelled")
      const close = await closeCompletionObligation({
        runId,
        receipt: RECEIPT,
        expectedRevision: (await getExecutionRun(runId))!.currentRevision,
      })
      expect(close).toEqual({ outcome: "settled" })
    })

    it("closes against the root's revision and settles once nothing works", async () => {
      const { runId } = await obligated("o-5")
      await child({ id: "c-1", parentRunId: runId, status: "completed" })
      await syncDelegationChildren(runId)
      const revision = (await getExecutionRun(runId))!.currentRevision

      expect(
        await closeCompletionObligation({ runId, receipt: RECEIPT, expectedRevision: revision - 1 })
      ).toEqual({ outcome: "stale", currentRevision: revision })
      expect((await getExecutionRun(runId))?.completionObligation?.closed).toBeUndefined()

      expect(
        await closeCompletionObligation({
          runId,
          receipt: RECEIPT,
          expectedRevision: revision,
          now: 9,
        })
      ).toEqual({ outcome: "closed", settled: true })
      const root = await getExecutionRun(runId)
      expect(root?.status).toBe("completed")
      expect(root?.completionObligation?.closed).toEqual({ ...RECEIPT, at: 9, revision })
    })

    it("does not wait on an acceptance asked again for a commitment already discharged", async () => {
      const { runId } = await obligated("o-late-opinion")
      const ask = (id: string, scope?: object) =>
        getDb().executionRunInterrupts.add({
          id,
          runId,
          type: "delivery_decision",
          status: "pending",
          title: "Accept",
          expiresAt: 100,
          createdAt: 1,
          deliveryDecision: {
            kind: "acceptance",
            subject: { kind: "changeset", id: "cs-1" },
            subjectRevision: "h",
            ...(scope ? { scope: { revision: 1, ...scope } } : {}),
          },
        })
      await ask("renewed", { renews: "dd-1" })
      expect(await maybeSettleDelegation(runId)).toBe(false)
      expect((await getDb().executionRunInterrupts.get("renewed"))?.status).toBe("pending")

      const revision = (await getExecutionRun(runId))!.currentRevision
      expect(
        await closeCompletionObligation({ runId, receipt: RECEIPT, expectedRevision: revision })
      ).toEqual({ outcome: "closed", settled: true })
      expect((await getDb().executionRunInterrupts.get("renewed"))?.status).toBe("expired")
    })

    it("waits for a child still working before it settles", async () => {
      const { runId } = await obligated("o-6")
      await child({ id: "c-1", parentRunId: runId, status: "running" })
      const revision = (await getExecutionRun(runId))!.currentRevision
      expect(
        await closeCompletionObligation({ runId, receipt: RECEIPT, expectedRevision: revision })
      ).toEqual({ outcome: "closed", settled: false })
      expect((await getExecutionRun(runId))?.status).toBe("running")
      await getDb().executionRuns.update("c-1", { status: "failed" })
      // The receipt is authoritative: a failed attempt does not reopen it.
      expect(await maybeSettleDelegation(runId)).toBe(true)
      expect((await getExecutionRun(runId))?.status).toBe("completed")
    })

    it("reports the winning receipt to a later close, and refuses a bare root", async () => {
      const { runId } = await obligated("o-7")
      const revision = (await getExecutionRun(runId))!.currentRevision
      await closeCompletionObligation({ runId, receipt: RECEIPT, expectedRevision: revision })
      expect(
        await closeCompletionObligation({
          runId,
          receipt: { kind: "issue-acceptance", ref: "a-1" },
          expectedRevision: revision,
        })
      ).toEqual({ outcome: "already-closed", receipt: RECEIPT })

      const bare = await acceptDelegation({ delegationId: "o-8", title: "Plain" })
      expect(
        await closeCompletionObligation({
          runId: bare.runId,
          receipt: RECEIPT,
          expectedRevision: 1,
        })
      ).toEqual({ outcome: "no-obligation" })
      expect(
        await closeCompletionObligation({ runId: "missing", receipt: RECEIPT, expectedRevision: 0 })
      ).toEqual({ outcome: "not-found" })
      await expect(
        closeCompletionObligation({ runId, receipt: { kind: " ", ref: "x" }, expectedRevision: 0 })
      ).rejects.toThrow(/kind and a ref/)
    })

    it("refuses an obligation without a profile", async () => {
      await expect(
        acceptDelegation({
          delegationId: "o-9",
          title: "Deliver",
          completionObligation: { profile: "  " },
        })
      ).rejects.toThrow(/needs a profile/)
      expect(await getExecutionRun("execution:delegation:o-9")).toBeUndefined()
    })
  })

  it("reconciles every open delegation and leaves settled ones alone", async () => {
    const open = await acceptDelegation({ delegationId: "d-7", title: "Open" })
    const done = await acceptDelegation({ delegationId: "d-8", title: "Done" })
    await child({ id: "c-open", parentRunId: open.runId, status: "running" })
    await child({ id: "c-done", parentRunId: done.runId, status: "completed" })

    const first = await reconcileDelegationRuns()
    expect(first.synced).toBe(2)
    expect(first.settled).toBe(1)

    const second = await reconcileDelegationRuns()
    // The settled one is skipped entirely; the open one re-emits nothing new.
    expect(second.synced).toBe(1)
    expect(second.settled).toBe(0)
  })

  /** A delegation row as it stands, without the journal it would have come from. */
  const root = (id: string, status: ExecutionRunStatus, updatedAt: number) => ({
    id,
    kind: "delegation" as const,
    sourceId: id,
    title: id,
    status,
    currentRevision: 0,
    startedAt: updatedAt,
    updatedAt,
  })

  it("reaches the oldest open delegation however many newer ones are parked", async () => {
    await getDb().executionRuns.bulkAdd(
      Array.from({ length: 205 }, (_, index) => root(`parked-${index}`, "waiting", 1_000 + index))
    )
    const { runId } = await acceptDelegation({ delegationId: "d-oldest", title: "Oldest" })
    await child({ id: "c-oldest", parentRunId: runId, status: "completed" })
    await getDb().executionRuns.update(runId, { updatedAt: 1 })

    expect((await reconcileDelegationRuns()).settled).toBe(1)
    expect((await getExecutionRun(runId))?.status).toBe("completed")
  })

  it("does not let one broken delegation keep the others from settling", async () => {
    const broken = await acceptDelegation({ delegationId: "d-a-broken", title: "Broken" })
    const fine = await acceptDelegation({ delegationId: "d-b-fine", title: "Fine" })
    await child({ id: "c-broken", parentRunId: broken.runId, status: "failed" })
    await child({ id: "c-fine", parentRunId: fine.runId, status: "completed" })
    const append = runEventJournal.append.bind(runEventJournal)
    const spy = jest
      .spyOn(runEventJournal, "append")
      .mockImplementation((runId, event) =>
        runId === broken.runId && event.type === "run.recovery_required"
          ? Promise.reject(new Error("corrupt journal"))
          : append(runId, event)
      )
    try {
      const result = await reconcileDelegationRuns()
      expect(result).toMatchObject({ settled: 1, errors: [new Error("corrupt journal")] })
      expect((await getExecutionRun(fine.runId))?.status).toBe("completed")
    } finally {
      spy.mockRestore()
    }
  })

  describe("the installed reconciler", () => {
    const until = async (condition: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 100; i++) {
        if (await condition()) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error("condition did not settle")
    }

    it("reads the open work on a change, never the history", async () => {
      await getDb().executionRuns.bulkAdd(
        Array.from({ length: 300 }, (_, index) => [
          root(`old-${index}`, "completed", index),
          { ...root(`old-child-${index}`, "completed", index), parentRunId: `old-${index}` },
        ]).flat()
      )
      const { runId } = await acceptDelegation({ delegationId: "d-live", title: "Live" })
      await child({ id: "c-live", parentRunId: runId, status: "running" })
      const dispose = installDelegationBridge()
      let read = 0
      const count = (row: unknown) => {
        read += 1
        return row
      }
      try {
        await until(async () => (await listExecutionRunEvents(runId)).length >= 2)
        // Past the start-up passes.
        await new Promise((resolve) => setTimeout(resolve, 500))
        getDb().executionRuns.hook("reading", count as never)
        await getDb().executionRuns.update("c-live", { status: "completed" })
        await until(
          async () =>
            (await getDb().executionRuns.where("id").equals(runId).first())?.status === "completed"
        )
        expect(read).toBeLessThan(200)
      } finally {
        getDb()
          .executionRuns.hook("reading")
          .unsubscribe(count as never)
        dispose()
      }
    })

    it("answers a change that lands while a pass is running", async () => {
      const { runId } = await acceptDelegation({ delegationId: "d-busy", title: "Busy" })
      await child({ id: "c-busy", parentRunId: runId, status: "running" })
      const append = runEventJournal.append.bind(runEventJournal)
      let release: () => void = () => undefined
      const held = new Promise<void>((resolve) => (release = resolve))
      const spy = jest.spyOn(runEventJournal, "append").mockImplementationOnce(async (...args) => {
        const result = await append(...args)
        // The child finishes after this pass has read it.
        await getDb().executionRuns.update("c-busy", { status: "completed" })
        await held
        return result
      })
      const dispose = installDelegationBridge()
      try {
        await until(() => spy.mock.calls.length > 0)
        // Longer than the reconciler waits to answer a change.
        await new Promise((resolve) => setTimeout(resolve, 600))
        release()
        await until(async () => (await getExecutionRun(runId))?.status === "completed")
      } finally {
        dispose()
        spy.mockRestore()
      }
    })
  })
})
