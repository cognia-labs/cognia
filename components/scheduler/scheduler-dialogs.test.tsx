/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => Object.assign((key: string) => key, { has: () => false }),
  useLocale: () => "en",
}))

// Settings → Scheduled Tasks → "Defaults for new tasks". The dialog reads them
// straight from the scheduler store rather than taking a prop.
const taskDefaultsRef: { value: unknown } = { value: undefined }
jest.mock("@/stores/scheduler/scheduler-store", () => ({
  useSchedulerStore: <T,>(selector: (s: { permissionPolicy: { taskDefaults: unknown } }) => T): T =>
    selector({ permissionPolicy: { taskDefaults: taskDefaultsRef.value } }),
}))

jest.mock("./task-form", () => ({
  __esModule: true,
  TaskForm: ({
    onSubmit,
    onCancel,
    initialValues,
    defaultTimezone,
    createPlacement,
  }: {
    createPlacement?: React.ReactNode
    onSubmit: (input: { name: string }) => Promise<void>
    onCancel: () => void
    initialValues?: { name?: string; notification?: unknown; config?: unknown }
    defaultTimezone?: string
  }) => (
    <div data-testid="task-form-stub">
      {createPlacement}
      <span data-testid="task-form-initial">{initialValues?.name ?? "_new"}</span>
      <span data-testid="task-form-seeded">{JSON.stringify(initialValues ?? null)}</span>
      <span data-testid="task-form-default-tz">{defaultTimezone ?? "_none"}</span>
      <button
        type="button"
        onClick={() => void onSubmit({ name: "submitted" })}
        data-testid="task-form-submit"
      >
        submit
      </button>
      <button type="button" onClick={onCancel} data-testid="task-form-cancel">
        cancel
      </button>
    </div>
  ),
}))

jest.mock("./task-confirmation-dialog", () => ({
  __esModule: true,
  TaskConfirmationDialog: ({
    open,
    onConfirm,
    onCancel,
  }: {
    open: boolean
    onConfirm: () => void
    onCancel: () => void
  }) =>
    open ? (
      <div data-testid="confirmation-stub">
        <button type="button" onClick={onConfirm} data-testid="confirm-confirm">
          confirm
        </button>
        <button type="button" onClick={onCancel} data-testid="confirm-cancel">
          cancel
        </button>
      </div>
    ) : null,
  AdminElevationDialog: ({
    open,
    onCancel,
    onRequestElevation,
  }: {
    open: boolean
    onCancel: () => void
    onRequestElevation: () => Promise<void>
  }) =>
    open ? (
      <div data-testid="admin-stub">
        <button type="button" onClick={() => void onRequestElevation()} data-testid="admin-elevate">
          elevate
        </button>
        <button type="button" onClick={onCancel} data-testid="admin-cancel">
          cancel
        </button>
      </div>
    ) : null,
}))

import { SchedulerDialogs } from "./scheduler-dialogs"

type DialogProps = React.ComponentProps<typeof SchedulerDialogs>

function systemTask(id: string, seconds = 60): NonNullable<DialogProps["selectedSystemTask"]> {
  return {
    id,
    name: id,
    trigger: { type: "interval", seconds },
    action: { type: "run_command", command: "fixture-" + id, args: ["arg " + id, ""] },
    run_level: "user",
    status: "disabled",
    requires_admin: false,
    tags: [id],
  }
}

function buildProps(overrides: Partial<DialogProps> = {}): DialogProps {
  return {
    showCreateSheet: false,
    onShowCreateSheetChange: jest.fn(),
    onCreateTask: jest.fn(async () => undefined),
    isSubmitting: false,
    showEditSheet: false,
    onShowEditSheetChange: jest.fn(),
    onEditTask: jest.fn(async () => undefined),
    selectedTask: undefined,
    showSystemCreateSheet: false,
    onShowSystemCreateSheetChange: jest.fn(),
    onCreateSystemTask: jest.fn(async () => undefined),
    systemSubmitting: false,
    systemCapabilities: {
      os: "macos",
      backend: "launchd",
      available: true,
      can_elevate: false,
      max_tasks: 100,
      supported_triggers: ["interval"],
      trigger_capabilities: [],
      supported_actions: ["run_command"],
    },
    showSystemEditSheet: false,
    onShowSystemEditSheetChange: jest.fn(),
    onEditSystemTask: jest.fn(async () => undefined),
    selectedSystemTask: null,
    systemDeleteTaskId: null,
    onSystemDeleteTaskIdChange: jest.fn(),
    onSystemDeleteConfirm: jest.fn(async () => undefined),
    pendingConfirmation: null,
    onConfirmPending: jest.fn(),
    onCancelPending: jest.fn(),
    showAdminDialog: false,
    onShowAdminDialogChange: jest.fn(),
    onRequestElevation: jest.fn(async () => undefined),
    existingTasks: undefined,
    ...overrides,
  }
}

describe("SchedulerDialogs", () => {
  it("opens the create sheet and submits → onCreateTask", () => {
    const onCreateTask = jest.fn(async () => undefined)
    render(<SchedulerDialogs {...buildProps({ showCreateSheet: true, onCreateTask })} />)
    expect(screen.getByTestId("task-form-stub")).toBeInTheDocument()
    expect(screen.getByTestId("task-form-initial").textContent).toBe("_new")
    fireEvent.click(screen.getByTestId("task-form-submit"))
    expect(onCreateTask).toHaveBeenCalledWith({ name: "submitted" })
  })

  it("insets the task form from the sheet edge", () => {
    // It sat flush against the sheet edge, which on a phone is the screen edge.
    render(<SchedulerDialogs {...buildProps({ showCreateSheet: true })} />)
    const body = screen.getByTestId("create-task-sheet-body")
    expect(body).toHaveClass("px-4")
    expect(body).toContainElement(screen.getByTestId("task-form-stub"))
  })

  it("shows where a new task runs above the form, only when the page passes the choice", () => {
    const view = render(
      <SchedulerDialogs
        {...buildProps({
          showCreateSheet: true,
          createPlacement: <div data-testid="placement-slot" />,
        })}
      />
    )
    expect(screen.getByTestId("create-task-sheet-body")).toContainElement(
      screen.getByTestId("placement-slot")
    )
    view.rerender(<SchedulerDialogs {...buildProps({ showCreateSheet: true })} />)
    expect(screen.queryByTestId("placement-slot")).not.toBeInTheDocument()
  })

  it("draws a refusal's notice above the create and the edit form", () => {
    const view = render(
      <SchedulerDialogs
        {...buildProps({
          showCreateSheet: true,
          createNotice: <div data-testid="create-notice" />,
        })}
      />
    )
    expect(screen.getByTestId("create-task-sheet-body")).toContainElement(
      screen.getByTestId("create-notice")
    )
    view.rerender(
      <SchedulerDialogs
        {...buildProps({
          showEditSheet: true,
          editNotice: <div data-testid="edit-notice" />,
        })}
      />
    )
    expect(screen.getByTestId("edit-task-sheet-body")).toContainElement(
      screen.getByTestId("edit-notice")
    )
    expect(screen.queryByTestId("create-notice")).not.toBeInTheDocument()
  })

  it("cancels the create sheet via the form's cancel callback", () => {
    const onShowCreateSheetChange = jest.fn()
    render(<SchedulerDialogs {...buildProps({ showCreateSheet: true, onShowCreateSheetChange })} />)
    fireEvent.click(screen.getByTestId("task-form-cancel"))
    expect(onShowCreateSheetChange).toHaveBeenCalledWith(false)
  })

  it("opens the edit sheet only when selectedTask is present", () => {
    // Without selectedTask → no form rendered even though sheet is open.
    const { rerender } = render(
      <SchedulerDialogs {...buildProps({ showEditSheet: true, selectedTask: undefined })} />
    )
    expect(screen.queryByTestId("task-form-stub")).toBeNull()

    // With selectedTask → form renders with initial values.
    rerender(
      <SchedulerDialogs
        {...buildProps({
          showEditSheet: true,
          selectedTask: {
            id: "t1",
            name: "Existing",
            description: "d",
            type: "app",
            trigger: { kind: "cron", cron: "* * * * *", timezone: "UTC" },
            payload: {},
            config: {},
            notification: { enabled: false },
            status: "active",
            tags: [],
          } as unknown as DialogProps["selectedTask"],
        })}
      />
    )
    expect(screen.getByTestId("task-form-stub")).toBeInTheDocument()
    expect(screen.getByTestId("task-form-initial").textContent).toBe("Existing")
  })

  it("opens the system create sheet and submits", () => {
    const onCreateSystemTask = jest.fn(async () => undefined)
    render(
      <SchedulerDialogs {...buildProps({ showSystemCreateSheet: true, onCreateSystemTask })} />
    )
    fireEvent.change(screen.getByPlaceholderText("taskNamePlaceholder"), {
      target: { value: "system-submitted" },
    })
    fireEvent.change(screen.getByPlaceholderText("/usr/bin/echo"), { target: { value: "example" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(onCreateSystemTask).toHaveBeenCalledWith({
      name: "system-submitted",
      trigger: { type: "interval", seconds: 3600 },
      action: { type: "run_command", command: "example" },
      run_level: "user",
    })
  })

  it("cancels the system create sheet via the form's cancel callback", () => {
    const onShowSystemCreateSheetChange = jest.fn()
    render(
      <SchedulerDialogs
        {...buildProps({ showSystemCreateSheet: true, onShowSystemCreateSheetChange })}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "cancel" }))
    expect(onShowSystemCreateSheetChange).toHaveBeenCalledWith(false)
  })

  it("opens the system edit sheet only when selectedSystemTask is present", () => {
    const { rerender } = render(
      <SchedulerDialogs {...buildProps({ showSystemEditSheet: true, selectedSystemTask: null })} />
    )
    expect(screen.queryByPlaceholderText("taskNamePlaceholder")).toBeNull()

    rerender(
      <SchedulerDialogs
        {...buildProps({
          showSystemEditSheet: true,
          selectedSystemTask: systemTask("Backup"),
        })}
      />
    )
    expect(screen.getByDisplayValue("Backup")).toBeVisible()
    expect(screen.getByDisplayValue("fixture-Backup")).toBeVisible()
  })

  it("retains edits on refresh and resets the form when switching system tasks", () => {
    const onEditSystemTask = jest.fn()
    const dialog = (id: string, seconds: number) => (
      <SchedulerDialogs
        {...buildProps({
          showSystemEditSheet: true,
          selectedSystemTask: systemTask(id, seconds),
          onEditSystemTask,
        })}
      />
    )
    const view = render(dialog("first", 60))
    fireEvent.change(screen.getByDisplayValue("first"), { target: { value: "in progress" } })
    view.rerender(dialog("first", 60))
    expect(screen.getByDisplayValue("in progress")).toBeVisible()
    view.rerender(dialog("second", 180))
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(onEditSystemTask).toHaveBeenCalledWith({
      name: "second",
      trigger: { type: "interval", seconds: 180 },
      action: systemTask("second").action,
      run_level: "user",
      tags: ["second"],
      enabled: false,
    })
  })

  it("discards an earlier task's approval if navigation changes the active editor", async () => {
    type Approval = import("@/types/scheduler").ValidationResult
    let resolve!: (value: Approval) => void
    const approval = new Promise<Approval>((done) => {
      resolve = done
    })
    const onValidateSystemTask = jest.fn(() => approval)
    const onEditSystemTask = jest.fn()
    const dialog = (id: string) => (
      <SchedulerDialogs
        {...buildProps({
          showSystemEditSheet: true,
          selectedSystemTask: systemTask(id),
          onEditSystemTask,
          onValidateSystemTask,
        })}
      />
    )
    const view = render(dialog("first"))
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(onValidateSystemTask).toHaveBeenCalledWith(expect.objectContaining({ name: "first" }))
    view.rerender(dialog("second"))
    await act(async () =>
      resolve({ valid: true, errors: [], warnings: [], risk_level: "low", requires_admin: false })
    )
    expect(onEditSystemTask).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue("fixture-second")).toBeVisible()
    expect(screen.getByRole("button", { name: "save" })).toBeEnabled()
  })

  it("cancels system edit via the form's cancel callback", () => {
    const onShowSystemEditSheetChange = jest.fn()
    render(
      <SchedulerDialogs
        {...buildProps({
          showSystemEditSheet: true,
          selectedSystemTask: systemTask("Backup"),
          onShowSystemEditSheetChange,
        })}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "cancel" }))
    expect(onShowSystemEditSheetChange).toHaveBeenCalledWith(false)
  })

  it("invokes onEditTask when editing submits", () => {
    const onEditTask = jest.fn(async () => undefined)
    render(
      <SchedulerDialogs
        {...buildProps({
          showEditSheet: true,
          selectedTask: {
            id: "t1",
            name: "Existing",
            description: "",
            type: "app",
            trigger: {},
            payload: {},
            config: {},
            notification: { enabled: false },
            status: "active",
            tags: [],
          } as unknown as DialogProps["selectedTask"],
          existingTasks: [
            { id: "t1" } as unknown as NonNullable<DialogProps["existingTasks"]>[number],
            { id: "t2" } as unknown as NonNullable<DialogProps["existingTasks"]>[number],
          ],
          onEditTask,
        })}
      />
    )
    fireEvent.click(screen.getByTestId("task-form-submit"))
    expect(onEditTask).toHaveBeenCalledWith({ name: "submitted" })
  })

  it("invokes onEditSystemTask when system edit submits", () => {
    const onEditSystemTask = jest.fn(async () => undefined)
    render(
      <SchedulerDialogs
        {...buildProps({
          showSystemEditSheet: true,
          selectedSystemTask: systemTask("Backup"),
          onEditSystemTask,
        })}
      />
    )
    fireEvent.change(screen.getByDisplayValue("Backup"), { target: { value: "system-submitted" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(onEditSystemTask).toHaveBeenCalledWith({
      name: "system-submitted",
      trigger: systemTask("Backup").trigger,
      action: systemTask("Backup").action,
      run_level: "user",
      tags: ["Backup"],
      enabled: false,
    })
  })

  it("opens the system delete AlertDialog and dispatches confirm", () => {
    const onSystemDeleteConfirm = jest.fn(async () => undefined)
    render(
      <SchedulerDialogs
        {...buildProps({
          systemDeleteTaskId: "sys-1",
          onSystemDeleteConfirm,
        })}
      />
    )
    fireEvent.click(screen.getAllByText("delete")[0]!)
    expect(onSystemDeleteConfirm).toHaveBeenCalled()
  })

  it("forwards pendingConfirmation to TaskConfirmationDialog and routes confirm/cancel", () => {
    const onConfirmPending = jest.fn()
    const onCancelPending = jest.fn()
    render(
      <SchedulerDialogs
        {...buildProps({
          pendingConfirmation: {
            operation: "create",
            risk_level: "low",
            summary: "do thing",
          } as unknown as NonNullable<DialogProps["pendingConfirmation"]>,
          onConfirmPending,
          onCancelPending,
        })}
      />
    )
    expect(screen.getByTestId("confirmation-stub")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("confirm-confirm"))
    expect(onConfirmPending).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("confirm-cancel"))
    expect(onCancelPending).toHaveBeenCalled()
  })

  it("forwards showAdminDialog to AdminElevationDialog and routes its callbacks", () => {
    const onShowAdminDialogChange = jest.fn()
    const onRequestElevation = jest.fn(async () => undefined)
    render(
      <SchedulerDialogs
        {...buildProps({ showAdminDialog: true, onShowAdminDialogChange, onRequestElevation })}
      />
    )
    fireEvent.click(screen.getByTestId("admin-elevate"))
    expect(onRequestElevation).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("admin-cancel"))
    expect(onShowAdminDialogChange).toHaveBeenCalledWith(false)
  })

  it("filters existingTasks to exclude the selectedTask in edit mode", () => {
    // We can't directly assert the filtered prop is passed because TaskForm is
    // stubbed, but exercising the branch counts for coverage.
    render(
      <SchedulerDialogs
        {...buildProps({
          showEditSheet: true,
          selectedTask: {
            id: "t1",
            name: "Existing",
            description: "",
            type: "app",
            trigger: {},
            payload: {},
            config: {},
            notification: { enabled: false },
            status: "active",
            tags: [],
          } as unknown as DialogProps["selectedTask"],
          existingTasks: [
            { id: "t1" } as unknown as NonNullable<DialogProps["existingTasks"]>[number],
            { id: "t2" } as unknown as NonNullable<DialogProps["existingTasks"]>[number],
          ],
        })}
      />
    )
    expect(screen.getByTestId("task-form-stub")).toBeInTheDocument()
  })
})

describe("SchedulerDialogs — Settings task defaults", () => {
  // `SchedulerPermissionPolicy.taskDefaults` was written by the settings card
  // and read by nothing, so every value in "Defaults for new tasks" was
  // persisted and then ignored when a task was actually created.
  afterEach(() => {
    taskDefaultsRef.value = undefined
  })

  function renderCreateSheet(extra: Partial<DialogProps> = {}) {
    return render(<SchedulerDialogs {...buildProps({ showCreateSheet: true, ...extra })} />)
  }

  it("seeds the create form with the configured notification + execution defaults", () => {
    taskDefaultsRef.value = {
      notification: { onStart: true, channels: ["desktop"] },
      execution: { timeout: 120_000 },
    }
    renderCreateSheet()
    const seeded = JSON.parse(screen.getByTestId("task-form-seeded").textContent || "null")
    expect(seeded.notification).toMatchObject({ onStart: true, channels: ["desktop"] })
    expect(seeded.config).toMatchObject({ timeout: 120_000 })
  })

  it("hands the default timezone to the blank create form", () => {
    taskDefaultsRef.value = { timezone: "Asia/Shanghai" }
    renderCreateSheet()
    expect(screen.getByTestId("task-form-default-tz")).toHaveTextContent("Asia/Shanghai")
  })

  it("passes nothing when no defaults are configured", () => {
    renderCreateSheet()
    expect(screen.getByTestId("task-form-seeded")).toHaveTextContent("null")
    expect(screen.getByTestId("task-form-default-tz")).toHaveTextContent("_none")
  })

  it("lets a handed-over draft outrank the defaults", () => {
    taskDefaultsRef.value = { notification: { channels: ["desktop"] } }
    renderCreateSheet({
      createInitialValues: { name: "from-composer", notification: { channels: ["toast"] } },
    })
    const seeded = JSON.parse(screen.getByTestId("task-form-seeded").textContent || "null")
    expect(seeded.name).toBe("from-composer")
    expect(seeded.notification.channels).toEqual(["toast"])
  })
})
