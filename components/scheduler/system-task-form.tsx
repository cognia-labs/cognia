"use client"

/**
 * SystemTaskForm - Create or edit a system scheduled task
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { TimezoneSelect } from "@/components/scheduler/timezone-select"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { ScriptTaskEditor } from "@/components/scheduler/script-task-editor"
import type {
  CreateSystemTaskInput,
  ExecuteScriptAction,
  LaunchAppAction,
  RunCommandAction,
  RunLevel,
  SchedulerCapabilities,
  SystemTaskAction,
  SystemTaskTrigger,
  ValidationResult,
} from "@/types/scheduler"
import { DEFAULT_SCRIPT_SETTINGS } from "@/types/scheduler"

import { formatArgumentLines, parseArgumentLines } from "@/lib/utils/command-arguments"
import { readLocalInstant, toLocalDateInput, toLocalTimeInput } from "@/lib/scheduler/task-edit"

function readArguments(value: string, original?: string[]) {
  return value === formatArgumentLines(original) ? original : parseArgumentLines(value)
}

const nativeMessages = new Map([
  ["Task name is required", "name"],
  ["Task name must be 255 characters or less", "nameLength"],
  ["Cron expression must have exactly 5 fields", "cronFields"],
  ["Intervals less than 60 seconds may impact system performance", "shortInterval"],
  ["Invalid datetime format for run_at", "date"],
  ["Script code cannot be empty", "emptyScript"],
  ["Script language is required", "language"],
  ["Native script actions require an app script task", "appScript"],
  ["Scripts will be executed with the privileges specified. Review carefully.", "scriptPrivileges"],
  ["Command cannot be empty", "command"],
  ["Application path cannot be empty", "app"],
  ["This task will run with administrator privileges", "admin"],
  ["This task will run at system boot", "boot"],
  ["This task will run at user logon", "logon"],
  ["Command involves system directories", "directories"],
])

function nativeMessageKey(message: string, warning: boolean) {
  const text = message.split(" / ").at(-1)!.trim()
  const known = nativeMessages.get(text)
  if (known) return `systemValidation.${known}`
  if (text.includes("script will run outside sandbox")) return "systemValidation.outsideSandbox"
  if (text.includes("launchd has minute precision")) return "systemValidation.precision"
  if (/local timezone|unknown IANA timezone/i.test(text)) return "systemValidation.localTimezone"
  if (/cron|calendar interval/i.test(text)) return "systemValidation.cron"
  if (/interval|start_at/i.test(text)) return "systemValidation.interval"
  if (/datetime|run_at/i.test(text)) return "systemValidation.date"
  if (/trigger|on_logon|on_boot/i.test(text)) return "systemValidation.trigger"
  return warning ? "systemValidation.warning" : "systemValidationFailed"
}

interface SystemTaskFormProps {
  initialValues?: Partial<CreateSystemTaskInput>
  capabilities?: SchedulerCapabilities | null
  onSubmit: (input: CreateSystemTaskInput) => Promise<void>
  onCancel: () => void
  onValidate?: (input: CreateSystemTaskInput) => Promise<ValidationResult>
  isSubmitting?: boolean
}

type SystemTriggerType = SystemTaskTrigger["type"]
type SystemActionType = SystemTaskAction["type"]

const actionLabels = {
  execute_script: "actionScript",
  run_command: "actionCommand",
  launch_app: "actionApp",
} as const

const defaultScriptAction: ExecuteScriptAction = {
  type: "execute_script",
  language: "python",
  code: "",
  timeout_secs: DEFAULT_SCRIPT_SETTINGS.timeout_secs,
}

interface SystemFormState {
  name: string
  description: string
  runLevel: RunLevel
  triggerType: SystemTriggerType
  actionType?: SystemActionType
  cronExpression: string
  cronTimezone: string
  useSystemTimezone: boolean
  intervalSeconds: number
  runAtDate: string
  runAtTime: string
  bootDelaySeconds: number
  logonUser: string
  eventSource: string
  eventId: number
  scriptAction: ExecuteScriptAction
  command: string
  commandArgs: string
  commandWorkingDir: string
  appPath: string
  appArgs: string
}

function systemFormReducer(
  state: SystemFormState,
  update: Partial<SystemFormState>
): SystemFormState {
  return { ...state, ...update }
}

function createSystemInitialState(
  iv?: Partial<CreateSystemTaskInput>,
  capabilities?: SchedulerCapabilities | null
): SystemFormState {
  const cronTrigger = iv?.trigger?.type === "cron" ? iv.trigger : null
  const intervalTrigger = iv?.trigger?.type === "interval" ? iv.trigger : null
  const bootTrigger = iv?.trigger?.type === "on_boot" ? iv.trigger : null
  const logonTrigger = iv?.trigger?.type === "on_logon" ? iv.trigger : null
  const eventTrigger = iv?.trigger?.type === "on_event" ? iv.trigger : null
  const initialActionType = iv?.action?.type
  const supportedTriggers = capabilities?.supported_triggers ?? []
  const initialTriggerType = iv?.trigger?.type || "cron"
  const normalizedTriggerType =
    supportedTriggers.length === 0 || supportedTriggers.includes(initialTriggerType)
      ? initialTriggerType
      : (supportedTriggers[0] as SystemTriggerType)

  let initialRunAtDate = ""
  let initialRunAtTime = ""
  if (iv?.trigger?.type === "once") {
    const date = new Date(iv.trigger.run_at)
    if (!Number.isNaN(date.getTime())) {
      initialRunAtDate = toLocalDateInput(date)
      initialRunAtTime = toLocalTimeInput(date)
    }
  }

  return {
    name: iv?.name || "",
    description: iv?.description || "",
    runLevel: iv?.run_level || "user",
    triggerType: normalizedTriggerType,
    actionType: initialActionType,
    cronExpression: cronTrigger?.expression || "0 9 * * *",
    cronTimezone: cronTrigger?.timezone || "UTC",
    useSystemTimezone: !!cronTrigger && !cronTrigger.timezone,
    intervalSeconds: intervalTrigger?.seconds || 3600,
    runAtDate: initialRunAtDate,
    runAtTime: initialRunAtTime,
    bootDelaySeconds: bootTrigger?.delay_seconds || 0,
    logonUser: logonTrigger?.user || "",
    eventSource: eventTrigger?.source || "",
    eventId: eventTrigger?.event_id || 0,
    scriptAction:
      initialActionType === "execute_script"
        ? { ...defaultScriptAction, ...(iv?.action as ExecuteScriptAction) }
        : defaultScriptAction,
    command:
      initialActionType === "run_command" ? (iv?.action as RunCommandAction).command || "" : "",
    commandArgs:
      initialActionType === "run_command"
        ? formatArgumentLines((iv?.action as RunCommandAction).args)
        : "",
    commandWorkingDir:
      initialActionType === "run_command" ? (iv?.action as RunCommandAction).working_dir || "" : "",
    appPath: initialActionType === "launch_app" ? (iv?.action as LaunchAppAction).path || "" : "",
    appArgs:
      initialActionType === "launch_app"
        ? formatArgumentLines((iv?.action as LaunchAppAction).args)
        : "",
  }
}

export function SystemTaskForm({
  initialValues: seedValues,
  capabilities,
  onSubmit,
  onCancel,
  onValidate,
  isSubmitting,
}: SystemTaskFormProps) {
  const t = useTranslations("scheduler")
  const [initialValues] = useState(seedValues)
  const [f, updateForm] = useReducer(systemFormReducer, { initialValues, capabilities }, (value) =>
    createSystemInitialState(value.initialValues, value.capabilities)
  )
  const workflowManagedScript = useMemo(
    () =>
      initialValues?.action?.type === "execute_script" &&
      (initialValues.action as ExecuteScriptAction).language === "workflow",
    [initialValues]
  )
  const triggerCapabilities = useMemo(
    () => capabilities?.trigger_capabilities ?? [],
    [capabilities]
  )
  const supportedTriggerTypes = useMemo(
    () =>
      triggerCapabilities.length > 0
        ? triggerCapabilities.filter((tc) => tc.available).map((tc) => tc.trigger_type)
        : (capabilities?.supported_triggers ?? []),
    [triggerCapabilities, capabilities]
  )
  const initialTriggerCapability = useMemo(
    () =>
      triggerCapabilities.find(
        (capability) => capability.trigger_type === initialValues?.trigger?.type
      ),
    [triggerCapabilities, initialValues]
  )
  const currentTriggerCapability = useMemo(
    () => triggerCapabilities.find((tc) => tc.trigger_type === f.triggerType),
    [triggerCapabilities, f.triggerType]
  )
  const triggerNote = `systemTriggerNotes.${capabilities?.os}.${f.triggerType}`
  const initialTriggerWasUnsupported =
    !!initialValues?.trigger?.type &&
    supportedTriggerTypes.length > 0 &&
    !supportedTriggerTypes.includes(initialValues.trigger.type)

  const triggerTypeOptions = useMemo(
    () =>
      [
        { value: "cron", label: t("systemCronExpression") || "Cron Expression" },
        { value: "interval", label: t("intervalSeconds") || "Interval (seconds)" },
        { value: "once", label: t("systemRunAt") || "Run At" },
        { value: "on_boot", label: t("triggerOnBoot") || "On Boot" },
        { value: "on_logon", label: t("triggerOnLogon") || "On Logon" },
        { value: "on_event", label: t("triggerOnEvent") || "On Event" },
      ].filter(
        (option) =>
          supportedTriggerTypes.length === 0 || supportedTriggerTypes.includes(option.value)
      ),
    [t, supportedTriggerTypes]
  )

  // Debounced backend validation
  const [validation, setValidation] = useState<{
    input: CreateSystemTaskInput
    result: ValidationResult | null
  } | null>(null)
  const [validating, setValidating] = useState(false)
  const currentValidation = useRef<symbol | null>(null)

  const actionTypeOptions = useMemo(() => {
    const advertised = capabilities?.supported_actions
    return (advertised?.length ? advertised : Object.keys(actionLabels)).filter(
      (type): type is keyof typeof actionLabels => Object.hasOwn(actionLabels, type)
    )
  }, [capabilities?.supported_actions])
  const supportsAction = (value?: SystemActionType) =>
    actionTypeOptions.some((type) => type === value)
  const savedType = initialValues?.action?.type
  const unsupportedSavedAction = !!savedType && !supportsAction(savedType)
  const actionType = unsupportedSavedAction
    ? savedType
    : supportsAction(f.actionType)
      ? f.actionType
      : actionTypeOptions[0]
  const unavailable = unsupportedSavedAction || !actionType
  const fieldsDisabled = isSubmitting || unavailable

  const buildTrigger = useCallback((): SystemTaskTrigger | null => {
    switch (f.triggerType) {
      case "cron":
        if (!f.cronExpression.trim()) return null
        return {
          type: "cron",
          expression: f.cronExpression.trim(),
          ...(!f.useSystemTimezone && { timezone: f.cronTimezone }),
        }
      case "interval":
        if (f.intervalSeconds <= 0) return null
        return {
          ...(initialValues?.trigger?.type === "interval" && initialValues.trigger),
          type: "interval",
          seconds: f.intervalSeconds,
        }
      case "once":
        if (!f.runAtDate || !f.runAtTime) return null
        {
          const original =
            initialValues?.trigger?.type === "once" ? initialValues.trigger.run_at : undefined
          const prior = original ? new Date(original) : undefined
          const instant = readLocalInstant(f.runAtDate, f.runAtTime, prior)
          return {
            type: "once",
            run_at: original && instant === prior ? original : instant.toISOString(),
          }
        }
      case "on_boot":
        return { type: "on_boot", delay_seconds: f.bootDelaySeconds || 0 }
      case "on_logon":
        return { type: "on_logon", user: f.logonUser.trim() || undefined }
      case "on_event":
        if (!f.eventSource.trim() || !f.eventId) return null
        return { type: "on_event", source: f.eventSource.trim(), event_id: f.eventId }
      default:
        return null
    }
  }, [f, initialValues])

  const buildAction = useCallback((): SystemTaskAction | null => {
    if (unavailable) return null
    switch (actionType) {
      case "execute_script":
        if (workflowManagedScript) {
          return {
            ...f.scriptAction,
            language: "workflow",
          }
        }
        if (!f.scriptAction.code.trim()) return null
        return f.scriptAction
      case "run_command":
        if (!f.command.trim()) return null
        return {
          type: "run_command",
          command: f.command.trim(),
          args: readArguments(
            f.commandArgs,
            initialValues?.action?.type === "run_command" ? initialValues.action.args : undefined
          ),
          env: initialValues?.action?.type === "run_command" ? initialValues.action.env : undefined,
          working_dir: f.commandWorkingDir.trim() || undefined,
        }
      case "launch_app":
        if (!f.appPath.trim()) return null
        return {
          type: "launch_app",
          path: f.appPath.trim(),
          args: readArguments(
            f.appArgs,
            initialValues?.action?.type === "launch_app" ? initialValues.action.args : undefined
          ),
        }
      default:
        return null
    }
  }, [actionType, unavailable, f, workflowManagedScript, initialValues])

  const candidate = useMemo((): CreateSystemTaskInput | null => {
    const trigger = buildTrigger()
    const action = buildAction()
    if (!f.name.trim() || !action || !trigger) return null
    return {
      name: f.name.trim(),
      description: f.description.trim() || undefined,
      trigger,
      action,
      run_level: f.runLevel,
      tags: initialValues?.tags,
      enabled: initialValues?.enabled,
    }
  }, [
    buildTrigger,
    buildAction,
    f.name,
    f.description,
    f.runLevel,
    initialValues?.tags,
    initialValues?.enabled,
  ])

  const validationResult = validation?.input === candidate ? validation.result : null
  const validationFailure =
    validation?.input === candidate &&
    (!validationResult ||
      ((!validationResult.valid || validationResult.translation?.valid === false) &&
        !validationResult.errors.length &&
        !validationResult.translation?.errors.length))
  const validate = useCallback(
    async (input: CreateSystemTaskInput) => {
      if (!onValidate) return true
      const request = Symbol()
      currentValidation.current = request
      try {
        const result = await onValidate(input)
        if (request !== currentValidation.current) return false
        setValidation({ input, result })
        return result.valid && result.translation?.valid !== false
      } catch {
        if (request === currentValidation.current) setValidation({ input, result: null })
        return false
      }
    },
    [onValidate]
  )

  const validationTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    if (!candidate || !onValidate) return
    validationTimerRef.current = setTimeout(() => void validate(candidate), 500)
    return () => {
      clearTimeout(validationTimerRef.current)
      currentValidation.current = null
    }
  }, [candidate, onValidate, validate])

  const handleSubmit = async () => {
    if (!candidate) return
    if (onValidate) {
      clearTimeout(validationTimerRef.current)
      setValidating(true)
      const valid = await validate(candidate)
      setValidating(false)
      if (!valid) return
    }
    await onSubmit(candidate)
  }

  const isSubmitDisabled = isSubmitting || validating || !candidate

  return (
    <div className="space-y-4">
      {initialTriggerWasUnsupported && initialTriggerCapability?.constraint_notes?.length ? (
        <Alert>
          <AlertTitle>{t("systemTriggerType") || "Trigger Type"}</AlertTitle>
          <AlertDescription>{t("systemValidation.trigger")}</AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-2">
        <Label>{t("systemTaskName") || "Task Name"}</Label>
        <Input
          value={f.name}
          onChange={(e) => updateForm({ name: e.target.value })}
          placeholder={t("taskNamePlaceholder") || "Enter task name"}
          disabled={fieldsDisabled}
        />
      </div>

      <div className="space-y-2">
        <Label>{t("systemTaskDescription") || "Task Description"}</Label>
        <Textarea
          value={f.description}
          onChange={(e) => updateForm({ description: e.target.value })}
          placeholder={t("descriptionPlaceholder") || "Describe what this task does"}
          rows={2}
          disabled={fieldsDisabled}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-2">
          <Label>{t("systemRunLevel") || "Run Level"}</Label>
          <Select
            disabled={fieldsDisabled}
            value={f.runLevel}
            onValueChange={(value) => updateForm({ runLevel: value as RunLevel })}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="user">{t("runLevelUser") || "User"}</SelectItem>
              <SelectItem value="administrator">{t("runLevelAdmin") || "Administrator"}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label>{t("systemTriggerType") || "Trigger Type"}</Label>
          <Select
            disabled={fieldsDisabled}
            value={f.triggerType}
            onValueChange={(value) => updateForm({ triggerType: value as SystemTriggerType })}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {triggerTypeOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {currentTriggerCapability?.backend_notes?.length && t.has(triggerNote) ? (
        <p className="text-xs text-muted-foreground -mt-2">{t(triggerNote)}</p>
      ) : null}

      {f.triggerType === "cron" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label>{t("systemCronExpression") || "Cron Expression"}</Label>
            <Input
              value={f.cronExpression}
              onChange={(e) => updateForm({ cronExpression: e.target.value })}
              placeholder="0 9 * * *"
              disabled={fieldsDisabled}
            />
          </div>
          <div className="space-y-2">
            <Label>{t("timezone") || "Timezone"}</Label>
            <div className="flex items-center gap-2">
              <Checkbox
                id="system-local-timezone"
                checked={f.useSystemTimezone}
                disabled={fieldsDisabled}
                onCheckedChange={(checked) => updateForm({ useSystemTimezone: checked === true })}
              />
              <Label htmlFor="system-local-timezone">{t("systemLocalTimezone")}</Label>
            </div>
            {!f.useSystemTimezone && (
              <TimezoneSelect
                value={f.cronTimezone}
                onValueChange={(value) => updateForm({ cronTimezone: value })}
                triggerClassName="h-10"
                disabled={fieldsDisabled}
              />
            )}
          </div>
        </div>
      )}

      {f.triggerType === "interval" && (
        <div className="space-y-2">
          <Label>{t("intervalSeconds") || "Interval (seconds)"}</Label>
          <Input
            type="number"
            min={1}
            value={f.intervalSeconds}
            onChange={(e) => updateForm({ intervalSeconds: parseInt(e.target.value) || 0 })}
            disabled={fieldsDisabled}
          />
        </div>
      )}

      {f.triggerType === "once" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label>{t("date") || "Date"}</Label>
            <Input
              type="date"
              value={f.runAtDate}
              onChange={(e) => updateForm({ runAtDate: e.target.value })}
              disabled={fieldsDisabled}
            />
          </div>
          <div className="space-y-2">
            <Label>{t("time") || "Time"}</Label>
            <Input
              type="time"
              value={f.runAtTime}
              onChange={(e) => updateForm({ runAtTime: e.target.value })}
              disabled={fieldsDisabled}
            />
          </div>
        </div>
      )}

      {f.triggerType === "on_boot" && (
        <div className="space-y-2">
          <Label>{t("onBootDelaySeconds") || "Boot Delay (seconds)"}</Label>
          <Input
            type="number"
            min={0}
            value={f.bootDelaySeconds}
            onChange={(e) => updateForm({ bootDelaySeconds: parseInt(e.target.value) || 0 })}
            disabled={fieldsDisabled}
          />
        </div>
      )}

      {f.triggerType === "on_logon" && (
        <div className="space-y-2">
          <Label>{t("onLogonUser") || "Logon User (optional)"}</Label>
          <Input
            value={f.logonUser}
            onChange={(e) => updateForm({ logonUser: e.target.value })}
            placeholder={t("onLogonUserPlaceholder")}
            disabled={fieldsDisabled}
          />
        </div>
      )}

      {f.triggerType === "on_event" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label>{t("onEventSource") || "Event Source"}</Label>
            <Input
              value={f.eventSource}
              onChange={(e) => updateForm({ eventSource: e.target.value })}
              placeholder={t("eventSourceLiteralPlaceholder")}
              disabled={fieldsDisabled}
            />
          </div>
          <div className="space-y-2">
            <Label>{t("onEventId") || "Event ID"}</Label>
            <Input
              type="number"
              min={0}
              value={f.eventId}
              onChange={(e) => updateForm({ eventId: parseInt(e.target.value) || 0 })}
              disabled={fieldsDisabled}
            />
          </div>
        </div>
      )}

      {unavailable ? (
        <Alert>
          <AlertTitle>{t("systemActionType")}</AlertTitle>
          <AlertDescription>
            {actionType === "execute_script"
              ? t("systemValidation.appScript")
              : t("systemValidation.unsupportedAction")}
          </AlertDescription>
        </Alert>
      ) : (
        <div className="space-y-2">
          <Label htmlFor="system-actionType">{t("systemActionType")}</Label>
          <Select
            value={actionType}
            onValueChange={(value) => updateForm({ actionType: value as SystemActionType })}
            disabled={isSubmitting || workflowManagedScript}
          >
            <SelectTrigger id="system-actionType">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {actionTypeOptions.map((type) => (
                <SelectItem key={type} value={type}>
                  {t(actionLabels[type])}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {actionType === "execute_script" && (
        <div className="space-y-3">
          {workflowManagedScript && (
            <Alert>
              <AlertTitle>{t("workflowScriptReadOnlyTitle") || "Workflow-managed task"}</AlertTitle>
              <AlertDescription>
                {t("workflowScriptReadOnlyDescription") ||
                  "Script content is managed by workflow trigger sync and is read-only in this form."}
              </AlertDescription>
            </Alert>
          )}
          <ScriptTaskEditor
            value={f.scriptAction}
            onChange={(v) => updateForm({ scriptAction: v })}
            disabled={fieldsDisabled || workflowManagedScript}
          />
        </div>
      )}

      {actionType === "run_command" && (
        <div className="space-y-3">
          <div className="space-y-2">
            <Label>{t("command") || "Command"}</Label>
            <Input
              value={f.command}
              onChange={(e) => updateForm({ command: e.target.value })}
              placeholder={
                /* i18n-exempt: a literal command-line example, identical in every language */ "/usr/bin/echo"
              }
              disabled={fieldsDisabled}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="system-commandArgs">{t("commandArgs")}</Label>
            <Textarea
              id="system-commandArgs"
              value={f.commandArgs}
              onChange={(e) => updateForm({ commandArgs: e.target.value })}
              placeholder={t("systemArgumentLines")}
              disabled={fieldsDisabled}
            />
            <p className="text-xs text-muted-foreground">{t("systemArgumentLines")}</p>
          </div>
          <div className="space-y-2">
            <Label>{t("workingDir") || "Working Directory"}</Label>
            <Input
              value={f.commandWorkingDir}
              onChange={(e) => updateForm({ commandWorkingDir: e.target.value })}
              placeholder={
                /* i18n-exempt: a literal command-line example, identical in every language */ "/path/to/dir"
              }
              disabled={fieldsDisabled}
            />
          </div>
        </div>
      )}

      {actionType === "launch_app" && (
        <div className="space-y-3">
          <div className="space-y-2">
            <Label>{t("appPath") || "Application Path"}</Label>
            <Input
              value={f.appPath}
              onChange={(e) => updateForm({ appPath: e.target.value })}
              placeholder={
                /* i18n-exempt: a literal command-line example, identical in every language */ "/Applications/MyApp.app"
              }
              disabled={fieldsDisabled}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="system-appArgs">{t("appArgs")}</Label>
            <Textarea
              id="system-appArgs"
              value={f.appArgs}
              onChange={(e) => updateForm({ appArgs: e.target.value })}
              placeholder={t("systemArgumentLines")}
              disabled={fieldsDisabled}
            />
            <p className="text-xs text-muted-foreground">{t("systemArgumentLines")}</p>
          </div>
        </div>
      )}

      {validationFailure && (
        <p role="alert" className="text-xs text-destructive">
          {t("systemValidationFailed")}
        </p>
      )}
      {validationResult && (
        <div className="space-y-1.5">
          {Array.from(
            new Set(
              [...validationResult.errors, ...(validationResult.translation?.errors ?? [])].map(
                (message) => nativeMessageKey(message, false)
              )
            )
          ).map((key) => (
            <p key={key} role="alert" className="text-xs text-destructive">
              {t(key)}
            </p>
          ))}
          {Array.from(
            new Set(
              [...validationResult.warnings, ...(validationResult.translation?.warnings ?? [])].map(
                (message) => nativeMessageKey(message, true)
              )
            )
          ).map((key) => (
            <p key={key} className="text-xs text-amber-600">
              {t(key)}
            </p>
          ))}
          {validationResult.translation?.native_representation && (
            <div className="rounded-md border border-transparent bg-muted/60 px-2.5 py-1.5 text-xs font-mono text-muted-foreground">
              {validationResult.translation.native_representation}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row">
        <Button variant="outline" onClick={onCancel} disabled={isSubmitting} className="flex-1">
          {t("cancel") || "Cancel"}
        </Button>
        <Button onClick={handleSubmit} disabled={isSubmitDisabled} className="flex-1">
          {isSubmitting ? t("saving") || "Saving..." : t("save") || "Save Task"}
        </Button>
      </div>
    </div>
  )
}
