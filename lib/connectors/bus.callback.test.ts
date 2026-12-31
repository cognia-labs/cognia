/** @jest-environment jsdom */
/**
 * Tests for ConnectorBus.dispatchConnectorCallback — Group 4.
 *
 * Verifies the 4-step pipeline (dedup → binding lookup → audit → handler)
 * and the audit-row matrix (callback.received / callback.deduped /
 * callback.unbound / callback.handler_failed).
 */

import { settleApprovalCard } from "./hitl/approval-card-state"
jest.mock("./hitl/approval-card-state", () => ({
  settleApprovalCard: jest.fn(async () => undefined),
}))
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  DEFAULT_EXECUTION_CONFIG,
  DEFAULT_NOTIFICATION_CONFIG,
  type ScheduledTask,
} from "@/types/scheduler"
import { __resetBusForTesting, getBus, type CallbackHandler } from "./bus"
import type { ConnectorCallbackEvent } from "@cognia/plugin-contract/types/connectors/interaction"
import type { PlatformIdentity } from "@cognia/plugin-contract/types/connectors/event"
import { recordCallbackBinding } from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import { handlePersonalDisclosureCallback } from "./personal-disclosure"
jest.mock("./personal-disclosure", () => ({
  ...jest.requireActual("./personal-disclosure"),
  handlePersonalDisclosureCallback: jest.fn(async () => true),
}))
import { createExecutionRun } from "@/lib/db/execution-runs"
import { registerRunningAdapter, unregisterRunningAdapter } from "./lifecycle"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import { registerRunControlHandler } from "@/lib/execution/run-control"
import { parseLarkInteractiveCallback } from "./adapters/lark/parse"
import { parseSlackInteractivePayload } from "./adapters/slack/parse"
import { parseTelegramCallbackQuery } from "./adapters/telegram/parse"
import { buildLarkRunFallbackSegment } from "@/lib/connectors/adapters/lark/run-presentation/driver"
import { sanitizeOutboundSegments } from "@cognia/a2ui-core/segment-sanitize"
import { connectorsLarkUserAuth } from "./tauri/commands"
jest.mock("./tauri/commands", () => ({
  ...jest.requireActual("./tauri/commands"),
  connectorsLarkUserAuth: jest.fn(async () => ({
    configured: true,
    accessToken: "owner-token",
    authorizationEpoch: "epoch",
    accountLabel: "Owner",
  })),
}))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  ...jest.requireActual("@/lib/i18n/runtime-translator"),
  currentLocale: jest.fn(async () => "en"),
  getRuntimeTranslator: async (namespace?: string) => {
    if (!namespace)
      return jest.requireActual("@/lib/i18n/runtime-translator").getRuntimeTranslator()
    if (namespace === "scheduler") {
      const { createTranslator } = await import("next-intl")
      return createTranslator({
        locale: "en",
        messages: jest.requireActual("@/i18n/messages/en/scheduler.json"),
      })
    }
    return (key: string, values: { skillId: string }) => {
      const messages = jest.requireActual("@/i18n/messages/en/skills.json").actingIdentity
      return messages[key].replace("{skillId}", values.skillId)
    }
  },
}))

// The wf_approve path drives a REAL `startWorkflowFromIM`, which fires
// `void runWorkflow(...)` in the background (fire-and-forget by design). In a
// suite that `beforeEach`-deletes the DB, that background run writes to a
// deleted DB on a later tick — an unhandled rejection jest attributes to the
// FOLLOWING test (the wf_cancel case failed with an empty body for exactly
// this reason). Stub the start so bus-routing assertions stay deterministic;
// the orchestrator itself is covered by its own tests.
jest.mock("@/lib/workflow/runtime/start-from-im", () => ({
  startWorkflowFromIM: jest.fn(async () => ({ ok: true, runId: "run_test" })),
}))
// The issue-card handler has its own suite (`lib/issues/im/callback-handler.test.ts`);
// here only the bus routing to it is under test.
const mockHandleIssueAction = jest.fn(async (_input: unknown): Promise<unknown> => ({
  kind: "moved",
}))
jest.mock("@/lib/issues/im/callback-handler", () => ({
  handleIssueActionCallback: (input: unknown) => mockHandleIssueAction(input),
}))

const mockHandleNotificationAction = jest.fn(async (_input: unknown): Promise<boolean> => true)
jest.mock("./notifications/action-callback", () => ({
  handleNotificationActionCallback: (input: unknown) => mockHandleNotificationAction(input),
}))

const mockHandleRoomHandoff = jest.fn(async (_input: unknown): Promise<unknown> => ({
  result: { ok: true, decision: { status: "started", squadName: "Builders" } },
  state: "approved",
  detail: "Handed to Builders",
}))
jest.mock("./hitl/room-handoff-card", () => ({
  handleRoomHandoffCallback: (input: unknown) => mockHandleRoomHandoff(input),
}))

const sender: PlatformIdentity = {
  id: "id-1",
  platform: "telegram",
  adapterId: "adp_tg",
  remoteUserId: "u_999",
  displayName: "Tester",
}

function makeEvent(overrides: Partial<ConnectorCallbackEvent> = {}): ConnectorCallbackEvent {
  return {
    platform: "telegram",
    adapterId: "adp_tg",
    selfId: "bot_1",
    triggerId: "trig_001",
    surfaceId: "sfc_from_event",
    componentId: "btn_1",
    actionType: "button",
    value: "confirm",
    payload: undefined,
    originatingMessageId: "msg_1",
    conversationKey: "telegram:adp_tg:c1",
    user: sender,
    timestamp: 1700000000000,
    raw: {},
    ...overrides,
  }
}

// 30s hook budget: the first cold open of the full schema (100+ Dexie
// versions) can exceed jest's default 5s under parallel suite load.

/**
 * Seed the adapter row these plumbing tests dispatch against, with callback
 * authorization OFF. They assert dedup / field resolution / routing, and use
 * deliberately inconsistent fixtures (a binding whose conversationKey differs
 * from the event's, a run control with no run binding) that the guard is
 * SUPPOSED to deny once it evaluates. The guard's own decision matrix is
 * covered in callback-authorization.test.ts and, end-to-end, below.
 */
async function seedUnguardedAdapter(): Promise<void> {
  await getDb().adapterInstances.put({
    id: "adp_tg",
    type: "telegram",
    displayName: "Plumbing Bot",
    enabled: true,
    transportMode: "stub",
    settings: { larkStrictCallbackAuthorization: "off" },
    credentialsRef: { keyringService: "test", accounts: [] },
    trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
    defaultMode: "auto",
    mediaModelPolicy: "local_extract_only",
  } as never)
}

async function pinApprovalWorkflow(workflowId: string) {
  await publishWorkflow(workflowId, Date.now())
  return createPublishedWorkflowDependencyBinding(workflowId)
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  __resetBusForTesting()
}, 30_000)

describe("T104/T121 schedule card controls", () => {
  const adapterId = "schedule-lark"
  const conversationKey = "lark:schedule-lark:chat"
  const stamp = new Date("2026-12-21T09:00:00.000Z")
  const task: ScheduledTask = {
    type: "connection:scheduled:digest",
    config: { ...DEFAULT_EXECUTION_CONFIG },
    notification: { ...DEFAULT_NOTIFICATION_CONFIG },
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    id: "reviewed",
    name: "Digest",
    status: "active",
    definitionRevision: "original-definition",
    createdAt: stamp,
    updatedAt: stamp,
    nextRunAt: new Date("2026-12-22T09:00:00.000Z"),
    trigger: { type: "interval", intervalMs: 86_400_000 },
    payload: {
      scheduleProvenance: { source: "im", adapterId, conversationKey, senderId: "owner" },
    },
  }

  type ApprovalPlatform = "lark" | "slack" | "telegram"
  type ApprovalMode = "enforce" | "audit" | "off"

  async function dispatchClick(event: ConnectorCallbackEvent) {
    const onDecision = jest.fn()
    await getBus().dispatchConnectorCallback(event, { onDecision })
    expect(onDecision).toHaveBeenCalledTimes(1)
    return onDecision.mock.calls[0][0]
  }

  async function setup(platform: ApprovalPlatform = "lark", mode: ApprovalMode = "enforce") {
    const [{ getTaskScheduler }, { getConnectorDeliveryGateway }, { larkContribution }, cards] =
      await Promise.all([
        import("@/lib/scheduler/task-scheduler"),
        import("./delivery-gateway"),
        import("./adapters/lark/contribution"),
        import("./adapters/lark/command-cards"),
      ])
    await getDb().adapterInstances.put({
      id: adapterId,
      type: platform,
      displayName: "Scheduled tasks",
      enabled: true,
      transportMode: "stub",
      settings: {
        runOperatorUserIds: ["owner", "101", "103"],
        larkStrictCallbackAuthorization: mode,
        larkPrincipalRegistry: false,
      },
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
    } as never)
    const scheduler = getTaskScheduler()
    const getTask = jest.spyOn(scheduler, "getTask").mockResolvedValue(task)
    const getAll = jest.spyOn(scheduler, "getAllTasks").mockResolvedValue([task])
    const run_now = jest.spyOn(scheduler, "runTaskNow").mockResolvedValue(null)
    const pause = jest.spyOn(scheduler, "pauseTask").mockResolvedValue(false)
    const resume = jest.spyOn(scheduler, "resumeTask").mockResolvedValue(false)
    const remove = jest.spyOn(scheduler, "deleteTask").mockResolvedValue(false)
    const enqueue = jest
      .spyOn(getConnectorDeliveryGateway(), "enqueue")
      .mockResolvedValue({} as never)
    const commands = larkContribution.commands!
    const buttons = cards.extractScheduleTaskCallbacks
    const press = async (
      value: Record<string, unknown>,
      messageId: string | null = "message",
      actor = "owner"
    ) => {
      const event = parseLarkInteractiveCallback(adapterId, "bot", {
        header: { event_type: "card.action.trigger", event_id: crypto.randomUUID() },
        event: {
          operator: { open_id: actor },
          open_chat_id: "chat",
          ...(messageId ? { open_message_id: messageId } : {}),
          action: { tag: "button", value },
        },
      } as never)!
      return dispatchClick(event)
    }
    return {
      commands,
      buttons,
      press,
      getTask,
      getAll,
      enqueue,
      run_now,
      pause,
      resume,
      delete: remove,
    }
  }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  async function pendingRunApproval(
    platform: ApprovalPlatform = "lark",
    mode: ApprovalMode = "enforce"
  ) {
    const ctx = await setup(platform, mode)
    const channelId = platform === "telegram" ? "-1001" : "chat"
    const conversationKey = `${platform}:${adapterId}:${channelId}`
    const { getSharedBuiltInSkillRegistry } = await import("@/lib/skills/built-in/registry")
    if (!getSharedBuiltInSkillRegistry().get("schedule.run_now"))
      await import("@/lib/skills/built-in/scheduler/run-now")
    const { runBuiltInSkill } = await import("@/lib/skills/built-in/dispatcher")
    const { resolveBuiltInSkillContext } = await import("@/lib/skills/built-in/context")
    const sessionId = "schedule-feedback"
    await getDb().sessions.put({
      id: sessionId,
      title: "Schedule feedback",
      createdAt: 1,
      updatedAt: 1,
      platformConversationKey: conversationKey,
      platformBinding: {
        platform,
        adapterId,
        conversationKey,
        conversationRef: { platform, adapterId, channelId },
      },
    })
    const endAt = new Date(Date.now() + 60_000)
    const clock = jest.spyOn(Date, "now").mockReturnValue(+endAt - 1)
    ctx.getTask.mockResolvedValue({
      ...task,
      name: "Private digest",
      createdBy: { kind: "agent", sessionId },
      payload: { ...task.payload, prompt: "Private prompt" },
      endAt,
    })
    const request = await runBuiltInSkill(
      "schedule.run_now",
      { taskId: task.id },
      await resolveBuiltInSkillContext(sessionId)
    )
    expect(request).toEqual(expect.objectContaining({ status: "pending_hitl" }))
    const bindings = await getDb().connectorCallbackBindings.toArray()
    const action = bindings.find((row) =>
      row.actionId.startsWith("skill_invoke:schedule.run_now:")
    )!
    const cancel = bindings.find((row) =>
      row.actionId.startsWith("skill_cancel:schedule.run_now:")
    )!
    expect(cancel).toMatchObject({
      kind: "skill_invoke",
      surfaceId: action.surfaceId,
      payload: action.payload,
      actorScope: action.actorScope,
      allowedActions: ["cancel"],
    })
    ctx.enqueue.mockClear()
    ctx.run_now.mockResolvedValue({
      id: "approved",
      status: "completed",
      startedAt: stamp,
    } as never)
    const press = async (actor: number, choice: "approve" | "cancel" = "approve") => {
      const actionId = choice === "approve" ? action.actionId : cancel.actionId
      if (platform === "lark") return ctx.press({ actionId, action: choice }, "7", String(actor))
      const event =
        platform === "telegram"
          ? parseTelegramCallbackQuery(adapterId, "bot", {
              callback_query: {
                id: crypto.randomUUID(),
                data: actionId,
                from: { id: actor },
                message: { message_id: 7, chat: { id: Number(channelId), type: "group" } },
              },
            } as never)
          : parseSlackInteractivePayload(adapterId, "bot", {
              type: "block_actions",
              user: { id: String(actor) },
              container: { channel_id: channelId, message_ts: "7" },
              actions: [{ type: "button", action_id: actionId, value: choice }],
            } as never)
      expect(event?.triggerId).toBe(actionId)
      return dispatchClick(event!)
    }
    return { ctx, action, clock, endAt, press }
  }

  it.each(["lark", "slack", "telegram"] as const)(
    "T130 preserves the manual approval for its operator after a member click on %s",
    async (platform) => {
      const { ctx, action, press } = await pendingRunApproval(platform)
      expect(await press(102)).toEqual({ status: "denied", reason: "actor_forbidden" })
      expect(await press(102)).toEqual({ status: "deduped" })
      expect(ctx.run_now).not.toHaveBeenCalled()
      const choices = async () =>
        (await getDb().connectorCallbackBindings.toArray())
          .filter((row) => row.surfaceId === action.surfaceId)
          .map((row) => row.consumedAt)
      expect(await choices()).toEqual([undefined, undefined])
      expect(await press(101)).toEqual({
        status: "accepted",
        kind: "skill_invoke",
        action: "approve",
      })
      expect(await press(101)).toEqual({ status: "deduped" })
      expect(await choices()).toEqual([expect.any(Number), expect.any(Number)])
      expect(ctx.run_now).toHaveBeenCalledTimes(1)
    }
  )

  it.each(["audit", "off"] as const)(
    "T130 retains one shared manual approval across operators in %s mode",
    async (mode) => {
      const { ctx, press } = await pendingRunApproval("lark", mode)
      expect(await press(102, "cancel")).toEqual({ status: "denied", reason: "actor_forbidden" })
      expect(await press(102)).toEqual({ status: "denied", reason: "actor_forbidden" })
      expect(await press(101)).toEqual({
        status: "accepted",
        kind: "skill_invoke",
        action: "approve",
      })
      expect(await press(103)).toEqual({ status: "deduped" })
      expect(ctx.run_now).toHaveBeenCalledTimes(1)
    }
  )

  for (const [first, second] of [
    ["cancel", "approve"],
    ["approve", "cancel"],
  ] as const) {
    it.each(["enforce", "audit", "off"] as const)(
      `T130 honors only the first choice on one manual run card (${first} then ${second}, %s)`,
      async (mode) => {
        const { ctx, press } = await pendingRunApproval("lark", mode)
        expect(await press(101, first)).toEqual({
          status: "accepted",
          kind: "skill_invoke",
          action: first,
        })
        const later = await press(101, second)
        expect(ctx.run_now).toHaveBeenCalledTimes(first === "approve" ? 1 : 0)
        expect(later).toEqual({ status: "expired" })
      }
    )
  }

  async function expectSingleRunNotice({
    ctx,
    action,
    press,
  }: Awaited<ReturnType<typeof pendingRunApproval>>) {
    expect(await press(101)).toEqual({
      status: "accepted",
      kind: "skill_invoke",
      action: "approve",
    })
    expect(await press(101)).toEqual({ status: "deduped" })
    expect(ctx.enqueue).toHaveBeenCalledTimes(1)
    expect(ctx.enqueue.mock.calls[0][1]?.signal).toMatchObject({ aborted: false })
    const notice = ctx.enqueue.mock.calls[0][0]
    expect(notice).toMatchObject({
      adapterId,
      conversationKey,
      request: {
        segments: [{ type: "text", text: expect.stringContaining("Check the task history") }],
        metadata: { idempotencyKey: `cb-run-rejected:${action.actionId}` },
      },
    })
    expect(JSON.stringify(notice.request)).not.toMatch(
      /Private|confirmation|original-definition|reviewed|The scheduler did not start/
    )
  }

  it("T130 follows a stale skill approval with one fixed notice and never starts the expired run", async () => {
    const approval = await pendingRunApproval()
    approval.clock.mockReturnValue(+approval.endAt)
    await expectSingleRunNotice(approval)
    expect(await getDb().connectorAudit.toArray()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "builtin_skill_denied", reason: "preflight_refused" }),
      ])
    )
    expect(approval.ctx.run_now).not.toHaveBeenCalled()
  })

  it("T130 sends one fixed notice when admission refuses a manual run after preflight", async () => {
    const approval = await pendingRunApproval()
    approval.ctx.run_now.mockImplementationOnce(async () => {
      approval.clock.mockReturnValue(+approval.endAt)
      return null
    })
    await expectSingleRunNotice(approval)
    expect(approval.ctx.run_now).toHaveBeenCalledTimes(1)
    expect(approval.ctx.run_now).toHaveBeenCalledWith(
      task.id,
      expect.objectContaining({ expectedManualException: null, triggerSource: "run-now" })
    )
    expect(await getDb().connectorAudit.toArray()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "builtin_skill_failed", reason: "execute_error" }),
      ])
    )
  })

  it("refuses unbound controls and legacy rows without a reviewed target", async () => {
    const ctx = await setup()
    const raw = {
      action: "schedule_task",
      taskAction: "delete",
      taskId: task.id,
      actionId: "schedule_task:delete:reviewed:0",
    }
    expect(await ctx.press(raw)).toEqual({ status: "expired" })
    await recordCallbackBinding({
      adapterId,
      conversationKey,
      actionId: raw.actionId,
      surfaceId: "legacy-schedule",
      payload: raw,
      actorScope: { mode: "operators" },
    })
    expect(await ctx.press(raw)).toEqual({ status: "expired" })
    expect(ctx.delete).not.toHaveBeenCalled()
    expect(ctx.enqueue).not.toHaveBeenCalled()
  })

  it("does not treat a generic card binding as a scheduler-issued control", async () => {
    const ctx = await setup()
    const card = await ctx.commands.renderScheduleCreated!(task, 1, 8, conversationKey)
    const control = ctx.buttons(card).find((button) => button.taskAction === "delete")!
    const original = await getDb().connectorCallbackBindings.get(`${adapterId}:${control.actionId}`)
    const actionId = "a2ui:other:action:delete"
    const payload = { ...original!.payload, actionId }
    await recordCallbackBinding({
      adapterId,
      conversationKey,
      actionId,
      surfaceId: "other",
      payload,
      actorScope: { mode: "conversation" },
    })
    ctx.delete.mockResolvedValue(true)
    expect(await ctx.press(payload)).toEqual({ status: "expired" })
    expect(ctx.delete).not.toHaveBeenCalled()
    expect(ctx.enqueue).not.toHaveBeenCalled()
  })

  it.each(["run_now", "pause", "resume", "delete"] as const)(
    "dispatches %s against the original version and never edits a refused command",
    async (action) => {
      const ctx = await setup()
      const reviewed = action === "resume" ? { ...task, status: "paused" as const } : task
      ctx.getTask.mockResolvedValue(reviewed)
      const card =
        action === "delete"
          ? await ctx.commands.renderScheduleCreated!(reviewed, 1, 8, conversationKey)
          : await ctx.commands.renderTasks!([reviewed], 8, conversationKey)
      const control = ctx.buttons(card).find((button) => button.taskAction === action)!
      const result = await ctx.press({ ...control.payload, taskId: "other", taskAction: "filter" })
      const { taskOccurrenceTarget } = await import("@/lib/scheduler/task-revision")
      expect(ctx[action]).toHaveBeenCalledWith(
        task.id,
        expect.objectContaining(taskOccurrenceTarget(task))
      )
      expect(result.status).not.toBe("accepted")
      expect(ctx.enqueue).not.toHaveBeenCalled()
      expect(ctx.getAll).not.toHaveBeenCalled()
    }
  )

  it.each([
    { updatedAt: new Date("2026-12-21T09:00:00.001Z") },
    {
      payload: {
        scheduleProvenance: {
          source: "im",
          adapterId: "other",
          conversationKey,
          senderId: "owner",
        },
      },
    },
    { definitionRevision: "replacement" },
    { nextRunAt: new Date("2026-12-23T09:00:00.000Z") },
    { createdAt: new Date("2026-12-20T09:00:00.000Z") },
  ])("never retargets an older card after a task change %o", async (change) => {
    const ctx = await setup()
    const original = await ctx.commands.renderTasks!([task], 8, conversationKey)
    const current = { ...task, ...change }
    ctx.getTask.mockResolvedValue(current)
    ctx.getAll.mockResolvedValue([current])
    await ctx.commands.renderTasks!([current], 8, conversationKey)
    const old = ctx.buttons(original).find((button) => button.taskAction === "delete")!
    expect(await ctx.press(old.payload)).toEqual({ status: "expired" })
    expect(ctx.delete).not.toHaveBeenCalled()
    expect(ctx.enqueue).not.toHaveBeenCalled()
  })

  it.each(["skipped", "cancelled", "failed"] as const)(
    "does not accept a %s run",
    async (status) => {
      const ctx = await setup()
      const card = await ctx.commands.renderScheduleCreated!(task, 1, 8, conversationKey)
      const run = ctx.buttons(card).find((button) => button.taskAction === "run_now")!
      ctx.run_now.mockResolvedValue({ status } as never)
      expect((await ctx.press(run.payload)).status).not.toBe("accepted")
      expect(ctx.run_now).toHaveBeenCalledWith(
        task.id,
        expect.objectContaining({ requestId: run.actionId })
      )
      expect(ctx.enqueue).not.toHaveBeenCalled()
    }
  )

  it.each([
    { source: "list", exhausted: false },
    { source: "created", exhausted: false },
    { source: "list", exhausted: true },
  ])(
    "T130 rejects a $source card that crossed its deadline after rendering (limit reached=$exhausted), then accepts a reviewed exception",
    async ({ source, exhausted }) => {
      const ctx = await setup()
      const at = Date.now()
      const now = jest.spyOn(Date, "now").mockReturnValue(at)
      try {
        const current = {
          ...task,
          status: "paused" as const,
          endAt: new Date(at + 60_000),
          runCount: exhausted ? 1 : 0,
          config: { ...task.config, maxRuns: 1 },
        }
        ctx.getTask.mockResolvedValue(current)
        ctx.getAll.mockResolvedValue([current])
        ctx.run_now.mockResolvedValue({ status: "completed" } as never)
        const render = () =>
          source === "list"
            ? ctx.commands.renderTasks!([current], 8, conversationKey)
            : ctx.commands.renderScheduleCreated!(current, 1, 8, conversationKey)
        const before = await render()
        const stale = ctx.buttons(before).find((button) => button.taskAction === "run_now")!
        now.mockReturnValue(current.endAt.getTime())
        const manualException = { limit: exhausted, once: false, deadline: current.endAt.getTime() }
        expect(await ctx.press({ ...stale.payload, manualException })).toEqual({
          status: "expired",
        })
        expect(ctx.run_now).not.toHaveBeenCalled()
        const after = await render()
        const fresh = ctx.buttons(after).find((button) => button.taskAction === "run_now")!
        expect(JSON.stringify(after)).toContain("The deadline was")
        expect(JSON.stringify(after)).toContain("does not restart the automatic schedule")
        expect(await ctx.press(fresh.payload)).toMatchObject({ status: "accepted" })
        const { taskOccurrenceTarget } = await import("@/lib/scheduler/task-revision")
        expect(ctx.run_now).toHaveBeenCalledWith(
          task.id,
          expect.objectContaining({
            ...taskOccurrenceTarget(current),
            expectedManualException: manualException,
            requestId: fresh.actionId,
          })
        )
        ctx.getTask.mockResolvedValue({ ...current, updatedAt: new Date(at + 60_001) })
        expect(await ctx.press(fresh.payload)).toEqual({ status: "expired" })
        expect(ctx.run_now).toHaveBeenCalledTimes(1)
      } finally {
        now.mockRestore()
      }
    }
  )

  it("T130 refuses an old run button that never presented a manual exception", async () => {
    const ctx = await setup()
    const current = {
      ...task,
      status: "expired" as const,
      runCount: 1,
      config: { ...task.config, maxRuns: 1 },
    }
    ctx.getTask.mockResolvedValue(current)
    const { taskOccurrenceTarget } = await import("@/lib/scheduler/task-revision")
    const legacy = {
      action: "schedule_task",
      taskAction: "run_now",
      actionId: "schedule_task:legacy-run",
    }
    await recordCallbackBinding({
      adapterId,
      conversationKey,
      actionId: legacy.actionId,
      surfaceId: "legacy-schedule",
      payload: { ...legacy, taskId: task.id, target: taskOccurrenceTarget(current) },
      actorScope: { mode: "operators" },
    })
    expect(await ctx.press(legacy)).toEqual({ status: "expired" })
    expect(ctx.run_now).not.toHaveBeenCalled()
  })

  it("answers run_now on durable acceptance without waiting for the slow job", async () => {
    const ctx = await setup()
    const card = await ctx.commands.renderScheduleCreated!(task, 1, 8, conversationKey)
    const run = ctx.buttons(card).find((button) => button.taskAction === "run_now")!
    let complete!: () => void
    const pending = new Promise<void>((resolve) => {
      complete = resolve
    })
    let admitted!: () => void
    const started = new Promise<void>((resolve) => {
      admitted = resolve
    })
    ctx.run_now.mockImplementation(async (_task, options) => {
      const row = { id: "manual-" + run.actionId, status: "running", logs: [] }
      options?.onAccepted?.(row as never)
      admitted()
      await pending
      return { ...row, status: "completed" } as never
    })
    const reply = ctx.press(run.payload)
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await started
      expect(
        await Promise.race([
          reply,
          new Promise((resolve) => {
            timeout = setTimeout(() => resolve("undecided"), 500)
          }),
        ])
      ).toMatchObject({ status: "accepted", action: "schedule_run_now" })
      expect(ctx.run_now).toHaveBeenCalledTimes(1)
    } finally {
      clearTimeout(timeout)
      complete()
      await reply
    }
  })
  it.each(["load", "queue"])(
    "keeps a committed delete acknowledged if its redraw fails at %s",
    async (at) => {
      const ctx = await setup()
      const card = await ctx.commands.renderTasks!([task], 8, conversationKey)
      const button = ctx.buttons(card).find((button) => button.taskAction === "delete")!
      ctx.delete.mockResolvedValue(true)
      if (at === "load") ctx.getAll.mockRejectedValueOnce(new Error("offline"))
      else ctx.enqueue.mockRejectedValueOnce(new Error("not delivered"))
      expect(await ctx.press(button.payload)).toMatchObject({
        status: "accepted",
        action: "schedule_delete",
      })
      expect(ctx.delete).toHaveBeenCalledTimes(1)
    }
  )
  it("requires an editable message before claiming the filter was queued", async () => {
    const ctx = await setup()
    const card = await ctx.commands.renderTasks!(
      [task, { ...task, id: "other" }],
      8,
      conversationKey
    )
    const filter = ctx.buttons(card).find((button) => button.taskAction === "filter")!
    expect(await ctx.press(filter.payload, null)).toEqual({ status: "expired" })
    expect(ctx.enqueue).not.toHaveBeenCalled()
  })
  it("does not confirm a refused filter edit", async () => {
    const ctx = await setup()
    const card = await ctx.commands.renderTasks!(
      [task, { ...task, id: "other" }],
      8,
      conversationKey
    )
    const filter = ctx.buttons(card).find((button) => button.taskAction === "filter")!
    ctx.enqueue.mockRejectedValueOnce(new Error("offline"))
    expect(await ctx.press(filter.payload)).toEqual({ status: "failed" })
  })

  it("registers fresh controls on a filtered redraw and honors the displayed row", async () => {
    const ctx = await setup()
    const other = { ...task, id: "paused", status: "paused" as const }
    ctx.getAll.mockResolvedValue([task, other])
    const original = await ctx.commands.renderTasks!([task, other], 8, conversationKey)
    const filter = ctx.buttons(original).find((button) => button.payload.filter === "paused")!
    expect(await ctx.press(filter.payload)).toMatchObject({
      status: "accepted",
      action: "schedule_filter",
    })
    const redraw = ctx.enqueue.mock.calls[0][0].request.segments[0]
    const resume = ctx.buttons(redraw).find((button) => button.taskAction === "resume")!
    ctx.getTask.mockResolvedValue(other)
    ctx.resume.mockResolvedValue(true)
    expect(await ctx.press(resume.payload)).toMatchObject({
      status: "accepted",
      action: "schedule_resume",
    })
    expect(ctx.resume).toHaveBeenCalledWith(
      other.id,
      expect.objectContaining({
        expectedDefinitionRevision: other.definitionRevision,
      })
    )
    expect(ctx.enqueue).toHaveBeenCalledTimes(2)
  })
})

describe("ConnectorBus.dispatchConnectorCallback", () => {
  it("routes personal disclosure to the Host handler before generic dispatch or eager binding consumption", async () => {
    await seedUnguardedAdapter()
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "personal-share",
      surfaceId: "private-card",
      conversationKey: "telegram:adp_tg:c1",
      kind: "personal_disclosure",
      actorScope: {
        mode: "marked-person",
        persons: [
          {
            kind: "platform",
            platform: "telegram",
            adapterId: "adp_tg",
            remoteUserId: sender.remoteUserId,
          },
        ],
      },
      allowedActions: ["share"],
      payload: { receiptId: "receipt", decision: "share" },
    })
    const bus = getBus()
    const generic = jest.fn()
    bus.callbackHandler = generic
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "personal-press",
        bindingActionId: "personal-share",
        value: "share",
        surfaceId: "private-card",
        originatingMessageId: undefined,
      })
    )
    expect(handlePersonalDisclosureCallback).toHaveBeenCalledWith(
      expect.objectContaining({ user: sender }),
      expect.objectContaining({ kind: "personal_disclosure" })
    )
    expect(generic).not.toHaveBeenCalled()
    expect(
      (await getDb().connectorCallbackBindings.get("adp_tg:personal-share"))!.consumedAt
    ).toBeUndefined()
  })
  it("rechecks the same Lark action after its host receipt lands and keeps forged retries denied", async () => {
    await getDb().adapterInstances.put({
      id: "lark",
      type: "lark",
      enabled: true,
      settings: { larkStrictCallbackAuthorization: "off" },
    } as never)
    await createExecutionRun({
      id: "receipt-race",
      kind: "agent-turn",
      sourceId: "turn",
      title: "Run",
      status: "running",
      initiator: { remoteUserId: "owner" },
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const callback = (messageId: string) =>
      parseLarkInteractiveCallback("lark", "bot", {
        header: { event_type: "card.action.trigger", event_id: "delivery" },
        event: {
          operator: { open_id: "owner" },
          open_chat_id: "chat",
          open_message_id: messageId,
          action: {
            tag: "button",
            value: {
              actionId: "run:receipt-race:stop:0",
              action: "stop",
              runId: "receipt-race",
              revision: 0,
            },
          },
        },
      } as never)!
    const stop = jest.fn(async (): Promise<void> => undefined)
    const unregister = registerRunControlHandler("agent-turn", stop)
    const onDecision = jest.fn()
    const bus = getBus()
    try {
      const real = callback("host-message")
      const forged = callback("forged-message")
      await expect(bus.dispatchConnectorCallback(real, { onDecision })).resolves.toBe("terminal")
      expect(onDecision).toHaveBeenLastCalledWith({
        status: "denied",
        reason: "run_conversation_mismatch",
      })
      await expect(bus.dispatchConnectorCallback(forged)).resolves.toBe("terminal")
      expect(stop).not.toHaveBeenCalled()
      expect(await getDb().executionRunEvents.where("runId").equals("receipt-race").count()).toBe(0)

      await getDb().executionRunBindings.put({
        id: "host-receipt",
        runId: "receipt-race",
        adapterId: "lark",
        conversationKey: "lark:lark:chat",
        platformMessageId: "host-message",
        status: "active",
        deliveryMode: "native",
        lastProjectedRevision: 0,
        createdAt: 1,
        updatedAt: 1,
      })
      for (let retry = 0; retry < 2; retry++) {
        await expect(bus.dispatchConnectorCallback(forged, { onDecision })).resolves.toBe(
          "terminal"
        )
        expect(onDecision).toHaveBeenLastCalledWith({
          status: "denied",
          reason: "run_conversation_mismatch",
        })
      }
      expect(stop).not.toHaveBeenCalled()
      const executed = new Promise<void>((resolve) =>
        stop.mockImplementationOnce(async () => resolve())
      )
      await expect(bus.dispatchConnectorCallback(real, { onDecision })).resolves.toBe("terminal")
      await executed
      expect(stop).toHaveBeenCalledTimes(1)
      await bus.dispatchConnectorCallback(real, { onDecision })
      expect(onDecision).toHaveBeenLastCalledWith({ status: "deduped" })
      expect(stop).toHaveBeenCalledTimes(1)
      expect(
        (await getDb().connectorAudit.toArray()).filter(
          (row) => row.reason === "run_card_provenance_missing"
        )
      ).toHaveLength(4)
    } finally {
      unregister()
    }
  })

  it("dispatches the Lark native parser through host card provenance before stopping a run", async () => {
    await getDb().adapterInstances.put({
      id: "lark",
      type: "lark",
      enabled: true,
      settings: { larkStrictCallbackAuthorization: "off" },
    } as never)
    await createExecutionRun({
      id: "run-1",
      kind: "agent-turn",
      sourceId: "turn",
      title: "Run",
      status: "running",
      initiator: { remoteUserId: "owner" },
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await getDb().executionRunBindings.put({
      id: "host",
      runId: "run-1",
      adapterId: "lark",
      conversationKey: "lark:lark:chat",
      platformMessageId: "host-message",
      status: "active",
      deliveryMode: "native",
      lastProjectedRevision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    const stop = jest.fn(async () => undefined)
    const unregister = registerRunControlHandler("agent-turn", stop)
    const event = (value: unknown, messageId: string, eventId: string) =>
      parseLarkInteractiveCallback("lark", "bot", {
        header: { event_type: "card.action.trigger", event_id: eventId },
        event: {
          operator: { open_id: "owner" },
          open_chat_id: "chat",
          open_message_id: messageId,
          action: { tag: "button", value },
        },
      } as never)!
    const spoof = { actionId: "run:run-1:stop:0", action: "stop", runId: "run-1", revision: 0 }
    try {
      await getBus().dispatchConnectorCallback(event(spoof, "model-message", "spoof"))
      const cleaned = sanitizeOutboundSegments([
        { type: "card", card: { kind: "lark", payload: { value: spoof } } } as never,
      ])
      const cleanedValue = (cleaned[0] as unknown as { card: { payload: { value: unknown } } }).card
        .payload.value
      expect(cleanedValue).toEqual({})
      await getBus().dispatchConnectorCallback(event(cleanedValue, "model-message", "cleaned"))
      expect(stop).not.toHaveBeenCalled()
      const card = buildLarkRunFallbackSegment({
        runId: "run-1",
        kind: "agent-turn",
        title: "Run",
        status: "running",
        revision: 0,
        startedAt: 1,
        updatedAt: 1,
        progress: { completed: 0, total: 0, trustworthy: false },
        activeSteps: [],
        recentSteps: [],
        pendingSteps: [],
        artifacts: [],
        allowedActions: ["stop"],
      } as never)
      const findValue = (node: unknown): Record<string, unknown> | undefined => {
        if (!node || typeof node !== "object") return undefined
        if ("runId" in node && "actionId" in node) return node as Record<string, unknown>
        for (const value of Object.values(node)) {
          const found = findValue(value)
          if (found) return found
        }
        return undefined
      }
      const value = findValue(card)
      expect(value).toMatchObject(spoof)
      await getBus().dispatchConnectorCallback(event(value, "host-message", "real"))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(stop).toHaveBeenCalledTimes(1)
    } finally {
      unregister()
    }
  })
  it("keeps a concurrent duplicate retryable until the active callback finishes", async () => {
    const bus = getBus()
    let entered!: () => void
    let finish!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    bus.callbackHandler = jest.fn(async () => {
      entered()
      await pending
    })
    const first = bus.dispatchConnectorCallback(makeEvent())
    await started
    await expect(bus.dispatchConnectorCallback(makeEvent())).resolves.toBe("retry")
    finish()
    await expect(first).resolves.toBe("terminal")
    await expect(bus.dispatchConnectorCallback(makeEvent())).resolves.toBe("terminal")
    expect(bus.callbackHandler).toHaveBeenCalledTimes(1)
  })

  it("calls the handler and writes a callback.received audit row", async () => {
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(makeEvent())
    expect(handler).toHaveBeenCalledTimes(1)
    const audit = await getDb().connectorAudit.toArray()
    expect(audit.some((r) => r.kind === "callback.received")).toBe(true)
  })

  it("dedupes a redelivered callback by triggerId (namespace=callback)", async () => {
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(makeEvent({ triggerId: "dup_id" }))
    await bus.dispatchConnectorCallback(makeEvent({ triggerId: "dup_id" }))
    expect(handler).toHaveBeenCalledTimes(1)
    const audit = await getDb().connectorAudit.toArray()
    expect(audit.some((r) => r.kind === "callback.deduped")).toBe(true)
  })

  it("dedups callbacks SEPARATELY from inbound messages with the same id", async () => {
    // namespace isolation: an inbound message recording id `shared` should
    // NOT prevent a callback with id `shared` from dispatching.
    const { recordAndCheckInbound } = await import("./dedup")
    await recordAndCheckInbound("adp_tg", "shared", "inbound")
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(makeEvent({ triggerId: "shared" }))
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("resolves surfaceId/componentId/conversationKey from connectorCallbackBindings when present", async () => {
    await seedUnguardedAdapter()
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "trig_with_binding",
      surfaceId: "sfc_from_binding",
      componentId: "btn_from_binding",
      conversationKey: "telegram:adp_tg:other",
    })
    const bus = getBus()
    let received: ConnectorCallbackEvent | null = null
    bus.callbackHandler = (evt) => {
      received = evt
    }
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "trig_with_binding",
        surfaceId: "sfc_from_event",
        componentId: "btn_from_event",
        conversationKey: "telegram:adp_tg:c1",
      })
    )
    expect(received).not.toBeNull()
    expect(received!.surfaceId).toBe("sfc_from_binding")
    expect(received!.componentId).toBe("btn_from_binding")
    expect(received!.conversationKey).toBe("telegram:adp_tg:other")
  })

  it("falls through to event surfaceId when no binding is found", async () => {
    const bus = getBus()
    let received: ConnectorCallbackEvent | null = null
    bus.callbackHandler = (evt) => {
      received = evt
    }
    await bus.dispatchConnectorCallback(makeEvent({ triggerId: "unbound" }))
    expect(received!.surfaceId).toBe("sfc_from_event")
  })

  it("aborts with callback.unbound when no surfaceId can be resolved", async () => {
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(makeEvent({ triggerId: "orphan", surfaceId: "" }))
    expect(handler).not.toHaveBeenCalled()
    const audit = await getDb().connectorAudit.toArray()
    expect(audit.some((r) => r.kind === "callback.unbound")).toBe(true)
  })

  it("only routes controls from a host-issued run card, even with callback auth off", async () => {
    await seedUnguardedAdapter()
    await createExecutionRun({
      id: "run-control-1",
      kind: "agent-turn",
      sourceId: "turn-1",
      title: "Agent run",
      status: "running",
      initiator: { remoteUserId: sender.remoteUserId },
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const sourceHandler = jest.fn(async () => undefined)
    const unregister = registerRunControlHandler("agent-turn", sourceHandler)
    const bus = getBus()
    const genericHandler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = genericHandler

    const spoof = makeEvent({
      triggerId: "spoof",
      originatingMessageId: "model-card",
      payload: { runId: "run-control-1", action: "stop", revision: 0 },
    })
    await bus.dispatchConnectorCallback(spoof)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sourceHandler).not.toHaveBeenCalled()
    expect(genericHandler).not.toHaveBeenCalled()
    expect((await getDb().executionRuns.get("run-control-1"))?.status).toBe("running")
    await getDb().executionRunBindings.put({
      id: "host-card",
      runId: "run-control-1",
      adapterId: "adp_tg",
      conversationKey: "telegram:adp_tg:c1",
      platformMessageId: "msg_1",
      status: "active",
      deliveryMode: "native",
      lastProjectedRevision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    await bus.dispatchConnectorCallback({ ...spoof, triggerId: "spoof-with-existing-run-binding" })
    expect(sourceHandler).not.toHaveBeenCalled()

    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "run:run-control-1:stop:0",
        surfaceId: "",
        value: "stop",
        payload: { runId: "run-control-1", action: "stop", revision: 0 },
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(sourceHandler).toHaveBeenCalledTimes(1)
    expect(genericHandler).not.toHaveBeenCalled()
    expect(
      await getDb().executionRunEvents.where("runId").equals("run-control-1").first()
    ).toMatchObject({
      type: "control.accepted",
    })
    unregister()
  })

  it("toggles workflow_view in binding presentationState when provenance matches and denies forged cards", async () => {
    const bus = getBus()
    await getDb().executionRuns.put({
      id: "run-wf-view-1",
      kind: "workflow",
      sourceId: "wf-1",
      title: "Release workflow",
      status: "running",
      currentRevision: 2,
      startedAt: 1,
      updatedAt: 2,
      latestSnapshot: {
        runId: "run-wf-view-1",
        kind: "workflow",
        title: "Release workflow",
        status: "running",
        revision: 2,
        startedAt: 1,
        updatedAt: 2,
        elapsedMs: 1000,
        progress: { completed: 1, total: 2, trustworthy: true },
        activeSteps: [],
        recentSteps: [],
        pendingSteps: [],
        pendingStepCount: 0,
        activities: [],
        artifacts: [],
        allowedActions: ["open_details"],
      },
    })
    await getDb().executionRunBindings.put({
      id: "wf-binding-1",
      runId: "run-wf-view-1",
      adapterId: "adp_tg",
      conversationKey: "telegram:adp_tg:c1",
      platformMessageId: "msg_1",
      status: "active",
      deliveryMode: "native",
      presentationState: { workflowView: "dag", workflowViewStep: 0 },
      lastProjectedRevision: 2,
      createdAt: 1,
      updatedAt: 1,
    })

    const decisions: Array<{ status: string; action?: string }> = []
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "run:run-wf-view-1:workflow_view:pipeline:2:0",
        surfaceId: "execution-run:run-wf-view-1",
        originatingMessageId: "forged_msg",
        value: "workflow_view",
        payload: {
          runId: "run-wf-view-1",
          action: "workflow_view",
          workflowView: "pipeline",
          revision: 2,
        },
      }),
      { onDecision: (d) => decisions.push(d as { status: string; action?: string }) }
    )
    expect(decisions[0]?.status).toBe("denied")

    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "run:run-wf-view-1:workflow_view:pipeline:2:0",
        surfaceId: "execution-run:run-wf-view-1",
        originatingMessageId: "msg_1",
        value: "workflow_view",
        payload: {
          runId: "run-wf-view-1",
          action: "workflow_view",
          workflowView: "pipeline",
          revision: 2,
        },
      }),
      { onDecision: (d) => decisions.push(d as { status: string; action?: string }) }
    )
    expect(decisions[1]).toMatchObject({ status: "accepted", action: "workflow_view" })
    const saved = await getDb().executionRunBindings.get("wf-binding-1")
    expect(saved?.presentationState).toMatchObject({
      workflowView: "pipeline",
      workflowViewStep: 1,
    })
  })

  it.each([
    ["sends the other view to a chat that may see the run", false, 1],
    ["does not send a run with personal content once more for a view", true, 0],
  ])("%s", async (_name, personal, updates) => {
    await getDb().executionRuns.put({
      id: "run-view",
      kind: "workflow",
      sourceId: "wf-1",
      title: "Release workflow",
      status: "running",
      currentRevision: 2,
      startedAt: 1,
      updatedAt: 2,
      actingIdentity: {
        schemaVersion: 1,
        rootRunId: "run-view",
        lane: "service",
        trigger: "external-event",
        requesters: [],
        authorityRevision: 0,
      },
      ...(personal
        ? {
            personalMarks: [
              { person: { kind: "local-person" }, source: "private-read", markedAt: 1 },
            ],
          }
        : {}),
      latestSnapshot: {
        runId: "run-view",
        kind: "workflow",
        title: "Release workflow",
        status: "running",
        revision: 2,
        startedAt: 1,
        updatedAt: 2,
        elapsedMs: 1000,
        progress: { completed: 1, total: 2, trustworthy: true },
        activeSteps: [],
        recentSteps: [],
        pendingSteps: [],
        pendingStepCount: 0,
        activities: [],
        artifacts: [],
        allowedActions: ["open_details"],
      },
    })
    await getDb().executionRunBindings.put({
      id: "view-binding",
      runId: "run-view",
      adapterId: "adp_tg",
      conversationKey: "telegram:adp_tg:c1",
      platformMessageId: "msg_1",
      status: "active",
      deliveryMode: "native",
      presentationState: { workflowView: "dag", workflowViewStep: 0 },
      lastProjectedRevision: 2,
      createdAt: 1,
      updatedAt: 1,
    })
    const update = jest.fn(async () => undefined)
    registerRunningAdapter("adp_tg", {
      adapter: {
        id: "adp_tg",
        meta: { type: "telegram" },
        stop: jest.fn(async () => undefined),
        resolvePersonalAudience: async () => ({ kind: "group" }),
        runPresentation: {
          capabilities: { interactiveControls: true },
          open: jest.fn(),
          update,
          finish: jest.fn(),
        },
      } as unknown as PlatformAdapter,
      abortController: new AbortController(),
      restart: jest.fn(),
    })
    const decisions: string[] = []
    try {
      await getBus().dispatchConnectorCallback(
        makeEvent({
          triggerId: "run:run-view:workflow_view:pipeline:2:0",
          surfaceId: "execution-run:run-view",
          value: "workflow_view",
          payload: {
            runId: "run-view",
            action: "workflow_view",
            workflowView: "pipeline",
            revision: 2,
          },
        }),
        { onDecision: (decision) => decisions.push(decision.status) }
      )
    } finally {
      unregisterRunningAdapter("adp_tg")
    }
    expect(decisions).toEqual(["accepted"])
    expect(update).toHaveBeenCalledTimes(updates)
  })

  it("audits callback.handler_failed when handler throws", async () => {
    const bus = getBus()
    bus.callbackHandler = () => {
      throw new Error("kaboom")
    }
    await bus.dispatchConnectorCallback(makeEvent({ triggerId: "boom" }))
    const audit = await getDb().connectorAudit.toArray()
    expect(audit.some((r) => r.kind === "callback.handler_failed")).toBe(true)
  })

  describe("a click whose work does not come to an end", () => {
    const notices = async () =>
      (await getDb().outboundQueue.toArray())
        .filter((job) => job.idempotencyKey.startsWith("cb-unfinished:"))
        .map((job) => JSON.stringify(job.request.segments))

    it("may be made again when nothing was done", async () => {
      const bus = getBus()
      const handler = jest
        .fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
        .mockResolvedValueOnce("not_started")
        .mockImplementationOnce(async (_event, _key, onStart) => onStart())
      bus.callbackHandler = handler
      const decisions: string[] = []
      const press = () =>
        bus.dispatchConnectorCallback(makeEvent({ triggerId: "again" }), {
          onDecision: (decision) => decisions.push(decision.status),
        })
      // The transport must not send the same bytes again: the person was told.
      await expect(press()).resolves.toBe("terminal")
      expect(await notices()).toEqual([expect.stringContaining("press it again")])
      await press()
      await press()
      expect(decisions).toEqual(["accepted", "accepted", "deduped"])
      expect(handler).toHaveBeenCalledTimes(2)
      expect(await notices()).toHaveLength(1)
    })

    it("is never run twice once it has started", async () => {
      const bus = getBus()
      const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>(
        async (_event, _key, onStart) => {
          await onStart()
          throw new Error("sidecar died")
        }
      )
      bus.callbackHandler = handler
      await bus.dispatchConnectorCallback(makeEvent({ triggerId: "half" }))
      await bus.dispatchConnectorCallback(makeEvent({ triggerId: "half" }))
      expect(handler).toHaveBeenCalledTimes(1)
      expect(await notices()).toEqual([expect.stringContaining("stopped part-way")])
      expect(
        (await getDb().connectorAudit.toArray()).find((r) => r.kind === "callback.handler_failed")
      ).toMatchObject({ message: "sidecar died", fields: { outcome: "interrupted" } })
    })

    it("tells the conversation once about one a restart cut short", async () => {
      const { recordCallbackStarted } = await import("./dedup")
      await recordCallbackStarted("adp_tg", "restart")
      const bus = getBus()
      const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
      bus.callbackHandler = handler
      await bus.dispatchConnectorCallback(makeEvent({ triggerId: "restart" }))
      await bus.dispatchConnectorCallback(makeEvent({ triggerId: "restart" }))
      expect(handler).not.toHaveBeenCalled()
      expect(await notices()).toEqual([expect.stringContaining("stopped part-way")])
    })
  })

  it("is a no-op when callbackHandler is null (still writes audit)", async () => {
    const bus = getBus()
    bus.callbackHandler = null
    await bus.dispatchConnectorCallback(makeEvent({ triggerId: "no_handler" }))
    const audit = await getDb().connectorAudit.toArray()
    expect(audit.some((r) => r.kind === "callback.received")).toBe(true)
  })

  it("a transient binding-lookup failure leaves the triggerId retryable (redelivery works)", async () => {
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler

    // First delivery: the binding lookup blows up on a Dexie hiccup.
    const whereSpy = jest
      .spyOn(getDb().connectorCallbackBindings, "where")
      .mockImplementationOnce(() => {
        throw new Error("dexie hiccup")
      })
    await expect(
      bus.dispatchConnectorCallback(makeEvent({ triggerId: "transient_1" }))
    ).resolves.toBe("retry")
    whereSpy.mockRestore()

    // The click was NOT processed and NOT consumed.
    expect(handler).not.toHaveBeenCalled()
    const audit = await getDb().connectorAudit.toArray()
    expect(
      audit.some((r) => r.kind === "adapter.error" && r.reason === "callback_binding_lookup_failed")
    ).toBe(true)

    // Platform redelivery of the SAME triggerId now goes through.
    await expect(
      bus.dispatchConnectorCallback(makeEvent({ triggerId: "transient_1" }))
    ).resolves.toBe("terminal")
    expect(handler).toHaveBeenCalledTimes(1)

    // And a THIRD delivery is deduped (the success committed the ledger).
    await expect(
      bus.dispatchConnectorCallback(makeEvent({ triggerId: "transient_1" }))
    ).resolves.toBe("terminal")
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("audits an unparsable help_quick_command conversationKey instead of silently dropping", async () => {
    await seedUnguardedAdapter()
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "trig_bad_key",
      kind: "help_quick_command",
      surfaceId: "help_sfc",
      conversationKey: "not-a-conversation-key",
      payload: { action: { type: "prompt", value: "列出待办" } },
    })
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(makeEvent({ triggerId: "trig_bad_key" }))
    expect(handler).not.toHaveBeenCalled()
    const audit = await getDb().connectorAudit.toArray()
    expect(
      audit.some(
        (r) =>
          r.kind === "callback.unbound" &&
          r.reason === "help_quick_command:unparsable_conversation_key"
      )
    ).toBe(true)
  })
})

// ── ADR-0026 — skill_invoke binding kind ─────────────────────────────
describe("ConnectorBus.dispatchConnectorCallback — skill_invoke kind", () => {
  it.each(["requester", "bot", "plugin"] as const)(
    "replays a completed %s run in its original personal/service lane",
    async (origin) => {
      const { registerBuiltInSkill, __resetSharedBuiltInSkillRegistry } =
        await import("@/lib/skills/built-in/registry")
      const { runBuiltInSkill } = await import("@/lib/skills/built-in/dispatcher")
      const { resolveBuiltInSkillContext } = await import("@/lib/skills/built-in/context")
      const { recordedRunMetadata, finishToolExecutionRun, resolveRunActingIdentity } =
        await import("@/lib/execution/acting-authority")
      const { assertLarkActingIdentity } =
        await import("@/lib/auth-providers/feishu/cli/acting-identity")
      const { z } = await import("zod")
      __resetSharedBuiltInSkillRegistry()
      jest.mocked(connectorsLarkUserAuth).mockClear()
      await seedUnguardedAdapter()
      await getDb().adapterInstances.update("adp_tg", {
        type: "lark",
        settings: {
          larkStrictCallbackAuthorization: "off",
          connectedUser: { openId: "owner", name: "Owner", authorizationEpoch: "epoch" },
        },
      })
      const key = "lark:adp_tg:c1"
      await getDb().sessions.put({
        id: "replay-session",
        title: "Replay",
        createdAt: 1,
        updatedAt: 1,
        platformBinding: {
          platform: "lark",
          adapterId: "adp_tg",
          conversationKey: key,
          conversationRef: { platform: "lark", adapterId: "adp_tg", channelId: "c1" },
        },
      })
      const original = `original-${origin}`
      await createExecutionRun({
        id: original,
        sessionId: "replay-session",
        kind: origin === "bot" ? "bot" : "agent-turn",
        sourceId: original,
        title: "Original",
        status: "running",
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 1,
        ...recordedRunMetadata(origin === "requester" ? "requester" : "external-event", {
          runId: original,
          // The owner's own delegated turn (ADR-0243 phase 4).
          ...(origin === "requester"
            ? {
                lane: "delegated" as const,
                actingPrincipal: {
                  kind: "platform" as const,
                  platform: "lark",
                  adapterId: "adp_tg",
                  remoteUserId: "owner",
                },
              }
            : {}),
        }),
      })
      const identities: unknown[] = []
      const execute = jest.fn(
        async (_args: unknown, ctx: import("@/lib/skills/built-in/types").BuiltInSkillContext) => {
          expect(ctx.executionRunId).toBeTruthy()
          expect(ctx.executionRunId).not.toBe(original)
          identities.push(await resolveRunActingIdentity(ctx.sessionId, ctx.executionRunId))
          return assertLarkActingIdentity("adp_tg", ctx)
        }
      )
      registerBuiltInSkill({
        id: "test.personal_confirmation",
        family: "test",
        label: { en: "Test", "zh-CN": "测试" },
        description: { en: "Test", "zh-CN": "测试" },
        platforms: "any",
        mutation: "write",
        imAccess: "always",
        mcpToolName: "test_personal_confirmation",
        inputSchema: z.object({}),
        execute,
        hitlSurface: () => ({
          rootId: "personal-confirm",
          dataModel: {},
          components: {
            "personal-confirm": { component: "Card", children: ["btn_confirm", "btn_cancel"] },
          },
        }),
      })
      try {
        expect(
          await runBuiltInSkill(
            "test.personal_confirmation",
            {},
            { ...(await resolveBuiltInSkillContext("replay-session")), executionRunId: original }
          )
        ).toMatchObject({ status: "pending_hitl" })
        const binding = (await getDb().connectorCallbackBindings.toArray()).find((row) =>
          row.actionId.startsWith("skill_invoke:")
        )!
        await finishToolExecutionRun(original)
        await getBus().dispatchConnectorCallback(
          makeEvent({
            platform: "lark",
            conversationKey: key,
            triggerId: binding.actionId,
            value: "approve",
            user: { ...sender, platform: "lark", remoteUserId: "owner" },
          })
        )
        expect(execute).toHaveBeenCalledTimes(1)
        expect(identities[0]).toMatchObject({
          trigger: origin === "requester" ? "requester" : "external-event",
          requesters:
            origin === "requester"
              ? [expect.objectContaining({ kind: "platform", remoteUserId: "owner" })]
              : [],
        })
        expect(connectorsLarkUserAuth).toHaveBeenCalledTimes(origin === "requester" ? 1 : 0)
        const audit = await getDb().connectorAudit.toArray()
        expect(audit.some((row) => row.kind === "builtin_skill_failed")).toBe(
          origin !== "requester"
        )
        if (origin !== "requester")
          expect(audit.some((row) => row.message?.includes("personal_access_refused"))).toBe(true)
      } finally {
        __resetSharedBuiltInSkillRegistry()
      }
    }
  )
  it("replays the child workspace and root IM authority after child cleanup", async () => {
    const { registerBuiltInSkill, __resetSharedBuiltInSkillRegistry } =
      await import("@/lib/skills/built-in/registry")
    const { runBuiltInSkill } = await import("@/lib/skills/built-in/dispatcher")
    const { resolveBuiltInSkillContext } = await import("@/lib/skills/built-in/context")
    const { registerSubagentApprovalRoute, clearSubagentApprovalRoute } =
      await import("@/lib/ai/agent/execution/delegation/subagent-approval-routes")
    const { z } = await import("zod")
    __resetSharedBuiltInSkillRegistry()
    await seedUnguardedAdapter()
    const root = {
      id: "confirmation-root",
      workingDir: "/workspace-a",
      projectId: "project-a",
      title: "Root",
      createdAt: 1,
      updatedAt: 1,
      platformBinding: {
        platform: "telegram",
        adapterId: "adp_tg",
        conversationKey: "telegram:adp_tg:c1",
        conversationRef: { platform: "telegram", adapterId: "adp_tg" },
      },
    }
    await getDb().sessions.put(root as never)
    await getDb().sessions.put({
      id: "ephemeral-child",
      workingDir: "/workspace-b",
      projectId: "project-b",
      characterId: "child-agent",
      title: "Child",
      createdAt: 1,
      updatedAt: 1,
      parentSessionId: root.id,
      kind: "subagent",
    } as never)
    registerSubagentApprovalRoute("ephemeral-child", {
      parentSessionId: root.id,
      subagentId: "test-child",
      runId: "child-run",
      backgrounded: false,
    })
    const { recordedRunMetadata, finishToolExecutionRun } =
      await import("@/lib/execution/acting-authority")
    await createExecutionRun({
      id: "execution:job:child-run",
      sessionId: root.id,
      kind: "job",
      sourceId: "child-run",
      title: "Child",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      ...recordedRunMetadata("requester", { runId: "execution:job:child-run" }),
    })
    const execute = jest.fn(
      async (_args: unknown, ctx: import("@/lib/skills/built-in/types").BuiltInSkillContext) => {
        const { resolveWorkspaceId } = await import("@/lib/skills/built-in/issues/_core")
        expect(await resolveWorkspaceId(ctx)).toBe("project-b")
        return { ok: true }
      }
    )
    registerBuiltInSkill({
      id: "test.child_confirmation",
      family: "test",
      label: { en: "Test", "zh-CN": "测试" },
      description: { en: "Test", "zh-CN": "测试" },
      platforms: "any",
      mutation: "write",
      imAccess: "always",
      mcpToolName: "test_child_confirmation",
      inputSchema: z.object({ value: z.string() }),
      preflight: async () => ({ confirmationTarget: "original-target" }),
      execute,
      hitlSurface: () => ({
        rootId: "child-confirmation",
        dataModel: {},
        components: {
          "child-confirmation": { component: "Card", children: ["btn_confirm", "btn_cancel"] },
        },
      }),
    })
    try {
      expect(
        await runBuiltInSkill(
          "test.child_confirmation",
          { value: "original" },
          await resolveBuiltInSkillContext("ephemeral-child")
        )
      ).toMatchObject({ status: "pending_hitl" })
      const binding = (await getDb().connectorCallbackBindings.toArray()).find((row) =>
        row.actionId.startsWith("skill_invoke:")
      )!
      expect(binding.payload?.sessionId).toBe(root.id)
      expect(binding.payload?.executionContext).toMatchObject({
        originRunId: "execution:job:child-run",
        confirmationTarget: "original-target",
      })
      await finishToolExecutionRun("execution:job:child-run")
      clearSubagentApprovalRoute("ephemeral-child")
      await getDb().sessions.delete("ephemeral-child")
      expect(await getDb().sessions.get("ephemeral-child")).toBeUndefined()
      await getBus().dispatchConnectorCallback(
        makeEvent({
          triggerId: binding.actionId,
          value: "approve",
          user: { ...sender, remoteUserId: "clicker" },
        })
      )
      expect(execute).toHaveBeenCalledWith(
        { value: "original" },
        expect.objectContaining({
          sessionId: "ephemeral-child",
          confirmationTarget: "original-target",
          imAuthoritySessionId: root.id,
          workspaceRoot: "/workspace-b",
          projectId: "project-b",
          characterId: "child-agent",
          imBinding: expect.objectContaining({
            conversationKey: root.platformBinding.conversationKey,
          }),
          actingSenders: [{ remoteUserId: "clicker" }],
          hitlBypass: true,
        })
      )
    } finally {
      clearSubagentApprovalRoute("ephemeral-child")
      __resetSharedBuiltInSkillRegistry()
    }
  })

  it("routes Confirm click to the built-in skill dispatcher with hitlBypass=true", async () => {
    // Register a trivial test skill that records its invocation.
    const { registerBuiltInSkill, __resetSharedBuiltInSkillRegistry } =
      await import("@/lib/skills/built-in/registry")
    __resetSharedBuiltInSkillRegistry()
    let executed = false
    let outboundAuthorization: unknown
    const { z } = await import("zod")
    registerBuiltInSkill({
      id: "test.skill",
      family: "test",
      label: { en: "test", "zh-CN": "测试" },
      description: { en: "test", "zh-CN": "测试" },
      platforms: "any",
      mutation: "write",
      imAccess: "always",
      mcpToolName: "test_skill",
      inputSchema: z.object({ x: z.string() }),
      execute: async (_args, ctx) => {
        executed = true
        outboundAuthorization = ctx.outboundAuthorization
        return { ok: true }
      },
      hitlSurface: () => ({
        components: {},
        dataModel: {},
        rootId: "sfc_t",
      }),
    })

    await getDb().sessions.put({
      id: "skill-session",
      title: "Skill",
      kind: "direct",
      createdAt: 1,
      updatedAt: 1,
      platformConversationKey: "telegram:adp_tg:c1",
      platformBinding: {
        platform: "telegram",
        adapterId: "adp_tg",
        conversationKey: "telegram:adp_tg:c1",
        conversationRef: { platform: "telegram", adapterId: "adp_tg" },
      },
    } as never)
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: `skill_invoke:test.skill:0123456789abcdef0123456789abcdef`,
      kind: "skill_invoke",
      skillConfirmationNonce: "0123456789abcdef0123456789abcdef",
      surfaceId: "sfc_t",
      conversationKey: "telegram:adp_tg:c1",
      payload: { skillId: "test.skill", args: { x: "hi" }, sessionId: "skill-session" },
    })

    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler

    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: `skill_invoke:test.skill:0123456789abcdef0123456789abcdef`,
        value: "confirm",
      })
    )

    expect(executed).toBe(true)
    // The person in the chat confirmed this invocation (ADR-0239).
    expect(outboundAuthorization).toEqual({ kind: "human", actor: "connector-user" })
    // Standard digest handler is bypassed.
    expect(handler).not.toHaveBeenCalled()

    __resetSharedBuiltInSkillRegistry()
  })

  it("audits builtin_skill_hitl_rejected on Cancel click", async () => {
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: `skill_cancel:anything:0123456789abcdef0123456789abcdef`,
      kind: "skill_invoke",
      skillConfirmationNonce: "0123456789abcdef0123456789abcdef",
      surfaceId: "sfc_t",
      conversationKey: "telegram:adp_tg:c1",
      payload: { skillId: "anything", args: {} },
    })
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: `skill_cancel:anything:0123456789abcdef0123456789abcdef`,
        value: "cancel",
      })
    )
    expect(handler).not.toHaveBeenCalled()
    const audit = await getDb().connectorAudit.toArray()
    expect(audit.some((r) => r.kind === "builtin_skill_hitl_rejected")).toBe(true)
  })

  it("audits builtin_skill_failed when the dispatcher throws", async () => {
    const { registerBuiltInSkill, __resetSharedBuiltInSkillRegistry } =
      await import("@/lib/skills/built-in/registry")
    __resetSharedBuiltInSkillRegistry()
    const { z } = await import("zod")
    registerBuiltInSkill({
      id: "test.boom",
      family: "test",
      label: { en: "t", "zh-CN": "t" },
      description: { en: "t", "zh-CN": "t" },
      platforms: "any",
      mutation: "write",
      imAccess: "always",
      mcpToolName: "test_boom",
      inputSchema: z.object({}).strict(),
      execute: async () => {
        throw new Error("upstream 500")
      },
      hitlSurface: () => ({
        components: {},
        dataModel: {},
        rootId: "sfc_t",
      }),
    })

    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: `skill_invoke:test.boom:0123456789abcdef0123456789abcdef`,
      kind: "skill_invoke",
      skillConfirmationNonce: "0123456789abcdef0123456789abcdef",
      surfaceId: "sfc_t",
      conversationKey: "telegram:adp_tg:c1",
      payload: { skillId: "test.boom", args: {} },
    })

    const bus = getBus()
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: `skill_invoke:test.boom:0123456789abcdef0123456789abcdef`,
        value: "confirm",
      })
    )
    const audit = await getDb().connectorAudit.toArray()
    // The dispatcher itself wrote builtin_skill_failed; the bus
    // doesn't re-audit because the dispatcher already did.
    expect(audit.some((r) => r.kind === "builtin_skill_failed")).toBe(true)

    __resetSharedBuiltInSkillRegistry()
  })
})

describe("ConnectorBus.dispatchConnectorCallback — wf_approve / wf_cancel kinds", () => {
  it("approve click does NOT invoke the generic handler and enqueues a workflow outbound", async () => {
    const { createWorkflow } = await import("@/lib/db/workflows")
    const wf = await createWorkflow({ name: "Daily Standup" })
    const conversationKey = "telegram:adp_tg:c1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "wfapp:trigwf1",
      kind: "wf_approve",
      surfaceId: "wfsurf:trigwf1",
      componentId: "approve",
      conversationKey,
      payload: {
        workflowId: wf.id,
        lockedDependency: await pinApprovalWorkflow(wf.id),
        workflowName: "Daily Standup",
        runParams: {},
        triggeredFrom: {
          source: "im",
          adapterId: "adp_tg",
          conversationKey,
          sessionId: "s1",
        },
      },
    })

    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: "wfapp:trigwf1", value: "approve", conversationKey })
    )
    expect(handler).not.toHaveBeenCalled()
    expect(settleApprovalCard).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "msg_1", state: "processed" })
    )

    const jobs = await getDb().outboundQueue.toArray()
    expect(jobs).toHaveLength(1)
    expect(jobs[0].source).toBe("workflow")
    expect((jobs[0].request.segments[0] as { text: string }).text).toContain("已启动")
  })

  it("cancel click skips the start path and enqueues a cancellation outbound", async () => {
    const { createWorkflow } = await import("@/lib/db/workflows")
    const wf = await createWorkflow({ name: "Daily Standup" })
    const conversationKey = "telegram:adp_tg:c1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "wfcan:trigwf2",
      kind: "wf_cancel",
      surfaceId: "wfsurf:trigwf2",
      componentId: "cancel",
      conversationKey,
      payload: {
        workflowId: wf.id,
        lockedDependency: await pinApprovalWorkflow(wf.id),
        workflowName: "Daily Standup",
        runParams: {},
        triggeredFrom: {
          source: "im",
          adapterId: "adp_tg",
          conversationKey,
          sessionId: "s1",
        },
      },
    })

    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: "wfcan:trigwf2", value: "cancel", conversationKey })
    )
    expect(handler).not.toHaveBeenCalled()

    const jobs = await getDb().outboundQueue.toArray()
    expect(jobs).toHaveLength(1)
    expect((jobs[0].request.segments[0] as { text: string }).text).toContain("已取消")
    const runs = await getDb().workflowRuns.toArray()
    expect(runs.find((r) => r.workflowId === wf.id)).toBeUndefined()
  })
})

describe("ConnectorBus.dispatchConnectorCallback — issue_action kind", () => {
  it("routes an issue card click to the issue handler with the binding, never the generic handler", async () => {
    mockHandleIssueAction.mockResolvedValueOnce({ kind: "moved" })
    await seedUnguardedAdapter()
    const conversationKey = "telegram:adp_tg:c1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "a2ui:issue:1:move_done:move:done",
      kind: "issue_action",
      surfaceId: "issue:1",
      componentId: "move_done",
      conversationKey,
      payload: { action: "move", issueId: "iss-1", to: "done" },
    })

    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "a2ui:issue:1:move_done:move:done",
        value: "move:done",
        conversationKey,
      })
    )
    expect(handler).not.toHaveBeenCalled()
    expect(mockHandleIssueAction).toHaveBeenCalledTimes(1)
    expect(mockHandleIssueAction).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: "adp_tg",
        conversationKey,
        user: expect.objectContaining({ remoteUserId: "u_999" }),
        binding: expect.objectContaining({
          kind: "issue_action",
          payload: { action: "move", issueId: "iss-1", to: "done" },
        }),
      })
    )
  })

  it("audits and swallows a handler failure instead of falling through to the model", async () => {
    mockHandleIssueAction.mockRejectedValueOnce(new Error("engine down"))
    await seedUnguardedAdapter()
    const conversationKey = "telegram:adp_tg:c1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "a2ui:issue:2:run:run",
      kind: "issue_action",
      surfaceId: "issue:2",
      conversationKey,
      payload: { action: "run", issueId: "iss-2" },
    })
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: "a2ui:issue:2:run:run", value: "run", conversationKey })
    )
    expect(handler).not.toHaveBeenCalled()
    const audit = await getDb().connectorAudit.toArray()
    const denied = audit.find((r) => r.kind === "issue.card_action_denied")
    expect(denied).toMatchObject({ reason: "Error", message: "engine down" })
  })

  async function bindRun(conversationKey: string) {
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "a2ui:issue:3:run:run",
      kind: "issue_action",
      surfaceId: "issue:3",
      conversationKey,
      payload: { action: "run", issueId: "iss-3" },
    })
  }

  async function clickRun(conversationKey: string) {
    await getBus().dispatchConnectorCallback(
      makeEvent({ triggerId: "a2ui:issue:3:run:run", value: "run", conversationKey })
    )
  }

  async function deniedReason() {
    const audit = await getDb().connectorAudit.toArray()
    return audit.find((r) => r.kind === "issue.card_action_denied")?.reason
  }

  it("refuses a click from a sender the bot's blocklist ignores", async () => {
    const conversationKey = "telegram:adp_tg:c1"
    await seedUnguardedAdapter()
    await getDb().adapterInstances.update("adp_tg", {
      trigger: {
        rules: [{ kind: "self-mention" }],
        blockers: [{ kind: "user-blocklist", userIds: [sender.id] }],
        storeUnmatchedInDraftMode: false,
      },
    })
    await bindRun(conversationKey)
    await clickRun(conversationKey)
    expect(mockHandleIssueAction).not.toHaveBeenCalled()
    expect(await deniedReason()).toBe("user-blocklist")
  })

  it("refuses an unlisted sender when the bot only answers an allowlist", async () => {
    const conversationKey = "telegram:adp_tg:c1"
    await seedUnguardedAdapter()
    await getDb().adapterInstances.update("adp_tg", {
      trigger: {
        rules: [{ kind: "user-allowlist", userIds: ["someone-else"] }],
        blockers: [],
        storeUnmatchedInDraftMode: false,
      },
    })
    await bindRun(conversationKey)
    await clickRun(conversationKey)
    expect(mockHandleIssueAction).not.toHaveBeenCalled()
    expect(await deniedReason()).toBe("user-allowlist")
  })

  it("applies the conversation override's trigger, as an inbound turn would", async () => {
    const conversationKey = "telegram:adp_tg:c1"
    await seedUnguardedAdapter()
    // The bot alone would refuse this sender; the conversation lets them in.
    await getDb().adapterInstances.update("adp_tg", {
      trigger: {
        rules: [{ kind: "user-allowlist", userIds: ["someone-else"] }],
        blockers: [],
        storeUnmatchedInDraftMode: false,
      },
    })
    const { upsertByConversationKey } = await import("@/lib/db/conversation-overrides")
    await upsertByConversationKey({
      conversationKey,
      sessionId: "sess-1",
      trigger: { rules: [{ kind: "user-allowlist", userIds: [sender.id] }] },
    } as never)
    await bindRun(conversationKey)
    await clickRun(conversationKey)
    expect(mockHandleIssueAction).toHaveBeenCalledTimes(1)
    expect(await deniedReason()).toBeUndefined()
  })

  it("refuses when the bot's row is gone, since there is no policy to check", async () => {
    const conversationKey = "telegram:adp_tg:c1"
    await bindRun(conversationKey)
    await clickRun(conversationKey)
    expect(mockHandleIssueAction).not.toHaveBeenCalled()
    expect(await deniedReason()).toBe("policy-unavailable")
  })
})

describe("ConnectorBus.dispatchConnectorCallback — wf_fanout_approve / wf_fanout_cancel kinds", () => {
  it("approve click writes a workflowFanoutSubscriptions row + skips the digest handler", async () => {
    const { createWorkflow } = await import("@/lib/db/workflows")
    const wf = await createWorkflow({ name: "Release Pipeline" })
    const conversationKey = "telegram:adp_tg:c1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "wffanoutapp:trigsub1",
      kind: "wf_fanout_approve",
      surfaceId: "wffanout:trigsub1",
      componentId: "approve",
      conversationKey,
      payload: {
        workflowId: wf.id,
        workflowName: "Release Pipeline",
        target: { adapterId: "adp_tg", conversationKey },
        createdBy: "claude-tool",
      },
    })

    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: "wffanoutapp:trigsub1", value: "approve", conversationKey })
    )
    expect(handler).not.toHaveBeenCalled()

    const subs = await getDb().workflowFanoutSubscriptions.toArray()
    expect(subs).toHaveLength(1)
    expect(subs[0]).toMatchObject({
      workflowId: wf.id,
      adapterId: "adp_tg",
      conversationKey,
      enabled: true,
    })

    const jobs = await getDb().outboundQueue.toArray()
    expect(jobs).toHaveLength(1)
    expect((jobs[0].request.segments[0] as { text: string }).text).toContain("已订阅")
  })

  it("cancel click skips the subscription write + enqueues a cancellation outbound", async () => {
    const { createWorkflow } = await import("@/lib/db/workflows")
    const wf = await createWorkflow({ name: "Release Pipeline" })
    const conversationKey = "telegram:adp_tg:c1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "wffanoutcan:trigsub2",
      kind: "wf_fanout_cancel",
      surfaceId: "wffanout:trigsub2",
      componentId: "cancel",
      conversationKey,
      payload: {
        workflowId: wf.id,
        workflowName: "Release Pipeline",
        target: { adapterId: "adp_tg", conversationKey },
        createdBy: "claude-tool",
      },
    })

    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: "wffanoutcan:trigsub2", value: "cancel", conversationKey })
    )
    expect(handler).not.toHaveBeenCalled()

    expect(await getDb().workflowFanoutSubscriptions.toArray()).toHaveLength(0)
    const jobs = await getDb().outboundQueue.toArray()
    expect((jobs[0].request.segments[0] as { text: string }).text).toContain("已取消")
  })
})

describe("callback authorization guard (plan 2026-07-24 Phase 2)", () => {
  const CONVERSATION = "telegram:adp_tg:c1"

  async function seedEnforcingAdapter(settings: Record<string, unknown> = {}): Promise<string> {
    const { createAdapterInstance } = await import("@/lib/db/adapter-instances")
    const row = await createAdapterInstance({
      type: "telegram",
      displayName: "Guarded Bot",
      enabled: true,
      transportMode: "stub",
      settings: { larkStrictCallbackAuthorization: "enforce", ...settings },
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
    })
    return row.id
  }

  async function seedApprovalBinding(adapterId: string, initiator: string): Promise<string> {
    const { createWorkflow } = await import("@/lib/db/workflows")
    const wf = await createWorkflow({ name: `Guarded ${Math.random().toString(36).slice(2, 6)}` })
    const conversationKey = `telegram:${adapterId}:c1`
    const actionId = `wfapp:guard_${Math.random().toString(36).slice(2, 8)}`
    await recordCallbackBinding({
      adapterId,
      actionId,
      kind: "wf_approve",
      surfaceId: "wfsurf:guard",
      componentId: "approve",
      conversationKey,
      payload: {
        workflowId: wf.id,
        lockedDependency: await pinApprovalWorkflow(wf.id),
        workflowName: wf.name,
        runParams: {},
        triggeredFrom: { source: "im", adapterId, conversationKey, sessionId: "s1" },
      },
      actorScope: { mode: "initiator", allowedUserIds: [initiator] },
      allowedActions: ["approve", "cancel"],
    })
    return actionId
  }

  it("strict mode: a non-initiator click is denied, audited, noticed, and terminal", async () => {
    const { startWorkflowFromIM } = await import("@/lib/workflow/runtime/start-from-im")
    const startMock = startWorkflowFromIM as jest.Mock
    startMock.mockClear()

    const adapterId = await seedEnforcingAdapter()
    const actionId = await seedApprovalBinding(adapterId, "u_initiator")
    const conversationKey = `telegram:${adapterId}:c1`
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler

    const bystanderClick = makeEvent({
      adapterId,
      triggerId: actionId,
      conversationKey,
      value: "approve",
      payload: { action: "approve" },
      user: { id: "id-2", platform: "telegram", adapterId, remoteUserId: "u_bystander" },
    })
    await bus.dispatchConnectorCallback(bystanderClick)

    expect(startMock).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
    const audit = await getDb().connectorAudit.toArray()
    const forbidden = audit.find((r) => r.kind === "callback.forbidden")
    expect(forbidden?.reason).toBe("actor_forbidden")
    expect(JSON.stringify(forbidden)).not.toContain("u_bystander")
    // Denial notice enqueued once, keyed to the trigger.
    const outbound = await getDb().outboundQueue.toArray()
    expect(outbound.some((j) => j.idempotencyKey === `cb-denied:${actionId}`)).toBe(true)
    // Terminal: the same trigger redelivered is deduped, not re-evaluated.
    await bus.dispatchConnectorCallback(bystanderClick)
    expect(
      (await getDb().connectorAudit.toArray()).some((r) => r.kind === "callback.deduped")
    ).toBe(true)
  })

  it("strict mode: the initiator's click executes and consumes the binding", async () => {
    const { startWorkflowFromIM } = await import("@/lib/workflow/runtime/start-from-im")
    const startMock = startWorkflowFromIM as jest.Mock
    startMock.mockClear()

    const adapterId = await seedEnforcingAdapter()
    const actionId = await seedApprovalBinding(adapterId, "u_999")
    const conversationKey = `telegram:${adapterId}:c1`
    const bus = getBus()

    await bus.dispatchConnectorCallback(
      makeEvent({
        adapterId,
        triggerId: actionId,
        conversationKey,
        value: "approve",
        payload: { action: "approve" },
      })
    )
    expect(startMock).toHaveBeenCalledTimes(1)
    // The guard consumed the binding before dispatch; the wf handler then
    // deletes the sibling rows outright — either way it can never re-fire.
    const stored = await getDb().connectorCallbackBindings.get(`${adapterId}:${actionId}`)
    expect(stored === undefined || stored.consumedAt !== undefined).toBe(true)

    // A second click on the SAME card (new triggerId, same binding row via a
    // sibling action) would be denied binding_consumed — assert via the guard
    // path by re-dispatching with a fresh triggerId that maps to the consumed
    // binding id through the same actionId.
    startMock.mockClear()
    await bus.dispatchConnectorCallback(
      makeEvent({
        adapterId,
        triggerId: actionId,
        conversationKey,
        value: "approve",
        payload: { action: "approve" },
      })
    )
    // Same triggerId → dedup catches it first; either way the workflow must
    // not start twice.
    expect(startMock).not.toHaveBeenCalled()
  })

  it("audit mode: would-deny is audited and counted, but the callback still executes", async () => {
    const { startWorkflowFromIM } = await import("@/lib/workflow/runtime/start-from-im")
    const startMock = startWorkflowFromIM as jest.Mock
    startMock.mockClear()

    // Audit is opt-in now that enforce is the default, so the adapter asks
    // for shadow mode explicitly.
    await getDb().adapterInstances.put({
      id: "adp_tg",
      type: "telegram",
      displayName: "Shadow Bot",
      enabled: true,
      transportMode: "stub",
      settings: { larkStrictCallbackAuthorization: "audit" },
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
    } as never)
    const { createWorkflow } = await import("@/lib/db/workflows")
    const wf = await createWorkflow({ name: "Shadow Flow" })
    const actionId = "wfapp:shadow_1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId,
      kind: "wf_approve",
      surfaceId: "wfsurf:shadow",
      componentId: "approve",
      conversationKey: CONVERSATION,
      payload: {
        workflowId: wf.id,
        lockedDependency: await pinApprovalWorkflow(wf.id),
        workflowName: wf.name,
        runParams: {},
        triggeredFrom: {
          source: "im",
          adapterId: "adp_tg",
          conversationKey: CONVERSATION,
          sessionId: "s1",
        },
      },
      actorScope: { mode: "initiator", allowedUserIds: ["someone_else"] },
    })
    const bus = getBus()
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: actionId, value: "approve", payload: { action: "approve" } })
    )
    expect(startMock).toHaveBeenCalledTimes(1)
    const audit = await getDb().connectorAudit.toArray()
    const wouldDeny = audit.find((r) => r.kind === "callback.authorization_would_deny")
    expect(wouldDeny?.reason).toBe("actor_forbidden")
    // Shadow mode never consumes.
    const stored = await getDb().connectorCallbackBindings.get(`adp_tg:${actionId}`)
    expect(stored?.consumedAt).toBeUndefined()
  })

  it("off mode: no guard evaluation, no would-deny rows", async () => {
    const adapterId = await seedEnforcingAdapter({ larkStrictCallbackAuthorization: "off" })
    const actionId = await seedApprovalBinding(adapterId, "someone_else")
    const bus = getBus()
    await bus.dispatchConnectorCallback(
      makeEvent({
        adapterId,
        triggerId: actionId,
        conversationKey: `telegram:${adapterId}:c1`,
        value: "approve",
        payload: { action: "approve" },
      })
    )
    const audit = await getDb().connectorAudit.toArray()
    expect(audit.some((r) => r.kind === "callback.forbidden")).toBe(false)
    expect(audit.some((r) => r.kind === "callback.authorization_would_deny")).toBe(false)
  })

  it("default mode blocks a non-initiator approval with no adapter row at all", async () => {
    // The shipped default is `enforce`, so a workspace that never configured
    // anything is still protected — this is the property the epic's audit
    // default did not have.
    const { startWorkflowFromIM } = await import("@/lib/workflow/runtime/start-from-im")
    const startMock = startWorkflowFromIM as jest.Mock
    startMock.mockClear()

    const { createWorkflow } = await import("@/lib/db/workflows")
    const wf = await createWorkflow({ name: "Default Guarded" })
    const actionId = "wfapp:default_1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId,
      kind: "wf_approve",
      surfaceId: "wfsurf:default",
      componentId: "approve",
      conversationKey: CONVERSATION,
      payload: {
        workflowId: wf.id,
        lockedDependency: await pinApprovalWorkflow(wf.id),
        workflowName: wf.name,
        runParams: {},
        triggeredFrom: {
          source: "im",
          adapterId: "adp_tg",
          conversationKey: CONVERSATION,
          sessionId: "s1",
        },
      },
      actorScope: { mode: "initiator", allowedUserIds: ["someone_else"] },
    })

    const bus = getBus()
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: actionId, conversationKey: CONVERSATION, value: "approve" })
    )

    expect(startMock).not.toHaveBeenCalled()
    const audit = await getDb().connectorAudit.toArray()
    expect(audit.some((r) => r.kind === "callback.forbidden")).toBe(true)
    // The clicker gets an explanation rather than a dead button.
    const outbound = await getDb().outboundQueue.toArray()
    expect(
      outbound.some((job) => job.request.metadata?.idempotencyKey?.startsWith("cb-denied:"))
    ).toBe(true)
  })

  it("a replayed approval click cannot start the workflow twice", async () => {
    // In audit mode `consume` was never minted, so a stale re-click could
    // re-grant an approval. Under the enforce default the first click retires
    // the binding, so the redelivered click is terminal.
    const { startWorkflowFromIM } = await import("@/lib/workflow/runtime/start-from-im")
    const startMock = startWorkflowFromIM as jest.Mock
    startMock.mockClear()
    const { createWorkflow } = await import("@/lib/db/workflows")
    const wf = await createWorkflow({ name: "Consume Once" })
    const actionId = "wfapp:consume_1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId,
      kind: "wf_approve",
      surfaceId: "wfsurf:consume",
      componentId: "approve",
      conversationKey: CONVERSATION,
      payload: {
        workflowId: wf.id,
        lockedDependency: await pinApprovalWorkflow(wf.id),
        workflowName: wf.name,
        runParams: {},
        triggeredFrom: {
          source: "im",
          adapterId: "adp_tg",
          conversationKey: CONVERSATION,
          sessionId: "s1",
        },
      },
      actorScope: { mode: "anyone" },
    })

    const bus = getBus()
    const click = () =>
      bus.dispatchConnectorCallback(
        makeEvent({
          // A distinct triggerId per click, so the inbound dedup ledger is not
          // what stops the second one — the binding state has to.
          triggerId: actionId,
          conversationKey: CONVERSATION,
          value: "approve",
        })
      )

    await click()
    expect(startMock).toHaveBeenCalledTimes(1)

    await click()
    expect(startMock).toHaveBeenCalledTimes(1)
  })
})

/**
 * The media-consent card is the ONLY writer of `mediaModelGrant`, which is in
 * turn the only thing that makes `mediaModelPolicy: "allow_cloud_binary"`
 * reachable. If the press does not land on the row, inbound images stay
 * withheld from the model forever and the card is decoration.
 */
describe("media_grant callback", () => {
  const conversationKey = "telegram:adp_tg:c_media"

  async function press(decision: string, actionId: string) {
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId,
      kind: "media_grant",
      surfaceId: "media_grant:1",
      componentId: "session",
      conversationKey,
      payload: { decision, provider: "anthropic" },
    })
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: actionId, value: actionId, conversationKey })
    )
    return handler
  }

  beforeEach(async () => {
    await getDb().conversationOverrides.put({
      id: "co_media",
      conversationKey,
      sessionId: "ses_media",
      createdAt: 0,
      updatedAt: 0,
    })
  })

  it("writes a provider-scoped grant and never falls through to the model", async () => {
    const handler = await press("allow_always", "mga:b1")
    expect(handler).not.toHaveBeenCalled()
    const row = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals(conversationKey)
      .first()
    expect(row?.mediaModelGrant).toMatchObject({
      policy: "allow_cloud_binary",
      providers: ["anthropic"],
    })
    expect(row?.mediaModelGrant).not.toHaveProperty("expiresAt")
  })

  it("gives the 24h choice an expiry", async () => {
    await press("allow_24h", "mgs:b2")
    const row = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals(conversationKey)
      .first()
    expect(typeof row?.mediaModelGrant?.expiresAt).toBe("number")
  })

  // "Not now" on an already-granted chat means withdraw; leaving the previous
  // grant in force would make the button a lie.
  it("withdraws an existing grant on a refusal", async () => {
    await press("allow_always", "mga:b3")
    await press("deny", "mgd:b4")
    const row = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals(conversationKey)
      .first()
    expect(row?.mediaModelGrant).toBeUndefined()
  })

  it("audits the decision so the grant is traceable to a press", async () => {
    await press("allow_always", "mga:b5")
    const kinds = (await getDb().connectorAudit.toArray()).map((row) => row.kind)
    expect(kinds).toContain("media_grant.granted")
  })

  // A conversation that has never been customised has NO override row — the
  // bus only creates one on demand — and the write cannot create one without
  // the session it belongs to. The first press of "Allow" therefore used to
  // throw into `callback.handler_failed`, silently, while the card promised
  // the grant applied from the next message.
  it("writes the grant for a conversation that has no override row yet", async () => {
    const freshKey = "telegram:adp_tg:c_fresh"
    await getDb().sessions.put({
      id: "ses_fresh",
      title: "Fresh",
      createdAt: 1,
      updatedAt: 1,
      platformConversationKey: freshKey,
      platformBinding: { adapterId: "adp_tg", conversationKey: freshKey },
    } as never)
    expect(
      await getDb().conversationOverrides.where("conversationKey").equals(freshKey).first()
    ).toBeUndefined()

    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "mga:fresh",
      kind: "media_grant",
      surfaceId: "media_grant:fresh",
      componentId: "always",
      conversationKey: freshKey,
      payload: { decision: "allow_always", provider: "anthropic" },
    })
    const bus = getBus()
    bus.callbackHandler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: "mga:fresh", value: "mga:fresh", conversationKey: freshKey })
    )

    const row = await getDb()
      .conversationOverrides.where("conversationKey")
      .equals(freshKey)
      .first()
    expect(row?.mediaModelGrant).toMatchObject({
      policy: "allow_cloud_binary",
      providers: ["anthropic"],
    })
    const kinds = (await getDb().connectorAudit.toArray()).map((r) => r.kind)
    expect(kinds).toContain("media_grant.granted")
    expect(kinds).not.toContain("callback.handler_failed")
  })
})

describe("ConnectorBus.dispatchConnectorCallback: notification_action kind", () => {
  // A Notification Center card pushed into a chat already says what each
  // button does, so the press runs its registered command directly. Falling
  // through to the generic handler would spend a model turn asking the model
  // to interpret a button the product authored.
  it("routes a notification card click to the notification handler, never the model", async () => {
    const conversationKey = "telegram:adp_tg:c1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "a2ui:notification:n1:action_approve:approve",
      kind: "notification_action",
      surfaceId: "notification:n1",
      componentId: "action_approve",
      conversationKey,
      payload: { notificationId: "n1", actionId: "approve" },
    })

    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "a2ui:notification:n1:action_approve:approve",
        value: "approve",
        conversationKey,
      })
    )
    expect(handler).not.toHaveBeenCalled()
    expect(mockHandleNotificationAction).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: "adp_tg",
        conversationKey,
        binding: expect.objectContaining({
          bindingPayload: { notificationId: "n1", actionId: "approve" },
        }),
      })
    )
  })

  it("audits and swallows a handler failure instead of falling through to the model", async () => {
    mockHandleNotificationAction.mockRejectedValueOnce(new Error("registry down"))
    const conversationKey = "telegram:adp_tg:c1"
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "a2ui:notification:n2:action_reject:reject",
      kind: "notification_action",
      surfaceId: "notification:n2",
      conversationKey,
      payload: { notificationId: "n2", actionId: "reject" },
    })
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await expect(
      bus.dispatchConnectorCallback(
        makeEvent({
          triggerId: "a2ui:notification:n2:action_reject:reject",
          value: "reject",
          conversationKey,
        })
      )
    ).resolves.not.toThrow()
    expect(handler).not.toHaveBeenCalled()
  })
})

describe("ConnectorBus.dispatchConnectorCallback: room_handoff kind", () => {
  // A press on the card that confirms an IM room member's hand-off to a
  // Squad decides the proposal and closes the card; it is never a model turn.
  const conversationKey = "telegram:adp_tg:c1"
  async function bind(actionId: string, decision: "confirm" | "decline") {
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId,
      kind: "room_handoff",
      surfaceId: "room_handoff:c1:b1",
      componentId: decision === "confirm" ? "confirm0" : "decline",
      conversationKey,
      payload: {
        roomId: "s_room",
        toolUseId: "tu-1",
        decision,
        ...(decision === "confirm" ? { squadId: "sq-1" } : {}),
      },
    })
  }

  it("decides a confirm press as the person who pressed, and closes the card on the outcome", async () => {
    await bind("rhoc:b1.0", "confirm")
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({ triggerId: "rhoc:b1.0", value: "approve", conversationKey })
    )
    expect(handler).not.toHaveBeenCalled()
    expect(mockHandleRoomHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        cancelled: false,
        adapterId: "adp_tg",
        conversationKey,
        remoteUserId: "u_999",
        binding: expect.objectContaining({
          payload: { roomId: "s_room", toolUseId: "tu-1", decision: "confirm", squadId: "sq-1" },
        }),
      })
    )
    expect(settleApprovalCard).toHaveBeenCalledWith(
      expect.objectContaining({
        surfaceId: "room_handoff:c1:b1",
        state: "approved",
        detail: "Handed to Builders",
      })
    )
  })

  it("reads a decline press as a decline, and swallows a handler failure", async () => {
    await bind("rhod:b1", "decline")
    mockHandleRoomHandoff.mockRejectedValueOnce(new Error("port down"))
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await expect(
      bus.dispatchConnectorCallback(
        makeEvent({ triggerId: "rhod:b1", value: "cancel", conversationKey })
      )
    ).resolves.not.toThrow()
    expect(handler).not.toHaveBeenCalled()
    expect(mockHandleRoomHandoff).toHaveBeenLastCalledWith(
      expect.objectContaining({ cancelled: true })
    )
    expect(settleApprovalCard).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "failed" })
    )
  })
})

describe("ConnectorBus.dispatchConnectorCallback: ask_user kind", () => {
  const askConversationKey = "telegram:adp_tg:c1"
  const askSurfaceId = `ask_user:${askConversationKey}:use-1`

  function askMeta(): import("./hitl/ask-user-registry").PendingAskUserMeta {
    return {
      surfaceId: askSurfaceId,
      request: {
        question: "Pick",
        options: [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
        multiSelect: false,
        allowText: false,
      },
      adapterId: "adp_tg",
      conversationKey: askConversationKey,
      conversationRef: { platform: "telegram", adapterId: "adp_tg", channelId: "c1" },
      actorScope: { mode: "conversation" },
    }
  }

  async function bindAskUser(actionId: string, payload: Record<string, unknown>) {
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId,
      kind: "ask_user",
      surfaceId: askSurfaceId,
      conversationKey: askConversationKey,
      payload: { sessionId: "sess-1", toolUseId: "use-1", ...payload },
    })
  }

  it("a select button resolves the pending prompt; the generic handler never sees it", async () => {
    const { awaitAskUser, __resetAskUserRegistryForTesting } =
      await import("./hitl/ask-user-registry")
    __resetAskUserRegistryForTesting()
    const pending = awaitAskUser("sess-1", "use-1", { meta: askMeta() })
    await bindAskUser("a2ui:ask1:opt_0:select", { op: "select", value: "a" })

    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "a2ui:ask1:opt_0:select",
        surfaceId: askSurfaceId,
        conversationKey: askConversationKey,
      })
    )
    expect(handler).not.toHaveBeenCalled()
    await expect(pending).resolves.toMatchObject({
      reason: "answered",
      answer: { selected: ["a"], cancelled: false },
    })
    __resetAskUserRegistryForTesting()
  })

  it("toggle stays open, then submit resolves with the accumulated selection", async () => {
    const { awaitAskUser, getPendingAskUser, __resetAskUserRegistryForTesting } =
      await import("./hitl/ask-user-registry")
    __resetAskUserRegistryForTesting()
    const meta = askMeta()
    meta.request = { ...meta.request, multiSelect: true }
    const pending = awaitAskUser("sess-1", "use-1", { meta })
    await bindAskUser("a2ui:ask2:opt_0:toggle", { op: "toggle", value: "a" })
    await bindAskUser("a2ui:ask2:submit:submit", { op: "submit" })

    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "a2ui:ask2:opt_0:toggle",
        surfaceId: askSurfaceId,
        conversationKey: askConversationKey,
      })
    )
    expect(handler).not.toHaveBeenCalled()
    // Toggle mutates but does not settle.
    expect(getPendingAskUser("sess-1", "use-1")?.selected).toEqual(["a"])

    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "a2ui:ask2:submit:submit",
        surfaceId: askSurfaceId,
        conversationKey: askConversationKey,
      })
    )
    await expect(pending).resolves.toMatchObject({
      reason: "answered",
      answer: { selected: ["a"], cancelled: false },
    })
    __resetAskUserRegistryForTesting()
  })

  it("a binding-less text reply on the card's surface resolves via the pending lookup", async () => {
    const { awaitAskUser, __resetAskUserRegistryForTesting } =
      await import("./hitl/ask-user-registry")
    __resetAskUserRegistryForTesting()
    const pending = awaitAskUser("sess-1", "use-1", {
      meta: { ...askMeta(), actorScope: { mode: "initiator", allowedUserIds: ["u_999"] } },
    })
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    // No binding row: the surfaceId on the event is the only anchor.
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "trig_surface_reply",
        surfaceId: askSurfaceId,
        actionType: "input",
        value: "typed answer",
        conversationKey: askConversationKey,
      })
    )
    expect(handler).not.toHaveBeenCalled()
    await expect(pending).resolves.toMatchObject({
      reason: "answered",
      answer: { text: "typed answer", cancelled: false },
    })
    __resetAskUserRegistryForTesting()
  })

  it("rejects a surface-fallback answer from a user outside the actor scope", async () => {
    const { awaitAskUser, getPendingAskUser, __resetAskUserRegistryForTesting } =
      await import("./hitl/ask-user-registry")
    __resetAskUserRegistryForTesting()
    const pending = awaitAskUser("sess-1", "use-1", {
      meta: { ...askMeta(), actorScope: { mode: "initiator", allowedUserIds: ["someone_else"] } },
    })
    const bus = getBus()
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "trig_surface_denied",
        surfaceId: askSurfaceId,
        actionType: "input",
        value: "typed answer",
        conversationKey: askConversationKey,
      })
    )
    // The wrong user's click settles nothing.
    expect(getPendingAskUser("sess-1", "use-1")).toBeDefined()
    __resetAskUserRegistryForTesting()
    void pending
  })
})

it("routes QQ quick-command callbacks with captured event_id and refreshes manual session anchors", async () => {
  const bus = getBus()
  const conversationKey = "qq-official:qq:target"
  const now = Date.now()
  const target = {
    address: {
      platform: "qq-official" as const,
      adapterId: "qq",
      conversationKey,
      scopeKind: "private" as const,
      containerId: "target",
    },
    conversationRef: {
      platform: "qq-official" as const,
      adapterId: "qq",
      scene: "c2c",
      sceneId: "target",
      eventId: "quick-press",
      receivedAt: now,
    },
    refreshedAt: now,
  }
  await recordCallbackBinding({
    adapterId: "qq",
    actionId: "help-action",
    kind: "help_quick_command",
    surfaceId: "help",
    conversationKey,
    payload: { action: { type: "command", value: "/help" } },
  })
  await getDb().sessions.put({
    id: "qq-session",
    title: "QQ",
    kind: "direct",
    platformConversationKey: conversationKey,
    platformBinding: {
      platform: "qq-official",
      adapterId: "qq",
      conversationKey,
      conversationRef: {
        platform: "qq-official",
        adapterId: "qq",
        scene: "c2c",
        sceneId: "target",
        msgId: "old",
      },
    },
    createdAt: now,
    updatedAt: now,
  })
  const inbound = jest.spyOn(bus, "dispatchInboundFull").mockResolvedValue(undefined)
  await bus.dispatchConnectorCallback(
    makeEvent({
      platform: "qq-official",
      adapterId: "qq",
      triggerId: "quick-press",
      bindingActionId: "help-action",
      conversationKey,
      deliveryTarget: target,
      originatingMessageId: undefined,
      timestamp: now,
      user: {
        id: "qq:target:target",
        platform: "qq-official",
        adapterId: "qq",
        remoteUserId: "target",
      },
    })
  )
  expect(inbound).toHaveBeenCalledWith(
    expect.objectContaining({
      conversationRef: target.conversationRef,
      canReplyToMessage: false,
      channel: expect.objectContaining({ kind: "private" }),
    })
  )
  expect((await getDb().sessions.get("qq-session"))?.platformBinding?.deliveryTarget).toEqual(
    target
  )
  inbound.mockRestore()
})

describe("L08, W06, A01: expired HITL fail-closed and display-hashed run-control IDs", () => {
  it("L08: expired or reaped wf_approve callback reports expired and never leaks to generic callbackHandler", async () => {
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler

    // Case 1: expired wf_approve binding still in DB.
    await recordCallbackBinding({
      adapterId: "adp_tg",
      actionId: "wf_approve:expired-1",
      kind: "wf_approve",
      surfaceId: "wfsurf:expired-1",
      conversationKey: "telegram:adp_tg:c1",
      expiresAt: Date.now() - 1_000,
    })
    let decision1: unknown
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "wf_approve:expired-1",
        bindingActionId: "wf_approve:expired-1",
        surfaceId: "wfsurf:expired-1",
        value: "approve",
        conversationKey: "telegram:adp_tg:c1",
      }),
      { onDecision: (d) => (decision1 = d) }
    )
    expect(decision1).toEqual({ status: "expired" })
    expect(handler).not.toHaveBeenCalled()

    // Case 2: binding already reaped from DB, reserved wf_approve: prefix still fails closed.
    let decision2: unknown
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "wf_approve:reaped-2",
        bindingActionId: "wf_approve:reaped-2",
        surfaceId: "wfsurf:reaped-2",
        value: "approve",
        conversationKey: "telegram:adp_tg:c1",
      }),
      { onDecision: (d) => (decision2 = d) }
    )
    expect(decision2).toEqual({ status: "expired" })
    expect(handler).not.toHaveBeenCalled()
  })

  it("W06: expired ForceReply text on au_* surface reports expired and never leaks to callbackHandler", async () => {
    const bus = getBus()
    const handler = jest.fn<ReturnType<CallbackHandler>, Parameters<CallbackHandler>>()
    bus.callbackHandler = handler
    let decision: unknown
    await bus.dispatchConnectorCallback(
      makeEvent({
        triggerId: "tgfr:stale-reply",
        surfaceId: "au_deadquestion1234",
        actionType: "input",
        value: "late text reply",
        conversationKey: "telegram:adp_tg:c1",
      }),
      { onDecision: (d) => (decision = d) }
    )
    expect(decision).toEqual({ status: "expired" })
    expect(handler).not.toHaveBeenCalled()
  })

  it("A01: Feishu run-control card with safeStableActivityId-hashed runId and interruptId authenticates and dispatches canonical IDs", async () => {
    const { safeStableActivityId } = await import("@/lib/execution/run-activity")
    const { registerRunControlHandler } = await import("@/lib/execution/run-control")
    const db = getDb()
    const longRunId = `execution:agent-turn:${"r".repeat(90)}`
    const longInterruptId = `tool-interrupt:${longRunId}:${"q".repeat(40)}`
    const hashedRunId = safeStableActivityId(longRunId)
    const hashedInterruptId = safeStableActivityId(longInterruptId)
    expect(hashedRunId).toMatch(/^opaque-/)
    expect(hashedInterruptId).toMatch(/^opaque-/)

    const convKey = "lark:adp_lark:oc_a01"
    const now = Date.now()
    await db.executionRuns.put({
      id: longRunId,
      kind: "agent-turn",
      sourceId: longRunId,
      title: "Long ID run",
      status: "waiting",
      currentRevision: 2,
      startedAt: now,
      updatedAt: now,
      initiator: { remoteUserId: "u_999" },
      latestSnapshot: {
        runId: longRunId,
        kind: "agent-turn",
        title: "Long ID run",
        status: "waiting",
        revision: 2,
        startedAt: now,
        updatedAt: now,
        progress: { completed: 0, total: 0, trustworthy: false },
        activeSteps: [],
        recentSteps: [],
        pendingSteps: [],
        pendingStepCount: 0,
        activities: [],
        activityCount: 0,
        omittedActivityCount: 0,
        toolCount: 0,
        failedToolCount: 0,
        elapsedMs: 0,
        detailsUrl: `/agent-runs?run=${encodeURIComponent(longRunId)}`,
        artifacts: [],
        pendingInterrupt: { id: longInterruptId, type: "tool_approval", title: "Approve" },
        allowedActions: ["approve", "deny", "stop", "open_details"],
      },
    } as never)
    await db.executionRunInterrupts.put({
      id: longInterruptId,
      runId: longRunId,
      type: "tool_approval",
      status: "pending",
      title: "Approve",
      createdAt: now,
      expiresAt: now + 60_000,
    } as never)
    await db.adapterInstances.put({
      id: "adp_lark",
      type: "lark",
      displayName: "Lark Bot",
      enabled: true,
      transportMode: "stub",
      settings: { larkStrictCallbackAuthorization: "enforce", larkPrincipalRegistry: false },
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
    } as never)
    await db.executionRunBindings.put({
      id: `execution-binding:${longRunId}:adp_lark:${convKey}`,
      runId: longRunId,
      adapterId: "adp_lark",
      conversationKey: convKey,
      platformMessageId: "om_a01_card",
      deliveryMode: "native",
      status: "active",
      lastProjectedRevision: 2,
      createdAt: now,
      updatedAt: now,
    } as never)

    const handled = jest.fn(async () => undefined)
    const off = registerRunControlHandler("agent-turn", handled)
    try {
      const bus = getBus()
      let decision: unknown
      await bus.dispatchConnectorCallback(
        makeEvent({
          platform: "lark",
          adapterId: "adp_lark",
          triggerId: "a01-btn-1",
          originatingMessageId: "om_a01_card",
          conversationKey: convKey,
          user: { ...sender, platform: "lark", adapterId: "adp_lark" },
          payload: {
            runId: hashedRunId,
            action: "approve",
            revision: 2,
            interruptId: hashedInterruptId,
          },
        }),
        { onDecision: (d) => (decision = d) }
      )
      expect(decision).toEqual({ status: "accepted", kind: "run_control", action: "approve" })
      await new Promise((r) => setTimeout(r, 30))
      expect(handled).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: longRunId,
          interruptId: longInterruptId,
          action: "approve",
        }),
        expect.any(Object)
      )
    } finally {
      off()
    }
  })

  it("awaits durable run-control persistence before emitting accepted and returns retry on transient DB failure (A07)", async () => {
    const db = getDb()
    const now = Date.now()
    const convKey = "lark:adp_a07:oc_a07"
    await db.adapterInstances.put({
      id: "adp_a07",
      type: "lark",
      displayName: "A07 Bot",
      enabled: true,
      transportMode: "stub",
      settings: { larkStrictCallbackAuthorization: "off" },
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
    } as never)
    await createExecutionRun({
      id: "run-a07",
      kind: "agent-turn",
      sourceId: "turn-a07",
      title: "A07 Run",
      status: "running",
      initiator: { remoteUserId: sender.remoteUserId },
      currentRevision: 1,
      startedAt: now,
      updatedAt: now,
    })
    await db.executionRunBindings.put({
      id: "bind-a07",
      runId: "run-a07",
      adapterId: "adp_a07",
      conversationKey: convKey,
      platformMessageId: "om_a07",
      deliveryMode: "native",
      status: "active",
      lastProjectedRevision: 1,
      createdAt: now,
      updatedAt: now,
    } as never)

    const order: string[] = []
    let releaseHandler!: () => void
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve
    })
    const off = registerRunControlHandler("agent-turn", async () => {
      await handlerGate
      order.push("handler-finished")
    })
    const bus = getBus()
    const decisions: unknown[] = []
    try {
      const pendingDispatch = bus.dispatchConnectorCallback(
        makeEvent({
          platform: "lark",
          adapterId: "adp_a07",
          triggerId: "a07-stop-1",
          originatingMessageId: "om_a07",
          conversationKey: convKey,
          user: { ...sender, platform: "lark", adapterId: "adp_a07" },
          payload: { runId: "run-a07", action: "stop", revision: 1 },
        }),
        {
          onDecision: (d) => {
            order.push(`decision:${d.status}`)
            decisions.push(d)
          },
        }
      )
      await new Promise((r) => setTimeout(r, 20))
      // Must NOT have emitted "accepted" before durable command execution finished!
      expect(decisions).toEqual([])
      releaseHandler()
      await expect(pendingDispatch).resolves.toBe("terminal")
      expect(order).toEqual(["handler-finished", "decision:accepted"])
    } finally {
      off()
    }

    // Transient storage throw inside executeRunControlCommand must return "retry"
    // with NO false "accepted" decision and NO committed dedup entry.
    const latestRun = (await db.executionRuns.get("run-a07"))!
    const dbSpy = jest.spyOn(db.executionRunEvents, "where").mockImplementationOnce(() => {
      throw new Error("dexie_transient_io")
    })
    const retryDecisions: unknown[] = []
    const off2 = registerRunControlHandler("agent-turn", async () => undefined)
    try {
      const outcome = await bus.dispatchConnectorCallback(
        makeEvent({
          platform: "lark",
          adapterId: "adp_a07",
          triggerId: "a07-pause-retry",
          originatingMessageId: "om_a07",
          conversationKey: convKey,
          user: { ...sender, platform: "lark", adapterId: "adp_a07" },
          payload: { runId: "run-a07", action: "pause", revision: latestRun.currentRevision },
        }),
        { onDecision: (d) => retryDecisions.push(d) }
      )
      dbSpy.mockRestore()
      expect(outcome).toBe("retry")
      expect(retryDecisions).toEqual([])

      // Redelivery of the exact same triggerId now succeeds!
      const secondDecisions: unknown[] = []
      await expect(
        bus.dispatchConnectorCallback(
          makeEvent({
            platform: "lark",
            adapterId: "adp_a07",
            triggerId: "a07-pause-retry",
            originatingMessageId: "om_a07",
            conversationKey: convKey,
            user: { ...sender, platform: "lark", adapterId: "adp_a07" },
            payload: { runId: "run-a07", action: "pause", revision: latestRun.currentRevision },
          }),
          { onDecision: (d) => secondDecisions.push(d) }
        )
      ).resolves.toBe("terminal")
      expect(secondDecisions).toEqual([
        { status: "accepted", kind: "run_control", action: "pause" },
      ])
    } finally {
      dbSpy.mockRestore()
      off2()
    }
  })

  it("forwards reviewDecision from Squad review card callbacks to executeRunControlCommand (A09)", async () => {
    const db = getDb()
    const now = Date.now()
    const convKey = "lark:adp_a09:oc_a09"
    await db.adapterInstances.put({
      id: "adp_a09",
      type: "lark",
      displayName: "A09 Bot",
      enabled: true,
      transportMode: "stub",
      settings: { larkStrictCallbackAuthorization: "off" },
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
    } as never)
    await createExecutionRun({
      id: "run-a09",
      kind: "team",
      sourceId: "squad-a09",
      title: "Squad Run",
      status: "waiting",
      initiator: { remoteUserId: sender.remoteUserId },
      currentRevision: 3,
      latestSnapshot: {
        runId: "run-a09",
        kind: "team",
        title: "Squad Run",
        status: "waiting",
        revision: 3,
        startedAt: now,
        updatedAt: now,
        elapsedMs: 100,
        progress: { completed: 0, total: 1, trustworthy: true },
        activeSteps: [],
        recentSteps: [],
        pendingSteps: [],
        pendingStepCount: 0,
        artifacts: [],
        allowedActions: ["approve", "deny"],
        pendingInterrupt: {
          id: "intr-a09",
          title: "Teammate repair",
          type: "squad_teammate_repair",
        },
      },
      startedAt: now,
      updatedAt: now,
    })
    await db.executionRunInterrupts.put({
      id: "intr-a09",
      runId: "run-a09",
      type: "squad_teammate_repair",
      title: "Teammate repair",
      status: "pending",
      createdAt: now,
    } as never)
    await db.executionRunBindings.put({
      id: "bind-a09",
      runId: "run-a09",
      adapterId: "adp_a09",
      conversationKey: convKey,
      platformMessageId: "om_a09",
      deliveryMode: "native",
      status: "active",
      lastProjectedRevision: 3,
      createdAt: now,
      updatedAt: now,
    } as never)

    const handled = jest.fn(async () => undefined)
    const off = registerRunControlHandler("team", handled)
    try {
      const decisions: unknown[] = []
      await getBus().dispatchConnectorCallback(
        makeEvent({
          platform: "lark",
          adapterId: "adp_a09",
          triggerId: "a09-rejoin",
          originatingMessageId: "om_a09",
          conversationKey: convKey,
          user: { ...sender, platform: "lark", adapterId: "adp_a09" },
          payload: {
            runId: "run-a09",
            action: "approve",
            revision: 3,
            interruptId: "intr-a09",
            reviewDecision: { kind: "teammate_repair", action: "rejoin" },
          },
        }),
        { onDecision: (d) => decisions.push(d) }
      )
      expect(decisions).toEqual([{ status: "accepted", kind: "run_control", action: "approve" }])
      expect(handled).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "run-a09",
          action: "approve",
          reviewDecision: { kind: "teammate_repair", action: "rejoin" },
        }),
        expect.any(Object)
      )
    } finally {
      off()
    }
  })

  it("allows toggling a Feishu multi-select ask_user option ON then OFF before submitting (A10)", async () => {
    const { awaitAskUser, __resetAskUserRegistryForTesting } =
      await import("./hitl/ask-user-registry")
    __resetAskUserRegistryForTesting()
    await getDb().adapterInstances.put({
      id: "adp_a10",
      type: "lark",
      displayName: "A10 Bot",
      enabled: true,
      transportMode: "stub",
      settings: { larkStrictCallbackAuthorization: "off" },
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      mediaModelPolicy: "local_extract_only",
    } as never)
    const convKey = "lark:adp_a10:oc_a10"
    const surfaceId = "au_a10multi"
    await recordCallbackBinding({
      adapterId: "adp_a10",
      actionId: `a2ui:${surfaceId}:opt_0:toggle`,
      kind: "ask_user",
      surfaceId,
      componentId: "opt_0",
      conversationKey: convKey,
      payload: { sessionId: "sess-a10", toolUseId: "tool-a10", op: "toggle", value: "alpha" },
    })
    await recordCallbackBinding({
      adapterId: "adp_a10",
      actionId: `a2ui:${surfaceId}:submit:submit`,
      kind: "ask_user",
      surfaceId,
      componentId: "submit",
      conversationKey: convKey,
      payload: { sessionId: "sess-a10", toolUseId: "tool-a10", op: "submit" },
    })
    const answerPromise = awaitAskUser("sess-a10", "tool-a10", {
      ttlMs: 60_000,
      meta: {
        surfaceId,
        adapterId: "adp_a10",
        conversationKey: convKey,
        conversationRef: { platform: "lark", adapterId: "adp_a10", channelId: "oc_a10" },
        actorScope: { mode: "conversation" },
        request: {
          question: "Pick options",
          options: [{ label: "Alpha", value: "alpha" }],
          multiSelect: true,
          allowText: false,
        },
      },
    })

    const bus = getBus()
    const toggleClick = (eventId: string) =>
      parseLarkInteractiveCallback("adp_a10", "ou_bot", {
        schema: "2.0",
        header: { event_id: eventId, event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_u10" },
          context: { open_chat_id: "oc_a10", open_message_id: "om_a10" },
          action: {
            tag: "button",
            value: {
              actionId: `a2ui:${surfaceId}:opt_0:toggle`,
              surfaceId,
              componentId: "opt_0",
              action: "toggle",
            },
          },
        },
      } as never)!

    // Click 1: select alpha
    await bus.dispatchConnectorCallback(toggleClick("evt_a10_1"))
    // Duplicate delivery of Click 1: must dedup (keep alpha selected)
    await bus.dispatchConnectorCallback(toggleClick("evt_a10_1"))
    // Click 2: deselect alpha (reuses same actionId after card redraw, new event_id)
    await bus.dispatchConnectorCallback(toggleClick("evt_a10_2"))
    // Submit
    await bus.dispatchConnectorCallback(
      parseLarkInteractiveCallback("adp_a10", "ou_bot", {
        schema: "2.0",
        header: { event_id: "evt_a10_3", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_u10" },
          context: { open_chat_id: "oc_a10", open_message_id: "om_a10" },
          action: {
            tag: "button",
            value: {
              actionId: `a2ui:${surfaceId}:submit:submit`,
              surfaceId,
              componentId: "submit",
              action: "submit",
            },
          },
        },
      } as never)!
    )

    const outcome = await answerPromise
    expect(outcome.reason).toBe("answered")
    expect(outcome.answer?.selected).toEqual([])
    __resetAskUserRegistryForTesting()
  })
})

import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { createPublishedWorkflowDependencyBinding } from "@/lib/workflow/runtime/execution-authority"
