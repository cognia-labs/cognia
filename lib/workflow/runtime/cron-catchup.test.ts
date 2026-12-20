/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import type { VisualWorkflow, TriggerEvent } from "@cognia/plugin-contract/types/workflow/visual"
import {
  extractWorkflowCronConfig,
  reconcileLiveWorkflowCronEvent,
  reconcileWorkflowCronTriggers,
  resetWorkflowCronCatchupForTest,
  workflowCronScheduleKey,
} from "./cron-catchup"
import { setWorkflowTriggerPaused } from "./trigger-pauses"

jest.mock("./reconcile-trigger-registrations", () => ({
  projectWorkflowTriggerRegistrations: jest.fn().mockResolvedValue({ ok: true }),
}))

function makeCronWorkflow(
  id: string,
  params: Record<string, unknown>,
  extra: Partial<VisualWorkflow> = {}
): VisualWorkflow {
  return {
    id,
    schemaVersion: 2,
    name: `WF ${id}`,
    createdAt: 1_000,
    updatedAt: 1_000,
    nodes: [
      {
        id: "trg_cron",
        type: "trigger.cron",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Cron", params },
      },
    ],
    edges: [],
    settings: {
      timezone: "UTC",
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 1_000 },
    },
    ...extra,
  }
}

async function seedPublishedWorkflow(workflow: VisualWorkflow) {
  const db = getDb()
  const accountId = getActiveAccountId()
  await db.workflows.put(workflow)
  await db.workflowVersions.put({
    id: `wfv_${workflow.id}_1`,
    accountId,
    workflowId: workflow.id,
    sequence: 1,
    definition: { ...workflow, triggerPauses: undefined, triggerCronState: undefined },
    interface: { inputSchema: {}, outputSchema: {} },
    dependencyManifest: { nodeTypes: [], workflows: [], credentials: [] },
    configDefinition: { constants: {}, secretRefs: [] },
    digest: `digest_${workflow.id}`,
    name: workflow.name,
    createdAt: 1_000,
  })
  await db.workflowDeployments.put({
    id: `wfd_${workflow.id}`,
    accountId,
    workflowId: workflow.id,
    environment: "production",
    versionId: `wfv_${workflow.id}_1`,
    revision: 1,
    status: "active",
    createdAt: 1_000,
    updatedAt: 1_000,
  })
}

const dbFixture = createDbTestFixture()
beforeAll(() => dbFixture.initialize())
beforeEach(async () => {
  resetWorkflowCronCatchupForTest()
  await dbFixture.restore()
})
afterAll(() => dbFixture.dispose())

describe("extractWorkflowCronConfig", () => {
  it("defaults missedRunPolicy to skip for legacy nodes without policy fields", () => {
    const wf = makeCronWorkflow("wf_default", { cron: "0 * * * *", timezone: "UTC" })
    expect(extractWorkflowCronConfig(wf.nodes[0])).toEqual({
      cron: "0 * * * *",
      timezone: "UTC",
      missedRunPolicy: "skip",
      maxMissedRuns: 1,
    })
  })

  it("extracts explicit latest and bounded-all policies with window and cap", () => {
    const wf = makeCronWorkflow("wf_cfg", {
      cron: "*/15 * * * *",
      timezone: "UTC",
      missedRunPolicy: "bounded-all",
      catchupWindowMs: 3_600_000,
      maxMissedRuns: 4,
    })
    expect(extractWorkflowCronConfig(wf.nodes[0])).toEqual({
      cron: "*/15 * * * *",
      timezone: "UTC",
      missedRunPolicy: "bounded-all",
      catchupWindowMs: 3_600_000,
      maxMissedRuns: 4,
    })
  })
})

describe("reconcileWorkflowCronTriggers (cold start / downtime)", () => {
  it("initializes watermark on first projection without replaying historical slots", async () => {
    const wf = makeCronWorkflow("wf_init", {
      cron: "0 * * * *",
      timezone: "UTC",
      missedRunPolicy: "bounded-all",
      maxMissedRuns: 5,
    })
    await seedPublishedWorkflow(wf)
    const dispatch = jest.fn()
    const now = new Date("2026-06-01T12:30:00Z")

    const outcomes = await reconcileWorkflowCronTriggers(wf, wf, { now, dispatch })
    expect(outcomes).toEqual([
      {
        workflowId: "wf_init",
        triggerId: "trg_cron",
        action: "initialized",
        missedCount: 0,
        replayedSlots: [],
      },
    ])
    expect(dispatch).not.toHaveBeenCalled()
    const saved = await getDb().workflows.get("wf_init")
    expect(saved?.triggerCronState?.trg_cron?.watermarkAt).toBe(now.getTime())
  })

  it("records skipped downtime slots under policy=skip and does not execute them", async () => {
    const scheduleKey = workflowCronScheduleKey({ cron: "0 * * * *", timezone: "UTC" })
    const wf = makeCronWorkflow(
      "wf_skip",
      { cron: "0 * * * *", timezone: "UTC", missedRunPolicy: "skip" },
      {
        triggerCronState: {
          trg_cron: {
            watermarkAt: new Date("2026-06-01T08:00:00Z").getTime(),
            scheduleKey,
          },
        },
      }
    )
    await seedPublishedWorkflow(wf)
    const dispatch = jest.fn()
    const now = new Date("2026-06-01T11:30:00Z")

    const outcomes = await reconcileWorkflowCronTriggers(wf, wf, { now, dispatch })
    expect(outcomes[0]).toMatchObject({
      action: "skipped",
      missedCount: 3, // 09:00, 10:00, 11:00
      replayedSlots: [],
    })
    expect(dispatch).not.toHaveBeenCalled()
    const saved = await getDb().workflows.get("wf_skip")
    expect(saved?.triggerCronState?.trg_cron?.watermarkAt).toBe(now.getTime())
    expect(saved?.triggerCronState?.trg_cron?.lastMissed).toMatchObject({
      policy: "skip",
      missedCount: 3,
      replayedSlots: [],
      reason: "missed-run-skipped",
    })
  })

  it("coalesces downtime slots to the single newest fresh slot under policy=latest", async () => {
    const scheduleKey = workflowCronScheduleKey({ cron: "0 * * * *", timezone: "UTC" })
    const wf = makeCronWorkflow(
      "wf_latest",
      {
        cron: "0 * * * *",
        timezone: "UTC",
        missedRunPolicy: "latest",
        catchupWindowMs: 2 * 3_600_000, // 2h window -> 09:00 expired; 10:00 & 11:00 fresh -> 11:00 wins
      },
      {
        triggerCronState: {
          trg_cron: {
            watermarkAt: new Date("2026-06-01T08:00:00Z").getTime(),
            scheduleKey,
          },
        },
      }
    )
    await seedPublishedWorkflow(wf)
    const dispatch = jest.fn().mockResolvedValue(undefined)
    const now = new Date("2026-06-01T11:30:00Z")
    const slot11 = new Date("2026-06-01T11:00:00Z").getTime()

    const outcomes = await reconcileWorkflowCronTriggers(wf, wf, { now, dispatch })
    expect(outcomes[0]).toMatchObject({
      action: "replayed",
      missedCount: 3,
      replayedSlots: [slot11],
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith({
      workflowId: "wf_latest",
      kind: "trigger.cron",
      triggerId: "trg_cron",
      originAt: slot11,
      payload: {
        triggerId: "trg_cron",
        firedAt: now.getTime(),
        scheduledFor: slot11,
        catchUp: true,
      },
    })
    const saved = await getDb().workflows.get("wf_latest")
    expect(saved?.triggerCronState?.trg_cron?.lastTriggeredSlotAt).toBe(slot11)
    expect(saved?.triggerCronState?.trg_cron?.lastMissed).toMatchObject({
      policy: "latest",
      missedCount: 3,
      replayedSlots: [slot11],
      expiredSlots: [new Date("2026-06-01T09:00:00Z").getTime()],
      skippedSlots: [new Date("2026-06-01T10:00:00Z").getTime()],
      reason: "missed-run-coalesced",
    })
  })

  it("replays oldest-first up to maxMissedRuns under policy=bounded-all", async () => {
    const scheduleKey = workflowCronScheduleKey({ cron: "0 * * * *", timezone: "UTC" })
    const wf = makeCronWorkflow(
      "wf_bounded",
      {
        cron: "0 * * * *",
        timezone: "UTC",
        missedRunPolicy: "bounded-all",
        maxMissedRuns: 2,
      },
      {
        triggerCronState: {
          trg_cron: {
            watermarkAt: new Date("2026-06-01T08:00:00Z").getTime(),
            scheduleKey,
          },
        },
      }
    )
    await seedPublishedWorkflow(wf)
    const dispatch = jest.fn().mockResolvedValue(undefined)
    const now = new Date("2026-06-01T11:30:00Z")
    const slot09 = new Date("2026-06-01T09:00:00Z").getTime()
    const slot10 = new Date("2026-06-01T10:00:00Z").getTime()

    const outcomes = await reconcileWorkflowCronTriggers(wf, wf, { now, dispatch })
    expect(outcomes[0]).toMatchObject({
      action: "replayed",
      missedCount: 3,
      replayedSlots: [slot09, slot10],
    })
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(dispatch.mock.calls[0][0].originAt).toBe(slot09)
    expect(dispatch.mock.calls[1][0].originAt).toBe(slot10)
  })

  it("holds catch-up replay when boot replay is gated, preserving watermark until allowed", async () => {
    const scheduleKey = workflowCronScheduleKey({ cron: "0 * * * *", timezone: "UTC" })
    const watermarkAt = new Date("2026-06-01T08:00:00Z").getTime()
    const wf = makeCronWorkflow(
      "wf_held",
      { cron: "0 * * * *", timezone: "UTC", missedRunPolicy: "latest" },
      { triggerCronState: { trg_cron: { watermarkAt, scheduleKey } } }
    )
    await seedPublishedWorkflow(wf)
    const dispatch = jest.fn()
    let releaseBootReplay: (() => void) | undefined
    const bootGate = new Promise<void>((resolve) => {
      releaseBootReplay = resolve
    })

    const outcomes = await reconcileWorkflowCronTriggers(wf, wf, {
      now: new Date("2026-06-01T10:30:00Z"),
      dispatch,
      isBootReplayAllowed: () => false,
      awaitBootReplay: () => bootGate,
    })

    expect(outcomes[0]).toMatchObject({ action: "held-for-boot-replay", missedCount: 2 })
    expect(dispatch).not.toHaveBeenCalled()
    expect((await getDb().workflows.get("wf_held"))?.triggerCronState?.trg_cron?.watermarkAt).toBe(
      watermarkAt
    )

    // Once boot replay opens, the held reconciliation runs and dispatches the latest missed slot.
    releaseBootReplay?.()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch.mock.calls[0][0].originAt).toBe(new Date("2026-06-01T10:00:00Z").getTime())
  })

  it("advances watermark on resume so intentionally paused periods are not replayed", async () => {
    const scheduleKey = workflowCronScheduleKey({ cron: "0 * * * *", timezone: "UTC" })
    const wf = makeCronWorkflow(
      "wf_pause",
      { cron: "0 * * * *", timezone: "UTC", missedRunPolicy: "bounded-all", maxMissedRuns: 5 },
      {
        triggerPauses: { trg_cron: new Date("2026-06-01T08:15:00Z").getTime() },
        triggerCronState: {
          trg_cron: {
            watermarkAt: new Date("2026-06-01T08:00:00Z").getTime(),
            scheduleKey,
          },
        },
      }
    )
    await seedPublishedWorkflow(wf)
    const resumeAt = new Date("2026-06-01T11:30:00Z").getTime()
    await setWorkflowTriggerPaused("wf_pause", "trg_cron", false, resumeAt)

    const updated = (await getDb().workflows.get("wf_pause"))!
    expect(updated.triggerCronState?.trg_cron?.watermarkAt).toBe(resumeAt)

    const dispatch = jest.fn()
    const outcomes = await reconcileWorkflowCronTriggers(updated, updated, {
      now: new Date(resumeAt + 1_000),
      dispatch,
    })
    expect(outcomes[0]).toMatchObject({ action: "up-to-date", missedCount: 0 })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("preserves un-dispatched slots when a catch-up dispatch fails transiently (ADV-03)", async () => {
    const params = {
      cron: "0 * * * *",
      timezone: "UTC",
      missedRunPolicy: "bounded-all",
      maxMissedRuns: 5,
    }
    const mark = new Date("2026-06-01T08:00:00Z").getTime()
    const now = new Date("2026-06-01T11:30:00Z")
    const slot09 = new Date("2026-06-01T09:00:00Z").getTime()
    const slot10 = new Date("2026-06-01T10:00:00Z").getTime()
    const slot11 = new Date("2026-06-01T11:00:00Z").getTime()
    const wf = makeCronWorkflow("wf_failed_boot", params, {
      triggerCronState: {
        trg_cron: { watermarkAt: mark, scheduleKey: workflowCronScheduleKey(params) },
      },
    })
    await seedPublishedWorkflow(wf)

    // First slot fails -> watermark stays at mark, nothing dropped.
    const dispatchFailFirst = jest
      .fn()
      .mockRejectedValueOnce(new Error("transient admission failure"))
    await expect(
      reconcileWorkflowCronTriggers(wf, wf, {
        now,
        dispatch: dispatchFailFirst,
        isBootReplayAllowed: () => true,
      })
    ).rejects.toThrow("transient admission failure")
    expect(dispatchFailFirst).toHaveBeenCalledTimes(1)
    const afterFirstFailure = (await getDb().workflows.get(wf.id))!
    expect(afterFirstFailure.triggerCronState?.trg_cron?.watermarkAt).toBe(mark)
    expect(afterFirstFailure.triggerCronState?.trg_cron?.lastMissed).toBeUndefined()

    // Second attempt: slot 09:00 succeeds, slot 10:00 fails -> watermark advances only to 09:00.
    const dispatchFailSecond = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("capacity busy"))
    await expect(
      reconcileWorkflowCronTriggers(afterFirstFailure, wf, {
        now,
        dispatch: dispatchFailSecond,
        isBootReplayAllowed: () => true,
      })
    ).rejects.toThrow("capacity busy")
    expect(dispatchFailSecond.mock.calls.map((c) => c[0].originAt)).toEqual([slot09, slot10])
    const afterSecondFailure = (await getDb().workflows.get(wf.id))!
    expect(afterSecondFailure.triggerCronState?.trg_cron?.watermarkAt).toBe(slot09)

    // Third attempt recovers only remaining slots 10:00 and 11:00, then seals watermark to now.
    const recovered = jest.fn().mockResolvedValue(undefined)
    const finalOutcomes = await reconcileWorkflowCronTriggers(afterSecondFailure, wf, {
      now,
      dispatch: recovered,
      isBootReplayAllowed: () => true,
    })
    expect(recovered.mock.calls.map((c) => c[0].originAt)).toEqual([slot10, slot11])
    expect(finalOutcomes[0]).toMatchObject({
      action: "replayed",
      replayedSlots: [slot10, slot11],
    })
    const finalSaved = (await getDb().workflows.get(wf.id))!
    expect(finalSaved.triggerCronState?.trg_cron?.watermarkAt).toBe(now.getTime())
  })
})

describe("reconcileLiveWorkflowCronEvent (OS sleep / late wake)", () => {
  it("passes through on-time fires and advances the durable watermark only after dispatch (ADV-03)", async () => {
    const wf = makeCronWorkflow("wf_live_ok", {
      cron: "0 * * * *",
      timezone: "UTC",
      missedRunPolicy: "skip",
    })
    await seedPublishedWorkflow(wf)
    const slot09 = new Date("2026-06-01T09:00:00Z").getTime()
    const event: TriggerEvent = {
      workflowId: "wf_live_ok",
      kind: "trigger.cron",
      triggerId: "trg_cron",
      originAt: slot09,
      payload: { triggerId: "trg_cron", scheduledFor: slot09, firedAt: slot09 + 1_500 },
    }

    const decision = await reconcileLiveWorkflowCronEvent(event)
    expect(decision).toMatchObject({ kind: "dispatch", events: [event] })
    // Watermark must not advance before dispatch is confirmed.
    expect((await getDb().workflows.get("wf_live_ok"))?.triggerCronState?.trg_cron).toBeUndefined()
    if (decision.kind === "dispatch") {
      await decision.onSlotDispatched?.(event)
      await decision.onComplete?.()
    }
    const saved = await getDb().workflows.get("wf_live_ok")
    expect(saved?.triggerCronState?.trg_cron?.watermarkAt).toBe(slot09)
    expect(saved?.triggerCronState?.trg_cron?.lastTriggeredSlotAt).toBe(slot09)
  })

  it("drops stale late-wake slots under policy=skip and records lastMissed", async () => {
    const wf = makeCronWorkflow("wf_live_skip", {
      cron: "0 * * * *",
      timezone: "UTC",
      missedRunPolicy: "skip",
    })
    await seedPublishedWorkflow(wf)
    const slot09 = new Date("2026-06-01T09:00:00Z").getTime()
    const wake1130 = new Date("2026-06-01T11:30:00Z").getTime()
    const event: TriggerEvent = {
      workflowId: "wf_live_skip",
      kind: "trigger.cron",
      triggerId: "trg_cron",
      originAt: slot09,
      payload: { triggerId: "trg_cron", scheduledFor: slot09, firedAt: wake1130 },
    }

    const decision = await reconcileLiveWorkflowCronEvent(event)
    expect(decision).toEqual({ kind: "dispatch", events: [] })
    const saved = await getDb().workflows.get("wf_live_skip")
    expect(saved?.triggerCronState?.trg_cron?.watermarkAt).toBe(wake1130)
    expect(saved?.triggerCronState?.trg_cron?.lastMissed).toMatchObject({
      policy: "skip",
      missedCount: 3,
      replayedSlots: [],
      reason: "missed-run-skipped",
    })
  })

  it("coalesces late-wake slots to the newest fresh slot under policy=latest", async () => {
    const wf = makeCronWorkflow("wf_live_latest", {
      cron: "0 * * * *",
      timezone: "UTC",
      missedRunPolicy: "latest",
      catchupWindowMs: 45 * 60_000, // 45m -> only 11:00 is fresh at 11:30
    })
    await seedPublishedWorkflow(wf)
    const slot09 = new Date("2026-06-01T09:00:00Z").getTime()
    const slot11 = new Date("2026-06-01T11:00:00Z").getTime()
    const wake1130 = new Date("2026-06-01T11:30:00Z").getTime()
    const event: TriggerEvent = {
      workflowId: "wf_live_latest",
      kind: "trigger.cron",
      triggerId: "trg_cron",
      originAt: slot09,
      payload: { triggerId: "trg_cron", scheduledFor: slot09, firedAt: wake1130 },
    }

    const decision = await reconcileLiveWorkflowCronEvent(event)
    expect(decision.kind).toBe("dispatch")
    if (decision.kind === "dispatch") {
      expect(decision.events).toHaveLength(1)
      expect(decision.events[0].originAt).toBe(slot11)
      expect((decision.events[0].payload as Record<string, unknown>).scheduledFor).toBe(slot11)
      expect((decision.events[0].payload as Record<string, unknown>).catchUp).toBe(true)
    }
  })

  it("replays intermediate missed slots in order under policy=bounded-all", async () => {
    const wf = makeCronWorkflow("wf_live_all", {
      cron: "0 * * * *",
      timezone: "UTC",
      missedRunPolicy: "bounded-all",
      maxMissedRuns: 3,
    })
    await seedPublishedWorkflow(wf)
    const slot09 = new Date("2026-06-01T09:00:00Z").getTime()
    const slot10 = new Date("2026-06-01T10:00:00Z").getTime()
    const slot11 = new Date("2026-06-01T11:00:00Z").getTime()
    const wake1130 = new Date("2026-06-01T11:30:00Z").getTime()
    const event: TriggerEvent = {
      workflowId: "wf_live_all",
      kind: "trigger.cron",
      triggerId: "trg_cron",
      originAt: slot09,
      payload: { triggerId: "trg_cron", scheduledFor: slot09, firedAt: wake1130 },
    }

    const decision = await reconcileLiveWorkflowCronEvent(event)
    expect(decision.kind).toBe("dispatch")
    if (decision.kind === "dispatch") {
      expect(decision.events.map((item) => item.originAt)).toEqual([slot09, slot10, slot11])
    }
  })
})
