/**
 * @jest-environment jsdom
 */
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: jest.fn(
    jest.requireActual<typeof import("@/lib/i18n/runtime-translator")>(
      "@/lib/i18n/runtime-translator"
    ).getRuntimeTranslator
  ),
}))
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  assertPersonalSink: jest.fn(async () => {}),
}))
jest.mock("@/lib/connectors/personal-delivery", () => ({
  resolveConnectorSinkAudience: jest.fn(async () => ({ kind: "group" })),
}))

import {
  __setSchedulerNotificationSettingsForTesting,
  deliverTaskNotification,
  mergeDeliverySummary,
  notifyTaskEvent,
  notifyUntoldAttempt,
  testNotificationChannel,
} from "./notification-integration"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

// Mock dependencies
jest.mock("@/lib/tauri/notification", () => ({
  notify: jest.fn(jest.requireActual("@/lib/tauri/notification").notify),
  ensureNotificationPermission: jest.fn().mockResolvedValue("granted"),
}))
const mockLocalCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  ...jest.requireActual("@/lib/tauri/transport-instance"),
  localTransport: { call: (...args: unknown[]) => mockLocalCall(...args) },
}))
jest.mock("@tauri-apps/plugin-notification", () => ({ sendNotification: jest.fn() }))
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: jest.fn(() => true),
}))

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}))

// Desktop + toast now funnel through the Notification Center core (ADR-0042).
const mockDelivered = {
  id: "center-id",
  channels: {
    center: { status: "delivered" },
    toast: { status: "delivered" },
    os: { status: "delivered" },
    im: { status: "queued", jobId: "job-1" },
  },
} as const
jest.mock("@/lib/notifications/runtime", () => ({
  notifyWithReceipt: jest.fn(async () => mockDelivered),
  refreshOsPermission: jest.fn(),
}))
jest.mock("@/lib/chat/conversation-channel", () => ({
  ...jest.requireActual("@/lib/chat/conversation-channel"),
  conversationChannelFor: jest.fn(),
}))
jest.mock("@/lib/webhooks/egress-registry", () => ({ publishOutboundEvent: jest.fn() }))

// The `im` channel test pushes through the conversation notifier (which owns the
// DND / opt-in / PII gating downstream); stub it so the assertion is about what
// the scheduler asked for, not about delivery.
jest.mock("@/lib/notifications/conversation-notify", () => ({
  notifyConversationOverIM: jest.fn(async () => mockDelivered),
}))

// Lazily imported by the IM fallback resolution when no test reader is injected.
jest.mock("@/lib/db/settings", () => ({
  getSettings: jest.fn().mockResolvedValue({}),
}))

jest.mock("@cognia/logging", () => {
  const mk = (): Record<string, unknown> => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: () => mk(),
  })
  const cache: Record<string, Record<string, unknown>> = {}
  return {
    createLogger: () => mk(),
    loggers: new Proxy(cache, {
      get(target, prop: string) {
        if (!target[prop]) target[prop] = mk()
        return target[prop]
      },
    }),
  }
})

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import {
  deleteOutboundJob,
  deleteOutboundJobs,
  enqueueOutbound,
  retryOutboundJob,
  markDeadlettered,
  markSending,
  markSent,
  OUTBOUND_TERMINAL_RETENTION_MS,
  sweepTerminalOutboundRows,
} from "@/lib/db/outbound-jobs"
import { SchedulerDatabase, schedulerDb } from "./scheduler-db"
import {
  installScheduledNotificationCommands,
  type ScheduledNotificationCommandDeps,
} from "./notification-commands"
import { enterLiveVoiceCall } from "@/lib/runtime/live-voice-call"
const egressFixture = createDbTestFixture()
beforeAll(egressFixture.initialize)
afterAll(egressFixture.dispose)
import { notify, ensureNotificationPermission } from "@/lib/tauri/notification"
import { isTauri } from "@/lib/tauri"
import { notifyWithReceipt as centerNotify } from "@/lib/notifications/runtime"
import { notifyConversationOverIM } from "@/lib/notifications/conversation-notify"
import { getSettings } from "@/lib/db/settings"
import { toast } from "sonner"

const mockSendNotification = notify as jest.MockedFunction<typeof notify>
const mockCenterNotify = centerNotify as jest.MockedFunction<typeof centerNotify>
const mockNotifyConversationOverIM = notifyConversationOverIM as jest.MockedFunction<
  typeof notifyConversationOverIM
>
const mockGetSettings = getSettings as unknown as jest.Mock

describe("notification-integration", () => {
  const mockTask = {
    id: "task-1",
    createdAt: new Date(0),
    name: "Test Task",
    type: "ai-generation",
    trigger: { type: "interval", intervalMs: 60000 },
    notification: {
      onStart: true,
      onComplete: true,
      onError: true,
      onProgress: false,
      channels: ["desktop", "toast"] as const,
      webhookUrl: undefined,
    },
  } as unknown as ScheduledTask

  const mockExecution: TaskExecution = {
    id: "exec-1",
    taskId: "task-1",
    taskName: "Test Task",
    taskType: "ai-generation",
    status: "completed",
    retryAttempt: 0,
    startedAt: new Date(),
    completedAt: new Date(),
    duration: 1500,
    logs: [],
  }

  beforeEach(() => {
    jest.clearAllMocks()
    delete mockExecution.delivery
  })

  describe("a task started on a live voice call", () => {
    const deliver = async (over: object = {}) => {
      const { createAgentTask } = await import("@/lib/db/agent-tasks")
      const id = crypto.randomUUID()
      await createAgentTask({
        id,
        agentId: "assistant",
        title: "Fix the header",
        description: "Fix the header",
        dispatchedBy: { sessionId: "chat-1", callId: "call-1" },
        ...over,
      })
      await deliverTaskNotification(
        {
          ...mockTask,
          payload: { agentTaskId: id },
          notification: { ...mockTask.notification, channels: ["toast"] },
        } as unknown as ScheduledTask,
        mockExecution,
        "complete"
      )
      return mockCenterNotify.mock.calls[0]![0].channels
    }

    it("tells its end by a system notification after the call, and by voice during it", async () => {
      expect(await deliver()).toEqual(["center", "toast", "os"])

      mockCenterNotify.mockClear()
      const hangUp = enterLiveVoiceCall("chat-1")
      expect(await deliver()).toEqual(["center", "toast"])
      hangUp()
    })

    it("notifies afterwards of what the voice did not get to say, once", async () => {
      const { beginAgentTaskAttempt, createAgentTask } = await import("@/lib/db/agent-tasks")
      const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
      const id = crypto.randomUUID()
      await createAgentTask({
        id,
        agentId: "assistant",
        title: "Fix the header",
        description: "Fix the header",
        dispatchedBy: { sessionId: "chat-1", callId: "call-1" },
      })
      await beginAgentTaskAttempt(id, { schedulerExecutionId: "run-1" })
      const schedule = (channels: string[]) =>
        ({
          ...mockTask,
          payload: { agentTaskId: id },
          notification: { ...mockTask.notification, channels },
        }) as unknown as ScheduledTask
      const getTask = jest.spyOn(schedulerDb, "getTask").mockResolvedValue(schedule(["toast"]))
      const getExecution = jest.spyOn(schedulerDb, "getExecution")
      const notified = async (over: Partial<TaskExecution>, attempt = 1) => {
        mockCenterNotify.mockClear()
        getExecution.mockResolvedValue({ ...mockExecution, ...over })
        await notifyUntoldAttempt(id, attempt)
        return mockCenterNotify.mock.calls.map(([sent]) => [sent.level, sent.channels])
      }

      expect(await notified({ status: "completed" })).toEqual([["success", ["center", "os"]]])
      expect(await notified({ status: "failed", error: "No such file" })).toEqual([
        ["error", ["center", "os"]],
      ])
      expect(
        await notified({ status: "failed", terminalReason: "needs-approval", error: "Which?" })
      ).toEqual([["warning", ["center", "os"]]])
      // It has not told of its end yet, or there was no such attempt.
      expect(await notified({ status: "running" })).toEqual([])
      expect(await notified({ status: "completed" }, 2)).toEqual([])
      // These channels had it already, or want nothing.
      for (const channels of [["desktop"], ["none"]]) {
        getTask.mockResolvedValue(schedule(channels))
        expect(await notified({ status: "completed" })).toEqual([])
      }
      getTask.mockRestore()
      getExecution.mockRestore()
    })

    it("is no reason to notify about other board tasks that way", async () => {
      expect(await deliver({ dispatchedBy: { sessionId: "chat-1" } })).toEqual(["center", "toast"])
    })
  })

  describe("notifyTaskEvent", () => {
    it("tells an agent's question apart from a step to approve", async () => {
      const translate = jest.fn((key: string, values?: Record<string, unknown>) =>
        values?.reason ? `${key}:${values.reason}` : key
      )
      jest.mocked(getRuntimeTranslator).mockResolvedValueOnce(translate)
      await notifyTaskEvent(
        mockTask,
        {
          ...mockExecution,
          status: "failed",
          terminalReason: "needs-approval",
          error: "Which region?",
          output: {
            agentSession: { agentId: "agent-1", sessionId: "native-1" },
            waiting: { reason: "input-required", message: "Which region?" },
          },
        },
        "needs-approval"
      )
      expect(mockCenterNotify.mock.calls[0][0]).toMatchObject({
        title: "awaitingAnswer.title",
        body: "awaitingAnswer.body:Which region?",
      })
    })

    it("translates task results, action labels and test notices in the current language", async () => {
      const translate = jest.fn((key: string) => "localized:" + key)
      jest
        .mocked(getRuntimeTranslator)
        .mockResolvedValueOnce(translate)
        .mockResolvedValueOnce(translate)
      await notifyTaskEvent(
        mockTask,
        {
          ...mockExecution,
          status: "failed",
          terminalReason: "needs-approval",
          output: { awaitingAcceptance: true },
        },
        "needs-approval"
      )
      expect(getRuntimeTranslator).toHaveBeenCalledWith("scheduler.notify")
      expect(mockCenterNotify.mock.calls[0][0]).toMatchObject({
        title: "localized:awaitingAcceptance.title",
        body: "localized:awaitingAcceptance.body",
        actions: expect.arrayContaining([expect.objectContaining({ label: "localized:pause" })]),
      })
      expect(await testNotificationChannel("desktop")).toEqual({ success: true })
      expect(mockSendNotification).toHaveBeenCalledWith({
        title: "localized:test.title",
        body: "localized:test.body",
      })
    })
    it.each([true, false])(
      "uses the same approval accounting rules as the scheduler for acceptance=%s",
      async (awaitingAcceptance) => {
        await notifyTaskEvent(
          mockTask,
          {
            ...mockExecution,
            status: "failed",
            terminalReason: "needs-approval",
            output: { awaitingAcceptance },
          },
          "needs-approval"
        )
        expect(mockCenterNotify.mock.calls[0][0].meta).toMatchObject({
          awaitingAcceptance,
          countsAsFailure: !awaitingAcceptance,
        })
      }
    )

    it("passes whose content the notice holds outside the notification's public input", async () => {
      await notifyTaskEvent(mockTask, mockExecution, "error")
      expect(mockCenterNotify.mock.calls[0]?.[1]).toEqual({
        personalContext: explicitHostPersonalSinkContext("fixed-notice"),
      })
      expect(mockCenterNotify.mock.calls[0]?.[0]).not.toHaveProperty("personalContext")
    })
    it("keeps per-execution identity for a one-shot task", async () => {
      const onceTask = {
        ...mockTask,
        trigger: { type: "once", runAt: new Date() },
      } as unknown as ScheduledTask

      await notifyTaskEvent(onceTask, mockExecution, "complete")

      const input = mockCenterNotify.mock.calls[0][0]
      expect(input.dedupeKey).toBe("task:task-1:complete:exec-1")
      expect(input.coalesceWindowMs).toBeUndefined()
    })

    it("coalesces every run of a recurring task into one row per event type", async () => {
      await notifyTaskEvent(mockTask, mockExecution, "complete")
      await notifyTaskEvent(mockTask, { ...mockExecution, id: "exec-2" }, "complete")
      await notifyTaskEvent(mockTask, { ...mockExecution, id: "exec-3" }, "error")

      const keys = mockCenterNotify.mock.calls.map(([input]) => input.dedupeKey)
      expect(keys).toEqual(["task:task-1:complete", "task:task-1:complete", "task:task-1:error"])
      for (const [input] of mockCenterNotify.mock.calls) {
        expect(input.coalesceWindowMs).toBe(Number.POSITIVE_INFINITY)
      }
    })

    it.each(["start", "progress", "complete"] as const)(
      "drops a routine %s of a maintenance task",
      async (eventType) => {
        const presence = {
          ...mockTask,
          id: "presence-1",
          type: "connection:presence:refresh",
          tags: ["usage-presence:adapter-1"],
          notification: { ...mockTask.notification, channels: ["toast"] as const },
        } as unknown as ScheduledTask

        await notifyTaskEvent(presence, mockExecution, eventType)

        expect(mockCenterNotify).not.toHaveBeenCalled()
      }
    )

    it.each(["error", "needs-approval", "auto-paused"] as const)(
      "still surfaces a maintenance task's %s",
      async (eventType) => {
        const housekeeping = {
          ...mockTask,
          type: "connection:housekeeping:clock",
          tags: ["system:connector-housekeeping"],
          config: { pauseAfterConsecutiveFailures: 3 },
          notification: { ...mockTask.notification, channels: ["toast"] as const },
        } as unknown as ScheduledTask

        await notifyTaskEvent(housekeeping, mockExecution, eventType)

        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({ dedupeKey: `task:task-1:${eventType}` })
        )
      }
    )

    it("honors explicitly enabled maintenance completion with due reminders off", async () => {
      const optedIn = {
        ...mockTask,
        type: "connection:presence:refresh",
        notification: {
          ...mockTask.notification,
          dueReminder: false,
          channels: ["toast"],
        },
      } as ScheduledTask

      await notifyTaskEvent(optedIn, mockExecution, "complete")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({ channels: ["center", "toast"], level: "success" })
      )
    })

    it("should skip notification if channels contains none", async () => {
      const taskWithNone = {
        ...mockTask,
        notification: { ...mockTask.notification, channels: ["none"] as const },
      } as unknown as ScheduledTask

      await notifyTaskEvent(taskWithNone, mockExecution, "start")

      expect(mockCenterNotify).not.toHaveBeenCalled()
    })

    it("should skip notification if channels is empty", async () => {
      const taskWithEmptyChannels = {
        ...mockTask,
        notification: { ...mockTask.notification, channels: [] },
      } as unknown as ScheduledTask

      await notifyTaskEvent(taskWithEmptyChannels, mockExecution, "start")

      expect(mockCenterNotify).not.toHaveBeenCalled()
    })

    it("routes a desktop start event to the center as an os channel", async () => {
      const desktopOnlyTask = {
        ...mockTask,
        notification: { ...mockTask.notification, channels: ["desktop"] as const },
      } as unknown as ScheduledTask

      await notifyTaskEvent(desktopOnlyTask, mockExecution, "start")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({
          source: "scheduler",
          level: "info",
          title: "Task Started: Test Task",
          channels: ["center", "os"],
          dedupeKey: "task:task-1:start",
          coalesceWindowMs: Number.POSITIVE_INFINITY,
          groupKey: "task:task-1",
        })
      )
    })

    it("routes a toast complete event to the center with success level", async () => {
      const toastOnlyTask = {
        ...mockTask,
        notification: { ...mockTask.notification, channels: ["toast"] as const },
      } as unknown as ScheduledTask

      await notifyTaskEvent(toastOnlyTask, mockExecution, "complete")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({
          level: "success",
          channels: ["center", "toast"],
          title: "Task Completed: Test Task",
        })
      )
    })

    it("routes an error event with error level + message body", async () => {
      const toastOnlyTask = {
        ...mockTask,
        notification: { ...mockTask.notification, channels: ["toast"] as const },
      } as unknown as ScheduledTask

      const errorExecution = { ...mockExecution, status: "failed" as const, error: "Test error" }

      await notifyTaskEvent(toastOnlyTask, errorExecution, "error")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({
          level: "error",
          body: expect.stringContaining("Test error"),
        })
      )
    })

    it("routes desktop + toast as a single emit with both channels", async () => {
      await notifyTaskEvent(mockTask, mockExecution, "complete")

      expect(mockCenterNotify).toHaveBeenCalledTimes(1)
      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({ channels: ["center", "toast", "os"] })
      )
    })

    it("describes a progress event", async () => {
      await notifyTaskEvent(mockTask, mockExecution, "progress")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({
          level: "info",
          title: "Task Progress: Test Task",
        })
      )
    })

    // Auto-pause is the one event whose body has to tell the operator what to do
    // next, so its wording is pinned rather than left to drift.
    it("warns on auto-pause and names the failure threshold", async () => {
      const pausedTask = {
        ...mockTask,
        config: { pauseAfterConsecutiveFailures: 3 },
      } as unknown as ScheduledTask

      await notifyTaskEvent(pausedTask, mockExecution, "auto-paused")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({
          level: "warning",
          title: "Task Auto-Paused: Test Task",
          body: expect.stringContaining("3 consecutive failures"),
        })
      )
    })

    it("warns that a task did not run because its conditions could not be read", async () => {
      const skipped = {
        ...mockExecution,
        status: "skipped" as const,
        terminalReason: "condition-unknown" as const,
      }

      await notifyTaskEvent(mockTask, skipped, "conditions-unreadable")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({
          level: "warning",
          title: "Task Not Run: Test Task",
          body: expect.stringMatching(/last 3 starts.*run history/),
          dedupeKey: "task:task-1:conditions-unreadable",
        })
      )
    })

    // A run that stopped for want of an approver is waiting on the user, not
    // broken: its own row, a warning, and a body that says it was not retried.
    it("warns that a run needs approval, in a row apart from failures", async () => {
      const blocked = {
        ...mockExecution,
        status: "failed" as const,
        terminalReason: "needs-approval" as const,
        error: "needs approval: Bash",
      }

      await notifyTaskEvent(mockTask, blocked, "needs-approval")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({
          level: "warning",
          title: "Task Needs Approval: Test Task",
          body: expect.stringMatching(/needs approval: Bash.*not retried/),
          dedupeKey: "task:task-1:needs-approval",
        })
      )
    })

    it("falls back to a generic body when the threshold is unset", async () => {
      const pausedTask = { ...mockTask, config: {} } as unknown as ScheduledTask

      await notifyTaskEvent(pausedTask, mockExecution, "auto-paused")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({ body: expect.stringContaining("several consecutive failures") })
      )
    })

    it.each([
      ["spent budget", { config: { maxRuns: 2 }, runCount: 2 }],
      ["passed deadline", { endAt: new Date(0) }],
      ["elapsed once", { trigger: { type: "once", runAt: new Date(0) } }],
    ] as const)("T130 clears shortcuts for %s and keeps the review link", async (_, change) => {
      const task = { ...mockTask, status: "active", ...change } as ScheduledTask
      await notifyTaskEvent(task, mockExecution, "complete")
      expect(mockCenterNotify.mock.calls.at(-1)?.[0]).toMatchObject({
        href: "/scheduler?taskId=task-1",
        actions: [],
      })
    })

    it("reports a completion without a measured duration", async () => {
      const noDuration = { ...mockExecution, duration: undefined }

      await notifyTaskEvent(mockTask, noDuration, "complete")

      expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
        expect.objectContaining({ body: expect.stringContaining("Completed successfully") })
      )
    })

    // The `im` channel: the center, the delivery implementation and the
    // per-conversation opt-in all existed already — the scheduler's narrower
    // channel union was the only thing blocking a task result from reaching a
    // chat window.
    describe("im channel", () => {
      afterEach(() => __setSchedulerNotificationSettingsForTesting(null))

      function imTask(
        imTarget: { conversationKey: string } | undefined,
        channels: readonly string[] = ["im"]
      ): ScheduledTask {
        return {
          ...mockTask,
          notification: { ...mockTask.notification, channels, imTarget },
        } as unknown as ScheduledTask
      }

      it("does not launch a notification after an account switch during IM fallback", async () => {
        __setSchedulerNotificationSettingsForTesting(async () => {
          activateAccountDatabase("scheduler-notification-switch")
          clearAccountDatabaseSelection()
          return { fallbackConversationKey: "telegram:adp_1:other" }
        })
        await expect(
          notifyTaskEvent(imTask(undefined), mockExecution, "error")
        ).rejects.toMatchObject({ name: "DatabaseScopeChangedError" })
        expect(mockCenterNotify).not.toHaveBeenCalled()
      })

      it("delivers to the task's own target and carries the conversation sourceRef", async () => {
        __setSchedulerNotificationSettingsForTesting(async () => ({}))

        await notifyTaskEvent(
          imTask({ conversationKey: "discord:a1:ch_ops" }),
          mockExecution,
          "error"
        )

        expect(mockCenterNotify).toHaveBeenCalledTimes(1)
        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({
            channels: ["center", "im"],
            // im-deliver resolves its destination from this and nothing else.
            sourceRef: { kind: "conversation", id: "discord:a1:ch_ops" },
            // Task grouping survives even though the ref had to change.
            groupKey: "task:task-1",
          })
        )
      })

      it("falls back to the global ops channel when the task names no target", async () => {
        __setSchedulerNotificationSettingsForTesting(async () => ({
          fallbackConversationKey: "slack:ops:C123",
        }))

        await notifyTaskEvent(imTask(undefined), mockExecution, "error")

        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({
            channels: ["center", "im"],
            sourceRef: { kind: "conversation", id: "slack:ops:C123" },
          })
        )
      })

      it("prefers the task target over the global fallback", async () => {
        __setSchedulerNotificationSettingsForTesting(async () => ({
          fallbackConversationKey: "slack:ops:C123",
        }))

        await notifyTaskEvent(
          imTask({ conversationKey: "discord:a1:ch_own" }),
          mockExecution,
          "error"
        )

        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({
            sourceRef: { kind: "conversation", id: "discord:a1:ch_own" },
          })
        )
      })

      // No target anywhere → drop only the IM channel. The durable center record
      // still has to be written, or asking for IM delivery would LOSE the event.
      it("keeps the center record and the task sourceRef when no target resolves", async () => {
        __setSchedulerNotificationSettingsForTesting(async () => ({}))

        await notifyTaskEvent(imTask(undefined, ["im", "toast"]), mockExecution, "error")

        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({
            channels: ["center", "toast"],
            sourceRef: { kind: "task", id: "task-1" },
          })
        )
      })

      it("emits one record for im + toast + desktop together", async () => {
        __setSchedulerNotificationSettingsForTesting(async () => ({}))

        await notifyTaskEvent(
          imTask({ conversationKey: "discord:a1:ch_ops" }, ["im", "toast", "desktop"]),
          mockExecution,
          "complete"
        )

        expect(mockCenterNotify).toHaveBeenCalledTimes(1)
        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({ channels: ["center", "toast", "os", "im"] })
        )
      })

      it("treats a whitespace-only target as absent", async () => {
        __setSchedulerNotificationSettingsForTesting(async () => ({
          fallbackConversationKey: "   ",
        }))

        await notifyTaskEvent(
          imTask({ conversationKey: "  " }, ["im", "toast"]),
          mockExecution,
          "error"
        )

        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({ channels: ["center", "toast"] })
        )
      })

      // A settings read failure must cost only the IM channel, never the others.
      it("degrades to the remaining channels when the settings read throws", async () => {
        __setSchedulerNotificationSettingsForTesting(async () => {
          throw new Error("db closed")
        })

        await notifyTaskEvent(imTask(undefined, ["im", "toast"]), mockExecution, "error")

        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({ channels: ["center", "toast"] })
        )
      })

      // `testNotificationChannel` switches on the channel; a missing `im` case
      // would fall straight through to `{ success: true }` and claim the test
      // passed without sending anything.
      describe('testNotificationChannel("im")', () => {
        it("fails with a readable reason when no conversation resolves", async () => {
          __setSchedulerNotificationSettingsForTesting(async () => ({}))

          const result = await testNotificationChannel("im")

          expect(result).toEqual({ success: false, reason: "im-target-missing" })
        })

        it("pushes through the conversation notifier using the passed key", async () => {
          __setSchedulerNotificationSettingsForTesting(async () => ({}))

          const result = await testNotificationChannel("im", undefined, "discord:a1:ch_typed")

          expect(result.success).toBe(true)
          expect(mockNotifyConversationOverIM.mock.calls.map(([input]) => input)).toContainEqual(
            expect.objectContaining({
              conversationKey: "discord:a1:ch_typed",
              source: "scheduler",
            })
          )
        })

        // The receipt carries the real answer: a conversation that has proactive
        // messages off must not read as a passed test.
        it("does not pass a test the conversation would not receive", async () => {
          mockNotifyConversationOverIM.mockResolvedValueOnce({
            id: "center-id",
            channels: { im: { status: "skipped", reason: "opt-in-off" } },
          })
          expect(await testNotificationChannel("im", undefined, "discord:a1:ch_typed")).toEqual({
            success: false,
            reason: "opt-in-off",
          })
          mockNotifyConversationOverIM.mockResolvedValueOnce({
            id: "center-id",
            channels: { im: { status: "failed", error: "queue down" } },
          })
          expect(await testNotificationChannel("im", undefined, "discord:a1:ch_typed")).toEqual({
            success: false,
            error: "queue down",
          })
        })

        it("falls back to the global ops channel when no key is passed", async () => {
          __setSchedulerNotificationSettingsForTesting(async () => ({
            fallbackConversationKey: "slack:ops:C123",
          }))

          const result = await testNotificationChannel("im")

          expect(result.success).toBe(true)
          expect(mockNotifyConversationOverIM.mock.calls.map(([input]) => input)).toContainEqual(
            expect.objectContaining({ conversationKey: "slack:ops:C123" })
          )
        })
      })

      // Production path: no injected reader, so the lazy `getSettings` import
      // runs. Without this the real fallback lookup would be untested.
      it("reads the fallback from real settings when nothing is injected", async () => {
        __setSchedulerNotificationSettingsForTesting(null)
        mockGetSettings.mockResolvedValueOnce({
          schedulerNotifications: { fallbackConversationKey: "lark:ops:oc_1" },
        })

        await notifyTaskEvent(imTask(undefined), mockExecution, "error")

        expect(mockGetSettings).toHaveBeenCalled()
        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({
            channels: ["center", "im"],
            sourceRef: { kind: "conversation", id: "lark:ops:oc_1" },
          })
        )
      })

      it("drops only the IM channel when real settings have no fallback", async () => {
        __setSchedulerNotificationSettingsForTesting(null)
        mockGetSettings.mockResolvedValueOnce({})

        await notifyTaskEvent(imTask(undefined, ["im", "toast"]), mockExecution, "error")

        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({ channels: ["center", "toast"] })
        )
      })

      it("does not read settings at all when im is not requested", async () => {
        const read = jest.fn(async () => ({ fallbackConversationKey: "slack:ops:C123" }))
        __setSchedulerNotificationSettingsForTesting(read)

        await notifyTaskEvent(imTask(undefined, ["toast"]), mockExecution, "complete")

        expect(read).not.toHaveBeenCalled()
        expect(mockCenterNotify.mock.calls.map(([input]) => input)).toContainEqual(
          expect.objectContaining({ channels: ["center", "toast"] })
        )
      })
    })

    it.each(["task", "failure"] as const)(
      "withholds a %s with personal data from webhooks before any egress",
      async (field) => {
        const { publishOutboundEvent } = await import("@/lib/webhooks/egress-registry")
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 })
        const summary = await deliverTaskNotification(
          {
            ...mockTask,
            name: field === "task" ? "personal notice for alice@example.com" : "Daily task",
            notification: {
              ...mockTask.notification,
              channels: ["webhook", "toast"],
              webhookUrl: "https://example.invalid/notice",
            },
          },
          {
            ...mockExecution,
            status: "failed",
            error: field === "failure" ? "could not notify bob@example.com" : "failed",
          },
          "error"
        )
        expect(global.fetch).not.toHaveBeenCalled()
        expect(publishOutboundEvent).not.toHaveBeenCalled()
        expect(summary.channels).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              channel: "webhook",
              status: "skipped",
              reason: "pii-blocked",
              attempts: 0,
            }),
            expect.objectContaining({ channel: "toast", status: "delivered" }),
          ])
        )
      }
    )

    it("should send webhook notification", async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: true })

      const webhookTask = {
        ...mockTask,
        notification: {
          ...mockTask.notification,
          channels: ["webhook"] as const,
          webhookUrl: "https://example.com/webhook",
        },
      } as unknown as ScheduledTask

      const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
      const run = await startToolExecutionRun(undefined, { localAuthorization: LOCAL_PERSON_RUN })
      await notifyTaskEvent(webhookTask, { ...mockExecution, id: run.id }, "complete")

      expect(fetch).toHaveBeenCalledWith(
        "https://example.com/webhook",
        expect.objectContaining({ method: "POST" })
      )
      // The delivery now carries a Standard-Webhooks-shaped body.
      const [, init] = (fetch as jest.Mock).mock.calls[0]
      const body = JSON.parse(init.body as string)
      expect(body).toMatchObject({ source: "scheduler", eventType: "complete" })
    })

    it("should handle notification errors gracefully", async () => {
      mockCenterNotify.mockRejectedValueOnce(new Error("Notification failed"))

      await expect(notifyTaskEvent(mockTask, mockExecution, "start")).resolves.toBeUndefined()
      // Should not throw, just log error
    })

    it("records what each channel really did, not that it was asked", async () => {
      const task = {
        ...mockTask,
        notification: {
          ...mockTask.notification,
          channels: ["toast", "desktop", "im"] as const,
          imTarget: { conversationKey: "lark:a:oc_1" },
        },
      } as unknown as ScheduledTask

      const queued = await deliverTaskNotification(task, mockExecution, "complete")
      expect(queued.status).toBe("queued")
      expect(queued.channels).toContainEqual(
        expect.objectContaining({ channel: "im", status: "queued", outboundJobId: "job-1" })
      )
      expect(queued.channels.find((c) => c.channel === "im")).not.toHaveProperty("deliveredAt")

      mockCenterNotify.mockResolvedValueOnce({
        id: "center-id",
        channels: {
          center: { status: "delivered" },
          toast: { status: "skipped", reason: "preferences" },
          os: { status: "failed", error: "no permission bridge" },
          im: { status: "skipped", reason: "opt-in-off" },
        },
      })
      const refused = await deliverTaskNotification(task, mockExecution, "complete")
      expect(refused.status).toBe("failed")
      expect(refused.channels).toEqual([
        expect.objectContaining({ channel: "toast", status: "skipped", reason: "preferences" }),
        expect.objectContaining({
          channel: "desktop",
          status: "failed",
          error: "no permission bridge",
        }),
        expect.objectContaining({ channel: "im", status: "skipped", reason: "opt-in-off" }),
      ])
    })

    it("tracks partial delivery when toast succeeds and webhook fails, and upgrades to delivered on resend", async () => {
      const { publishOutboundEvent } = await import("@/lib/webhooks/egress-registry")
      global.fetch = jest
        .fn()
        .mockResolvedValue({ ok: false, status: 502, text: async () => "Bad Gateway" })
      const dualTask = {
        ...mockTask,
        notification: {
          ...mockTask.notification,
          channels: ["toast", "webhook"] as const,
          webhookUrl: "https://example.com/hook",
        },
      } as unknown as ScheduledTask

      const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
      const run = await startToolExecutionRun(undefined, { localAuthorization: LOCAL_PERSON_RUN })
      const exec = { ...mockExecution, id: run.id }

      const initial = await deliverTaskNotification(dualTask, exec, "complete")
      expect(initial.status).toBe("partial")
      expect(publishOutboundEvent).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(initial)).not.toContain("https://example.com/hook")
      expect(initial.channels).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ channel: "toast", status: "delivered", attempts: 1 }),
          expect.objectContaining({
            channel: "webhook",
            status: "failed",
            attempts: 1,
            httpStatus: 502,
          }),
        ])
      )

      // Resend ONLY the failed webhook channel after endpoint recovers.
      global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 })
      const retryPass = await deliverTaskNotification(dualTask, exec, "complete", {
        channels: ["webhook"],
        expectedTargets: [initial.channels[1]],
      })
      expect(publishOutboundEvent).toHaveBeenCalledTimes(1)
      const merged = mergeDeliverySummary(initial, retryPass, true)
      expect(merged.status).toBe("delivered")
      expect(merged.resendCount).toBe(1)
      expect(merged.channels).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ channel: "toast", status: "delivered", attempts: 1 }),
          expect.objectContaining({
            channel: "webhook",
            status: "delivered",
            attempts: 2,
            httpStatus: 200,
          }),
        ])
      )
    })
  })

  it("preserves event and destination identity when aggregating channel outcomes", () => {
    const first = {
      channel: "im" as const,
      eventType: "start" as const,
      targetId: "one",
      status: "failed" as const,
      attemptedAt: 1,
      attempts: 1,
    }
    const next = { ...first, status: "delivered" as const, eventType: "complete" as const }
    const result = mergeDeliverySummary(
      { status: "failed", eventType: "start", updatedAt: 1, channels: [first] },
      {
        status: "delivered",
        eventType: "complete",
        updatedAt: 2,
        channels: [next, { ...next, targetId: "two" }],
      },
      false
    )
    expect(result.status).toBe("partial")
    expect(result.channels).toEqual([first, next, { ...next, targetId: "two" }])
  })

  describe("settled delivery and resend", () => {
    beforeEach(egressFixture.restore)
    const conversationKey = "telegram:adp_1:ops"
    async function setup(toastStatus: "failed" | "delivered" = "delivered", saveRun = true) {
      const { createTaskScheduler } = await import("./task-scheduler")
      const scheduler = createTaskScheduler()
      const task: ScheduledTask = {
        ...mockTask,
        status: "paused",
        payload: {},
        createdAt: new Date(),
        updatedAt: new Date(),
        runCount: 1,
        successCount: 1,
        failureCount: 0,
        config: {
          timeout: 30000,
          maxRetries: 0,
          retryDelay: 1000,
          runMissedOnStartup: false,
          maxMissedRuns: 1,
          allowConcurrent: false,
        },
        notification: {
          ...mockTask.notification,
          channels: ["toast", "im"],
          imTarget: { conversationKey },
        },
      }
      await schedulerDb.createTask(task)
      mockGetSettings.mockResolvedValueOnce({ activeProjectId: "fixture-workspace" })
      const job = await enqueueOutbound({
        adapterId: "adp_1",
        conversationKey,
        source: "manual",
        request: {
          conversationRef: { platform: "telegram", adapterId: "adp_1" },
          segments: [{ type: "text", text: "fixture" }],
          metadata: { idempotencyKey: "outbound-id" },
        },
      })
      mockCenterNotify.mockResolvedValueOnce({
        id: "n",
        channels: { toast: { status: toastStatus }, im: { status: "queued", jobId: job.id } },
      })
      const run = { ...mockExecution }
      await notifyTaskEvent(task, run, "complete")
      if (saveRun) await schedulerDb.createExecution(run)
      mockCenterNotify.mockClear()
      return { scheduler, task, run, job }
    }

    async function installCardCommands(deps: ScheduledNotificationCommandDeps) {
      const { initTaskScheduler, stopTaskScheduler } = await import("./task-scheduler")
      const { NodeTimingDriver } = await import("./timing/node-driver")
      await initTaskScheduler(new NodeTimingDriver())
      const uninstall = installScheduledNotificationCommands(deps)
      return () => {
        uninstall()
        stopTaskScheduler()
      }
    }

    it.each([
      "in-flight",
      "executor-edit",
      "resend",
      "compact",
      "legacy",
      "same",
      "auto-paused",
    ] as const)("T104 binds the card to the definition that ran (%s)", async (mode) => {
      const { createTaskScheduler, registerTaskExecutor, unregisterTaskExecutor } =
        await import("./task-scheduler")
      const scheduler = createTaskScheduler()
      const task = await scheduler.createTask({
        type: "test",
        name: "Original",
        trigger: { type: "interval", intervalMs: 60000 },
        config: { maxRetries: 0, pauseAfterConsecutiveFailures: 1 },
        notification: { channels: ["toast"], onStart: false, onComplete: true, onError: true },
      })
      const editedDuringRun = mode === "in-flight" || mode === "executor-edit"
      const edit = () =>
        scheduler.updateTask(task.id, {
          name: "Changed",
          trigger: { type: "interval", intervalMs: 300000 },
          ...(!editedDuringRun && { payload: { handler: "new" } }),
        })
      registerTaskExecutor("test", async (input) => {
        if (editedDuringRun) {
          const changed = await edit()
          if (mode === "executor-edit") input.definitionRevision = changed?.definitionRevision
        }
        return mode === "auto-paused" ? { success: false, error: "fixture" } : { success: true }
      })
      try {
        const run = await scheduler.runTaskNow(task.id)
        expect(run?.status).toBe(mode === "auto-paused" ? "failed" : "completed")
        const original = mockCenterNotify.mock.calls.at(-1)?.[0]
        if (editedDuringRun) expect(original?.actions).toEqual([])
        else expect(original?.actions).toHaveLength(2)
        if (mode === "resend" || mode === "compact") await edit()
        if (mode === "compact") await getDb().scheduledTaskRuns.delete(run!.id)
        if (mode === "legacy") {
          const saved = await schedulerDb.getExecution(run!.id)
          const { channels, status, eventType, updatedAt } = saved!.delivery!
          await getDb().scheduledTaskRuns.update(run!.id, {
            delivery: JSON.stringify({ channels, status, eventType, updatedAt }),
          })
        }
        const current = await schedulerDb.getTask(task.id)
        if (mode === "auto-paused") expect(current?.status).toBe("paused")
        const target = {
          taskId: task.id,
          createdAt: task.createdAt.toISOString(),
          definitionRevision:
            mode === "auto-paused" ? current?.definitionRevision : task.definitionRevision,
        }
        for (let count = 0; count < 2; count++) {
          mockCenterNotify.mockClear()
          const result = await scheduler.resendExecutionNotification(run!.id, { failedOnly: false })
          expect(result.ok).toBe(true)
          expect(result.delivery?.actionTarget).toEqual(mode === "legacy" ? undefined : target)
          const card = mockCenterNotify.mock.calls.at(-1)?.[0]
          expect(card?.meta?.taskName).toBe("Original")
          if (mode === "same" || mode === "auto-paused") expect(card?.actions).toHaveLength(2)
          else expect(card?.actions).toEqual([])
        }
        if (mode === "same" || mode === "auto-paused") {
          const id = mode === "same" ? "pause" : "resume"
          const action = mockCenterNotify.mock.calls
            .at(-1)?.[0]
            .actions?.find((row) => row.id === id)
          expect(action?.args).toMatchObject(target)
          const { dispatchNotificationCommand } =
            await import("@/lib/notifications/action-registry")
          const uninstall = await installCardCommands({ navigate: jest.fn() })
          try {
            const click = await dispatchNotificationCommand({
              notificationId: "fixture",
              command: action!.command,
              args: action!.args,
            })
            expect(click.ok).toBe(true)
            expect((await schedulerDb.getTask(task.id))?.status).toBe(
              mode === "same" ? "paused" : "active"
            )
          } finally {
            uninstall()
          }
        }
      } finally {
        unregisterTaskExecutor("test")
        scheduler.stop()
      }
    })

    it.each(
      ["run_now", "pause", "resume"].flatMap((action) =>
        ["same", "recreated", "edited", "stats-only", "replaced-after-read"].map((change) => ({
          action,
          change,
        }))
      )
    )(
      "T104 $action uses only the task that issued the card ($change)",
      async ({ action, change }) => {
        const { scheduler, task, run } = await setup()
        const { registerTaskExecutor, unregisterTaskExecutor } = await import("./task-scheduler")
        const { dispatchNotificationCommand } = await import("@/lib/notifications/action-registry")
        const original: ScheduledTask = {
          ...task,
          type: "test",
          definitionRevision: change === "recreated" ? undefined : "original",
          status: action === "resume" ? "paused" : "active",
          nextRunAt: new Date(Date.now() + 400000),
          notification: { ...task.notification, channels: ["toast"] },
        }
        const replace = async () => {
          await schedulerDb.deleteTask(task.id)
          await schedulerDb.createTask({
            ...original,
            name: "replacement",
            createdAt: new Date(task.createdAt.getTime() + 5),
          })
        }
        const runTask = jest.fn(async () => ({ success: true }))
        registerTaskExecutor("test", runTask)
        const uninstall = await installCardCommands({
          navigate: jest.fn(),
          getTask: async (id) => {
            const saved = await schedulerDb.getTask(id)
            if (change === "replaced-after-read") await replace()
            return saved
          },
        })
        try {
          await schedulerDb.deleteTask(task.id)
          await schedulerDb.createTask(original)
          await notifyTaskEvent(
            original,
            { ...run, taskType: "test" },
            action === "resume" ? "auto-paused" : "complete"
          )
          const card = mockCenterNotify.mock.calls.at(-1)?.[0].actions?.find((x) => x.id === action)
          expect(card?.command).toBeTruthy()
          if (change === "recreated") await replace()
          if (change === "edited")
            await schedulerDb.mutateTask(task.id, () => ({ payload: { message: "new" } }))
          if (change === "stats-only")
            await schedulerDb.mutateTask(task.id, () => ({ runCount: 9 }))
          const result = await dispatchNotificationCommand({
            notificationId: "n",
            command: card!.command,
            args: card!.args,
          })
          const valid = change === "same" || change === "stats-only"
          expect(result.ok).toBe(valid)
          expect(runTask).toHaveBeenCalledTimes(valid && action === "run_now" ? 1 : 0)
          expect((await schedulerDb.getTask(task.id))?.status).toBe(
            valid && action === "pause"
              ? "paused"
              : valid && action === "resume"
                ? "active"
                : original.status
          )
        } finally {
          unregisterTaskExecutor("test")
          uninstall()
          scheduler.stop()
        }
      }
    )

    it.each([
      "sent",
      "requeued",
      "deleted",
      "disabled",
      "event",
      "retargeted",
      "fallback",
      "fallback-disabled",
      "frequency",
      "unchanged",
    ] as const)("T095/T100 rechecks IM after the sink policy resolves (%s)", async (change) => {
      const { scheduler, task, run, job } = await setup()
      const { assertPersonalSink } = await import("@/lib/execution/personal-sink")
      await markDeadlettered(job.id, "exhausted", "fixture")
      let fallback = conversationKey
      let approved = false
      if (change === "fallback" || change === "fallback-disabled") {
        await schedulerDb.mutateTask(task.id, () => ({
          notification: { ...task.notification, imTarget: undefined },
        }))
        __setSchedulerNotificationSettingsForTesting(async () => {
          if (approved && change === "fallback-disabled")
            await scheduler.updateTask(task.id, { notification: { channels: ["none"] } })
          return { fallbackConversationKey: fallback }
        })
      }
      const duringPolicy = jest.fn(async () => {
        approved = true
        if (change === "sent" || change === "requeued") {
          await retryOutboundJob(job.id, "deadlettered")
          if (change === "sent") await markSent(job.id)
        }
        if (change === "deleted") await scheduler.deleteTask(task.id)
        if (change === "disabled")
          await scheduler.updateTask(task.id, { notification: { channels: ["none"] } })
        if (change === "event")
          await scheduler.updateTask(task.id, { notification: { onComplete: false } })
        if (change === "retargeted")
          await scheduler.updateTask(task.id, {
            notification: { imTarget: { conversationKey: "telegram:adp_1:other" } },
          })
        if (change === "fallback") fallback = "telegram:adp_1:other"
        if (change === "frequency")
          await scheduler.updateTask(task.id, {
            trigger: { type: "interval", intervalMs: 120000 },
          })
      })
      jest.mocked(assertPersonalSink).mockImplementationOnce(duringPolicy)
      mockCenterNotify.mockResolvedValue({ id: "n", channels: { im: { status: "delivered" } } })
      try {
        const report = await scheduler.resendExecutionNotification(run.id, { failedOnly: true })
        expect(duringPolicy).toHaveBeenCalledTimes(1)
        const allowed = change === "frequency" || change === "unchanged"
        expect(mockCenterNotify).toHaveBeenCalledTimes(allowed ? 1 : 0)
        expect(report.ok).toBe(allowed)
        const saved = await schedulerDb.getExecution(run.id)
        if (change === "deleted") {
          expect(saved).toBeNull()
          expect(await schedulerDb.getTask(task.id)).toBeNull()
        } else {
          expect(saved?.delivery?.channels[1].attempts).toBe(allowed ? 2 : 1)
          if (change === "sent" || change === "requeued") {
            expect(saved?.delivery?.channels[1].status).toBe(
              change === "sent" ? "delivered" : "queued"
            )
            expect(report).toMatchObject({ skipReason: "no-failed-channels" })
          } else if (!allowed) expect(report).toMatchObject({ skipReason: "target-changed" })
        }
      } finally {
        __setSchedulerNotificationSettingsForTesting(null)
        mockCenterNotify.mockResolvedValue(mockDelivered)
        scheduler.stop()
      }
    })

    it.each([false, true])(
      "T095/T100 reads the task, run and queue in one transaction (compact %s)",
      async (compact) => {
        const { scheduler, task, run, job } = await setup()
        const { default: Dexie } = await import("dexie")
        const db = getDb()
        await markDeadlettered(job.id, "exhausted", "fixture")
        if (compact) await db.scheduledTaskRuns.delete(run.id)
        const reads = new Map<string, typeof Dexie.currentTransaction>()
        function observe<T extends { id: string }>(row: T) {
          if (row) reads.set(row.id, Dexie.currentTransaction)
          return row
        }
        const tables = [db.scheduledTasks, db.scheduledTaskRuns, db.outboundQueue]
        for (const table of tables) table.hook.reading.subscribe(observe)
        try {
          const snapshot = await schedulerDb.readDeliverySnapshot(run)
          expect(snapshot?.execution.delivery?.channels[1].status).toBe("failed")
          const transaction = reads.get(task.id)
          expect(transaction?.mode).toBe("readonly")
          if (!compact) expect(reads.get(run.id)).toBe(transaction)
          expect(reads.get(job.id)).toBe(transaction)
        } finally {
          for (const table of tables) table.hook.reading.unsubscribe(observe)
          scheduler.stop()
        }
      }
    )

    it.each(["delete", "disable", "retarget", "replace", "compact", "frequency"] as const)(
      "T095/T100 uses the task and run at the final queue snapshot (%s)",
      async (change) => {
        const { scheduler, task, run, job } = await setup()
        const { assertPersonalSink } = await import("@/lib/execution/personal-sink")
        await markDeadlettered(job.id, "exhausted", "fixture")
        const beforeSnapshot = jest.fn(async () => {
          if (change === "delete") await scheduler.deleteTask(task.id)
          if (change === "disable")
            await scheduler.updateTask(task.id, { notification: { channels: ["none"] } })
          if (change === "retarget")
            await scheduler.updateTask(task.id, {
              notification: { imTarget: { conversationKey: "telegram:adp_1:other" } },
            })
          if (change === "replace")
            await getDb().scheduledTaskRuns.update(run.id, {
              startedAt: new Date(run.startedAt.getTime() + 1).toISOString(),
            })
          if (change === "compact") await getDb().scheduledTaskRuns.delete(run.id)
          if (change === "frequency")
            await scheduler.updateTask(task.id, {
              trigger: { type: "interval", intervalMs: 120000 },
            })
        })
        const original = SchedulerDatabase.prototype.readDeliverySnapshot
        const snapshot = jest.spyOn(SchedulerDatabase.prototype, "readDeliverySnapshot")
        jest.mocked(assertPersonalSink).mockImplementationOnce(async () => {
          snapshot.mockImplementationOnce(async function (this: SchedulerDatabase, ref) {
            await beforeSnapshot()
            return original.call(this, ref)
          })
        })
        mockCenterNotify.mockResolvedValue({ id: "n", channels: { im: { status: "delivered" } } })
        try {
          const result = await scheduler.resendExecutionNotification(run.id)
          expect(beforeSnapshot).toHaveBeenCalledTimes(1)
          const allowed = change === "compact" || change === "frequency"
          expect(mockCenterNotify).toHaveBeenCalledTimes(allowed ? 1 : 0)
          if (change === "frequency") expect(mockCenterNotify.mock.calls[0][0].actions).toEqual([])
          expect(result.ok).toBe(allowed)
          const saved = await schedulerDb.getExecution(run.id)
          if (change === "delete") expect(saved).toBeNull()
          else expect(saved?.delivery?.channels[1].attempts).toBe(allowed ? 2 : 1)
          if (change === "compact") expect(await getDb().scheduledTaskRuns.count()).toBe(0)
        } finally {
          snapshot.mockRestore()
          mockCenterNotify.mockResolvedValue(mockDelivered)
          scheduler.stop()
        }
      }
    )

    it("T095 sends the remaining local channels without a stale conversation reference", async () => {
      const { scheduler, task, run, job } = await setup("failed")
      const { assertPersonalSink } = await import("@/lib/execution/personal-sink")
      await markDeadlettered(job.id, "exhausted", "fixture")
      jest.mocked(assertPersonalSink).mockImplementationOnce(async () => {
        await scheduler.updateTask(task.id, { notification: { channels: ["toast"] } })
      })
      const result = await scheduler.resendExecutionNotification(run.id)
      expect(mockCenterNotify).toHaveBeenCalledTimes(1)
      expect(mockCenterNotify.mock.calls[0][0]).toMatchObject({
        channels: ["center", "toast"],
        sourceRef: { kind: "task", id: task.id },
      })
      expect(result.delivery?.channels).toMatchObject([
        { channel: "toast", status: "delivered", attempts: 2 },
        { channel: "im", status: "failed", attempts: 1 },
      ])
    })

    it.each(["pending", "sent"] as const)(
      "T095 rechecks a failed IM delivery that became %s while resending an earlier event",
      async (next) => {
        const { scheduler, run, job } = await setup("failed")
        run.delivery!.channels[0].eventType = "start"
        await schedulerDb.updateExecution(run)
        await markDeadlettered(job.id, "exhausted", "fixture")
        mockCenterNotify.mockImplementationOnce(async () => {
          await retryOutboundJob(job.id, "deadlettered")
          if (next === "sent") await markSent(job.id)
          return { id: "n", channels: { toast: { status: "delivered" } } }
        })
        await scheduler.resendExecutionNotification(run.id, { failedOnly: true })
        const stored = await schedulerDb.getExecution(run.id)
        expect(mockCenterNotify.mock.calls.map(([request]) => request.channels)).toEqual([
          ["center", "toast"],
        ])
        expect(stored?.delivery?.channels[1]).toMatchObject({
          attempts: 1,
          status: next === "sent" ? "delivered" : "queued",
        })
      }
    )

    it("emits a settled delivery delta once and skips repeated queue reads without a change", async () => {
      const { run, job } = await setup()
      const first = await schedulerDb.runSnapshotPage(10)
      expect(first.rows[0].delivery?.status).toBe("queued")
      await markSent(job.id)
      const changed = await schedulerDb.runSnapshotPage(10, undefined, first.revision)
      expect(changed.rows).toMatchObject([{ id: run.id, delivery: { status: "delivered" } }])
      const spy = jest.spyOn(getDb().outboundQueue, "get")
      const batch = jest.spyOn(getDb().outboundQueue, "bulkGet")
      try {
        const same = await schedulerDb.runSnapshotPage(10, undefined, changed.revision)
        expect(same.rows).toEqual([])
        expect(same.revision).toBe(changed.revision)
        expect(spy).not.toHaveBeenCalled()
        expect(batch).not.toHaveBeenCalled()
      } finally {
        batch.mockRestore()
        spy.mockRestore()
      }
    })

    it.each(["off", "delete", "frequency", "compact", "event"] as const)(
      "checks the recipient between start and completion resends after %s",
      async (change) => {
        const { scheduler, run, task } = await setup("failed")
        const failed = run.delivery!.channels[0]!
        run.delivery!.channels = [{ ...failed, eventType: "start" }, failed]
        run.delivery!.status = "failed"
        await schedulerDb.updateExecution(run)
        mockCenterNotify.mockImplementationOnce(async () => {
          if (change === "delete") await scheduler.deleteTask(task.id)
          if (change === "off")
            await scheduler.updateTask(task.id, { notification: { channels: ["none"] } })
          if (change === "event")
            await scheduler.updateTask(task.id, { notification: { onComplete: false } })
          if (change === "frequency")
            await scheduler.updateTask(task.id, {
              trigger: { type: "interval", intervalMs: 120000 },
            })
          if (change === "compact") await getDb().scheduledTaskRuns.delete(run.id)
          return { id: "n", channels: { toast: { status: "delivered" } } }
        })
        const report = await scheduler.resendExecutionNotification(run.id, { failedOnly: true })
        const stored = await schedulerDb.getExecution(run.id)
        const stopped = change === "off" || change === "delete" || change === "event"
        expect(mockCenterNotify).toHaveBeenCalledTimes(stopped ? 1 : 2)
        if (change === "delete") {
          expect(stored).toBeNull()
          expect(report).toMatchObject({ ok: false, reason: "not-found" })
        } else {
          expect(stored?.delivery?.channels.map((row) => row.attempts)).toEqual(
            stopped ? [2, 1] : [2, 2]
          )
          expect(stored?.delivery?.resendCount).toBe(1)
        }
      }
    )

    it.each([true, false])(
      "keeps a run from following an edited IM fallback with start notification %s",
      async (onStart) => {
        const { scheduler, task } = await setup()
        const { registerTaskExecutor, unregisterTaskExecutor } = await import("./task-scheduler")
        let recipient = conversationKey
        __setSchedulerNotificationSettingsForTesting(async () => ({
          fallbackConversationKey: recipient,
        }))
        registerTaskExecutor("test", async () => {
          recipient = "telegram:adp_1:replacement"
          return { success: true }
        })
        try {
          await schedulerDb.createTask({
            ...task,
            id: "test-run",
            type: "test",
            payload: { prompt: "fixture" },
            notification: { ...task.notification, imTarget: undefined, onStart },
          })
          const result = await scheduler.runTaskNow("test-run")
          expect({ status: result?.status, error: result?.error }).toEqual({ status: "completed" })
          expect(
            mockCenterNotify.mock.calls.map(([request]) => request.sourceRef?.id)
          ).not.toContain(recipient)
          expect(mockCenterNotify.mock.calls.at(-1)?.[0].channels).toContain("toast")
          expect(mockCenterNotify.mock.calls.at(-1)?.[0].channels).not.toContain("im")
        } finally {
          __setSchedulerNotificationSettingsForTesting(null)
          unregisterTaskExecutor("test")
          scheduler.stop()
        }
      }
    )

    it.each(["failed", "delivered"] as const)(
      "resolves a late deadletter before selecting failed channels with toast %s",
      async (status) => {
        const { scheduler, run, job } = await setup(status)
        await markDeadlettered(job.id, "exhausted", "fixture refusal")
        if (status === "delivered") await getDb().scheduledTaskRuns.delete(run.id)
        mockCenterNotify.mockResolvedValueOnce({
          id: "n",
          channels: { toast: { status: "delivered" }, im: { status: "delivered" } },
        })
        const result = await scheduler.resendExecutionNotification(run.id, { failedOnly: true })
        expect(result).toMatchObject({
          ok: true,
          attemptDelivery: { status: "delivered" },
          delivery: { status: "delivered", resendCount: 1 },
        })
        expect(mockCenterNotify.mock.calls[0][0].channels).toEqual(
          status === "failed" ? ["center", "toast", "im"] : ["center", "im"]
        )
        expect((await schedulerDb.getExecution(run.id))?.delivery?.channels).toMatchObject([
          { channel: "toast", attempts: status === "failed" ? 2 : 1 },
          { channel: "im", attempts: 2 },
        ])
        expect(await getDb().scheduledTaskRuns.count()).toBe(status === "failed" ? 1 : 0)
      }
    )

    it("does not broaden failed-only resend when there are no failed targets", async () => {
      const { scheduler, run, job } = await setup()
      await markSent(job.id)
      expect(await scheduler.resendExecutionNotification(run.id)).toMatchObject({
        ok: false,
        reason: "no-channels",
        skipReason: "no-failed-channels",
        delivery: { status: "delivered" },
      })
      expect(mockCenterNotify).not.toHaveBeenCalled()
    })

    it("T106 retries a failed enqueue once and retains its job after a deliveredVia failure", async () => {
      const { scheduler, run, job } = await setup()
      await markDeadlettered(job.id, "exhausted", "fixture refusal")
      const { captureNotificationStore } = await import("@/lib/db/notifications")
      const { notifyWithReceipt } = await import("@/lib/notifications/notify")
      const { resolvePreferences } = await import("@/lib/notifications/preferences")
      const store = captureNotificationStore()
      const enqueue = jest.fn(enqueueOutbound).mockRejectedValueOnce(new Error("queue unavailable"))
      const emit: typeof centerNotify = (input, host) =>
        notifyWithReceipt(
          input,
          {
            now: Date.now,
            loadPrefs: () => resolvePreferences(),
            db: {
              ...store,
              async patchNotification(id, patch) {
                if (patch.deliveredVia) throw new Error("metadata unavailable")
                await store.patchNotification(id, patch)
              },
            },
            imDeliver: async (record) => {
              const accepted = await enqueue({
                adapterId: job.adapterId,
                conversationKey,
                source: job.source,
                request: { ...job.request, metadata: { idempotencyKey: `notify:${record.id}` } },
              })
              return { status: "pushed", conversationKey, jobId: accepted.id }
            },
          },
          host
        )
      const resend = () => scheduler.resendExecutionNotification(run.id, { failedOnly: true })
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
      try {
        mockCenterNotify.mockImplementationOnce(emit)
        expect(await resend()).toMatchObject({
          ok: false,
          error: "queue unavailable",
          attemptDelivery: { status: "failed" },
        })
        mockGetSettings.mockResolvedValueOnce({ activeProjectId: "fixture-workspace" })
        mockCenterNotify.mockImplementationOnce(emit)
        const accepted = await resend()
        expect(accepted).not.toHaveProperty("error")
        expect(accepted).toMatchObject({ ok: true, attemptDelivery: { status: "queued" } })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("deliveredVia"))
        const id = accepted.attemptDelivery!.channels[0].outboundJobId!
        expect(await getDb().outboundQueue.get(id)).toMatchObject({ status: "pending" })
        expect(await resend()).toMatchObject({ ok: false, skipReason: "no-failed-channels" })
        expect(mockCenterNotify).toHaveBeenCalledTimes(2)
        expect(enqueue).toHaveBeenCalledTimes(2)
      } finally {
        warn.mockRestore()
      }
    })

    it("reports a preference skip for this attempt without losing the earlier failure", async () => {
      const { scheduler, run, job } = await setup()
      await markDeadlettered(job.id, "exhausted", "fixture refusal")
      mockCenterNotify.mockResolvedValueOnce({
        id: "n",
        channels: { im: { status: "skipped", reason: "preferences" } },
      })
      expect(await scheduler.resendExecutionNotification(run.id)).toMatchObject({
        ok: false,
        reason: "delivery-failed",
        skipReason: "preferences",
        attemptDelivery: { status: "skipped" },
        delivery: { status: "partial" },
      })
      expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject({
        status: "failed",
        attempts: 1,
      })
    })

    it.each([false, true])(
      "T095 T096 follows the original job retry after a preference skip (compact receipt %s)",
      async (compact) => {
        const { scheduler, run, job } = await setup()
        await markDeadlettered(job.id, "exhausted", "fixture refusal")
        mockCenterNotify.mockResolvedValueOnce({
          id: "n",
          channels: { im: { status: "skipped", reason: "preferences" } },
        })
        const resend = () => scheduler.resendExecutionNotification(run.id, { failedOnly: true })
        expect(await resend()).toMatchObject({ ok: false, skipReason: "preferences" })
        if (compact) await getDb().scheduledTaskRuns.delete(run.id)
        const delivery = (await schedulerDb.getExecution(run.id))!.delivery!
        const snapshot = async () => (await schedulerDb.readDeliverySnapshot(delivery)).channels[1]
        mockCenterNotify.mockClear()
        expect(await retryOutboundJob(job.id, "deadlettered")).toMatchObject({ status: "pending" })
        expect(await snapshot()).toMatchObject({ status: "queued", attempts: 1 })
        expect(await snapshot()).not.toHaveProperty("error")
        expect(await resend()).toMatchObject({ ok: false, skipReason: "no-failed-channels" })
        await markSent(job.id)
        expect(await snapshot()).toMatchObject({ status: "delivered", attempts: 1 })
        expect(await resend()).toMatchObject({ ok: false, skipReason: "no-failed-channels" })
        expect(mockCenterNotify).not.toHaveBeenCalled()
        await deleteOutboundJob(job.id)
        const saved = (await schedulerDb.getExecution(run.id))!.delivery!.channels[1]
        expect(saved).toMatchObject({ status: "delivered", attempts: 1 })
        expect(saved).not.toHaveProperty("error")
      }
    )

    it("keeps destination identity private and never sends an old result to a replacement", async () => {
      const { scheduler, run, task, job } = await setup()
      await markDeadlettered(job.id, "exhausted", "fixture refusal")
      await schedulerDb.mutateTask(task.id, () => ({
        notification: {
          ...task.notification,
          imTarget: { conversationKey: "telegram:adp_1:other" },
        },
      }))
      expect(await scheduler.resendExecutionNotification(run.id)).toMatchObject({
        ok: false,
        skipReason: "target-changed",
      })
      expect(mockCenterNotify).not.toHaveBeenCalled()
      expect(run.delivery?.channels[1].targetId).toMatch(/^[a-f\d]{64}$/)
      expect(JSON.stringify(run.delivery)).not.toContain(conversationKey)
    })

    it("disallows a mismatched execution owner before or during a shared resend", async () => {
      const { scheduler, run, task, job } = await setup("failed")
      await markSent(job.id)
      const [matched, other] = await Promise.all([
        scheduler.resendExecutionNotification(run.id, { expectedTaskId: task.id }),
        scheduler.resendExecutionNotification(run.id, { expectedTaskId: "other-task" }),
      ])
      expect(matched.ok).toBe(true)
      expect(other).toEqual({ ok: false, reason: "not-found" })
      expect(mockCenterNotify).toHaveBeenCalledTimes(1)
    })

    it("uses the original name from a compact receipt after renaming a task", async () => {
      const { scheduler, run, task, job } = await setup("failed")
      await markSent(job.id)
      await getDb().scheduledTaskRuns.delete(run.id)
      await schedulerDb.mutateTask(task.id, () => ({ name: "renamed task" }))
      expect((await scheduler.resendExecutionNotification(run.id)).ok).toBe(true)
      expect(mockCenterNotify.mock.calls[0][0].meta).toMatchObject({ taskName: run.taskName })
    })

    it("leaves a legacy external destination unverified instead of accepting a replacement", async () => {
      const { scheduler, run, job } = await setup()
      await markDeadlettered(job.id, "exhausted", "fixture refusal")
      delete run.delivery!.channels[1].targetId
      await schedulerDb.updateExecution(run)
      expect(await scheduler.resendExecutionNotification(run.id)).toMatchObject({
        ok: false,
        skipReason: "target-changed",
      })
      expect(mockCenterNotify).not.toHaveBeenCalled()
    })

    it("replays the matching destination when a failed event retains multiple target identities", async () => {
      const { scheduler, run, job } = await setup()
      await markDeadlettered(job.id, "exhausted", "fixture refusal")
      const old = {
        ...run.delivery!.channels[1],
        status: "failed" as const,
        targetId: "retired-target",
        outboundJobId: undefined,
      }
      run.delivery!.channels.push(old)
      await schedulerDb.updateExecution(run)
      mockCenterNotify.mockResolvedValueOnce({ id: "n", channels: { im: { status: "delivered" } } })
      const result = await scheduler.resendExecutionNotification(run.id)
      expect(mockCenterNotify).toHaveBeenCalledTimes(1)
      expect(result.delivery?.channels).toMatchObject([
        { attempts: 1 },
        { attempts: 2, status: "delivered" },
        { attempts: 1, status: "failed", targetId: "retired-target" },
      ])
    })

    it("does not resend locally after the task moves to a different host", async () => {
      const { scheduler, run, task, job } = await setup("failed")
      await markSent(job.id)
      await schedulerDb.mutateTask(task.id, () => ({
        status: "disabled",
        owner: {
          kind: "remote-host",
          hostId: "other",
          hostLabel: "Other",
          remoteItemId: task.id,
          operationId: "move",
          movedAt: Date.now(),
        },
      }))
      expect(await scheduler.resendExecutionNotification(run.id)).toMatchObject({
        ok: false,
        reason: "unsupported-on-remote",
      })
      expect(mockCenterNotify).not.toHaveBeenCalled()
    })

    it("allows unrelated execution retries to finish independently", async () => {
      const { scheduler, run, job } = await setup("failed")
      await markSent(job.id)
      const second = { ...run, id: "second-execution" }
      await schedulerDb.createExecution(second)
      const results = await Promise.all([
        scheduler.resendExecutionNotification(run.id),
        scheduler.resendExecutionNotification(second.id),
      ])
      expect(results.map((result) => result.ok)).toEqual([true, true])
      expect(mockCenterNotify).toHaveBeenCalledTimes(2)
    })

    it("T099 bounds fallback lock storage across distinct delivery retries", async () => {
      const { scheduler, run, job } = await setup("failed")
      await markSent(job.id)
      const prior = Object.getOwnPropertyDescriptor(navigator, "locks")
      Object.defineProperty(navigator, "locks", { value: undefined, configurable: true })
      const opens = jest.spyOn(indexedDB, "open")
      try {
        const runs = Array.from({ length: 12 }, (_, i) => ({ ...run, id: `resend-unique-${i}` }))
        for (const execution of runs) await schedulerDb.createExecution(execution)
        const results = await Promise.all(
          runs.map(({ id }) => scheduler.resendExecutionNotification(id))
        )
        expect(results.every((result) => result.ok)).toBe(true)
        expect(mockCenterNotify).toHaveBeenCalledTimes(runs.length)
        const names = new Set(
          opens.mock.calls
            .map(([name]) => name)
            .filter((name) => name.includes("resend") || name.includes("named-locks"))
        )
        expect([...names].sort()).toEqual([
          "cognia-scheduler-resend",
          "cognia-scheduler-resend:availability",
        ])
      } finally {
        opens.mockRestore()
        if (prior) Object.defineProperty(navigator, "locks", prior)
        else Reflect.deleteProperty(navigator, "locks")
      }
    })

    it("coalesces competing resend requests into one logged attempt", async () => {
      const { scheduler, run, job } = await setup("failed")
      await markSent(job.id)
      const replies = await Promise.all([
        scheduler.resendExecutionNotification(run.id),
        scheduler.resendExecutionNotification(run.id),
      ])
      expect(mockCenterNotify).toHaveBeenCalledTimes(1)
      expect(replies[0].ok).toBe(true)
      expect(replies[0]).toEqual(replies[1])
      const stored = await schedulerDb.getExecution(run.id)
      expect(stored?.delivery).toMatchObject({
        status: "delivered",
        resendCount: 1,
        channels: [{ attempts: 2 }, { attempts: 1 }],
      })
      expect(stored?.logs).toHaveLength(1)
    })

    it("only retries the failed event of a channel", async () => {
      const { scheduler, run, job } = await setup()
      await markSent(job.id)
      const start = {
        channel: "toast",
        eventType: "start",
        attemptedAt: 1,
        attempts: 1,
        status: "failed",
      } as const
      await schedulerDb.updateExecution({
        ...run,
        delivery: mergeDeliverySummary(
          { status: "failed", eventType: "start", channels: [start], updatedAt: 1 },
          run.delivery!
        ),
      })
      const result = await scheduler.resendExecutionNotification(run.id)
      expect(mockCenterNotify.mock.calls[0][0].meta).toMatchObject({ eventType: "start" })
      expect(result.delivery).toMatchObject({
        eventType: "complete",
        channels: [
          { eventType: "start", attempts: 2 },
          { eventType: "complete", attempts: 1 },
          { eventType: "complete", attempts: 1 },
        ],
      })
    })

    it("does not commit a late receipt to a replacement task definition", async () => {
      const { scheduler, run, task, job } = await setup("failed")
      await markSent(job.id)
      mockCenterNotify.mockImplementationOnce(async () => {
        await schedulerDb.deleteTask(task.id)
        await schedulerDb.createTask({
          ...task,
          createdAt: new Date(task.createdAt.getTime() + 1),
          definitionRevision: "replacement",
        })
        await schedulerDb.createExecution(run)
        return { id: "n", channels: { toast: { status: "delivered" } } }
      })
      expect(await scheduler.resendExecutionNotification(run.id)).toMatchObject({
        ok: false,
        reason: "not-found",
      })
      expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[0]).toMatchObject({
        attempts: 1,
        status: "failed",
      })
    })

    it("does not resurrect history deleted in flight", async () => {
      const { scheduler, run, task, job } = await setup("failed")
      await markSent(job.id)
      mockCenterNotify.mockImplementationOnce(async () => {
        await schedulerDb.deleteTask(task.id)
        return { id: "n", channels: { toast: { status: "delivered" } } }
      })
      expect(await scheduler.resendExecutionNotification(run.id)).toMatchObject({
        ok: false,
        reason: "not-found",
      })
      expect(await getDb().scheduledTaskRuns.count()).toBe(0)
      expect(await getDb().scheduledTasks.count()).toBe(0)
    })

    async function reroute(jobId: string) {
      expect(await markSending(jobId, 1000)).toBe(true)
      mockGetSettings.mockResolvedValueOnce({ activeProjectId: "fixture-workspace" })
      return enqueueOutbound(
        {
          adapterId: "adp_2",
          conversationKey,
          source: "manual",
          request: {
            conversationRef: { platform: "telegram", adapterId: "adp_2" },
            segments: [{ type: "text", text: "fixture" }],
            metadata: { idempotencyKey: "rerouted-id" },
          },
        },
        {
          reroute: {
            oldJobId: jobId,
            claimedAt: 1000,
            mechanism: "failover",
            message: "reroute",
          },
        }
      )
    }

    it.each([
      ["start", "sent"],
      ["start", "deadlettered"],
      ["start", "rerouted"],
      ["event", "sent"],
      ["event", "deadlettered"],
      ["event", "rerouted"],
      ["resend", "sent"],
      ["resend", "deadlettered"],
      ["resend", "rerouted"],
      ["compact", "sent"],
      ["compact", "rerouted"],
    ] as const)(
      "T097 retains the %s IM receipt when %s and removed before the center returns",
      async (phase, result) => {
        const initial = phase === "start" || phase === "event"
        const { scheduler, task, run, job } = await setup("delivered", !initial)
        const { registerTaskExecutor, unregisterTaskExecutor } = await import("./task-scheduler")
        const { notifyWithReceipt } = jest.requireActual<
          typeof import("@/lib/notifications/runtime")
        >("@/lib/notifications/runtime")
        const { conversationChannelFor } = await import("@/lib/chat/conversation-channel")
        const { port } = await import("@/lib/connectors/ports/conversation-channel")
        const id = initial ? "manual-early-notice" : run.id
        if (initial) {
          registerTaskExecutor("test", async () => ({ success: true }))
          await schedulerDb.createTask({
            ...task,
            id: "early-notice",
            type: "test",
            status: phase === "event" ? "active" : "paused",
            notification: {
              ...task.notification,
              channels: ["im"],
              onStart: true,
              onComplete: false,
            },
          })
        } else {
          await markDeadlettered(job.id, "exhausted", "original refusal")
          if (phase === "compact") await getDb().scheduledTaskRuns.delete(run.id)
        }
        let recorded: TaskExecution["delivery"]
        let finalId: string | undefined
        let owner: { taskId: string; executionId: string } | undefined
        mockCenterNotify.mockImplementationOnce(notifyWithReceipt)
        const conversation = jest.mocked(conversationChannelFor)
        conversation.mockResolvedValueOnce({
          ...port,
          deliverNotification: async ({ record, schedulerDelivery }) => {
            mockGetSettings.mockResolvedValueOnce({ activeProjectId: "fixture-workspace" })
            const created = await enqueueOutbound(
              {
                adapterId: job.adapterId,
                conversationKey,
                source: job.source,
                request: {
                  ...job.request,
                  metadata: { idempotencyKey: `notify:${record.id}` },
                },
              },
              { schedulerDelivery }
            )
            owner = (await getDb().outboundQueue.get(created.id))?.schedulerDelivery
            finalId = created.id
            if (result === "rerouted") {
              finalId = (await reroute(created.id)).id
              await deleteOutboundJob(created.id)
            }
            if (result === "deadlettered") await markDeadlettered(finalId, "exhausted", "declined")
            else await markSent(finalId)
            await deleteOutboundJob(finalId)
            recorded = (await schedulerDb.getExecution(id))?.delivery
            return { status: "pushed", conversationKey, jobId: created.id }
          },
        })
        try {
          const status = result === "deadlettered" ? "failed" : "delivered"
          const response = initial
            ? await scheduler.runTaskNow("early-notice", {
                requestId: "early-notice",
                triggerSource: phase === "event" ? "event" : "run-now",
              })
            : await scheduler.resendExecutionNotification(run.id)
          expect(conversation).toHaveBeenCalledWith({ conversationKey })
          expect(owner).toEqual({ taskId: initial ? "early-notice" : task.id, executionId: id })
          expect(finalId).toBeDefined()
          const expected = expect.objectContaining({
            channel: "im",
            status,
            attempts: initial ? 1 : 2,
            outboundJobId: finalId,
          })
          expect(recorded?.channels).toContainEqual(expected)
          expect(response?.delivery?.channels).toContainEqual(expected)
          if (!initial) {
            expect(response).toMatchObject({
              ok: status === "delivered",
              delivery: { resendCount: 1 },
              attemptDelivery: {
                status,
                channels: [{ status, attempts: 1, outboundJobId: finalId }],
              },
            })
          }
          await getDb().scheduledTaskRuns.delete(id)
          expect((await schedulerDb.getExecution(id))?.delivery?.channels).toContainEqual(expected)
        } finally {
          conversation.mockReset()
          if (initial) unregisterTaskExecutor("test")
          scheduler.stop()
        }
      }
    )

    it.each(["sent", "deadlettered", "rerouted"] as const)(
      "T097 keeps the %s start notification when the original job is removed during execution",
      async (outcome) => {
        const { scheduler, task, job } = await setup("delivered", false)
        const { registerTaskExecutor, unregisterTaskExecutor } = await import("./task-scheduler")
        mockCenterNotify.mockResolvedValueOnce({
          id: "n",
          channels: { im: { status: "queued", jobId: job.id } },
        })
        let owner: { taskId: string; executionId: string } | undefined
        let finalJobId = job.id
        registerTaskExecutor("test", async () => {
          owner = (await getDb().outboundQueue.get(job.id))?.schedulerDelivery
          if (outcome === "rerouted") finalJobId = (await reroute(job.id)).id
          else if (outcome === "sent") await markSent(job.id)
          else await markDeadlettered(job.id, "exhausted", "fixture refusal")
          await deleteOutboundJob(job.id)
          return { success: true }
        })
        try {
          await schedulerDb.createTask({
            ...task,
            id: "start-task",
            type: "test",
            notification: {
              ...task.notification,
              channels: ["im"],
              onStart: true,
              onComplete: false,
            },
          })
          const result = await scheduler.runTaskNow("start-task")
          expect(result?.status).toBe("completed")
          expect(owner).toEqual({ taskId: "start-task", executionId: result!.id })
          const read = async () => (await schedulerDb.getExecution(result!.id))!.delivery!
          expect(result?.delivery).toEqual(await read())
          if (outcome === "rerouted") {
            expect((await read()).channels[0]).toMatchObject({
              status: "queued",
              outboundJobId: finalJobId,
            })
            await markSent(finalJobId)
            await deleteOutboundJob(finalJobId)
          }
          const status = outcome === "deadlettered" ? "failed" : "delivered"
          const expected = {
            status,
            channels: [{ status, eventType: "start", outboundJobId: finalJobId, attempts: 1 }],
          }
          expect(await read()).toMatchObject(expected)
          await getDb().scheduledTaskRuns.delete(result!.id)
          expect(await read()).toMatchObject(expected)
        } finally {
          unregisterTaskExecutor("test")
          scheduler.stop()
        }
      }
    )

    it("T097 lets a new attempt for the same channel replace an archived delivery", async () => {
      const { task, run, job } = await setup()
      await markDeadlettered(job.id, "exhausted", "first attempt")
      await deleteOutboundJob(job.id)
      const replacement = { ...job, id: "next-attempt", idempotencyKey: "new-attempt" }
      await getDb().outboundQueue.add(replacement)
      mockCenterNotify.mockResolvedValueOnce({
        id: "n",
        channels: {
          toast: { status: "delivered" },
          im: { status: "queued", jobId: replacement.id },
        },
      })
      await notifyTaskEvent(task, run, "complete")
      expect(await schedulerDb.updateExecution(run)).toBe(true)
      const read = async () => (await schedulerDb.getExecution(run.id))?.delivery?.channels[1]
      const receipt = { attempts: 2, outboundJobId: replacement.id }
      expect(await read()).toMatchObject({ ...receipt, status: "queued" })
      await markSent(replacement.id)
      await deleteOutboundJob(replacement.id)
      expect(await read()).toMatchObject({ ...receipt, status: "delivered" })
    })

    it.each(["checkpoint", "follow", "compact-follow"] as const)(
      "T097 retains the archived outcome across a stale %s write",
      async (operation) => {
        const { run, job } = await setup("delivered", false)
        const running: TaskExecution = { ...run, status: "running", completedAt: undefined }
        await schedulerDb.createExecution(running)
        if (operation !== "checkpoint") {
          await schedulerDb.addPendingStart(run.taskId, {
            kind: "follow",
            executionId: run.id,
            runId: "followed",
            triggerSource: "schedule",
            startedAt: run.startedAt,
            attempt: 0,
          })
        }
        const runs = getDb().scheduledTaskRuns
        if (operation === "compact-follow") await runs.delete(run.id)
        await markSent(job.id)
        await deleteOutboundJob(job.id)
        const read = async () => (await schedulerDb.getExecution(run.id))?.delivery?.status
        expect(await read()).toBe("delivered")
        if (operation === "checkpoint") {
          expect(await schedulerDb.checkpointExecution(running, { agentDispatched: true })).toBe(
            true
          )
        } else {
          expect(await schedulerDb.settleFollowedExecution(run)).toBe("settled")
        }
        expect(await read()).toBe("delivered")
        await runs.delete(run.id)
        expect(await read()).toBe("delivered")
      }
    )

    it.each(["sent", "deadlettered"] as const)(
      "archives a %s job cleared by the operator",
      async (status) => {
        const { run, job } = await setup()
        if (status === "sent") await markSent(job.id)
        else await markDeadlettered(job.id, "exhausted", "fixture refusal")
        await deleteOutboundJob(job.id)
        expect(await getDb().outboundQueue.get(job.id)).toBeUndefined()
        const expected = { status: status === "sent" ? "delivered" : "failed" }
        expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject(
          expected
        )
        await getDb().scheduledTaskRuns.delete(run.id)
        expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject(
          expected
        )
      }
    )

    it("archives an unsent job removed before the delivery worker could confirm it", async () => {
      const { run, job } = await setup()
      expect(job.status).toBe("pending")
      await deleteOutboundJob(job.id)
      const expected = { status: "unknown", reason: "queue-record-gone", outboundJobId: job.id }
      expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject(
        expected
      )
      await getDb().scheduledTaskRuns.delete(run.id)
      expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject(
        expected
      )
    })

    it("keeps a retained replacement live after deleting the original and observes its retry", async () => {
      const { run, job } = await setup()
      const replacement = await reroute(job.id)
      await markDeadlettered(replacement.id, "exhausted", "temporary refusal")
      await getDb().outboundQueue.update(replacement.id, {
        updatedAt: job.createdAt + 2 * 86400000,
      })
      expect(await sweepTerminalOutboundRows({ now: job.createdAt + 15 * 86400000 })).toBe(1)
      const retained = (await schedulerDb.getExecution(run.id))!.delivery!
      expect(retained.channels[1]).toMatchObject({
        status: "queued",
        outboundJobId: replacement.id,
      })
      expect((await schedulerDb.readDeliverySnapshot(retained)).channels[1]?.status).toBe("failed")
      expect(await retryOutboundJob(replacement.id, "deadlettered")).toMatchObject({
        status: "pending",
      })
      expect((await schedulerDb.readDeliverySnapshot(retained)).channels[1]?.status).toBe("queued")
      await markSent(replacement.id)
      expect((await schedulerDb.readDeliverySnapshot(retained)).channels[1]?.status).toBe(
        "delivered"
      )
      await deleteOutboundJobs([replacement.id])
      await getDb().scheduledTaskRuns.delete(run.id)
      expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]?.status).toBe(
        "delivered"
      )
    })

    it("does not finalize local delivery from a mirrored queue deletion", async () => {
      const { run, job } = await setup()
      await markSent(job.id)
      await deleteOutboundJobs([job.id], { tombstones: false })
      expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]?.status).toBe("queued")
    })

    it("adopts a pending replacement before its original queue row expires", async () => {
      const { run, job } = await setup()
      const db = getDb()
      await db.outboundQueue.add({
        ...job,
        id: "replacement",
        idempotencyKey: "next",
      })
      await db.outboundQueue.update(job.id, {
        status: "deadlettered",
        reroutedToJobId: "replacement",
      })
      expect(await sweepTerminalOutboundRows({ now: job.createdAt + 15 * 86400000 })).toBe(1)
      expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject({
        status: "queued",
        outboundJobId: "replacement",
      })
      await markSent("replacement")
      await db.scheduledTaskRuns.delete(run.id)
      expect(await sweepTerminalOutboundRows({ now: job.createdAt + 17 * 86400000 })).toBe(1)
      expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject({
        status: "delivered",
      })
    })

    it.each([
      { saveFirst: true, receiptOnly: false, sent: true },
      { saveFirst: true, receiptOnly: true, sent: false },
      { saveFirst: false, receiptOnly: false, sent: false },
      { saveFirst: false, receiptOnly: true, sent: true },
    ])(
      "keeps the outcome when cleanup sees the replacement first %j",
      async ({ saveFirst, receiptOnly, sent }) => {
        const { run, job } = await setup("delivered", saveFirst)
        const db = getDb()
        const replacement = await reroute(job.id)
        if (!saveFirst) await schedulerDb.createExecution(run)
        if (receiptOnly) await db.scheduledTaskRuns.delete(run.id)
        if (sent) await markSent(replacement.id)
        else await markDeadlettered(replacement.id, "exhausted", "fixture refusal")
        const settledLast = Date.now() + 1
        await db.outboundQueue.update(job.id, { updatedAt: settledLast })
        const options = { now: settledLast + OUTBOUND_TERMINAL_RETENTION_MS + 1, batchLimit: 1 }
        const expected = { status: sent ? "delivered" : "failed", outboundJobId: replacement.id }
        expect((await schedulerDb.readDeliverySnapshot(run.delivery!)).channels[1]).toMatchObject(
          expected
        )
        expect(await sweepTerminalOutboundRows(options)).toBe(1)
        expect(await db.outboundQueue.get(replacement.id)).toBeUndefined()
        expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject(
          expected
        )
        expect(await sweepTerminalOutboundRows(options)).toBe(1)
        await db.scheduledTaskRuns.delete(run.id)
        expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject(
          expected
        )
      }
    )

    it.each([
      { logs: "incomplete" },
      { logs: undefined },
      { delivery: "incomplete" },
      { delivery: JSON.stringify({ status: "queued", channels: [null] }) },
    ])("archives delivery independently of unreadable execution fields %j", async (patch) => {
      const { run, job } = await setup()
      await markSent(job.id)
      const rows = getDb().scheduledTaskRuns
      await rows.update(run.id, patch)
      const before = await rows.get(run.id)
      expect(await sweepTerminalOutboundRows({ now: Date.now() + 15 * 86400000 })).toBe(1)
      const persisted = await rows.get(run.id)
      expect(persisted?.logs).toBe(before?.logs)
      expect(JSON.parse(persisted!.delivery!).channels[1].status).toBe("delivered")
      await rows.delete(run.id)
      expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1].status).toBe(
        "delivered"
      )
    })

    it.each(["sent", "deadlettered"] as const)(
      "retains the %s outcome beyond queue retention in history and compact receipts",
      async (status) => {
        const { run, job } = await setup()
        if (status === "sent") await markSent(job.id)
        else await markDeadlettered(job.id, "exhausted", "fixture refusal")
        expect(await sweepTerminalOutboundRows({ now: Date.now() + 15 * 86400000 })).toBe(1)
        expect(await getDb().outboundQueue.count()).toBe(0)
        const expected = status === "sent" ? "delivered" : "failed"
        expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject({
          status: expected,
        })
        await getDb().scheduledTaskRuns.delete(run.id)
        expect((await schedulerDb.getExecution(run.id))?.delivery?.channels[1]).toMatchObject({
          status: expected,
        })
      }
    )
  })

  describe("testNotificationChannel", () => {
    it("T106 does not report an unconfirmed desktop permission as an explicit denial", async () => {
      jest.mocked(ensureNotificationPermission).mockResolvedValueOnce("default")
      expect(await testNotificationChannel("desktop")).toEqual({
        success: false,
        reason: "delivery",
      })
      expect(mockSendNotification).not.toHaveBeenCalled()
    })

    it("distinguishes an unsupported host from a denied grant and never attempts delivery", async () => {
      jest.mocked(isTauri).mockReturnValueOnce(false)
      expect(await testNotificationChannel("desktop")).toMatchObject({
        success: false,
        reason: "unsupported",
      })
      jest.mocked(ensureNotificationPermission).mockResolvedValueOnce("denied")
      expect(await testNotificationChannel("desktop")).toMatchObject({
        success: false,
        reason: "permission",
      })
      expect(mockSendNotification).not.toHaveBeenCalled()
    })
    it("should test desktop notification", async () => {
      const result = await testNotificationChannel("desktop")

      expect(result.success).toBe(true)
      expect(mockSendNotification).toHaveBeenCalledWith({
        title: "Notification Test",
        body: "This is a test notification from the scheduler.",
      })
    })

    it("should test toast notification", async () => {
      const result = await testNotificationChannel("toast")

      expect(result.success).toBe(true)
      expect(toast.info).toHaveBeenCalledWith(
        "Notification Test",
        expect.objectContaining({ description: "This is a test notification from the scheduler." })
      )
    })

    it("should return error when webhook URL is missing", async () => {
      const result = await testNotificationChannel("webhook")

      expect(result.success).toBe(false)
      expect(result.error).toBe("Webhook URL is required")
      expect(result.reason).toBe("webhook-url-missing")
    })

    it("should test webhook notification with URL", async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: true })

      const { publishOutboundEvent } = await import("@/lib/webhooks/egress-registry")
      const result = await testNotificationChannel("webhook", "https://example.com/webhook")

      expect(publishOutboundEvent).not.toHaveBeenCalled()
      expect(result.success).toBe(true)
      expect(fetch).toHaveBeenCalled()
    })

    it("should return success for none channel", async () => {
      const result = await testNotificationChannel("none")

      expect(result.success).toBe(true)
    })

    it("reports native desktop notification rejection", async () => {
      mockLocalCall.mockRejectedValueOnce("Test failed")

      const result = await testNotificationChannel("desktop")

      expect(result).toMatchObject({ success: false, reason: "delivery", error: "Test failed" })
      expect(mockLocalCall).toHaveBeenCalledTimes(1)
      expect(mockLocalCall).toHaveBeenCalledWith("plugin:notification|notify", {
        options: {
          title: "Notification Test",
          body: "This is a test notification from the scheduler.",
        },
      })
      expect(mockSendNotification).toHaveBeenCalledWith({
        title: "Notification Test",
        body: "This is a test notification from the scheduler.",
      })
    })
  })

  describe("notification guidance and truncation", () => {
    it("attaches a scheduler task deep-link href and truncates oversized execution errors", async () => {
      const longError = `Stack overflow\n${"x".repeat(500)}`
      const execution: TaskExecution = {
        ...mockExecution,
        id: "exec-long",
        taskId: mockTask.id,
        status: "failed",
        error: longError,
      }
      await deliverTaskNotification(
        {
          ...mockTask,
          notification: { channels: ["toast"], onError: true },
        } as ScheduledTask,
        execution,
        "error"
      )
      expect(mockCenterNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          href: `/scheduler?taskId=${encodeURIComponent(mockTask.id)}`,
          body: expect.stringMatching(/…$/),
        }),
        expect.anything()
      )
      const body = mockCenterNotify.mock.calls.at(-1)?.[0]?.body ?? ""
      expect(body.length).toBeLessThan(300)
      expect(body).not.toContain("\n")
    })
  })

  describe("same-event webhook resend", () => {
    beforeEach(egressFixture.restore)

    it.each([
      "disable",
      "delete",
      "url",
      "event",
      "policy",
      "frequency",
      "replace",
      "compact",
    ] as const)("rechecks webhook eligibility after %s during resend", async (change) => {
      const { createTaskScheduler } = await import("./task-scheduler")
      const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
      const { assertPersonalSink } = await import("@/lib/execution/personal-sink")
      const { sha256String } = await import("@/lib/utils/hash")
      const scheduler = createTaskScheduler()
      const webhookUrl = "https://first.invalid/notice"
      const task = await scheduler.createTask({
        type: "chat",
        name: mockTask.name,
        status: "paused",
        trigger: { type: "interval", intervalMs: 60000 },
        payload: { prompt: "fixture" },
        notification: { channels: ["toast", "webhook"], onComplete: true, webhookUrl },
      })
      const run = await startToolExecutionRun(undefined, { localAuthorization: LOCAL_PERSON_RUN })
      const failed = {
        status: "failed" as const,
        eventType: "complete" as const,
        attemptedAt: Date.now(),
        attempts: 1,
      }
      const targetId = await sha256String(webhookUrl)
      await schedulerDb.createExecution({
        ...mockExecution,
        id: run.id,
        taskId: task.id,
        taskType: task.type,
        delivery: {
          status: "failed",
          eventType: "complete",
          updatedAt: failed.attemptedAt,
          channels: [
            { ...failed, channel: "toast" },
            { ...failed, channel: "webhook", targetId },
          ],
        },
      })
      mockCenterNotify.mockImplementationOnce(async () => {
        if (change === "delete") await scheduler.deleteTask(task.id)
        if (change === "compact") await getDb().scheduledTaskRuns.delete(run.id)
        if (change === "replace")
          await getDb().scheduledTaskRuns.update(run.id, {
            startedAt: new Date(mockExecution.startedAt.getTime() + 1).toISOString(),
          })
        if (change === "disable")
          await scheduler.updateTask(task.id, { notification: { channels: ["toast"] } })
        if (change === "url")
          await scheduler.updateTask(task.id, {
            notification: { webhookUrl: "https://second.invalid/notice" },
          })
        if (change === "event")
          await scheduler.updateTask(task.id, { notification: { onComplete: false } })
        if (change === "frequency")
          await scheduler.updateTask(task.id, {
            trigger: { type: "interval", intervalMs: 120000 },
          })
        return { id: "n", channels: { toast: { status: "delivered" } } }
      })
      if (change === "policy")
        jest.mocked(assertPersonalSink).mockImplementationOnce(async () => {
          await scheduler.updateTask(task.id, { notification: { channels: ["none"] } })
        })
      const originalFetch = global.fetch
      global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 })
      try {
        const report = await scheduler.resendExecutionNotification(run.id, { failedOnly: true })
        expect(mockCenterNotify).toHaveBeenCalledTimes(1)
        const sent = change === "frequency" || change === "compact"
        expect(fetch).toHaveBeenCalledTimes(sent ? 1 : 0)
        const stored = await schedulerDb.getExecution(run.id)
        if (change === "delete" || change === "replace") {
          if (change === "delete") expect(stored).toBeNull()
          else expect(stored?.delivery?.channels.map((row) => row.attempts)).toEqual([1, 1])
          expect(report).toMatchObject({ ok: false, reason: "not-found" })
          return
        }
        if (sent) expect(fetch).toHaveBeenCalledWith(webhookUrl, expect.anything())
        expect(report).toMatchObject({
          attemptDelivery: {
            channels: [
              { channel: "toast", status: "delivered" },
              {
                channel: "webhook",
                targetId,
                status: sent ? "delivered" : "skipped",
                attempts: sent ? 1 : 0,
                ...(!sent && { reason: "target-changed" }),
              },
            ],
          },
        })
        expect(stored?.delivery?.channels).toMatchObject([
          { channel: "toast", status: "delivered", attempts: 2 },
          {
            channel: "webhook",
            targetId,
            status: sent ? "delivered" : "failed",
            attempts: sent ? 2 : 1,
          },
        ])
      } finally {
        global.fetch = originalFetch
        scheduler.stop()
      }
    })
  })
})
