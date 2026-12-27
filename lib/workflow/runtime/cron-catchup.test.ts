/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import type {
  VisualWorkflow,
  TriggerEvent,
  WorkflowCronTriggerRuntimeState,
} from "@cognia/plugin-contract/types/workflow/visual"
import {
  extractWorkflowCronConfig,
  reconcileLiveWorkflowCronEvent,
  reconcileWorkflowCronTriggers,
  resetWorkflowCronCatchupForTest,
  settleWorkflowCronReplaysForTest,
  workflowCronScheduleKey,
} from "./cron-catchup"
import {
  publishWorkflowLifecycle,
  unpublishWorkflowLifecycle,
} from "@/lib/workflow/publish/publication-lifecycle"
import { WorkflowAdmissionError } from "./execution-authority"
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

const ZERO = Date.UTC(2026, 5, 1, 8)
const slotAt = (minute: number) => ZERO + minute * 60_000
const at = (minute: number) => new Date(slotAt(minute))
const minutesOf = (dispatch: jest.Mock) =>
  dispatch.mock.calls.map(([event]) => (event.originAt - ZERO) / 60_000)
const cronState = async (id: string) =>
  (await getDb().workflows.get(id))?.triggerCronState?.trg_cron

async function waitUntil(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 1))
}

/** A deployed every-minute workflow whose slots are accounted for up to 08:00. */
async function seedMinutely(
  id: string,
  params: Record<string, unknown> = {},
  state: Partial<WorkflowCronTriggerRuntimeState> = {}
) {
  const full = { cron: "* * * * *", timezone: "UTC", ...params }
  const wf = makeCronWorkflow(id, full, {
    triggerCronState: {
      trg_cron: { watermarkAt: ZERO, scheduleKey: workflowCronScheduleKey(full), ...state },
    },
  })
  await seedPublishedWorkflow(wf)
  return wf
}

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

    const outcomes = await reconcileWorkflowCronTriggers(wf, { now, dispatch })
    expect(outcomes).toEqual([
      {
        workflowId: "wf_init",
        triggerId: "trg_cron",
        action: "initialized",
        missedCount: 0,
        replaySlots: [],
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

    const outcomes = await reconcileWorkflowCronTriggers(wf, { now, dispatch })
    expect(outcomes[0]).toMatchObject({
      action: "skipped",
      missedCount: 3, // 09:00, 10:00, 11:00
      replaySlots: [],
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
    const dispatch = jest.fn((_event: TriggerEvent, opts: { onAdmitted: () => Promise<void> }) =>
      opts.onAdmitted()
    )
    const now = new Date("2026-06-01T11:30:00Z")
    const slot11 = new Date("2026-06-01T11:00:00Z").getTime()

    const outcomes = await reconcileWorkflowCronTriggers(wf, { now, dispatch })
    expect(outcomes[0]).toMatchObject({
      action: "replaying",
      missedCount: 3,
      replaySlots: [slot11],
    })
    await settleWorkflowCronReplaysForTest()
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch.mock.calls[0][0]).toEqual({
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

    const outcomes = await reconcileWorkflowCronTriggers(wf, { now, dispatch })
    expect(outcomes[0]).toMatchObject({
      action: "replaying",
      missedCount: 3,
      replaySlots: [slot09, slot10],
    })
    await settleWorkflowCronReplaysForTest()
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(dispatch.mock.calls[0][0].originAt).toBe(slot09)
    expect(dispatch.mock.calls[1][0].originAt).toBe(slot10)
  })

  it("holds catch-up replay when boot replay is gated, keeping the slot owed until allowed", async () => {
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

    const outcomes = await reconcileWorkflowCronTriggers(wf, {
      now: new Date("2026-06-01T10:30:00Z"),
      dispatch,
      isBootReplayAllowed: () => false,
      awaitBootReplay: () => bootGate,
    })

    expect(outcomes[0]).toMatchObject({ action: "held-for-boot-replay", missedCount: 2 })
    expect(dispatch).not.toHaveBeenCalled()
    const slot10 = new Date("2026-06-01T10:00:00Z").getTime()
    expect((await getDb().workflows.get("wf_held"))?.triggerCronState?.trg_cron?.owedSlots).toEqual(
      [slot10]
    )

    // Once boot replay opens, the held reconciliation runs and dispatches the latest missed slot.
    releaseBootReplay?.()
    await settleWorkflowCronReplaysForTest()
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch.mock.calls[0][0].originAt).toBe(slot10)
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
    const outcomes = await reconcileWorkflowCronTriggers(updated, {
      now: new Date(resumeAt + 1_000),
      dispatch,
    })
    expect(outcomes[0]).toMatchObject({ action: "up-to-date", missedCount: 0 })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("owes nothing for the time the workflow was not published (WF29)", async () => {
    const workflow = makeCronWorkflow("wf_unpublished", {
      cron: "* * * * *",
      timezone: "UTC",
      missedRunPolicy: "bounded-all",
      maxMissedRuns: 5,
    })
    await getDb().workflows.put(workflow)
    const dispatch = jest.fn().mockResolvedValue(undefined)
    const reconcileAt = (minute: number) =>
      reconcileWorkflowCronTriggers(workflow, { now: at(minute), dispatch })
    await publishWorkflowLifecycle(workflow.id, slotAt(0))
    await reconcileAt(0)

    // Down for two minutes: those slots are owed.
    await expect(reconcileAt(2)).resolves.toMatchObject([{ action: "replaying", missedCount: 2 }])
    await settleWorkflowCronReplaysForTest()
    expect(minutesOf(dispatch)).toEqual([1, 2])

    await unpublishWorkflowLifecycle(workflow.id)
    expect(await cronState(workflow.id)).toBeUndefined()
    await publishWorkflowLifecycle(workflow.id, slotAt(10))
    await expect(reconcileAt(10)).resolves.toMatchObject([{ action: "initialized" }])
    await expect(reconcileAt(12)).resolves.toMatchObject([{ action: "replaying", missedCount: 2 }])
    await settleWorkflowCronReplaysForTest()
    expect(minutesOf(dispatch)).toEqual([1, 2, 11, 12])
  })

  it("keeps slots owed when a catch-up dispatch fails, and replays only those (ADV-03)", async () => {
    const params = {
      cron: "0 * * * *",
      timezone: "UTC",
      missedRunPolicy: "bounded-all",
      maxMissedRuns: 5,
    }
    const now = new Date("2026-06-01T11:30:00Z")
    const [slot09, slot10, slot11] = [9, 10, 11].map((hour) => Date.UTC(2026, 5, 1, hour))
    const wf = makeCronWorkflow("wf_failed_boot", params, {
      triggerCronState: {
        trg_cron: {
          watermarkAt: Date.UTC(2026, 5, 1, 8),
          scheduleKey: workflowCronScheduleKey(params),
        },
      },
    })
    await seedPublishedWorkflow(wf)
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)

    const failSecond = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("storage busy"))
    await reconcileWorkflowCronTriggers(wf, { now, dispatch: failSecond })
    await settleWorkflowCronReplaysForTest()
    expect(failSecond.mock.calls.map((c) => c[0].originAt)).toEqual([slot09, slot10])
    expect((await cronState(wf.id))?.owedSlots).toEqual([slot10, slot11])

    const recovered = jest.fn().mockResolvedValue(undefined)
    const outcomes = await reconcileWorkflowCronTriggers(wf, { now, dispatch: recovered })
    expect(outcomes[0]).toMatchObject({ action: "replaying", replaySlots: [slot10, slot11] })
    await settleWorkflowCronReplaysForTest()
    expect(recovered.mock.calls.map((c) => c[0].originAt)).toEqual([slot10, slot11])
    expect(await cronState(wf.id)).toMatchObject({ watermarkAt: now.getTime() })
    expect((await cronState(wf.id))?.owedSlots).toBeUndefined()
    warn.mockRestore()
  })

  it("retries a slot the workflow was too busy for, and drops one it refuses for good", async () => {
    const wf = await seedMinutely("wf_refusals", {
      missedRunPolicy: "bounded-all",
      maxMissedRuns: 5,
    })
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const refusing = jest
      .fn()
      .mockRejectedValueOnce(new WorkflowAdmissionError("input-schema-violation", "bad input"))
      .mockRejectedValueOnce(new WorkflowAdmissionError("workflow-concurrency-limit", "busy"))
    await reconcileWorkflowCronTriggers(wf, { now: at(3), dispatch: refusing })
    await settleWorkflowCronReplaysForTest()
    expect(minutesOf(refusing)).toEqual([1, 2])
    expect((await cronState(wf.id))?.owedSlots).toEqual([slotAt(2), slotAt(3)])
    warn.mockRestore()
  })

  it("returns while a slow replay still runs, and runs the rest one after another (T13)", async () => {
    const wf = await seedMinutely("wf_slow", { missedRunPolicy: "bounded-all", maxMissedRuns: 5 })
    let finishFirst!: () => void
    const dispatch = jest.fn(
      async (_event: TriggerEvent, { onAdmitted }: { onAdmitted: () => Promise<void> }) => {
        await onAdmitted()
        if (dispatch.mock.calls.length === 1) {
          await new Promise<void>((resolve) => (finishFirst = resolve))
        }
      }
    )
    const outcomes = await reconcileWorkflowCronTriggers(wf, { now: at(2), dispatch })
    expect(outcomes[0].action).toBe("replaying")
    await waitUntil(() => finishFirst !== undefined)
    // Admission took the first slot off the ledger; its run is still going.
    expect(await cronState(wf.id)).toMatchObject({
      owedSlots: [slotAt(2)],
      lastTriggeredSlotAt: slotAt(1),
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
    finishFirst()
    await settleWorkflowCronReplaysForTest()
    expect(minutesOf(dispatch)).toEqual([1, 2])
  })

  it("runs nothing for a trigger paused while its replay waits for the gate (T04)", async () => {
    const wf = await seedMinutely("wf_pause_held", { missedRunPolicy: "latest" })
    const dispatch = jest.fn()
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    await reconcileWorkflowCronTriggers(wf, {
      now: at(2.5),
      dispatch,
      isBootReplayAllowed: () => false,
      awaitBootReplay: () => gate,
    })
    await setWorkflowTriggerPaused(wf.id, "trg_cron", true, slotAt(2.7))
    open()
    await settleWorkflowCronReplaysForTest()
    expect(dispatch).not.toHaveBeenCalled()

    await setWorkflowTriggerPaused(wf.id, "trg_cron", false, slotAt(5.5))
    await reconcileWorkflowCronTriggers(wf, { now: at(5.6), dispatch })
    await settleWorkflowCronReplaysForTest()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("drops a held slot that outlived its catch-up window", async () => {
    const wf = await seedMinutely("wf_expired_hold", {
      missedRunPolicy: "latest",
      catchupWindowMs: 60_000,
    })
    const dispatch = jest.fn()
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    const options = {
      now: at(1.5),
      dispatch,
      isBootReplayAllowed: () => false,
      awaitBootReplay: () => gate,
    }
    await reconcileWorkflowCronTriggers(wf, options)
    options.now = at(10)
    open()
    await settleWorkflowCronReplaysForTest()
    expect(dispatch).not.toHaveBeenCalled()
    const state = await cronState(wf.id)
    expect(state?.owedSlots).toBeUndefined()
    expect(state?.lastMissed).toMatchObject({ replayedSlots: [], expiredSlots: [slotAt(1)] })
  })

  it("hands a held replay to the caller that replaces an aborted one", async () => {
    const wf = await seedMinutely("wf_remount", { missedRunPolicy: "latest" })
    const [first, second] = [jest.fn(), jest.fn()]
    const unmounted = new AbortController()
    let open!: () => void
    const held = {
      now: at(1.5),
      isBootReplayAllowed: () => false,
      awaitBootReplay: () => new Promise<void>((resolve) => (open = resolve)),
    }
    await reconcileWorkflowCronTriggers(wf, { ...held, dispatch: first, signal: unmounted.signal })
    unmounted.abort()
    await reconcileWorkflowCronTriggers(wf, {
      ...held,
      isBootReplayAllowed: () => true,
      dispatch: second,
    })
    open()
    await settleWorkflowCronReplaysForTest()
    expect(first.mock.calls.length + second.mock.calls.length).toBe(1)
  })

  it("applies the policy once over a slot a crash left owed and the new gap", async () => {
    const wf = await seedMinutely(
      "wf_crash",
      { missedRunPolicy: "latest" },
      { owedSlots: [slotAt(0)] }
    )
    const outcomes = await reconcileWorkflowCronTriggers(wf, { now: at(2), dispatch: jest.fn() })
    expect(outcomes[0]).toMatchObject({ missedCount: 3, replaySlots: [slotAt(2)] })

    const skip = await seedMinutely("wf_crash_skip", {}, { owedSlots: [slotAt(0)] })
    const skipped = await reconcileWorkflowCronTriggers(skip, { now: at(0.5), dispatch: jest.fn() })
    expect(skipped[0]).toMatchObject({ action: "skipped", missedCount: 1, replaySlots: [] })
    expect((await cronState(skip.id))?.owedSlots).toBeUndefined()
  })

  it("counts a day of missed minutes only up to its cap, and says so (T12)", async () => {
    const wf = await seedMinutely("wf_day")
    const outcomes = await reconcileWorkflowCronTriggers(wf, { now: at(1440) })
    expect(outcomes[0]).toMatchObject({ action: "skipped", missedCount: 100 })
    expect((await cronState(wf.id))?.lastMissed).toMatchObject({
      missedCount: 100,
      missedCountIsLowerBound: true,
    })
    const short = await seedMinutely("wf_minutes")
    await reconcileWorkflowCronTriggers(short, { now: at(5) })
    expect((await cronState(short.id))?.lastMissed).not.toHaveProperty("missedCountIsLowerBound")
  })
})

describe("reconcileLiveWorkflowCronEvent", () => {
  const liveEvent = (workflowId: string, slotMinute: number, firedMinute = slotMinute) => ({
    workflowId,
    kind: "trigger.cron" as const,
    triggerId: "trg_cron",
    originAt: slotAt(slotMinute),
    payload: {
      triggerId: "trg_cron",
      scheduledFor: slotAt(slotMinute),
      firedAt: slotAt(firedMinute),
    },
  })
  async function accept(event: TriggerEvent, options = {}) {
    const decision = await reconcileLiveWorkflowCronEvent(event, options)
    if (decision.kind !== "slots") throw new Error("expected a slot decision")
    return decision
  }

  it("keeps an on-time slot owed from acceptance to admission (ADV-03)", async () => {
    const wf = await seedMinutely("wf_live_ok")
    const event = liveEvent(wf.id, 1, 1.02)
    const { live } = await accept(event)
    expect(live?.event).toEqual(event)
    expect(await cronState(wf.id)).toMatchObject({
      watermarkAt: slotAt(1),
      owedSlots: [slotAt(1)],
    })
    await live?.admitted()
    expect(await cronState(wf.id)).toMatchObject({ lastTriggeredSlotAt: slotAt(1) })
    expect((await cronState(wf.id))?.owedSlots).toBeUndefined()
  })

  it("accepts the next slot while the previous one is still being admitted (T06)", async () => {
    const wf = await seedMinutely("wf_inflight")
    const first = await accept(liveEvent(wf.id, 1))
    const second = await accept(liveEvent(wf.id, 2))
    expect(first.live?.event.originAt).toBe(slotAt(1))
    expect(second.live?.event.originAt).toBe(slotAt(2))
    const state = await cronState(wf.id)
    expect(state?.owedSlots).toEqual([slotAt(1), slotAt(2)])
    expect(state?.lastMissed).toBeUndefined()
    // The same delivery again finds the slot taken.
    expect((await accept(liveEvent(wf.id, 1))).live).toBeUndefined()
  })

  it("runs the live slot although an earlier one was missed under policy=skip (T06)", async () => {
    const wf = await seedMinutely("wf_gap_skip")
    const { live } = await accept(liveEvent(wf.id, 3))
    expect(live?.event.originAt).toBe(slotAt(3))
    expect((await cronState(wf.id))?.lastMissed).toMatchObject({
      missedCount: 2,
      replayedSlots: [],
    })
  })

  it("leaves a slot delivered after the lateness grace to the missed-run policy", async () => {
    const daily = { cron: "0 9 * * *" }
    const nine = slotAt(60)
    const at = (workflowId: string, firedAt: number) => ({
      ...liveEvent(workflowId, 0),
      originAt: nine,
      payload: { triggerId: "trg_cron", scheduledFor: nine, firedAt },
    })
    const run = async (id: string, params: object, firedAt: number) => {
      const wf = await seedMinutely(id, { ...daily, ...params })
      const dispatched: number[] = []
      const { live, startReplay } = await accept(at(wf.id, firedAt), {
        dispatch: async (event: TriggerEvent) => void dispatched.push(event.originAt!),
      })
      startReplay()
      await settleWorkflowCronReplaysForTest()
      return { live: live?.event.originAt, dispatched, state: await cronState(wf.id) }
    }
    // A timer that is a little late is still on time.
    expect(await run("wf_late_grace", {}, nine + 90_000)).toMatchObject({ live: nine })
    // The computer woke at 09:05.
    const skipped = await run("wf_late_skip", {}, nine + 5 * 60_000)
    expect(skipped).toMatchObject({ live: undefined, dispatched: [] })
    expect(skipped.state?.lastMissed).toMatchObject({ missedCount: 1, skippedSlots: [nine] })
    expect(
      await run("wf_late_latest", { missedRunPolicy: "latest" }, nine + 5 * 60_000)
    ).toMatchObject({ live: undefined, dispatched: [nine] })
  })

  it("does not release a held missed slot together with the live one (T05)", async () => {
    const wf = await seedMinutely("wf_gate", { missedRunPolicy: "bounded-all", maxMissedRuns: 1 })
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    const dispatch = jest.fn()
    const held = { dispatch, isBootReplayAllowed: () => false, awaitBootReplay: () => gate }
    await reconcileWorkflowCronTriggers(wf, { ...held, now: at(1.5) })
    const { live, startReplay } = await accept(liveEvent(wf.id, 2), { ...held, now: at(2) })
    startReplay()
    expect(live?.event.originAt).toBe(slotAt(2))
    expect(dispatch).not.toHaveBeenCalled()
    await live?.admitted()
    await live?.finished()
    open()
    await settleWorkflowCronReplaysForTest()
    expect(minutesOf(dispatch)).toEqual([1])
  })

  it("accepts nothing for a trigger paused after the event was emitted (T04)", async () => {
    const wf = await seedMinutely("wf_live_paused")
    await setWorkflowTriggerPaused(wf.id, "trg_cron", true, slotAt(0.9))
    expect((await accept(liveEvent(wf.id, 1))).live).toBeUndefined()
    expect((await cronState(wf.id))?.owedSlots).toBeUndefined()
  })

  it("ignores a slot only an earlier version scheduled (T07)", async () => {
    const wf = await seedMinutely("wf_stale", { cron: "0 19 * * *" })
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    expect((await accept(liveEvent(wf.id, 0))).live).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("does not schedule"),
      expect.objectContaining({ workflowId: wf.id })
    )
    warn.mockRestore()
  })

  it("passes events through that are not daemon slots", async () => {
    const wf = await seedMinutely("wf_other")
    for (const event of [
      { ...liveEvent(wf.id, 1), kind: "trigger.manual" as const },
      { ...liveEvent(wf.id, 1), payload: {} },
      { ...liveEvent(wf.id, 1), payload: { scheduledFor: slotAt(1), catchUp: true } },
      { ...liveEvent("wf_undeployed", 1) },
    ]) {
      expect(await reconcileLiveWorkflowCronEvent(event)).toEqual({ kind: "passthrough" })
    }
  })

  it.each([
    ["skip", {}, []],
    ["latest", { catchupWindowMs: 45_000 }, [3]],
    ["bounded-all", { maxMissedRuns: 3 }, [1, 2, 3]],
  ])("treats a late wake as missed slots under policy=%s", async (policy, extra, expected) => {
    const wf = await seedMinutely(`wf_wake_${policy}`, { missedRunPolicy: policy, ...extra })
    const dispatch = jest.fn()
    const { live, startReplay } = await accept(liveEvent(wf.id, 1, 3.5), { now: at(3.5), dispatch })
    expect(live).toBeUndefined()
    startReplay()
    await settleWorkflowCronReplaysForTest()
    expect(minutesOf(dispatch)).toEqual(expected)
    expect(await cronState(wf.id)).toMatchObject({
      watermarkAt: slotAt(3.5),
      lastMissed: { policy, missedCount: 3 },
    })
  })
})
