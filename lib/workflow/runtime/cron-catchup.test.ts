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
import { invocationId, WorkflowAdmissionError } from "./execution-authority"
import { deterministicTriggerIdempotencyKey } from "./trigger-idempotency"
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
  it.each([
    ["04:00", "05:30"],
    ["06:00", "06:30"],
  ])(
    "replays the only New York 01:30 after %s UTC on the fall-back day",
    async (start, expected) => {
      const utc = (time: string) => Date.parse(`2026-11-01T${time}:00Z`)
      const wf = await seedMinutely(
        "wf_fall",
        {
          cron: "30 1 * * *",
          timezone: "America/New_York",
          missedRunPolicy: "latest",
        },
        { watermarkAt: utc(start) }
      )
      const dispatch = jest.fn(async (_event, { onAdmitted }) => onAdmitted())
      const [result] = await reconcileWorkflowCronTriggers(wf, {
        now: new Date(utc("08:00")),
        dispatch,
      })
      await settleWorkflowCronReplaysForTest()
      expect(result).toMatchObject({ missedCount: 1, replaySlots: [utc(expected)] })
      expect(dispatch.mock.calls.map(([event]) => event.originAt)).toEqual([utc(expected)])
      expect(await cronState(wf.id)).toMatchObject({
        lastTriggeredSlotAt: utc(expected),
        lastMissed: { skippedSlots: [] },
      })
    }
  )

  it.each(["run", "queue"])(
    "rechecks ownership after capacity lookup before reserving a %s",
    async (mode) => {
      const policy = { cron: "* * * * *", timezone: "UTC", missedRunPolicy: "latest" }
      const wf = makeCronWorkflow("stopped_" + mode, policy, {
        triggerCronState: {
          trg_cron: { watermarkAt: ZERO, scheduleKey: workflowCronScheduleKey(policy) },
        },
      })
      wf.settings.overflow = { mode: "queue", maxQueueDepth: 2 }
      await seedPublishedWorkflow(wf)
      const db = getDb()
      if (mode === "queue") {
        await db.workflowRuns.put({
          id: "active",
          workflowId: wf.id,
          status: "waiting",
          triggerKind: "trigger.manual",
          triggerPayload: {},
          workflowSnapshot: wf,
          startedAt: 1,
        })
      }
      const owner = new AbortController()
      const runs = db.workflowRuns
      const original = runs.where.bind(runs)
      const where = jest.spyOn(runs, "where").mockImplementation(((index: string) => {
        if (index === "[workflowId+status]") owner.abort()
        return original(index)
      }) as typeof runs.where)
      try {
        await reconcileWorkflowCronTriggers(wf, { now: at(3), signal: owner.signal })
        await settleWorkflowCronReplaysForTest()
        expect(owner.signal.aborted).toBe(true)
        expect(await db.workflowInvocations.count()).toBe(0)
        expect(await runs.count()).toBe(mode === "queue" ? 1 : 0)
        expect((await cronState(wf.id))?.owedSlots).toEqual([slotAt(3)])
      } finally {
        where.mockRestore()
      }
      await reconcileWorkflowCronTriggers(wf, { now: at(3) })
      await settleWorkflowCronReplaysForTest()
      await reconcileWorkflowCronTriggers(wf, { now: at(3) })
      await settleWorkflowCronReplaysForTest()
      const [invocation] = await db.workflowInvocations.toArray()
      expect(await db.workflowInvocations.count()).toBe(1)
      const admitted = await runs.get(invocation.runId!)
      if (mode === "queue") expect(admitted?.queuedAt).toBeDefined()
      expect((await cronState(wf.id))?.lastTriggeredSlotAt).toBe(slotAt(3))
      expect((await cronState(wf.id))?.owedSlots).toBeUndefined()
    }
  )

  it.each(["local", "handoff"])(
    "rolls back a %s admission when the owner stops during the write",
    async (target) => {
      const wf = await seedMinutely("commit_" + target, { missedRunPolicy: "latest" })
      if (target === "handoff") {
        wf.settings.runOn = { mode: "pinned", ref: "fixture-other-host" }
        await seedPublishedWorkflow(wf)
      }
      const db = getDb()
      const owner = new AbortController()
      const abort = () => owner.abort()
      const table = target === "handoff" ? db.hostDispatchQueue : db.workflowInvocations
      const creating = table.hook.creating
      creating.subscribe(abort)
      try {
        await reconcileWorkflowCronTriggers(wf, { now: at(3), signal: owner.signal })
        await settleWorkflowCronReplaysForTest()
        expect(owner.signal.aborted).toBe(true)
        expect(await db.workflowInvocations.count()).toBe(0)
        expect(await db.workflowRuns.count()).toBe(0)
        expect(await db.hostDispatchQueue.count()).toBe(0)
        expect((await cronState(wf.id))?.owedSlots).toEqual([slotAt(3)])
      } finally {
        creating.unsubscribe(abort)
      }
      for (let i = 0; i < 2; i++) {
        await reconcileWorkflowCronTriggers(wf, { now: at(3) })
        await settleWorkflowCronReplaysForTest()
      }
      expect(await table.count()).toBe(1)
      expect((await cronState(wf.id))?.lastTriggeredSlotAt).toBe(slotAt(3))
    }
  )

  it("leaves the next replay owed if its owner aborts during lookup", async () => {
    const wf = await seedMinutely("wf_aborted", { missedRunPolicy: "latest" })
    const owner = new AbortController()
    const dispatch = jest.fn()
    await reconcileWorkflowCronTriggers(wf, { now: at(3), signal: owner.signal, dispatch })
    owner.abort()
    await settleWorkflowCronReplaysForTest()
    expect(dispatch).not.toHaveBeenCalled()
    expect((await cronState(wf.id))?.owedSlots).toEqual([slotAt(3)])
    await reconcileWorkflowCronTriggers(wf, { now: at(3), dispatch })
    await settleWorkflowCronReplaysForTest()
    expect(minutesOf(dispatch)).toEqual([3])
  })

  it("does not create a second 01:30 by jumping into a catch-up window", async () => {
    const wf = await seedMinutely(
      "wf_dst_window",
      {
        cron: "30 1 * * *",
        timezone: "America/New_York",
        missedRunPolicy: "latest",
        catchupWindowMs: 60 * 60_000,
      },
      { watermarkAt: Date.parse("2026-11-01T04:00:00Z") }
    )
    const dispatch = jest.fn()
    const [result] = await reconcileWorkflowCronTriggers(wf, {
      now: new Date("2026-11-01T07:10:00Z"),
      dispatch,
    })
    await settleWorkflowCronReplaysForTest()
    expect(result).toMatchObject({ action: "skipped", replaySlots: [] })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("advances only the registered cron while retaining failed sibling debt", async () => {
    const wf = await seedMinutely("wf_partial", { missedRunPolicy: "skip" })
    wf.nodes.push({ ...wf.nodes[0], id: "failed" })
    const failed = { ...wf.triggerCronState!.trg_cron, owedSlots: [ZERO] }
    await getDb().workflows.update(wf.id, { triggerCronState: { ...wf.triggerCronState, failed } })
    const result = await reconcileWorkflowCronTriggers(wf, {
      now: at(3),
      registeredTriggerIds: new Set(["trg_cron"]),
    })
    expect(result.map(({ triggerId }) => triggerId)).toEqual(["trg_cron"])
    expect((await cronState(wf.id))?.watermarkAt).toBe(slotAt(3))
    expect((await getDb().workflows.get(wf.id))?.triggerCronState?.failed).toEqual(failed)
  })

  it("rechecks the owner in the actual admission transaction", async () => {
    const wf = await seedMinutely("wf_admission", { missedRunPolicy: "latest" })
    const owner = new AbortController()
    const dispatch = jest.fn(async (_event, options) => {
      owner.abort()
      await options.admissionCheck?.()
      await options.onAdmitted()
    })
    await reconcileWorkflowCronTriggers(wf, { now: at(3), signal: owner.signal, dispatch })
    await settleWorkflowCronReplaysForTest()
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect((await cronState(wf.id))?.owedSlots).toEqual([slotAt(3)])
  })

  it("uses the existing invocation when a crash left its slot unsettled", async () => {
    const wf = await seedMinutely(
      "wf_receipt",
      { missedRunPolicy: "latest" },
      { owedSlots: [ZERO] }
    )
    const key = {
      accountId: getActiveAccountId(),
      entrypoint: "trigger" as const,
      deploymentId: `wfd_${wf.id}`,
      caller: "trigger.cron",
      idempotencyKey: deterministicTriggerIdempotencyKey({
        workflowId: wf.id,
        triggerKind: "trigger.cron",
        triggerId: "trg_cron",
        originAt: ZERO,
      }),
    }
    await getDb().workflowInvocations.put({
      ...key,
      id: invocationId(key),
      deploymentRevision: 1,
      versionId: `wfv_${wf.id}_1`,
      runId: "existing",
      status: "admitted",
      createdAt: ZERO,
      updatedAt: ZERO,
    })
    const dispatch = jest.fn()
    await reconcileWorkflowCronTriggers(wf, { now: at(0.25), dispatch })
    await settleWorkflowCronReplaysForTest()
    expect(dispatch).not.toHaveBeenCalled()
    expect((await cronState(wf.id))?.lastTriggeredSlotAt).toBe(ZERO)
    expect((await cronState(wf.id))?.owedSlots).toBeUndefined()
  })

  it("backs off writes without dispatching the same slot again when settlement fails", async () => {
    const wf = await seedMinutely("wf_unsettled", { missedRunPolicy: "latest" })
    const writes = jest.spyOn(getDb().workflows, "put")
    const warnings = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    let attempts = 0
    const dispatch = jest.fn(async (_event, { onAdmitted }) => {
      if (++attempts < 5) {
        for (let i = 0; i < 3; i++) writes.mockRejectedValueOnce(new Error("storage full"))
      }
      await onAdmitted()
    })
    try {
      await reconcileWorkflowCronTriggers(wf, { now: at(3), dispatch })
      await settleWorkflowCronReplaysForTest()
      expect(minutesOf(dispatch)).toEqual([3])
      expect(writes).toHaveBeenCalledTimes(4)
      expect((await cronState(wf.id))?.owedSlots).toEqual([slotAt(3)])
      expect(warnings).toHaveBeenCalled()
    } finally {
      writes.mockRestore()
      warnings.mockRestore()
    }
  })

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

  it.each(["workflow-concurrency-limit", "workflow-queue-full"])(
    "retries a slot refused with %s, and drops one refused for good (W20)",
    async (full) => {
      const wf = await seedMinutely("wf_refusals", {
        missedRunPolicy: "bounded-all",
        maxMissedRuns: 5,
      })
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
      const refusing = jest
        .fn()
        .mockRejectedValueOnce(new WorkflowAdmissionError("input-schema-violation", "bad input"))
        .mockRejectedValueOnce(new WorkflowAdmissionError(full, "busy"))
      await reconcileWorkflowCronTriggers(wf, { now: at(3), dispatch: refusing })
      await settleWorkflowCronReplaysForTest()
      expect(minutesOf(refusing)).toEqual([1, 2])
      expect((await cronState(wf.id))?.owedSlots).toEqual([slotAt(2), slotAt(3)])

      // There is room again: each of them runs, once.
      const taken = jest.fn()
      await reconcileWorkflowCronTriggers(wf, { now: at(3), dispatch: taken })
      await settleWorkflowCronReplaysForTest()
      await reconcileWorkflowCronTriggers(wf, { now: at(3), dispatch: taken })
      await settleWorkflowCronReplaysForTest()
      expect(minutesOf(taken)).toEqual([2, 3])
      expect((await cronState(wf.id))?.owedSlots).toBeUndefined()
      warn.mockRestore()
    }
  )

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
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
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

  it.each(["pause", "skip", "pause-before-projection"])(
    "does not revive decided messages after %s",
    async (reason) => {
      const wf = await seedMinutely(`wf_delayed_${reason}`, { missedRunPolicy: "skip" })
      if (reason === "skip") {
        await reconcileWorkflowCronTriggers(wf, { now: at(5) })
      } else {
        if (reason === "pause-before-projection") {
          await getDb().workflows.update(wf.id, { triggerCronState: undefined })
        }
        await setWorkflowTriggerPaused(wf.id, "trg_cron", true, slotAt(1) + 100)
        await setWorkflowTriggerPaused(wf.id, "trg_cron", false, slotAt(2) + 100)
      }
      const before = await cronState(wf.id)
      const decision = await accept(liveEvent(wf.id, 1, 1 + 25 / 60_000), { now: at(6) })
      expect(decision.live).toBeUndefined()
      expect(await cronState(wf.id)).toEqual(before)
      const fresh = await accept(liveEvent(wf.id, 7))
      expect(fresh.live).toBeDefined()
      await fresh.live?.finished()
    }
  )

  it("resumes using the deployed schedule key before registration finishes", async () => {
    const old = workflowCronScheduleKey({ cron: "*/2 * * * *", timezone: "UTC" })
    const wf = await seedMinutely("wf_new_deployment", {}, { scheduleKey: old, owedSlots: [ZERO] })
    const project = jest.requireMock("./reconcile-trigger-registrations")
      .projectWorkflowTriggerRegistrations as jest.Mock
    await setWorkflowTriggerPaused(wf.id, "trg_cron", true, slotAt(2) + 100)
    project.mockResolvedValueOnce({ ok: false, error: "offline" })
    const result = await setWorkflowTriggerPaused(wf.id, "trg_cron", false, slotAt(3) + 100)
    expect(result.ok).toBe(false)
    const previous = await cronState(wf.id)
    expect(previous?.scheduleKey).toBe(
      workflowCronScheduleKey({ cron: "* * * * *", timezone: "UTC" })
    )
    expect(previous?.watermarkAt).toBe(slotAt(3) + 100)
    expect(previous?.owedSlots).toBeUndefined()
    expect((await accept(liveEvent(wf.id, 2))).live).toBeUndefined()
    expect(await cronState(wf.id)).toEqual(previous)
    const { live } = await accept(liveEvent(wf.id, 4))
    expect(live).toBeDefined()
    await live?.admitted()
    await live?.finished()
    expect((await accept(liveEvent(wf.id, 4))).live).toBeUndefined()
  })

  it.each(["live", "missed"])(
    "disposing a bridge blocks %s placement during deployment lookup",
    async (mode) => {
      const { dispatchTrigger, installTriggerBridge } = await import("./trigger-bridge")
      const wf = await seedMinutely("disposed_" + mode, { missedRunPolicy: "latest" })
      let receive!: (raw: unknown) => void
      const dispatchPlaced = jest.fn().mockResolvedValue({ kind: "local", runId: "unexpected" })
      const stop = await installTriggerBridge({
        listen: async (handler) => {
          receive = handler
          return () => {}
        },
        listenFileWatches: async () => () => {},
        fileWatchRuns: () => ({ dispose: jest.fn() }) as never,
        dispatch: (event, opts) => dispatchTrigger(event, opts, { dispatchPlaced }),
      })
      const pending = receive(liveEvent(wf.id, 1, mode === "live" ? 1 : 4))
      stop()
      await pending
      await receive(liveEvent(wf.id, 5))
      await settleWorkflowCronReplaysForTest()
      expect(dispatchPlaced).not.toHaveBeenCalled()
      expect((await cronState(wf.id))?.watermarkAt).toBe(ZERO)
    }
  )

  it("can finish an owed slot behind the watermark, but only once", async () => {
    const wf = await seedMinutely("wf_owed", {}, { watermarkAt: slotAt(2), owedSlots: [slotAt(1)] })
    const event = liveEvent(wf.id, 1)
    const { live } = await accept(event)
    expect(live).toBeDefined()
    await live?.admitted()
    await live?.finished()
    expect((await accept(event)).live).toBeUndefined()
    expect((await cronState(wf.id))?.owedSlots).toBeUndefined()
  })

  it("invalidates a waiting admission even if a pause has already resumed", async () => {
    const wf = await seedMinutely("wf_pending")
    const { live } = await accept(liveEvent(wf.id, 1))
    await setWorkflowTriggerPaused(wf.id, "trg_cron", true, slotAt(1) + 100)
    await setWorkflowTriggerPaused(wf.id, "trg_cron", false, slotAt(2))
    await expect(live?.admissionCheck()).rejects.toThrow()
    await live?.finished()
    expect((await cronState(wf.id))?.owedSlots).toBeUndefined()
  })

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
