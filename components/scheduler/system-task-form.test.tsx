/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent } from "@testing-library/react"
import type { SchedulerCapabilities } from "@/types/scheduler"

jest.mock("next-intl", () => ({
  useTranslations: () =>
    Object.assign((key: string) => key, {
      has: (key: string) => key === "systemTriggerNotes.macos.cron",
    }),
}))

// Stub Radix Select primitive.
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
      <option value="Asia/Shanghai">Asia/Shanghai</option>
    </select>
  ),
}))

jest.mock("@/components/scheduler/script-task-editor", () => ({
  __esModule: true,
  ScriptTaskEditor: ({ value, disabled }: { value: { code: string }; disabled?: boolean }) => (
    <textarea data-testid="script-editor-stub" value={value.code} disabled={disabled} readOnly />
  ),
}))

import { SystemTaskForm } from "./system-task-form"

const nativeCapabilities: SchedulerCapabilities = {
  os: "macos",
  backend: "launchd",
  available: true,
  can_elevate: false,
  max_tasks: 100,
  supported_triggers: ["cron"],
  trigger_capabilities: [],
  supported_actions: ["run_command", "launch_app", "open_url"],
}

describe("SystemTaskForm", () => {
  it("keeps the three legacy editors when an older backend sends an empty action list", () => {
    render(
      <SystemTaskForm
        capabilities={{ ...nativeCapabilities, supported_actions: [] }}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
      />
    )
    expect(screen.getByTestId("script-editor-stub")).toBeEnabled()
    expect(screen.getByRole("option", { name: "actionCommand" })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "actionApp" })).toBeInTheDocument()
  })

  it("uses the first editable native action and never offers scripts or a URL editor", () => {
    const submit = jest.fn()
    render(
      <SystemTaskForm capabilities={nativeCapabilities} onSubmit={submit} onCancel={jest.fn()} />
    )
    expect(screen.queryByRole("option", { name: "actionScript" })).not.toBeInTheDocument()
    expect(screen.queryByTestId("script-editor-stub")).not.toBeInTheDocument()
    const options = screen.getByRole("option", { name: "actionCommand" }).closest("select")!
    expect(Array.from(options.options, (option) => option.value)).toEqual([
      "run_command",
      "launch_app",
    ])
    fireEvent.change(screen.getByPlaceholderText("taskNamePlaceholder"), {
      target: { value: "New task" },
    })
    fireEvent.change(screen.getByPlaceholderText("/usr/bin/echo"), { target: { value: "example" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(submit.mock.calls[0][0].action).toMatchObject({
      type: "run_command",
      command: "example",
    })
  })

  it("applies late capability replies in advertised order without losing the new task name", () => {
    const props = { onSubmit: jest.fn(), onCancel: jest.fn() }
    const { rerender } = render(<SystemTaskForm {...props} capabilities={null} />)
    expect(screen.getByTestId("script-editor-stub")).toBeEnabled()
    fireEvent.change(screen.getByPlaceholderText("taskNamePlaceholder"), {
      target: { value: "Keep me" },
    })
    rerender(
      <SystemTaskForm
        {...props}
        capabilities={{
          ...nativeCapabilities,
          supported_actions: ["open_url", "launch_app", "run_command"],
        }}
      />
    )
    expect(screen.getByPlaceholderText("/Applications/MyApp.app")).toBeEnabled()
    expect(screen.getByDisplayValue("Keep me")).toBeVisible()
    expect(screen.queryByTestId("script-editor-stub")).not.toBeInTheDocument()
  })

  it("keeps unsupported scripts readable and prevents validation, conversion and submission", () => {
    const submit = jest.fn()
    const validate = jest.fn()
    render(
      <SystemTaskForm
        initialValues={{
          name: "Legacy",
          action: { type: "execute_script", language: "python", code: "print(42)" },
        }}
        capabilities={nativeCapabilities}
        onSubmit={submit}
        onCancel={jest.fn()}
        onValidate={validate}
      />
    )
    expect(screen.getByDisplayValue("print(42)")).toBeDisabled()
    expect(screen.getByText("systemValidation.appScript")).toBeVisible()
    expect(screen.queryByRole("option", { name: "actionCommand" })).not.toBeInTheDocument()
    const save = screen.getByRole("button", { name: "save" })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(submit).not.toHaveBeenCalled()
    expect(validate).not.toHaveBeenCalled()
  })

  it("shows a localized explanation when no native action has an editor", () => {
    render(
      <SystemTaskForm
        capabilities={{ ...nativeCapabilities, supported_actions: ["open_url"] }}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
      />
    )
    expect(screen.getByText("systemValidation.unsupportedAction")).toBeVisible()
    expect(screen.queryByTestId("script-editor-stub")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled()
  })

  it("restores an unsupported saved script if capabilities arrive while changing its action", () => {
    const props = {
      onSubmit: jest.fn(),
      onCancel: jest.fn(),
      initialValues: {
        name: "Legacy",
        action: { type: "execute_script" as const, language: "python", code: "print(42)" },
      },
    }
    const { rerender } = render(<SystemTaskForm {...props} capabilities={null} />)
    const select = screen.getByRole("option", { name: "actionCommand" }).closest("select")!
    fireEvent.change(select, { target: { value: "run_command" } })
    fireEvent.change(screen.getByPlaceholderText("/usr/bin/echo"), { target: { value: "example" } })
    rerender(<SystemTaskForm {...props} capabilities={nativeCapabilities} />)
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled()
    expect(screen.getByDisplayValue("print(42)")).toBeDisabled()
    expect(screen.getByText("systemValidation.appScript")).toBeVisible()
  })

  it("explains how to migrate scripts rejected by native validation on older hosts", async () => {
    const validate = jest.fn().mockResolvedValue({
      valid: false,
      errors: ["Native script actions require an app script task"],
      warnings: [],
    })
    render(
      <SystemTaskForm
        initialValues={{
          name: "Legacy",
          action: { type: "execute_script", language: "python", code: "print(42)" },
        }}
        capabilities={{ ...nativeCapabilities, supported_actions: undefined }}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
        onValidate={validate}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await screen.findByText("systemValidation.appScript")
    expect(screen.queryByText(/Native script actions/)).not.toBeInTheDocument()
  })

  it("renders without throwing", () => {
    render(<SystemTaskForm onSubmit={jest.fn(async () => undefined)} onCancel={jest.fn()} />)
    expect(document.querySelector("input")).not.toBeNull()
  })

  it("invokes onCancel when the Cancel button is clicked", () => {
    const onCancel = jest.fn()
    render(<SystemTaskForm onSubmit={jest.fn(async () => undefined)} onCancel={onCancel} />)
    const cancelBtn = screen.getAllByRole("button").find((b) => /cancel/i.test(b.textContent || ""))
    if (!cancelBtn) throw new Error("expected a cancel button")
    fireEvent.click(cancelBtn)
    expect(onCancel).toHaveBeenCalled()
  })

  it("renders with initial values when supplied", () => {
    render(
      <SystemTaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{
          name: "My system task",
          description: "Description",
          trigger: { type: "cron", expression: "0 * * * *" } as never,
          action: { type: "run_command", command: "echo hi" } as never,
          run_level: "administrator",
        }}
      />
    )
    expect(
      (document.querySelector('input[value="My system task"]') as HTMLInputElement | null)?.value
    ).toBe("My system task")
  })

  it("renders the script editor stub when action type is execute_script", () => {
    render(
      <SystemTaskForm
        onSubmit={jest.fn(async () => undefined)}
        onCancel={jest.fn()}
        initialValues={{
          action: {
            type: "execute_script",
            language: "python",
            code: "print(1)",
          } as never,
        }}
      />
    )
    expect(screen.getByTestId("script-editor-stub")).toBeInTheDocument()
  })

  it("respects isSubmitting by disabling the primary action", () => {
    render(
      <SystemTaskForm onSubmit={jest.fn(async () => undefined)} onCancel={jest.fn()} isSubmitting />
    )
    const disabled = screen.getAllByRole("button").find((b) => (b as HTMLButtonElement).disabled)
    expect(disabled).toBeTruthy()
  })

  it("renders capability-aware messaging when capabilities are missing", () => {
    expect(() =>
      render(
        <SystemTaskForm
          onSubmit={jest.fn(async () => undefined)}
          onCancel={jest.fn()}
          capabilities={null}
        />
      )
    ).not.toThrow()
  })
})

describe("native scheduler edit semantics", () => {
  const initial = {
    name: "OS task",
    trigger: { type: "once" as const, run_at: "2030-05-14T11:24:31.000Z" },
    tags: ["tag"],
    enabled: false,
    action: {
      type: "run_command" as const,
      command: "example",
      args: ["Alpha Beta", "Gamma", "", "  spaces  "],
      env: { VAR: "fixture" },
    },
  }
  it.each([
    { type: "cron" as const, expression: "0 9 * * *" },
    { type: "cron" as const, expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    { type: "interval" as const, seconds: 3600, start_at: "2030-05-14T11:24:31.750Z" },
    { type: "interval" as const, seconds: 420 },
  ])("preserves the original timing on rename for %p", (trigger) => {
    const submit = jest.fn()
    render(
      <SystemTaskForm
        initialValues={{ ...initial, trigger }}
        onSubmit={submit}
        onCancel={jest.fn()}
      />
    )
    fireEvent.change(screen.getByDisplayValue("OS task"), { target: { value: "Renamed" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(submit.mock.calls[0][0].name).toBe("Renamed")
    expect(submit.mock.calls[0][0].trigger).toStrictEqual(trigger)
  })

  it("distinguishes the native local clock from explicitly choosing UTC", () => {
    const submit = jest.fn()
    render(
      <SystemTaskForm
        initialValues={{ ...initial, trigger: { type: "cron", expression: "0 9 * * *" } }}
        onSubmit={submit}
        onCancel={jest.fn()}
      />
    )
    const local = screen.getByRole("checkbox", { name: "systemLocalTimezone" })
    expect(local).toBeChecked()
    fireEvent.click(local)
    fireEvent.change(screen.getByTestId("tz-stub"), { target: { value: "UTC" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(submit.mock.calls[0][0].trigger.timezone).toBe("UTC")
    fireEvent.click(local)
    fireEvent.change(screen.getByDisplayValue("0 9 * * *"), { target: { value: "30 9 * * *" } })
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(submit.mock.calls[1][0].trigger).toStrictEqual({
      type: "cron",
      expression: "30 9 * * *",
    })
  })

  it("shows a localized backend hint for the active native trigger", () => {
    render(
      <SystemTaskForm
        initialValues={{ ...initial, trigger: { type: "cron", expression: "0 9 * * *" } }}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
        capabilities={{
          os: "macos",
          backend: "launchd",
          available: true,
          can_elevate: false,
          max_tasks: 100,
          supported_triggers: ["cron"],
          trigger_capabilities: [
            {
              trigger_type: "cron",
              available: true,
              requires_admin: false,
              constraint_notes: [],
              backend_notes: ["Uses launchd StartCalendarInterval."],
            },
          ],
        }}
      />
    )
    expect(screen.getByText("systemTriggerNotes.macos.cron")).toBeVisible()
    expect(screen.queryByText(/Uses launchd/)).not.toBeInTheDocument()
  })

  it("localizes native script warnings and translated trigger diagnostics once", async () => {
    const submit = jest.fn()
    const script = "Scripts will be executed with the privileges specified. Review carefully."
    const sandbox =
      "脚本将在沙盒外运行，可访问完整系统 / python script will run outside sandbox with full system access"
    const invalid = "Cron expression must have exactly 5 fields"
    const validate = jest.fn().mockResolvedValue({
      valid: false,
      errors: [
        invalid,
        "Invalid configuration: This scheduler uses the local timezone Europe/Paris and cannot represent UTC",
      ],
      warnings: [script, sandbox, "未映射 / Unknown backend warning"],
      translation: { valid: false, errors: [invalid], warnings: [script] },
    })
    render(
      <SystemTaskForm
        initialValues={{
          ...initial,
          action: { type: "execute_script", language: "python", code: "print(1)" },
        }}
        onSubmit={submit}
        onCancel={jest.fn()}
        onValidate={validate}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await screen.findByText("systemValidation.cronFields")
    expect(screen.getByText("systemValidation.scriptPrivileges")).toBeVisible()
    expect(screen.getByText("systemValidation.outsideSandbox")).toBeVisible()
    expect(screen.getByText("systemValidation.localTimezone")).toBeVisible()
    expect(screen.getByText("systemValidation.warning")).toBeVisible()
    expect(
      screen.queryByText(
        /Unknown backend|Scripts will be executed|exactly 5 fields|outside sandbox/
      )
    ).not.toBeInTheDocument()
    expect(submit).not.toHaveBeenCalled()
  })
  it.each([
    initial.action,
    { type: "launch_app" as const, path: "Example", args: ["App Name", ""] },
  ])("preserves local clock, argv boundaries, tags and enabled state for $type", (action) => {
    const submit = jest.fn()
    render(
      <SystemTaskForm
        initialValues={{ ...initial, action }}
        onSubmit={submit}
        onCancel={jest.fn()}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ ...initial, action }))
  })
  describe.each([
    { field: "commandArgs", action: initial.action },
    { field: "appArgs", action: { type: "launch_app" as const, path: "Example", args: ["old"] } },
  ])("editing $field", ({ field, action }) => {
    it.each([
      {
        change: "takes each nonblank line as a literal argument",
        value: '  --title  \r\n One  Title \n \n"literal quotes"\n单独 参数\n',
        args: ["--title", "One  Title", '"literal quotes"', "单独 参数"],
      },
      { change: "clears the existing list on blank input", value: "  \n\r\n", args: undefined },
    ])("$change", ({ value, args }) => {
      const submit = jest.fn()
      render(
        <SystemTaskForm
          initialValues={{ ...initial, action }}
          onSubmit={submit}
          onCancel={jest.fn()}
        />
      )
      fireEvent.change(screen.getByRole("textbox", { name: field }), { target: { value } })
      fireEvent.click(screen.getByRole("button", { name: "save" }))
      expect(submit).toHaveBeenCalledTimes(1)
      expect(submit.mock.calls[0][0].action.args).toStrictEqual(args)
    })
  })
  it("keeps pending validation when a refresh supplies the same task values", async () => {
    const submit = jest.fn()
    type Approval = import("@/types/scheduler").ValidationResult
    let resolve!: (value: Approval) => void
    const validate = jest.fn(
      () =>
        new Promise<Approval>((done) => {
          resolve = done
        })
    )
    const form = () => (
      <SystemTaskForm
        initialValues={{ ...initial, tags: [...initial.tags] }}
        onSubmit={submit}
        onCancel={jest.fn()}
        onValidate={validate}
      />
    )
    const view = render(form())
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    view.rerender(form())
    await act(async () =>
      resolve({ valid: true, errors: [], warnings: [], risk_level: "low", requires_admin: false })
    )
    expect(submit).toHaveBeenCalledWith(expect.objectContaining(initial))
  })

  it("discards validation when the submitted command changes while approval is pending", async () => {
    const submit = jest.fn()
    type Approval = import("@/types/scheduler").ValidationResult
    let resolve!: (value: Approval) => void
    const validate = jest.fn(
      () =>
        new Promise<Approval>((done) => {
          resolve = done
        })
    )
    render(
      <SystemTaskForm
        initialValues={initial}
        onSubmit={submit}
        onCancel={jest.fn()}
        onValidate={validate}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    fireEvent.change(screen.getByDisplayValue("example"), { target: { value: "revised" } })
    await act(async () =>
      resolve({
        valid: true,
        errors: [],
        warnings: ["outdated warning"],
        risk_level: "low",
        requires_admin: false,
      })
    )
    expect(submit).not.toHaveBeenCalled()
    expect(screen.queryByText("outdated warning")).not.toBeInTheDocument()
  })

  it("binds validation to the submitted values and refuses invalid results", async () => {
    const submit = jest.fn()
    const validate = jest.fn().mockResolvedValue({
      valid: false,
      errors: ["Invalid trigger"],
      warnings: ["Review account"],
    })
    render(
      <SystemTaskForm
        initialValues={initial}
        onSubmit={submit}
        onCancel={jest.fn()}
        onValidate={validate}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "save" }))
    await screen.findByText("systemValidation.trigger")
    expect(screen.getByText("systemValidation.warning")).toBeVisible()
    expect(screen.queryByText(/Invalid trigger|Review account/)).not.toBeInTheDocument()
    expect(submit).not.toHaveBeenCalled()
  })
})
