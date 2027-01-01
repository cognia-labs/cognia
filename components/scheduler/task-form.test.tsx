/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { act, render, screen, fireEvent } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () =>
    Object.assign((key: string) => key, {
      has: (key: string) =>
        [
          "delivery.reasons.permission",
          "delivery.reasons.delivery",
          "delivery.reasons.webhook-failed",
          "delivery.reasons.webhook-url-missing",
        ].includes(key),
    }),
  useLocale: () => "en",
}))

jest.mock("@/lib/scheduler/host-support", () => ({
  ...jest.requireActual("@/lib/scheduler/host-support"),
  describeLocalSchedulerHost: () => ({
    platform: "tauri",
    capabilities: ["sidecar", "shell", "keyring", "connector-runtime", "mcp-runtime"],
  }),
}))

// The cron parser is exercised heavily — stub to deterministic results.
jest.mock("@/lib/scheduler/cron-parser", () => ({
  ...jest.requireActual("@/lib/scheduler/cron-parser"),
  validateCronExpression: () => ({ valid: true, error: null }),
  describeCronExpression: (expr: string) => `desc:${expr}`,
  formatCronExpression: (parts: string[]) => parts.join(" "),
  parseCronExpression: () => null,
  // The next-runs preview under the trigger fields expands the cron.
  getNextCronTimes: () => [new Date(Date.now() + 3_600_000), new Date(Date.now() + 7_200_000)],
  getNextCronSequences: jest.fn(() => [
    { first: Date.now() + 3_600_000, step: 3_600_000, count: 2 },
  ]),
}))

jest.mock("@/lib/scheduler/notification-integration", () => ({
  testNotificationChannel: jest.fn(async () => ({ success: true })),
}))

// Stub task-templates to a small list.
jest.mock("@/lib/db/session-attachment-uploads", () => ({
  previewAttachmentUploadCleanup: jest.fn(async () => 3),
  sweepAttachmentUploads: jest.fn(),
}))
jest.mock("@/lib/scheduler/task-templates", () => ({
  ...jest.requireActual("@/lib/scheduler/task-templates"),
  TASK_TEMPLATES: [
    {
      id: "tmpl-1",
      name: "T",
      nameZh: "T",
      description: "D",
      descriptionZh: "D",
      icon: "*",
      category: "data",
      taskType: "chat",
      triggerType: "cron",
      getInput: () => ({ name: "From template" }),
    },
  ],
  TEMPLATE_CATEGORIES: [{ id: "data", name: "Data", nameZh: "数据" }],
}))

// Stub Radix Select / Switch / Collapsible primitives.
jest.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string
    onValueChange: (v: string) => void
    children: React.ReactNode
  }) => (
    <select value={value} onChange={(e) => onValueChange(e.target.value)} data-testid="select-stub">
      {children}
    </select>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectValue: () => null,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}))

jest.mock("@/components/ui/switch")

jest.mock("@/components/ui/collapsible")

jest.mock("@/components/scheduler/timezone-select", () => ({
  __esModule: true,
  TimezoneSelect: ({
    value,
    onValueChange,
  }: {
    value?: string
    onValueChange: (v: string) => void
  }) => (
    <select
      data-testid="tz-stub"
      value={value ?? "UTC"}
      onChange={(e) => onValueChange(e.target.value)}
    >
      <option value="UTC">UTC</option>
      <option value="America/Los_Angeles">LA</option>
      <option value="Asia/Shanghai">Shanghai</option>
      <option value="Europe/Berlin">Berlin</option>
    </select>
  ),
}))

// Stub payload-editors module.
jest.mock("@/components/scheduler/payload-editors", () => ({
  EMPTY_AGENT_TEAM_DRAFT: { teamId: "sq", ultracode: false },
  payloadToAgentTeamDraft: () => ({ teamId: "sq", ultracode: false }),
  agentTeamDraftToPayload: (draft: unknown) => draft,
  squadFitsWorkspace: (_teamId: string, workspaceId?: string) => workspaceId !== "ws_b",
  TeamPayloadEditor: ({ draft }: { draft: { teamId: string } }) => (
    <div data-testid="team-payload-editor">{draft.teamId || "no squad"}</div>
  ),
  ChatPayloadEditor: () => <div data-testid="chat-payload-editor" />,
  ExternalAgentPayloadEditor: () => <div data-testid="external-agent-payload-editor" />,
  EMPTY_CHAT_LIKE_DRAFT: {},
  EMPTY_EXTERNAL_AGENT_DRAFT: {},
  payloadToChatLikeDraft: () => ({}),
  payloadToExternalAgentDraft: () => ({}),
  chatLikeDraftToPayload: () => ({}),
  externalAgentDraftToPayload: () => ({}),
  WorkflowPayloadEditor: () => <div data-testid="workflow-payload-editor" />,
  payloadToWorkflowDraft: () => ({}),
  workflowDraftToPayload: () => ({ workflowId: "wf1" }),
  isChatLikeTaskType: (t: string) => ["chat", "agent", "skill"].includes(t),
  isStructuredEditableTaskType: (t: string) =>
    ["chat", "agent", "skill", "external-agent", "workflow", "agent-team"].includes(t),
  DraftValidationError: class extends Error {},
}))

let mockHostTarget = "local"
jest.mock("@/hooks/scheduler/use-scheduler-host-target", () => ({
  ...jest.requireActual("@/hooks/scheduler/use-scheduler-host-target"),
  useSchedulerHostTarget: () => ({ target: mockHostTarget }),
}))

jest.mock("@/components/usage/run-estimate-hint", () => ({ RunEstimateHint: jest.fn(() => null) }))

import { RunEstimateHint } from "@/components/usage/run-estimate-hint"
import { getNextCronSequences } from "@/lib/scheduler/cron-parser"
import { calculateNextRunTime } from "@/lib/scheduler/lifecycle-plan"
import { applyTaskEdit } from "@/lib/scheduler/task-edit"
import { makeScheduledTask } from "@/lib/storybook/fixtures/scheduler"
import type { UpdateScheduledTaskInput } from "@/types/scheduler"
import { EVENT_TYPE_PRESETS, TaskForm } from "./task-form"
import { useProjectStore } from "@/stores/project/project-store"

const hintMock = RunEstimateHint as unknown as jest.Mock

describe("TaskForm", () => {
  it("renders without throwing", () => {
    render(<TaskForm onSubmit={jest.fn(async () => undefined)} onCancel={jest.fn()} />)
    // The form should render at least one input (the Name field) and a Cancel button.
    expect(document.querySelector("input")).not.toBeNull()
  })

  it("invokes onCancel when the Cancel button is clicked", () => {
    const onCancel = jest.fn()
    render(<TaskForm onSubmit={jest.fn(async () => undefined)} onCancel={onCancel} />)
    const cancelBtn = screen.getAllByRole("button").find((b) => /cancel/i.test(b.textContent || ""))
    if (!cancelBtn) throw new Error("expected a cancel button")
    fireEvent.click(cancelBtn)
    expect(onCancel).toHaveBeenCalled()
  })

  it("renders with initial values when supplied", () => {
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{
          name: "Preset name",
          description: "A description",
          type: "chat",
          trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" } as never,
          payload: {},
          config: {},
          notification: { enabled: true, onStart: false, onComplete: true, onError: true } as never,
        }}
      />
    )
    expect(
      (document.querySelector('input[value="Preset name"]') as HTMLInputElement | null)?.value
    ).toBe("Preset name")
  })

  it("disables the submit button when isSubmitting", () => {
    render(<TaskForm onSubmit={jest.fn(async () => undefined)} onCancel={jest.fn()} isSubmitting />)
    // Find a button that is disabled.
    const disabled = screen.getAllByRole("button").find((b) => (b as HTMLButtonElement).disabled)
    expect(disabled).toBeTruthy()
  })

  it("renders existingTasks list when supplied", () => {
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        existingTasks={[{ id: "t-existing", name: "Existing 1" } as never]}
      />
    )
    // Sanity check — component must not throw, and the form still mounts.
    expect(document.querySelector("input")).not.toBeNull()
  })

  it("offers the event-type presets and keeps a free field for a custom type", () => {
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{ trigger: { type: "event", eventType: "my:custom" } }}
      />
    )
    const custom = screen.getByTestId("scheduler-event-type-custom") as HTMLInputElement
    expect(custom.value).toBe("my:custom")
    const presetSelect = screen
      .getAllByTestId("select-stub")
      .find((select) => select.querySelector("option[value='backup:completed']"))!
    fireEvent.change(presetSelect, { target: { value: "backup:completed" } })
    expect(screen.queryByTestId("scheduler-event-type-custom")).toBeNull()
    expect((presetSelect as HTMLSelectElement).value).toBe("backup:completed")
    fireEvent.change(presetSelect, { target: { value: "custom" } })
    expect((screen.getByTestId("scheduler-event-type-custom") as HTMLInputElement).value).toBe("")
  })

  describe("the outcomes a completion event runs the task on", () => {
    const form = (trigger: Record<string, unknown>, onSubmit = jest.fn()) => {
      render(
        <TaskForm
          initialValues={{ name: "After", type: "test", trigger: trigger as never }}
          onSubmit={onSubmit}
          onCancel={jest.fn()}
        />
      )
      return onSubmit
    }
    const box = (outcome: string) =>
      screen.getByRole("checkbox", { name: `eventOutcomes.${outcome}` })
    const save = () => fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    const goal = { type: "event", eventType: "goal:completed" }

    it("is success alone unless chosen otherwise, and then says nothing about it", () => {
      const onSubmit = form(goal)
      expect(screen.getByTestId("scheduler-event-outcomes")).toHaveAccessibleName(
        "eventOutcomesLabel"
      )
      expect(box("success")).toBeChecked()
      expect(box("failure")).not.toBeChecked()
      save()
      expect(onSubmit.mock.calls[0][0].trigger).toMatchObject(goal)
      expect(onSubmit.mock.calls[0][0].trigger).not.toHaveProperty("outcomes")
    })

    it("sends the ones that were chosen, and needs at least one", () => {
      const onSubmit = form({ ...goal, outcomes: ["failure"] })
      expect(box("failure")).toBeChecked()
      fireEvent.click(box("failure"))
      save()
      expect(onSubmit).not.toHaveBeenCalled()
      expect(screen.getByText("eventOutcomesRequired")).toBeInTheDocument()
      fireEvent.click(box("cancelled"))
      fireEvent.click(box("success"))
      save()
      expect(onSubmit.mock.calls[0][0].trigger).toMatchObject({
        ...goal,
        outcomes: ["success", "cancelled"],
      })
    })

    it("is not asked of an event that tells no outcome", () => {
      form({ type: "event", eventType: "job:exited" })
      expect(screen.queryByTestId("scheduler-event-outcomes")).toBeNull()
    })

    // X01: seven of the events on offer were never sent, so the task never ran.
    it("offers what Cognia sends, and says that another name has to come from elsewhere", () => {
      form({ type: "event", eventType: "session:created" })
      const presets = [
        ...screen
          .getAllByTestId("select-stub")
          .find((select) => select.querySelector("option[value='goal:completed']"))!
          .querySelectorAll("option"),
      ].map((option) => (option as HTMLOptionElement).value)
      expect(presets).toEqual([...EVENT_TYPE_PRESETS, "custom"])
      expect(presets.filter((type) => /^(session|sync):|:needed$/.test(type))).toEqual([])
      // A task made for one of them still opens, as what it is.
      expect(screen.getByTestId("scheduler-event-type-custom")).toHaveValue("session:created")
      expect(screen.getByText("eventTypeCustomHelp")).toBeInTheDocument()
    })
  })

  it("labels the progress notification inert for every type but plugin", () => {
    const chat = render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{ type: "chat" }}
      />
    )
    expect(screen.getByTestId("notify-on-progress-switch")).toBeDisabled()
    expect(screen.getByTestId("notify-on-progress-hint")).toBeInTheDocument()
    chat.unmount()
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{ type: "plugin" }}
      />
    )
    expect(screen.getByTestId("notify-on-progress-switch")).not.toBeDisabled()
    expect(screen.queryByTestId("notify-on-progress-hint")).toBeNull()
  })

  it("round-trips the due-reminder switch into notification.dueReminder", async () => {
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(<TaskForm onSubmit={onSubmit} onCancel={jest.fn()} />)
    const toggle = screen.getByTestId("notify-due-reminder-switch") as HTMLInputElement
    // On by default — muting is a per-task choice the toast's Mute can write.
    expect(toggle.checked).toBe(true)
    fireEvent.click(toggle)
    fireEvent.change(document.querySelector("input") as HTMLInputElement, {
      target: { value: "Reminder task" },
    })
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByTestId("scheduler-task-form")
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        notification: expect.objectContaining({ dueReminder: false }),
      })
    )
  })

  it("seeds tags from the task, edits them, and always submits the list", async () => {
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(
      <TaskForm
        onSubmit={onSubmit}
        onCancel={jest.fn()}
        initialValues={{
          name: "Tagged",
          type: "chat",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          payload: { prompt: "hello" },
          tags: ["ops", "nightly"],
        }}
      />
    )
    expect(screen.getAllByTestId("task-tags-input-chip").map((chip) => chip.textContent)).toEqual([
      "ops",
      "nightly",
    ])
    // Remove both: an edit that clears the last tag must submit `[]`, not omit it.
    fireEvent.keyDown(screen.getByTestId("task-tags-input-field"), { key: "Backspace" })
    fireEvent.keyDown(screen.getByTestId("task-tags-input-field"), { key: "Backspace" })
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByTestId("scheduler-task-form")
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ tags: [] }))
  })

  it("seeds dueReminder from an existing task and stays enabled on due-time triggers", () => {
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{
          type: "chat",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          notification: { onStart: false, onComplete: true, onError: true, dueReminder: false },
        }}
      />
    )
    const toggle = screen.getByTestId("notify-due-reminder-switch") as HTMLInputElement
    expect(toggle.checked).toBe(false)
    expect(toggle).not.toBeDisabled()
  })

  it("labels the due reminder inert for event triggers — they never come due", () => {
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{ type: "chat", trigger: { type: "event", eventType: "x:y" } }}
      />
    )
    expect(screen.getByTestId("notify-due-reminder-switch")).toBeDisabled()
    expect(screen.getByTestId("notify-due-reminder-hint")).toBeInTheDocument()
  })

  it("shows lifecycle and jitter controls for recurring triggers only", () => {
    const first = render(
      <TaskForm onSubmit={jest.fn(async () => undefined)} onCancel={jest.fn()} />
    )
    // Default trigger is cron — recurring controls present.
    expect(screen.getByTestId("scheduler-end-date-input")).toBeInTheDocument()
    expect(screen.getByTestId("scheduler-max-runs-input")).toBeInTheDocument()
    expect(screen.getByTestId("scheduler-jitter-input")).toBeInTheDocument()
    first.unmount()

    // Fresh mount with a one-time trigger — recurring controls absent.
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{
          name: "Once task",
          type: "chat",
          trigger: { type: "once", runAt: new Date(Date.now() + 86_400_000) } as never,
        }}
      />
    )
    expect(screen.queryByTestId("scheduler-end-date-input")).not.toBeInTheDocument()
    expect(screen.queryByTestId("scheduler-jitter-input")).not.toBeInTheDocument()
  })

  it("submits overlap policy, lifecycle bounds, and jitter", async () => {
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(<TaskForm onSubmit={onSubmit} onCancel={jest.fn()} />)

    const nameInput = document.querySelector("input") as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: "Policy task" } })
    fireEvent.change(screen.getByTestId("scheduler-end-date-input"), {
      target: { value: "2030-01-01" },
    })
    fireEvent.change(screen.getByTestId("scheduler-max-runs-input"), {
      target: { value: "5" },
    })
    fireEvent.change(screen.getByTestId("scheduler-jitter-input"), {
      target: { value: "30" },
    })

    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByTestId("scheduler-task-form")

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Policy task",
        endAt: expect.any(Date),
        trigger: expect.objectContaining({ jitterMs: 30_000 }),
        config: expect.objectContaining({
          overlapPolicy: "skip",
          allowConcurrent: false,
          maxRuns: 5,
        }),
      })
    )
  })

  // The `im` channel is only reachable if the toggle exists AND the typed
  // conversation reaches the submitted config — the whole point of wiring it.
  describe("IM notification channel", () => {
    it("hides the conversation field until the IM channel is selected", () => {
      render(<TaskForm onSubmit={jest.fn(async () => undefined)} onCancel={jest.fn()} />)
      expect(screen.queryByLabelText("notifyImConversation")).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole("button", { name: "channelIm" }))
      expect(screen.getByLabelText("notifyImConversation")).toBeInTheDocument()
    })

    it("submits the typed conversation as the task's imTarget", async () => {
      const onSubmit = jest.fn(
        async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
      )
      render(<TaskForm onSubmit={onSubmit} onCancel={jest.fn()} />)

      fireEvent.change(document.querySelector("input") as HTMLInputElement, {
        target: { value: "Digest task" },
      })
      fireEvent.click(screen.getByRole("button", { name: "channelIm" }))
      fireEvent.change(screen.getByLabelText("notifyImConversation"), {
        target: { value: " slack:ops:C1 " },
      })

      fireEvent.click(screen.getByTestId("scheduler-task-submit"))
      await screen.findByTestId("scheduler-task-form")

      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          notification: expect.objectContaining({
            channels: expect.arrayContaining(["im"]),
            // Trimmed — a stray space would silently target nothing.
            imTarget: { conversationKey: "slack:ops:C1" },
          }),
        })
      )
    })

    // Empty means "use the global ops channel", which is expressed by the field
    // being absent rather than by an empty string.
    it("omits imTarget entirely when the conversation is left blank", async () => {
      // The mock needs a declared parameter: a 0-arg `jest.fn` types
      // `mock.calls` as an empty tuple, so `calls[0][0]` fails to compile.
      const onSubmit = jest.fn(
        async (_input: { notification: Record<string, unknown> }) => undefined
      )
      render(
        <TaskForm
          onSubmit={onSubmit as unknown as React.ComponentProps<typeof TaskForm>["onSubmit"]}
          onCancel={jest.fn()}
        />
      )

      fireEvent.change(document.querySelector("input") as HTMLInputElement, {
        target: { value: "Digest task" },
      })
      fireEvent.click(screen.getByRole("button", { name: "channelIm" }))

      fireEvent.click(screen.getByTestId("scheduler-task-submit"))
      await screen.findByTestId("scheduler-task-form")

      const submitted = onSubmit.mock.calls[0][0]
      expect(submitted.notification.channels).toContain("im")
      expect(submitted.notification).not.toHaveProperty("imTarget")
    })

    it("seeds the conversation field from an existing task", () => {
      render(
        <TaskForm
          onSubmit={jest.fn(async () => undefined)}
          onCancel={jest.fn()}
          initialValues={{
            name: "Existing",
            type: "chat",
            trigger: { type: "interval", intervalMs: 60_000 },
            notification: {
              onStart: false,
              onComplete: true,
              onError: true,
              channels: ["im"],
              imTarget: { conversationKey: "discord:a1:ch_seeded" },
            },
          }}
        />
      )
      expect(screen.getByLabelText("notifyImConversation")).toHaveValue("discord:a1:ch_seeded")
    })
  })

  it("keeps a saved zero timeout, retry count and retry delay through edit and submit", async () => {
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(
      <TaskForm
        onSubmit={onSubmit}
        onCancel={jest.fn()}
        initialValues={{
          name: "Never retry",
          type: "chat",
          trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" } as never,
          config: { timeout: 0, maxRetries: 0, retryDelay: 0 } as never,
        }}
      />
    )

    const field = (label: string) =>
      screen.getByText(label).parentElement!.querySelector("input") as HTMLInputElement
    expect(field("maxRetries")).toHaveValue(0)
    expect(field("retryDelayMs")).toHaveValue(0)
    expect(field("timeoutMs")).toHaveValue(0)

    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByTestId("scheduler-task-form")

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ timeout: 0, maxRetries: 0, retryDelay: 0 }),
      })
    )
  })

  it.each([
    ["a workflow is not run twice unless somebody says so", "workflow", undefined, 0],
    ["a workflow keeps the retries it was given", "workflow", 2, 2],
    ["a script is not run twice unless somebody says so", "script", undefined, 0],
    ["a script keeps the retries it was given", "script", 2, 2],
    ["other tasks keep the shared default", "chat", undefined, 3],
  ])("retries: %s", async (_name, type, chosen, expected) => {
    const hint = type === "chat" ? undefined : `payload.${type}.retryHint`
    const payload = {
      workflow: { workflowId: "wf1" },
      script: { language: "bash", code: "true" },
      chat: { message: "hi" },
    }[type]
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(
      <TaskForm
        onSubmit={onSubmit}
        onCancel={jest.fn()}
        initialValues={
          {
            name: "Nightly",
            type,
            trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" },
            payload,
            ...(chosen === undefined ? {} : { config: { maxRetries: chosen } }),
          } as never
        }
      />
    )
    const field = screen.getByLabelText("maxRetries")
    expect(field).toHaveValue(expected)
    expect(field).toHaveAccessibleDescription(hint ?? "")

    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByTestId("scheduler-task-form")
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ maxRetries: expected }) })
    )
  })

  it("seeds the overlap policy from legacy allowConcurrent and mirrors it on submit", async () => {
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(
      <TaskForm
        onSubmit={onSubmit}
        onCancel={jest.fn()}
        initialValues={{
          name: "Legacy concurrent",
          type: "chat",
          trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" } as never,
          config: { allowConcurrent: true } as never,
        }}
      />
    )

    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByTestId("scheduler-task-form")

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ overlapPolicy: "allow", allowConcurrent: true }),
      })
    )
  })

  it("disables task types the target host cannot run and explains why", () => {
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{ name: "Unsupported", type: "chat" }}
        hostForTesting={{ platform: "web", capabilities: ["webview"] }}
      />
    )
    // Web-standalone has no sidecar → chat is disabled and, being the default
    // type, surfaces the inline warning; test needs nothing → enabled.
    const chat = screen.getByTestId("task-type-chat")
    expect(chat).toBeDisabled()
    expect(screen.getByTestId("scheduler-task-submit")).toBeDisabled()
    expect(chat.getAttribute("data-host-supported")).toBe("false")
    expect(chat.getAttribute("title")).toContain("hostSupport.reason.")
    expect(screen.getByTestId("task-type-test")).not.toBeDisabled()
    expect(screen.getByTestId("task-type-host-warning")).toBeInTheDocument()
  })

  it("never offers card-authored types in the picker", () => {
    render(<TaskForm onSubmit={jest.fn(async () => undefined)} onCancel={jest.fn()} />)
    expect(screen.queryByTestId("task-type-twin")).not.toBeInTheDocument()
    expect(screen.queryByTestId("task-type-radar-report")).not.toBeInTheDocument()
    expect(screen.queryByTestId("task-type-connection:presence:refresh")).not.toBeInTheDocument()
    expect(screen.getByTestId("task-type-plugin")).toBeInTheDocument()
  })

  it("enables every type on a full desktop host and hides the warning", () => {
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        hostForTesting={{
          platform: "tauri",
          capabilities: ["shell", "sidecar", "keyring", "connector-runtime", "mcp-runtime"],
        }}
      />
    )
    expect(screen.getByTestId("task-type-chat")).not.toBeDisabled()
    expect(screen.getByTestId("task-type-script")).not.toBeDisabled()
    expect(screen.queryByTestId("task-type-host-warning")).not.toBeInTheDocument()
  })

  it("rejects an end time in the past", async () => {
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(<TaskForm onSubmit={onSubmit} onCancel={jest.fn()} />)

    const nameInput = document.querySelector("input") as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: "Past end" } })
    fireEvent.change(screen.getByTestId("scheduler-end-date-input"), {
      target: { value: "2000-01-01" },
    })

    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByText("lifecycle.endAtInPast")

    expect(onSubmit).not.toHaveBeenCalled()
  })
})

/** ADR-0232: an advisory estimate for task types that launch a long agent run. */
describe("TaskForm — run estimate", () => {
  beforeEach(() => hintMock.mockClear())

  it("estimates a conversation task from scheduled history and follows the type", () => {
    render(
      <TaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        hostForTesting={{
          platform: "tauri",
          capabilities: ["shell", "sidecar", "keyring", "connector-runtime", "mcp-runtime"],
        }}
      />
    )
    expect(hintMock.mock.lastCall?.[0].query).toEqual({ surface: "scheduled", model: null })
    fireEvent.click(screen.getByTestId("task-type-goal"))
    expect(hintMock.mock.lastCall?.[0].query).toEqual({ surface: "goal" })
  })

  it("shows no estimate for a type that launches no agent run", () => {
    render(<TaskForm onSubmit={jest.fn(async () => undefined)} onCancel={jest.fn()} />)
    fireEvent.click(screen.getByTestId("task-type-test"))
    hintMock.mockClear()
    fireEvent.change(document.querySelector("input") as HTMLInputElement, {
      target: { value: "rename" },
    })
    expect(hintMock).not.toHaveBeenCalled()
  })
})

describe("TaskForm — default timezone from Settings", () => {
  const noop = { onSubmit: jest.fn(async () => undefined), onCancel: jest.fn() }

  it("starts a blank create on the configured default timezone", () => {
    // The blank create sheet has no `trigger` for `seedTaskDefaults` to write
    // the timezone onto, so it arrives as its own prop.
    render(<TaskForm {...noop} defaultTimezone="Asia/Shanghai" />)
    expect(screen.getByTestId("tz-stub")).toHaveValue("Asia/Shanghai")
  })

  it("lets an explicit trigger timezone win over the default", () => {
    render(
      <TaskForm
        {...noop}
        defaultTimezone="Asia/Shanghai"
        initialValues={{ trigger: { type: "cron", timezone: "Europe/Berlin" } }}
      />
    )
    expect(screen.getByTestId("tz-stub")).toHaveValue("Europe/Berlin")
  })

  it("still falls back to UTC when neither is set", () => {
    render(<TaskForm {...noop} />)
    expect(screen.getByTestId("tz-stub")).toHaveValue("UTC")
  })
})

describe("TaskForm — webhook notification channel", () => {
  // `webhook` was missing from this picker while the settings defaults card
  // offered it, so a default of webhook could not be switched off (or on) for
  // an individual task, and the URL had nowhere to be edited.
  const noop = { onSubmit: jest.fn(async () => undefined), onCancel: jest.fn() }

  it("offers every channel the scheduler can deliver on", () => {
    render(<TaskForm {...noop} />)
    for (const label of ["channelDesktop", "channelToast", "channelIm", "channelWebhook"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument()
    }
  })

  it("labels channels rather than rendering the raw enum", () => {
    render(<TaskForm {...noop} />)
    expect(screen.queryByRole("button", { name: "im" })).not.toBeInTheDocument()
  })

  it("hides the URL field until the webhook channel is selected", () => {
    render(<TaskForm {...noop} />)
    expect(screen.queryByLabelText("webhookUrl")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "channelWebhook" }))
    expect(screen.getByLabelText("webhookUrl")).toBeInTheDocument()
  })

  it("submits the typed URL on the task's notification block", async () => {
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(<TaskForm onSubmit={onSubmit} onCancel={jest.fn()} />)
    fireEvent.change(document.querySelector("input") as HTMLInputElement, {
      target: { value: "Digest task" },
    })
    fireEvent.click(screen.getByRole("button", { name: "channelWebhook" }))
    fireEvent.change(screen.getByLabelText("webhookUrl"), {
      target: { value: " https://example.com/hook " },
    })
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByTestId("scheduler-task-form")
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        notification: expect.objectContaining({
          channels: expect.arrayContaining(["webhook"]),
          // Trimmed — a stray space would produce an unreachable URL.
          webhookUrl: "https://example.com/hook",
        }),
      })
    )
  })

  it("omits the URL when the webhook channel is not selected", async () => {
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(
      <TaskForm
        onSubmit={onSubmit}
        onCancel={jest.fn()}
        initialValues={{ notification: { webhookUrl: "https://stale/hook" } }}
      />
    )
    fireEvent.change(document.querySelector("input") as HTMLInputElement, {
      target: { value: "Digest task" },
    })
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByTestId("scheduler-task-form")
    const submitted = onSubmit.mock.calls[0][0] as {
      notification?: { webhookUrl?: string }
    }
    expect(submitted.notification?.webhookUrl).toBeUndefined()
  })

  it("seeds the URL field from an existing task", () => {
    render(
      <TaskForm
        {...noop}
        initialValues={{
          notification: { channels: ["webhook"], webhookUrl: "https://example.com/hook" },
        }}
      />
    )
    expect(screen.getByLabelText("webhookUrl")).toHaveValue("https://example.com/hook")
  })
})

describe("TaskForm — next runs preview", () => {
  it("T066 matches the saved next run when removing today's exclusion", async () => {
    const now = new Date("2030-04-20T08:00:00Z")
    jest.useFakeTimers({ now })
    const parser = jest.requireActual<typeof import("@/lib/scheduler/cron-parser")>(
      "@/lib/scheduler/cron-parser"
    )
    try {
      await jest
        .mocked(getNextCronSequences)
        .withImplementation(parser.getNextCronSequences, async () => {
          const task = makeScheduledTask({
            type: "custom",
            payload: {},
            trigger: {
              type: "cron",
              cronExpression: "0 9 * * *",
              timezone: "UTC",
              excludedDates: ["2030-04-20"],
            },
            nextRunAt: new Date("2030-04-21T09:00:00Z"),
          })
          const onSubmit = jest.fn(async (_input: UpdateScheduledTaskInput) => undefined)
          render(<TaskForm editing initialValues={task} onSubmit={onSubmit} onCancel={jest.fn()} />)
          expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Apr 21")
          fireEvent.click(
            screen.getByRole("button", { name: "personalSchedule.removeExcludedDate" })
          )
          fireEvent.click(screen.getByTestId("scheduler-task-submit"))
          await Promise.resolve()
          expect(onSubmit).toHaveBeenCalledTimes(1)
          const edits = applyTaskEdit(task, onSubmit.mock.calls[0][0])
          expect(edits.trigger).not.toHaveProperty("excludedDates")
          const saved = calculateNextRunTime({ ...task, ...edits }, { fromDate: now })
          expect(saved?.toISOString()).toBe("2030-04-20T09:00:00.000Z")
          expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Apr 20")
        })
    } finally {
      jest.useRealTimers()
    }
  })

  it("T066 bounds the proposed interval by the deadline before saving it", () => {
    render(
      <TaskForm
        initialValues={{
          trigger: { type: "interval", intervalMs: 60_000 },
          endAt: new Date(Date.now() + 85_000),
        }}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
      />
    )
    expect(screen.getAllByTestId("trigger-preview-date")).toHaveLength(1)
  })

  it("T066 preserves the reviewed slot until cadence changes and counts previous runs", () => {
    const nextRunAt = new Date(Date.now() + 17 * 60_000)
    const task = {
      trigger: {
        type: "interval" as const,
        intervalMs: 60_000,
        timezone: "UTC",
        nextRunOverride: { runAt: nextRunAt, replacesSlot: new Date(Date.now() + 60_000) },
      },
      config: { maxRuns: 4 },
      runCount: 3,
      nextRunAt,
    }
    render(<TaskForm editing initialValues={task} onSubmit={jest.fn()} onCancel={jest.fn()} />)
    const time = nextRunAt.toLocaleTimeString("en", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZone: "UTC",
    })
    expect(screen.getByTestId("trigger-preview-date")).toHaveTextContent(time)
    expect(screen.getByTestId("trigger-preview-date").querySelector("time")).toHaveAttribute(
      "datetime",
      nextRunAt.toISOString()
    )
    fireEvent.change(screen.getByRole("spinbutton", { name: "intervalMinutes" }), {
      target: { value: "2" },
    })
    expect(screen.getByTestId("trigger-preview-date")).not.toHaveTextContent(time)
  })

  it("shows when the trigger being written will fire", () => {
    render(<TaskForm onSubmit={jest.fn(async () => undefined)} onCancel={jest.fn()} />)
    const preview = screen.getByTestId("trigger-preview")
    expect(preview).toHaveAttribute("data-state", "dates")
    expect(screen.getAllByTestId("trigger-preview-date")).toHaveLength(2)
  })
})

describe("TaskForm — excluded dates and condition monitoring", () => {
  it("submits excluded dates, notifyOnlyOnChange, and stopCondition", async () => {
    const onSubmit = jest.fn(
      async (_input: import("@/types/scheduler").CreateScheduledTaskInput) => undefined
    )
    render(
      <TaskForm
        onSubmit={onSubmit}
        onCancel={jest.fn()}
        initialValues={{
          name: "Price watch",
          type: "custom",
          trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" },
          config: {
            timeout: 60_000,
            maxRetries: 0,
            retryDelay: 1_000,
            runMissedOnStartup: false,
            stopCondition: { mode: "output-matches", pattern: "IN STOCK", matchCount: 2 },
          },
          notification: {
            onStart: false,
            onComplete: true,
            onError: true,
            notifyOnlyOnChange: true,
            channels: ["toast"],
          },
        }}
      />
    )

    fireEvent.change(screen.getByTestId("scheduler-excluded-date-input"), {
      target: { value: "2026-10-01" },
    })
    fireEvent.click(screen.getByTestId("scheduler-excluded-date-add"))
    expect(screen.getAllByTestId("scheduler-excluded-date-chip")).toHaveLength(1)

    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    await screen.findByTestId("scheduler-task-form")

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: expect.objectContaining({
          excludedDates: ["2026-10-01"],
        }),
        notification: expect.objectContaining({
          notifyOnlyOnChange: true,
        }),
        config: expect.objectContaining({
          stopCondition: {
            mode: "output-matches",
            pattern: "IN STOCK",
            matchCount: 2,
          },
        }),
      })
    )
  })
})

describe("the workspace a new task goes to (W06)", () => {
  const initialValues = {
    name: "Nightly",
    type: "test",
    trigger: { type: "event", eventType: "x" },
  } as const
  const picker = () =>
    screen.getAllByTestId("select-stub").find((select) => select.textContent?.includes("unbound"))
  const submit = () => fireEvent.click(screen.getByTestId("scheduler-task-submit"))
  const mount = (props: Partial<React.ComponentProps<typeof TaskForm>> = {}) => {
    const onSubmit = jest.fn()
    render(
      <TaskForm initialValues={initialValues} onSubmit={onSubmit} onCancel={jest.fn()} {...props} />
    )
    return onSubmit
  }

  beforeEach(() =>
    useProjectStore.setState({
      activeProjectId: "ws_a",
      projects: [
        { id: "ws_a", name: "Backend" },
        { id: "ws_b", name: "Docs" },
      ] as never,
    })
  )
  afterEach(() => {
    mockHostTarget = "local"
    useProjectStore.setState({ activeProjectId: null, projects: [] })
  })

  it("is the one open when the form opened, shown and sent", () => {
    const onSubmit = mount()
    expect(picker()).toHaveValue("ws_a")
    act(() => useProjectStore.setState({ activeProjectId: "ws_b" }))
    expect(picker()).toHaveValue("ws_a")
    submit()
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "ws_a", workspaceResolved: true })
    )
  })

  it("is the one its draft names, before the one on screen", () => {
    const onSubmit = mount({ initialValues: { ...initialValues, projectId: "ws_b" } })
    submit()
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ projectId: "ws_b" }))
  })

  it("can be none, which is an answer and not a missing one", () => {
    const onSubmit = mount()
    fireEvent.click(screen.getByTestId("scheduler-condition-new-commits"))
    fireEvent.change(picker()!, { target: { value: "__unbound__" } })
    submit()
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: undefined, workspaceResolved: true })
    )
    expect(onSubmit.mock.calls[0][0].config.conditions).toBeUndefined()
  })

  it("does not keep a Squad of the workspace it left", () => {
    mount({ initialValues: { ...initialValues, type: "agent-team" } })
    expect(screen.getByTestId("team-payload-editor")).toHaveTextContent("sq")
    fireEvent.change(picker()!, { target: { value: "ws_b" } })
    expect(screen.getByTestId("team-payload-editor")).toHaveTextContent("no squad")
  })

  it("is left to a paired Host, whose workspaces are not these", () => {
    mockHostTarget = "paired"
    const onSubmit = mount({
      hostForTesting: { platform: "tauri", capabilities: ["sidecar", "shell"] } as never,
    })
    expect(picker()).toBeUndefined()
    submit()
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty("workspaceResolved")
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty("projectId")
  })
})

describe("run conditions", () => {
  const config = { timeout: 1_000, maxRetries: 0, retryDelay: 0, runMissedOnStartup: false }
  const mount = (props: Partial<React.ComponentProps<typeof TaskForm>>) => {
    const onSubmit = jest.fn()
    render(<TaskForm onSubmit={onSubmit} onCancel={jest.fn()} {...props} />)
    return onSubmit
  }
  const toggle = () => screen.getByTestId("scheduler-condition-new-commits")

  afterEach(() => useProjectStore.setState({ activeProjectId: null }))

  it("sends what a new task in the open workspace asks", () => {
    useProjectStore.setState({ activeProjectId: "ws" })
    const onSubmit = mount({
      initialValues: { name: "Nightly", type: "test", trigger: { type: "event", eventType: "x" } },
    })
    fireEvent.click(toggle())
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ conditions: [{ kind: "new-commits" }] }),
      })
    )
  })

  it("clears the last condition of an existing task", () => {
    const onSubmit = mount({
      editing: true,
      initialValues: {
        name: "Nightly",
        type: "test",
        projectId: "ws",
        trigger: { type: "event", eventType: "x" },
        config: { ...config, conditions: [{ kind: "new-commits" }] },
      },
    })
    fireEvent.click(toggle())
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    expect(onSubmit).toHaveBeenCalledWith({ clearFields: ["config.conditions"] })
  })

  it("does not lend an existing task the open workspace", () => {
    useProjectStore.setState({ activeProjectId: "ws" })
    mount({
      editing: true,
      initialValues: {
        name: "Nightly",
        type: "test",
        trigger: { type: "event", eventType: "x" },
        config,
      },
    })
    expect(toggle()).toBeDisabled()
  })
})

describe("scheduler edit semantics", () => {
  it.each([1000, 1500, 30000, 300000, 903125])("keeps a draft's %i ms interval", (intervalMs) => {
    const onSubmit = jest.fn()
    render(
      <TaskForm
        initialValues={{ name: "Timer", type: "test", trigger: { type: "interval", intervalMs } }}
        onSubmit={onSubmit}
        onCancel={jest.fn()}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0].trigger.intervalMs).toBe(intervalMs)
  })
  it.each([1000, 1500, 30000])("keeps the %i ms interval when renaming a task", (intervalMs) => {
    const onSubmit = jest.fn()
    render(
      <TaskForm
        editing
        initialValues={{ name: "Timer", type: "test", trigger: { type: "interval", intervalMs } }}
        onSubmit={onSubmit}
        onCancel={jest.fn()}
      />
    )
    fireEvent.change(screen.getByDisplayValue("Timer"), { target: { value: "Revised" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(onSubmit).toHaveBeenCalledWith({ name: "Revised" })
  })

  it("keeps the interval field and submit validation at the scheduler's one-second minimum", () => {
    const onSubmit = jest.fn()
    render(
      <TaskForm
        initialValues={{
          name: "Timer",
          type: "test",
          trigger: { type: "interval", intervalMs: 1500 },
        }}
        onSubmit={onSubmit}
        onCancel={jest.fn()}
      />
    )
    const field = screen.getByRole("spinbutton", { name: "intervalMinutes" })
    expect(field).toHaveValue(0.025)
    expect(field).toBeValid()
    fireEvent.change(field, { target: { value: String(999 / 60000) } })
    expect(field).toBeInvalid()
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(screen.getByText("intervalTooShort")).toBeVisible()
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.change(field, { target: { value: String(1000 / 60000) } })
    expect(field).toBeValid()
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0].trigger.intervalMs).toBe(1000)
  })
  it("confirms a paused copy without widening event scope or discarding execution settings", () => {
    const original = {
      workspaceResolved: true,
      projectId: "project",
      status: "paused",
      name: "Copy",
      description: "Remove",
      type: "test",
      trigger: { type: "event", eventType: "build:finished", eventSource: "project-events" },
      config: { queueRetentionMs: 5000, maxRuns: 3 },
      notification: { onError: false },
      onFailureTaskIds: ["recover"],
      onSuccessTaskIds: ["summarize"],
      endAt: new Date(Date.now() + 60_000),
    } as const
    const onSubmit = jest.fn()
    render(
      <TaskForm
        initialValues={{
          ...original,
          onFailureTaskIds: [...original.onFailureTaskIds],
          onSuccessTaskIds: [...original.onSuccessTaskIds],
        }}
        onSubmit={onSubmit}
        onCancel={jest.fn()}
      />
    )
    fireEvent.change(screen.getByDisplayValue("Copy"), { target: { value: "Renamed" } })
    fireEvent.change(screen.getByDisplayValue("Remove"), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ ...original, name: "Renamed", description: undefined })
    )
  })
  it("T066 links the schedule controls to the displayed date, time and run limits", () => {
    const { rerender } = render(
      <TaskForm
        key="once"
        initialValues={{ name: "Once", type: "test", trigger: { type: "once" } }}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
      />
    )
    expect(screen.getByLabelText("date")).toHaveAttribute("type", "date")
    expect(screen.getByLabelText("time")).toHaveAttribute("type", "time")
    rerender(<TaskForm key="cron" onSubmit={jest.fn()} onCancel={jest.fn()} />)
    expect(screen.getByLabelText("lifecycle.endDate")).toHaveAttribute("type", "date")
    expect(screen.getByLabelText("lifecycle.endTime")).toHaveAttribute("type", "time")
    expect(screen.getByLabelText("lifecycle.maxRuns")).toHaveAttribute("type", "number")
  })

  it("retains an untouched instant including its seconds and milliseconds", () => {
    const runAt = new Date(Date.now() + 86_400_123)
    const onSubmit = jest.fn()
    render(
      <TaskForm
        initialValues={{ name: "Once", type: "test", trigger: { type: "once", runAt } }}
        onSubmit={onSubmit}
        onCancel={jest.fn()}
      />
    )
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: expect.objectContaining({ runAt }) })
    )
  })
  it("only sends the rename when the event trigger, payload and hidden deadline are untouched", () => {
    const onSubmit = jest.fn()
    render(
      <TaskForm
        editing
        initialValues={{
          name: "Old",
          type: "test",
          trigger: { type: "event", eventType: "build:finished" },
          endAt: new Date(Date.now() + 90_123),
        }}
        onSubmit={onSubmit}
        onCancel={jest.fn()}
      />
    )
    expect(screen.getByTestId("task-type-chat")).toBeDisabled()
    fireEvent.change(screen.getByDisplayValue("Old"), { target: { value: "New" } })
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    expect(onSubmit).toHaveBeenCalledWith({ name: "New" })
  })
  it("sends explicit clear operations through JSON", () => {
    const onSubmit = jest.fn()
    render(
      <TaskForm
        editing
        initialValues={{
          name: "Example",
          description: "Old",
          type: "test",
          trigger: { type: "interval", intervalMs: 300000 },
          notification: { channels: ["im"], imTarget: { conversationKey: "chat-123" } },
        }}
        onSubmit={onSubmit}
        onCancel={jest.fn()}
      />
    )
    for (const old of ["Old", "chat-123"])
      fireEvent.change(screen.getByDisplayValue(old), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("scheduler-task-submit"))
    expect(JSON.parse(JSON.stringify(onSubmit.mock.calls[0][0]))).toEqual({
      clearFields: expect.arrayContaining(["description", "notification.imTarget"]),
    })
  })
  it("tests only the current, valid webhook URL", async () => {
    const { testNotificationChannel } = jest.requireMock("@/lib/scheduler/notification-integration")
    testNotificationChannel.mockClear()
    render(
      <TaskForm
        initialValues={{ notification: { channels: ["webhook"] } }}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
      />
    )
    const test = screen.getByRole("button", { name: "testChannel" })
    fireEvent.click(test)
    expect(screen.getByText(/delivery.reasons.webhook-url-missing/)).toBeVisible()
    fireEvent.change(screen.getByLabelText("webhookUrl"), {
      target: { value: "example.invalid" },
    })
    fireEvent.click(test)
    expect(screen.getByText(/testWebhookInvalid/)).toBeVisible()
    expect(testNotificationChannel).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText("webhookUrl"), {
      target: { value: "https://hooks.example.test/channel" },
    })
    fireEvent.click(test)
    expect(testNotificationChannel).toHaveBeenCalledTimes(1)
    expect(testNotificationChannel).toHaveBeenCalledWith(
      "webhook",
      "https://hooks.example.test/channel",
      ""
    )
    await screen.findByText(/testSuccess/)
  })
  it.each(["rejected", "returned", "unknownReason", "webhook-failed", "webhook-url-missing"])(
    "localizes a %s webhook test failure",
    async (mode) => {
      const { testNotificationChannel } = jest.requireMock(
        "@/lib/scheduler/notification-integration"
      )
      const detail = "Webhook notification failed for task-webhook"
      if (mode === "rejected") testNotificationChannel.mockRejectedValueOnce(new Error(detail))
      else
        testNotificationChannel.mockResolvedValueOnce({
          success: false,
          error: detail,
          reason:
            mode === "unknownReason" ? "future-error" : mode === "returned" ? undefined : mode,
        })
      render(
        <TaskForm
          initialValues={{
            notification: {
              channels: ["webhook"],
              webhookUrl: "https://hooks.example.test/channel",
            },
          }}
          onSubmit={jest.fn()}
          onCancel={jest.fn()}
        />
      )
      fireEvent.click(screen.getByRole("button", { name: "testChannel" }))
      await screen.findByText(
        mode === "webhook-url-missing"
          ? /delivery.reasons.webhook-url-missing/
          : /delivery.reasons.webhook-failed/
      )
      expect(screen.queryByText(/Webhook notification failed|future-error/)).not.toBeInTheDocument()
    }
  )

  it.each(["permission", "delivery"])(
    "replaces the previous desktop acceptance after a %s failure",
    async (reason) => {
      const { testNotificationChannel } = jest.requireMock(
        "@/lib/scheduler/notification-integration"
      )
      testNotificationChannel
        .mockResolvedValueOnce({ success: true })
        .mockResolvedValueOnce({ success: false, reason })
      render(
        <TaskForm
          initialValues={{ notification: { channels: ["desktop"] } }}
          onSubmit={jest.fn()}
          onCancel={jest.fn()}
        />
      )
      const test = screen.getByRole("button", { name: "testChannel" })
      fireEvent.click(test)
      await screen.findByText(/desktopTestAccepted/)
      fireEvent.click(test)
      await screen.findByText((text) => text.includes(`delivery.reasons.${reason}`))
      expect(screen.queryByText(/testSuccess|desktopTestAccepted/)).not.toBeInTheDocument()
    }
  )
})

describe("template review", () => {
  it("requires a local eligible count and explicit approval before a cleanup can be submitted", async () => {
    const { getTemplateById } = jest.requireActual("@/lib/scheduler/task-templates")
    const { sweepAttachmentUploads } = jest.requireMock("@/lib/db/session-attachment-uploads")
    const submit = jest.fn()
    render(
      <TaskForm
        createPlacement={<span>Move to saved remote</span>}
        initialValues={getTemplateById("cleanup-temp").getInput()}
        onSubmit={submit}
        onCancel={jest.fn()}
      />
    )
    const save = screen.getByTestId("scheduler-task-submit")
    expect(save).toBeDisabled()
    expect(screen.queryByText("Move to saved remote")).not.toBeInTheDocument()
    expect(screen.queryByTestId("scheduler-task-payload-json")).not.toBeInTheDocument()
    const confirm = await screen.findByRole("checkbox", { name: "templateGallery.cleanupConsent" })
    await screen.findByText("templateGallery.cleanupCount")
    expect(sweepAttachmentUploads).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    fireEvent.click(save)
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ type: "attachment-upload-cleanup", payload: {} })
    )
  })
  it("requires an explicit health endpoint, previews it and keeps it out of the program", () => {
    const { getTemplateById } = jest.requireActual("@/lib/scheduler/task-templates")
    const submit = jest.fn()
    render(
      <TaskForm
        hostForTesting={{ platform: "headless", capabilities: ["shell"] }}
        initialValues={getTemplateById("health-check").getInput()}
        onSubmit={submit}
        onCancel={jest.fn()}
      />
    )
    const save = screen.getByTestId("scheduler-task-submit")
    expect(save).toBeDisabled()
    const field = screen.getByLabelText("templateGallery.healthTarget")
    fireEvent.change(field, { target: { value: "file:///invalid" } })
    expect(save).toBeDisabled()
    const url = "https://service.example.test/health"
    fireEvent.change(field, { target: { value: url } })
    expect(screen.getByText(url)).toBeVisible()
    fireEvent.click(save)
    const payload = submit.mock.calls[0][0].payload
    expect(payload.args).toEqual([url])
    expect(payload.code).not.toContain(url)
  })
})

it("switches away from the saved remote placement when cleanup is chosen inside the create form", async () => {
  const templates = jest.requireMock("@/lib/scheduler/task-templates").TASK_TEMPLATES
  const cleanup = jest
    .requireActual("@/lib/scheduler/task-templates")
    .getTemplateById("cleanup-temp")
  templates.push({ ...cleanup, category: "data" })
  try {
    render(
      <TaskForm
        createPlacement={<span>Move to saved remote</span>}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
      />
    )
    expect(screen.getByText("Move to saved remote")).toBeVisible()
    fireEvent.click(screen.getByText(cleanup.name))
    await screen.findByText("templateGallery.cleanupCount")
    expect(screen.queryByText("Move to saved remote")).not.toBeInTheDocument()
  } finally {
    templates.pop()
  }
})

it("diffs against the opened draft when another writer edits its schedule and resets on selection change", () => {
  const save = jest.fn()
  function edit(id: string, intervalMs: number) {
    return (
      <TaskForm
        key={id}
        editing
        initialValues={{ name: id, type: "test", trigger: { type: "interval", intervalMs } }}
        onSubmit={save}
        onCancel={jest.fn()}
      />
    )
  }
  const view = render(edit("A", 300000))
  fireEvent.change(screen.getByDisplayValue("A"), { target: { value: "rename" } })
  view.rerender(edit("A", 600000))
  fireEvent.click(screen.getByTestId("scheduler-task-submit"))
  expect(save).toHaveBeenCalledWith({ name: "rename" })
  view.rerender(edit("B", 1200000))
  expect(screen.getByDisplayValue("B")).toBeVisible()
  fireEvent.click(screen.getByTestId("scheduler-task-submit"))
  expect(save).toHaveBeenLastCalledWith({})
})
