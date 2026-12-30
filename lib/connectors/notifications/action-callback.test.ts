const mockGetNotification = jest.fn()
jest.mock("@/lib/db/notifications", () => ({
  getNotification: (...a: unknown[]) => mockGetNotification(...a),
}))

const mockDispatch = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/notifications/action-registry", () => ({
  dispatchNotificationCommand: (...a: unknown[]) => mockDispatch(...a),
}))

const mockAudit = jest.fn().mockResolvedValue(undefined)
jest.mock("../audit", () => ({
  appendAudit: (...a: unknown[]) => mockAudit(...a),
}))

import { handleNotificationActionCallback } from "./action-callback"

const record = {
  id: "n1",
  actions: [
    { id: "approve", label: "Approve", command: "plan.approval.respond", args: { planId: "p1" } },
  ],
}

const press = (bindingPayload: unknown) =>
  handleNotificationActionCallback({
    binding: { bindingPayload },
    adapterId: "tg-1",
    conversationKey: "telegram:tg-1:9",
  })

beforeEach(() => {
  mockGetNotification.mockReset().mockResolvedValue(record)
  mockDispatch.mockReset().mockResolvedValue({ ok: true })
  mockAudit.mockReset().mockResolvedValue(undefined)
})

it("runs the command the record holds, not one the card carried", async () => {
  await expect(press({ notificationId: "n1", actionId: "approve" })).resolves.toBe(true)
  expect(mockDispatch).toHaveBeenCalledWith({
    notificationId: "n1",
    command: "plan.approval.respond",
    args: { planId: "p1" },
  })
})

// A card is pressable long after it was sent, so an action the record no
// longer offers has to be refused and recorded, not guessed at.
it("refuses and audits an action the record no longer offers", async () => {
  await expect(press({ notificationId: "n1", actionId: "gone" })).resolves.toBe(false)
  expect(mockDispatch).not.toHaveBeenCalled()
  expect(mockAudit).toHaveBeenCalledWith(
    expect.objectContaining({ reason: "notification_action_missing" })
  )
})

it("refuses and audits a card whose record was deleted", async () => {
  mockGetNotification.mockResolvedValue(undefined)
  await expect(press({ notificationId: "gone", actionId: "approve" })).resolves.toBe(false)
  expect(mockAudit).toHaveBeenCalledWith(
    expect.objectContaining({ reason: "notification_missing" })
  )
})

it.each([undefined, null, "n1", {}, { notificationId: "n1" }])(
  "refuses a malformed payload (%p) without reaching the database",
  async (payload) => {
    await expect(press(payload)).resolves.toBe(false)
    expect(mockGetNotification).not.toHaveBeenCalled()
  }
)

// A chat button must not surface a stack trace, and the record stays in the
// centre for the operator to answer in the app.
it("does not throw when the database read rejects", async () => {
  mockGetNotification.mockRejectedValue(new Error("dexie down"))
  await expect(press({ notificationId: "n1", actionId: "approve" })).resolves.toBe(false)
})

it("returns false and audits notification_action_failed when the command handler fails (F20)", async () => {
  mockDispatch.mockResolvedValueOnce({ ok: false, error: "expired waitpoint" })
  await expect(press({ notificationId: "n1", actionId: "approve" })).resolves.toBe(false)
  expect(mockAudit).toHaveBeenCalledWith(
    expect.objectContaining({ reason: "notification_action_failed" })
  )
})

it("forwards safe formPayload fields (feedback, resumeMode) and invokes onSettled", async () => {
  mockGetNotification.mockResolvedValueOnce({
    ...record,
    title: "Plan awaiting approval: Ship v2",
    meta: { cardKind: "agent_plan_approval" },
  })
  const onSettled = jest.fn()
  await expect(
    handleNotificationActionCallback({
      binding: { bindingPayload: { notificationId: "n1", actionId: "approve" } },
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:oc_1",
      formPayload: {
        feedback: "  先跑单测  ",
        resumeMode: "acceptEdits",
        spoofedKey: "evil",
      },
      onSettled,
    })
  ).resolves.toBe(true)
  expect(mockDispatch).toHaveBeenCalledWith({
    notificationId: "n1",
    command: "plan.approval.respond",
    args: { planId: "p1", feedback: "先跑单测", resumeMode: "acceptEdits" },
  })
  expect(onSettled).toHaveBeenCalledWith(
    expect.objectContaining({
      applied: true,
      cardKind: "agent_plan_approval",
      actionId: "approve",
      feedback: "先跑单测",
    })
  )
})

it("ignores resumeMode on non-plan cards and never lets formPayload clobber trusted action.args", async () => {
  mockGetNotification.mockResolvedValueOnce({
    id: "n2",
    meta: { cardKind: "scheduler_event" },
    actions: [
      {
        id: "run_now",
        label: "Run",
        command: "scheduler.run-now",
        args: { taskId: "tsk_trusted", feedback: "trusted" },
      },
    ],
  })
  await expect(
    handleNotificationActionCallback({
      binding: { bindingPayload: { notificationId: "n2", actionId: "run_now" } },
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:oc_1",
      formPayload: { resumeMode: "auto", feedback: "untrusted", taskId: "tsk_evil" },
    })
  ).resolves.toBe(true)
  expect(mockDispatch).toHaveBeenCalledWith({
    notificationId: "n2",
    command: "scheduler.run-now",
    args: { taskId: "tsk_trusted", feedback: "trusted" },
  })
})

it("invokes onFailed with cardKind when a structured notification command returns ok:false", async () => {
  mockGetNotification.mockResolvedValueOnce({
    id: "n3",
    meta: { cardKind: "stack_delivery_approval" },
    actions: [
      { id: "approve", label: "Approve", command: "stack.delivery.respond", args: { runId: "r1" } },
    ],
  })
  mockDispatch.mockResolvedValueOnce({ ok: false, error: "publish failed" })
  const onFailed = jest.fn()
  await expect(
    handleNotificationActionCallback({
      binding: { bindingPayload: { notificationId: "n3", actionId: "approve" } },
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:oc_1",
      onFailed,
    })
  ).resolves.toBe(false)
  expect(onFailed).toHaveBeenCalledWith(
    expect.objectContaining({
      applied: false,
      cardKind: "stack_delivery_approval",
      actionId: "approve",
    })
  )
})

it.each([undefined, "earlier", "current"])(
  "T104 a coalesced scheduler card can only use its bound action revision (%s)",
  async (actionRevision) => {
    mockGetNotification.mockResolvedValue({
      id: "row",
      meta: { cardKind: "scheduler_event" },
      actions: [
        {
          id: "run_now",
          label: "Run",
          command: "scheduler.run-now",
          args: { taskId: "task", actionRevision: "current" },
        },
      ],
    })
    const applied = await press({ notificationId: "row", actionId: "run_now", actionRevision })
    expect(applied).toBe(actionRevision === "current")
    expect(mockDispatch).toHaveBeenCalledTimes(applied ? 1 : 0)
  }
)
