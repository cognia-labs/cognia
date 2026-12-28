/**
 * @jest-environment jsdom
 */

/**
 * Sweep semantics against fake-indexeddb rows. Actions are injected so the
 * suite pins WHEN steps fire; `actions.test.ts` pins WHAT each action does.
 * The `notify` action is exercised end-to-end through the real
 * `runEscalationAction` with the Notification Center runtime mocked.
 */

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  markResponded,
  readForResolution,
  setSlaDue,
  setStatus,
  upsertByConversationKey,
} from "@/lib/db/conversation-overrides"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import type {
  EscalationAction,
  EscalationPolicy,
} from "@cognia/plugin-contract/types/connectors/escalation"
import { runEscalationAction, type EscalationActionContext } from "./actions"

const mockNotify = jest.fn(async () => "n1")
jest.mock("@/lib/notifications/runtime", () => ({
  notify: (...a: unknown[]) => mockNotify(...(a as [])),
}))
// The bus / gateway are only reached by `urgent`; keep them out of jsdom.
jest.mock("@/lib/connectors/bus", () => ({ getBus: jest.fn() }))
jest.mock("@/lib/connectors/delivery-gateway", () => ({ enqueueGoverned: jest.fn() }))

import { resolveEscalationPolicy, sweepSlaEscalations } from "./sweep"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  mockNotify.mockClear()
})
afterAll(dbFixture.dispose)

const ADAPTER = "adp_sla"
const KEY = `telegram:${ADAPTER}:chat_1`
const NOW = 10_000_000

const POLICY: EscalationPolicy = {
  steps: [
    { afterOverdueMinutes: 0, actions: [{ type: "notify" }] },
    { afterOverdueMinutes: 30, actions: [{ type: "switchMode", mode: "manual" }] },
  ],
}

async function seedAdapter(over: Partial<AdapterInstanceRow> = {}): Promise<void> {
  await getDb().adapterInstances.add({
    id: ADAPTER,
    type: "telegram",
    displayName: "Bot",
    enabled: true,
    transportMode: "long-poll",
    settings: {},
    credentialsRef: { keyringService: "t", accounts: [] },
    trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
    defaultMode: "auto",
    mediaModelPolicy: "local_extract_only",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as AdapterInstanceRow)
}

const okAction = () =>
  jest.fn(async (_ctx: EscalationActionContext, _action: EscalationAction) => ({
    ok: true as const,
  }))

const audits = (kind?: string) =>
  getDb()
    .connectorAudit.filter((r) => r.conversationKey === KEY && (!kind || r.kind === kind))
    .toArray()

describe("resolveEscalationPolicy", () => {
  it("prefers the override, then the adapter default, else none", () => {
    const p = { steps: [] }
    expect(resolveEscalationPolicy({ escalation: p }, { defaultEscalation: POLICY })).toEqual({
      policy: p,
      source: "override",
    })
    expect(resolveEscalationPolicy({}, { defaultEscalation: POLICY })).toEqual({
      policy: POLICY,
      source: "adapter-default",
    })
    expect(resolveEscalationPolicy({}, undefined)).toEqual({ policy: undefined, source: "none" })
  })
})

describe("sweepSlaEscalations", () => {
  it("fires step 0 once at the deadline, step 1 later, and audits each step", async () => {
    await seedAdapter()
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW - 60_000,
      escalation: POLICY,
    })
    const runAction = okAction()

    // Tick 1: 1 min overdue → only step 0.
    let result = await sweepSlaEscalations({ now: () => NOW, runAction })
    expect(result).toEqual({
      scanned: 1,
      escalated: 1,
      incomplete: 0,
      actions: 1,
      failures: 0,
      errors: 0,
    })
    expect(runAction).toHaveBeenCalledTimes(1)
    expect(runAction.mock.calls[0][0]).toMatchObject({
      conversationKey: KEY,
      stepIndex: 0,
      overdueMinutes: 1,
      adapter: expect.objectContaining({ id: ADAPTER }),
    })
    expect(runAction.mock.calls[0][1]).toEqual({ type: "notify" })
    let row = await readForResolution(KEY)
    expect(row?.escalatedStep).toBe(0)
    expect(row?.escalatedAt).toBe(NOW)

    // Tick 2 (same minute): nothing new fires — each step fires once.
    result = await sweepSlaEscalations({ now: () => NOW + 1_000, runAction })
    expect(result.escalated).toBe(0)
    expect(runAction).toHaveBeenCalledTimes(1)

    // Tick 3: 31 min overdue → step 1.
    result = await sweepSlaEscalations({ now: () => NOW + 30 * 60_000, runAction })
    expect(result.escalated).toBe(1)
    expect(runAction).toHaveBeenCalledTimes(2)
    expect(runAction.mock.calls[1][0]).toMatchObject({ stepIndex: 1, overdueMinutes: 31 })
    row = await readForResolution(KEY)
    expect(row?.escalatedStep).toBe(1)

    const escalated = (await audits("sla.escalated")).sort(
      (a, b) => Number(a.fields?.step) - Number(b.fields?.step)
    )
    expect(escalated).toHaveLength(2)
    expect(escalated[0]).toMatchObject({
      adapterId: ADAPTER,
      fields: {
        step: 0,
        afterOverdueMinutes: 0,
        overdueMinutes: 1,
        actions: ["notify"],
        failed: [],
        policySource: "override",
      },
    })
    expect(escalated[1].fields).toMatchObject({ step: 1, actions: ["switchMode"] })
  })

  it("fires several due steps in one tick when the sweep was away", async () => {
    await seedAdapter()
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW - 90 * 60_000,
      escalation: POLICY,
    })
    const runAction = okAction()
    const result = await sweepSlaEscalations({ now: () => NOW, runAction })
    expect(result.escalated).toBe(2)
    expect(runAction.mock.calls.map((c) => c[0].stepIndex)).toEqual([0, 1])
    expect((await readForResolution(KEY))?.escalatedStep).toBe(1)
  })

  it("does not fire after markResponded and restarts the chain on the next breach", async () => {
    await seedAdapter()
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW - 60_000,
      escalation: POLICY,
    })
    const runAction = okAction()
    await sweepSlaEscalations({ now: () => NOW, runAction })
    expect((await readForResolution(KEY))?.escalatedStep).toBe(0)

    await markResponded(KEY, NOW + 1)
    // Deadline cleared → not selected at all.
    const quiet = await sweepSlaEscalations({ now: () => NOW + 60 * 60_000, runAction })
    expect(quiet.scanned).toBe(0)
    expect(runAction).toHaveBeenCalledTimes(1)

    // A new breach starts from step 0 again (markResponded reset escalatedStep).
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW + 2 * 60 * 60_000,
    })
    await sweepSlaEscalations({ now: () => NOW + 2 * 60 * 60_000 + 1, runAction })
    expect(runAction).toHaveBeenCalledTimes(2)
    expect(runAction.mock.calls[1][0].stepIndex).toBe(0)
  })

  it("skips resolved and snoozed conversations and rows that are not yet due", async () => {
    await seedAdapter()
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW - 60_000,
      escalation: POLICY,
      status: "resolved",
    })
    await upsertByConversationKey({
      conversationKey: `telegram:${ADAPTER}:chat_snoozed`,
      sessionId: "s2",
      nextResponseDueAt: NOW - 60_000,
      escalation: POLICY,
      status: "snoozed",
      snoozeUntil: NOW + 1,
    })
    await upsertByConversationKey({
      conversationKey: `telegram:${ADAPTER}:chat_future`,
      sessionId: "s3",
      nextResponseDueAt: NOW + 60_000,
      escalation: POLICY,
    })
    const runAction = okAction()
    const result = await sweepSlaEscalations({ now: () => NOW, runAction })
    expect(result).toEqual({
      scanned: 0,
      escalated: 0,
      incomplete: 0,
      actions: 0,
      failures: 0,
      errors: 0,
    })
    expect(runAction).not.toHaveBeenCalled()

    // Reopen via setStatus → the row is eligible again (resolve reset the chain).
    await setStatus(KEY, "open")
    const reopened = await sweepSlaEscalations({ now: () => NOW, runAction })
    expect(reopened.escalated).toBe(1)
  })

  it("falls back to the adapter default policy and labels the source", async () => {
    await seedAdapter({ defaultEscalation: POLICY })
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW - 60_000,
    })
    const runAction = okAction()
    const result = await sweepSlaEscalations({ now: () => NOW, runAction })
    expect(result.escalated).toBe(1)
    expect((await audits("sla.escalated"))[0].fields?.policySource).toBe("adapter-default")

    // An explicit empty override turns escalation OFF even with an adapter default.
    await upsertByConversationKey({
      conversationKey: `telegram:${ADAPTER}:chat_off`,
      sessionId: "s2",
      nextResponseDueAt: NOW - 60_000,
      escalation: { steps: [] },
    })
    const off = await sweepSlaEscalations({ now: () => NOW, runAction })
    expect(off.escalated).toBe(0)
  })

  it("skips rows with no policy, an unknown adapter, or an unparseable key", async () => {
    await seedAdapter()
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW - 60_000,
    })
    await upsertByConversationKey({
      conversationKey: "telegram:ghost:chat",
      sessionId: "s2",
      nextResponseDueAt: NOW - 60_000,
      escalation: POLICY,
    })
    await upsertByConversationKey({
      conversationKey: "opaque",
      sessionId: "s3",
      nextResponseDueAt: NOW - 60_000,
      escalation: POLICY,
    })
    const runAction = okAction()
    const result = await sweepSlaEscalations({ now: () => NOW, runAction })
    expect(result).toEqual({
      scanned: 3,
      escalated: 0,
      incomplete: 0,
      actions: 0,
      failures: 0,
      errors: 0,
    })
  })

  it("audits a failed action (urgent outside Lark), keeps the chain going, and still records the step", async () => {
    await seedAdapter()
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW - 60_000,
      escalation: {
        steps: [
          {
            afterOverdueMinutes: 0,
            actions: [{ type: "urgent", userIds: ["ou_1"] }, { type: "notify" }],
          },
        ],
      },
    })
    // Real `runEscalationAction`: urgent → unsupported_platform on telegram,
    // notify → mocked Notification Center.
    const result = await sweepSlaEscalations({ now: () => NOW })
    expect(result).toEqual({
      scanned: 1,
      escalated: 0,
      incomplete: 1,
      actions: 2,
      failures: 1,
      errors: 0,
    })
    expect(mockNotify).toHaveBeenCalledTimes(1)
    const failed = await audits("sla.escalation_action_failed")
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({
      adapterId: ADAPTER,
      reason: "unsupported_platform",
      fields: { step: 0, actionIndex: 0, action: "urgent", policySource: "override" },
    })
    const escalated = await audits("sla.escalated")
    expect(escalated[0].fields).toMatchObject({
      actions: ["notify"],
      failed: [{ action: "urgent", reason: "unsupported_platform" }],
    })
    expect(await readForResolution(KEY)).toMatchObject({
      escalatedStep: 0,
      escalationActions: [
        { step: 0, index: 0, type: "urgent", attempts: 1, failure: "unsupported_platform" },
        { step: 0, index: 1, type: "notify", attempts: 1 },
      ],
    })
    // The platform will not learn it: no other try, and staff are not told twice.
    expect(await sweepSlaEscalations({ now: () => NOW + 60 * 60_000 })).toMatchObject({
      actions: 0,
    })
    expect(mockNotify).toHaveBeenCalledTimes(1)
  })

  describe("a step that was only partly done", () => {
    const TWO: EscalationPolicy = {
      steps: [
        {
          afterOverdueMinutes: 0,
          actions: [{ type: "notify" }, { type: "reassign", assignee: { kind: "human" } }],
        },
        { afterOverdueMinutes: 30, actions: [{ type: "reassign", assignee: { kind: "human" } }] },
      ],
    }
    const seed = async () => {
      await seedAdapter()
      await upsertByConversationKey({
        conversationKey: KEY,
        sessionId: "s1",
        slaInboundMessageId: "m1",
        nextResponseDueAt: NOW,
        escalation: TWO,
      })
    }
    const down = new Set<string>()
    const ran: string[] = []
    const runAction = async (ctx: EscalationActionContext, action: EscalationAction) => {
      ran.push(`${ctx.stepIndex}:${ctx.actionIndex}:${action.type}`)
      return down.has(action.type)
        ? { ok: false as const, reason: `${action.type}_failed` }
        : { ok: true as const }
    }
    const minute = (n: number) =>
      sweepSlaEscalations({ now: () => NOW + n * 60_000, runAction: runAction as never })
    beforeEach(() => {
      down.clear()
      ran.length = 0
    })

    it("tries only the undone action again, and says when it is done", async () => {
      await seed()
      down.add("reassign")
      expect(await minute(0)).toMatchObject({ escalated: 0, incomplete: 1, failures: 1 })
      expect(await minute(0.5)).toMatchObject({ actions: 0 })
      expect(await minute(1)).toMatchObject({ actions: 1, failures: 1 })
      down.clear()
      // Two minutes after the second try.
      expect(await minute(2)).toMatchObject({ actions: 0 })
      expect(await minute(3)).toMatchObject({ actions: 1, failures: 0 })
      expect(await minute(9)).toMatchObject({ actions: 0 })
      expect(ran).toEqual(["0:0:notify", "0:1:reassign", "0:1:reassign", "0:1:reassign"])
      const row = await readForResolution(KEY)
      expect(row).toMatchObject({ escalatedStep: 0, escalatedAt: NOW })
      expect(row?.escalationActions).toEqual([
        { step: 0, index: 0, type: "notify", attempts: 1, at: NOW },
        { step: 0, index: 1, type: "reassign", attempts: 3, at: NOW + 3 * 60_000 },
      ])
      // One failure, not one a minute; and the later success on its own.
      expect(await audits("sla.escalation_action_failed")).toHaveLength(1)
      expect((await audits("sla.escalated")).map((row) => row.fields?.actions)).toEqual(
        expect.arrayContaining([["notify"], ["reassign"]])
      )
    })

    it("does not call a step escalated of which nothing was done", async () => {
      await seed()
      down.add("notify").add("reassign")
      expect(await minute(0)).toMatchObject({ escalated: 0, incomplete: 1, failures: 2 })
      expect(await audits("sla.escalated")).toEqual([])
      expect((await readForResolution(KEY))?.escalationActions).toMatchObject([
        { failure: "notify_failed" },
        { failure: "reassign_failed" },
      ])
    })

    it("leaves an undone reassign to the later step that reassigns", async () => {
      await seed()
      down.add("reassign")
      await minute(0)
      down.clear()
      ran.length = 0
      await minute(30)
      await minute(60)
      expect(ran).toEqual(["1:0:reassign"])
    })

    it("does not try again what the policy no longer asks for, nor for an answered wait", async () => {
      await seed()
      down.add("reassign")
      await minute(0)
      ran.length = 0
      await upsertByConversationKey({
        conversationKey: KEY,
        sessionId: "s1",
        escalation: { steps: [{ afterOverdueMinutes: 0, actions: [{ type: "notify" }] }] },
      })
      await minute(5)
      expect(ran).toEqual([])
      await upsertByConversationKey({ conversationKey: KEY, sessionId: "s1", escalation: TWO })
      await markResponded(KEY, NOW, "m1")
      await minute(5)
      expect(ran).toEqual([])
      expect((await readForResolution(KEY))?.escalationActions).toBeUndefined()
    })
  })

  it("re-reads the row between actions so a reassign is visible to the next action", async () => {
    await seedAdapter()
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW - 60_000,
      escalation: {
        steps: [
          {
            afterOverdueMinutes: 0,
            actions: [{ type: "reassign", assignee: { kind: "human" } }, { type: "notify" }],
          },
        ],
      },
    })
    const seen: unknown[] = []
    const runAction = jest.fn(
      async (ctx: { row: { assignee?: unknown } }, action: { type: string }) => {
        seen.push(ctx.row.assignee ?? null)
        if (action.type === "reassign") {
          await getDb()
            .conversationOverrides.where("conversationKey")
            .equals(KEY)
            .modify({ assignee: { kind: "human" } })
        }
        return { ok: true as const }
      }
    )
    await sweepSlaEscalations({ now: () => NOW, runAction: runAction as never })
    expect(seen).toEqual([null, { kind: "human" }])
  })

  it("uses the wall clock by default, stops for a row an action deleted, and survives a thrown non-Error", async () => {
    await seedAdapter()
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: Date.now() - 60_000,
      escalation: POLICY,
    })
    await upsertByConversationKey({
      conversationKey: `telegram:${ADAPTER}:chat_gone`,
      sessionId: "s2",
      nextResponseDueAt: Date.now() - 60_000,
      escalation: POLICY,
    })
    const runAction = jest.fn(async (ctx: { conversationKey: string }) => {
      if (ctx.conversationKey === KEY) throw "string failure"
      await getDb()
        .conversationOverrides.where("conversationKey")
        .equals(ctx.conversationKey)
        .delete()
      return { ok: true as const }
    })
    const result = await sweepSlaEscalations({ runAction: runAction as never })
    expect(result.errors).toBe(1)
    expect(result.escalated).toBe(0)
  })

  it("isolates a throwing row and keeps sweeping the others", async () => {
    await seedAdapter()
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      nextResponseDueAt: NOW - 60_000,
      escalation: POLICY,
    })
    await upsertByConversationKey({
      conversationKey: `telegram:${ADAPTER}:chat_ok`,
      sessionId: "s2",
      nextResponseDueAt: NOW - 60_000,
      escalation: POLICY,
    })
    const runAction = jest.fn(async (ctx: { conversationKey: string }) => {
      if (ctx.conversationKey === KEY) throw new Error("kaboom")
      return { ok: true as const }
    })
    const result = await sweepSlaEscalations({ now: () => NOW, runAction: runAction as never })
    expect(result.errors).toBe(1)
    expect(result.escalated).toBe(1)
    expect((await readForResolution(`telegram:${ADAPTER}:chat_ok`))?.escalatedStep).toBe(0)
    expect((await readForResolution(KEY))?.escalatedStep).toBeUndefined()
  })
})

describe("sweepSlaEscalations — a wait that ends while its chain runs", () => {
  const EVERY_ACTION: EscalationAction[] = [
    { type: "notify" },
    { type: "reassign", assignee: { kind: "character", id: "c1" } },
    { type: "switchMode", mode: "manual" },
    { type: "urgent", userIds: ["ou_1"] },
  ]
  const sends = { enqueue: jest.fn(), push: jest.fn() }
  const run = (ctx: EscalationActionContext, action: EscalationAction) =>
    runEscalationAction(ctx, action, {
      getBus: () => ({ getAdapter: () => ({ sendUrgent: jest.fn() }) as never }),
      findSessionByConversationKey: (async () => ({
        id: "s1",
        platformBinding: { adapterId: ADAPTER, conversationRef: {} },
      })) as never,
      enqueueAuthorized: (async () => {
        sends.enqueue()
        return { kind: "enqueued", job: { id: "j" } }
      }) as never,
      waitForOutboundTerminal: (async () => ({ status: "sent", platformMessageId: "m" })) as never,
      urgentGoverned: (async () => {
        sends.push()
        return { ok: true }
      }) as never,
    })

  const seed = async (steps: EscalationPolicy["steps"]) => {
    await seedAdapter({ type: "lark" } as Partial<AdapterInstanceRow>)
    await upsertByConversationKey({
      conversationKey: KEY,
      sessionId: "s1",
      mode: "auto",
      slaInboundMessageId: "old",
      nextResponseDueAt: NOW - 9 * 60_000,
      escalation: { steps },
    })
  }
  const nextBreach = async () => {
    await setStatus(KEY, "open", { newMessage: true })
    await setSlaDue(KEY, { nextResponseDueAt: NOW + 1, slaInboundMessageId: "new" })
    const runAction = okAction()
    await sweepSlaEscalations({ now: () => NOW + 60_000, runAction })
    return runAction.mock.calls.map((call) => call[0].stepIndex)
  }

  beforeEach(() => {
    sends.enqueue.mockClear()
    sends.push.mockClear()
  })

  const endings: Array<[string, () => Promise<unknown>]> = [
    ["a reply", () => markResponded(KEY, NOW, "old")],
    ["a resolve", () => setStatus(KEY, "resolved")],
  ]
  const cases = endings.flatMap(([name, end]) =>
    // How many actions ran before it landed: after notify, reassign, or mode.
    [1, 2, 3].map((after) => [name, after, end] as const)
  )

  it.each(cases)("%s after action %d stops the old chain", async (_name, after, end) => {
    await seed([
      ...EVERY_ACTION.map((action, minutes) => ({
        afterOverdueMinutes: minutes,
        actions: [action],
      })),
    ])
    let ran = 0
    let settled: unknown
    const result = await sweepSlaEscalations({
      now: () => NOW,
      runAction: async (ctx, action) => {
        const outcome = await run(ctx, action)
        if (++ran === after) {
          await end()
          settled = await readForResolution(KEY)
        }
        return outcome
      },
    })
    expect(ran).toBe(after)
    expect(result.escalated).toBe(after - 1)
    // Nothing is written once the wait ended, the escalation counter included.
    expect(await readForResolution(KEY)).toEqual(settled)
    expect(sends.enqueue).not.toHaveBeenCalled()
    expect(sends.push).not.toHaveBeenCalled()
    expect(await nextBreach()).toEqual([0])
  })

  it("stops for a snooze, and carries on where it was once that ends", async () => {
    await seed([
      { afterOverdueMinutes: 0, actions: [{ type: "notify" }] },
      { afterOverdueMinutes: 1, actions: [{ type: "notify" }] },
    ])
    const steps: number[] = []
    const sweep = (then?: () => Promise<unknown>) =>
      sweepSlaEscalations({
        now: () => NOW,
        runAction: async (ctx) => {
          steps.push(ctx.stepIndex)
          if (ctx.stepIndex === 0) await then?.()
          return { ok: true }
        },
      })
    await sweep()
    expect(steps).toEqual([0, 1])
    await markResponded(KEY, NOW, "old")
    await setSlaDue(KEY, { nextResponseDueAt: NOW - 9 * 60_000, slaInboundMessageId: "old" })
    steps.length = 0
    await sweep(() => setStatus(KEY, "snoozed", { snoozeUntil: NOW + 60_000 }))
    expect(steps).toEqual([0])
    await sweep()
    expect(steps).toEqual([0])
    // The customer writes again: nobody answered the first message yet.
    await setStatus(KEY, "open", { newMessage: true })
    await setSlaDue(KEY, { nextResponseDueAt: NOW + 60_000, slaInboundMessageId: "newer" })
    await sweep()
    expect(steps).toEqual([0, 0, 1])
  })

  it("does not let the customer asking again put off the chain", async () => {
    await seed([
      { afterOverdueMinutes: 0, actions: [{ type: "notify" }] },
      { afterOverdueMinutes: 1, actions: [{ type: "notify" }] },
      { afterOverdueMinutes: 60, actions: [{ type: "notify" }] },
    ])
    const steps: number[] = []
    const runAction = async (ctx: EscalationActionContext) => {
      steps.push(ctx.stepIndex)
      await setSlaDue(KEY, {
        nextResponseDueAt: NOW + 60_000,
        slaInboundMessageId: `again-${steps.length}`,
      })
      return { ok: true as const }
    }
    await sweepSlaEscalations({ now: () => NOW, runAction })
    expect(steps).toEqual([0, 1])
    // Counted from the first message.
    await sweepSlaEscalations({ now: () => NOW + 51 * 60_000, runAction })
    expect(steps).toEqual([0, 1, 2])
  })

  it.each(EVERY_ACTION.slice(1).map((action) => [action.type, action] as const))(
    "%s re-checks the wait itself, for a reply that lands after the sweep looked",
    async (_type, action) => {
      await seed([{ afterOverdueMinutes: 0, actions: [action] }])
      const result = await sweepSlaEscalations({
        now: () => NOW,
        runAction: async (ctx, next) => {
          await markResponded(KEY, NOW, "old")
          return run(ctx, next)
        },
      })
      expect(result).toMatchObject({
        escalated: 0,
        incomplete: 0,
        actions: 0,
        failures: 0,
        errors: 0,
      })
      const row = await readForResolution(KEY)
      expect(row).toMatchObject({ mode: "auto" })
      expect(row?.assignee).toBeUndefined()
      expect(row?.escalatedStep).toBeUndefined()
      expect(sends.enqueue).not.toHaveBeenCalled()
      expect(await audits("override.config_changed")).toEqual([])
    }
  )

  it("does not carry on for a chain that resolving and reopening restarted", async () => {
    await seed([
      { afterOverdueMinutes: 0, actions: [{ type: "notify" }] },
      { afterOverdueMinutes: 1, actions: [{ type: "notify" }] },
      { afterOverdueMinutes: 2, actions: [{ type: "switchMode", mode: "manual" }] },
    ])
    let ran = 0
    await sweepSlaEscalations({
      now: () => NOW,
      runAction: async (ctx, action) => {
        const outcome = await run(ctx, action)
        if (++ran === 2) {
          await setStatus(KEY, "resolved")
          await setStatus(KEY, "open")
        }
        return outcome
      },
    })
    expect(ran).toBe(2)
    expect(await readForResolution(KEY)).toMatchObject({ mode: "auto", status: "open" })
    expect((await readForResolution(KEY))?.escalatedStep).toBeUndefined()
  })

  it("does not start a listed row that was answered while an earlier one ran", async () => {
    await seed([{ afterOverdueMinutes: 0, actions: [{ type: "notify" }] }])
    const other = `lark:${ADAPTER}:chat_2`
    await upsertByConversationKey({
      conversationKey: other,
      sessionId: "s2",
      nextResponseDueAt: NOW - 9 * 60_000,
      escalation: { steps: [{ afterOverdueMinutes: 0, actions: [{ type: "notify" }] }] },
    })
    const seen: string[] = []
    const result = await sweepSlaEscalations({
      now: () => NOW,
      runAction: async (ctx) => {
        seen.push(ctx.conversationKey)
        await markResponded(
          ctx.conversationKey === KEY ? other : KEY,
          NOW,
          ctx.conversationKey === KEY ? undefined : "old"
        )
        return { ok: true }
      },
    })
    expect(seen).toHaveLength(1)
    expect(result).toMatchObject({ scanned: 1, escalated: 1 })
  })

  it("keeps timing a disabled bot's wait and only reminds staff", async () => {
    await seed([{ afterOverdueMinutes: 0, actions: EVERY_ACTION }])
    await getDb().adapterInstances.update(ADAPTER, { enabled: false })
    const result = await sweepSlaEscalations({ now: () => NOW, runAction: run })
    expect(result).toMatchObject({ incomplete: 1, actions: 4, failures: 3 })
    expect(mockNotify).toHaveBeenCalledTimes(1)
    const row = await readForResolution(KEY)
    expect(row).toMatchObject({
      mode: "auto",
      nextResponseDueAt: NOW - 9 * 60_000,
      escalatedStep: 0,
    })
    expect(row?.assignee).toBeUndefined()
    expect(sends.enqueue).not.toHaveBeenCalled()
    expect((await audits("sla.escalation_action_failed")).map((audit) => audit.reason)).toEqual(
      Array(3).fill("adapter_disabled")
    )
  })

  it("applies a bot being disabled between two actions of a step", async () => {
    await seed([{ afterOverdueMinutes: 0, actions: EVERY_ACTION }])
    await sweepSlaEscalations({
      now: () => NOW,
      runAction: async (ctx, action) => {
        const outcome = await run(ctx, action)
        if (action.type === "notify")
          await getDb().adapterInstances.update(ADAPTER, { enabled: false })
        return outcome
      },
    })
    expect((await readForResolution(KEY))?.mode).toBe("auto")
    expect((await readForResolution(KEY))?.assignee).toBeUndefined()
    expect(sends.enqueue).not.toHaveBeenCalled()
  })
})
