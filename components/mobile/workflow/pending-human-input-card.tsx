"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { ClipboardPenLineIcon, UploadIcon } from "lucide-react"
import { toast } from "sonner"

import { LinkedRow, linkedFirst } from "@/components/mobile/linked-row"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { useConnectionState } from "@/hooks/companion/use-connection-state"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import { uploadSessionAttachment } from "@/lib/companion/attachment-upload-client"
import { transport } from "@/lib/tauri/transport-instance"
import { cn } from "@/lib/utils"
import type {
  HumanInputAction,
  HumanInputField,
  HumanInputValue,
} from "@/types/workflow/human-input"

export interface PendingHumanInputRow {
  id: string
  status: "pending"
  responded?: boolean
  runId: string
  workflowId: string
  stepId: string
  title: string
  message?: string
  fields: HumanInputField[]
  actions: HumanInputAction[]
  completionPolicy: { mode: "any" | "all" | "quorum"; count?: number }
  createdAt: number
  expiresAt: number
}

export const HUMAN_INPUT_EVENT_CHANNELS = [
  "workflow://human-input-request",
  "workflow://human-input-resolved",
] as const

function initialValue(field: HumanInputField): HumanInputValue {
  if (field.type === "boolean") return false
  if (field.type === "multi-select" || field.type === "file-list") return []
  return null
}

function validateValues(
  fields: HumanInputField[],
  values: Record<string, HumanInputValue>,
  t: ReturnType<typeof useTranslations>
): Record<string, string> {
  const errors: Record<string, string> = {}
  for (const field of fields) {
    const value = values[field.id] ?? initialValue(field)
    const empty =
      value === null ||
      value === "" ||
      value === false ||
      (Array.isArray(value) && value.length === 0)
    if (field.required && empty) {
      errors[field.id] = t("requiredError", { field: field.label })
      continue
    }
    if (field.type === "number" && typeof value === "number") {
      if (field.min !== undefined && value < field.min) {
        errors[field.id] = t("numberMinError", { field: field.label, min: field.min })
      } else if (field.max !== undefined && value > field.max) {
        errors[field.id] = t("numberMaxError", { field: field.label, max: field.max })
      }
    }
  }
  return errors
}

function actionVariant(action: HumanInputAction): "default" | "outline" | "destructive" {
  if (action.tone === "destructive") return "destructive"
  if (action.tone === "secondary") return "outline"
  return "default"
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === "function") {
    return new Uint8Array(await file.arrayBuffer())
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error("Unable to read selected file"))
    reader.onload = () => {
      if (!(reader.result instanceof ArrayBuffer)) {
        reject(new Error("Selected file did not produce bytes"))
        return
      }
      resolve(new Uint8Array(reader.result))
    }
    reader.readAsArrayBuffer(file)
  })
}

/**
 * The forms running workflows are waiting on, answered here. The one a tapped
 * notification was about (`linkedId`) comes first and is marked; when it is no
 * longer waiting, the card says so.
 */
export function PendingHumanInputCard({
  className,
  linkedId,
}: {
  className?: string
  linkedId?: string
}) {
  const t = useTranslations("mobile.workflow.humanInput")
  const [requests, setRequests] = useState<PendingHumanInputRow[]>([])
  const [stale, setStale] = useState(false)
  const [updatedAt, setUpdatedAt] = useState<Date>()
  // Answered on this card, so its absence from the list needs no explaining.
  const [answeredId, setAnsweredId] = useState<string | null>(null)
  const connected = useConnectionState() === "connected"
  const currentLoad = useRef<symbol | null>(null)

  const reload = useCallback(async () => {
    const turn = Symbol()
    currentLoad.current = turn
    try {
      const result = (await transport.call("workflow_human_input_list", {})) as {
        requests: PendingHumanInputRow[]
      }
      if (turn !== currentLoad.current) return
      if (!Array.isArray(result?.requests)) {
        setStale(true)
        return
      }
      setRequests(result.requests)
      setUpdatedAt(new Date())
      setStale(false)
    } catch {
      if (turn === currentLoad.current) setStale(true)
    } finally {
      if (turn === currentLoad.current) currentLoad.current = null
    }
  }, [])

  useEffect(() => {
    const kickoff = setTimeout(() => void reload(), 0)
    const unsubs = HUMAN_INPUT_EVENT_CHANNELS.map((channel) =>
      transport.subscribe(channel, () => void reload())
    )
    window.addEventListener("online", reload)
    return () => {
      currentLoad.current = null
      clearTimeout(kickoff)
      window.removeEventListener("online", reload)
      for (const unsubscribe of unsubs) unsubscribe()
    }
  }, [reload])

  // Opening the app from a notification can get here before the Host link is up,
  // and `online` does not fire then: the network was there all along.
  useEffect(() => {
    if (!connected) return
    const catchUp = setTimeout(() => void reload(), 0)
    return () => clearTimeout(catchUp)
  }, [connected, reload])

  const isLinked = (request: PendingHumanInputRow) => request.id === linkedId
  // A list that could not be read has its own message below.
  const linkedSettled =
    linkedId !== undefined &&
    linkedId !== answeredId &&
    updatedAt !== undefined &&
    !stale &&
    !requests.some(isLinked)

  if (!requests.length && !stale && !linkedSettled) return null

  return (
    <Card className={cn("space-y-4 p-3", className)} data-testid="pending-human-input-card">
      {linkedSettled ? (
        <p
          role="status"
          className="text-xs text-muted-foreground"
          data-testid="linked-human-input-settled"
        >
          {t("linkedSettled")}
        </p>
      ) : null}
      {requests.length > 0 || stale ? (
        <div className="flex items-center gap-2 text-sm font-semibold">
          <ClipboardPenLineIcon className="size-4 text-blue-500" aria-hidden="true" />
          {t("heading", { count: requests.length })}
        </div>
      ) : null}
      {stale && (
        <div role="alert" className="flex items-center justify-between gap-2 text-xs">
          {updatedAt
            ? t("staleList", { time: updatedAt.toLocaleTimeString() })
            : t("listUnavailable")}
          <Button variant="outline" size="sm" onClick={reload}>
            {t("retry")}
          </Button>
        </div>
      )}
      <ul className="space-y-4">
        {linkedFirst(requests, isLinked).map((request) => (
          <li
            key={request.id}
            className="border-t pt-3 first:border-t-0 first:pt-0"
            data-testid={`human-input-${request.id}`}
          >
            <LinkedRow
              linked={isLinked(request)}
              className={cn("space-y-3", isLinked(request) && "p-2")}
            >
            {isLinked(request) ? <Badge variant="secondary">{t("linked")}</Badge> : null}
            <div className="space-y-1">
              <p className="text-sm font-medium leading-tight">{request.title}</p>
              {request.message && (
                <p className="text-xs text-muted-foreground whitespace-pre-wrap">
                  {request.message}
                </p>
              )}
            </div>
            {request.responded ? (
              <p className="text-xs font-medium text-muted-foreground">{t("responded")}</p>
            ) : (
              <HumanInputForm
                request={request}
                stale={stale}
                onResponse={(completed) => {
                  // A pending snapshot taken before the mutation cannot undo its receipt.
                  if (currentLoad.current) void reload()
                  setAnsweredId(request.id)
                  setRequests((current) =>
                    completed
                      ? current.filter((item) => item.id !== request.id)
                      : current.map((item) =>
                          item.id === request.id ? { ...item, responded: true } : item
                        )
                  )
                }}
                reload={reload}
              />
            )}
            </LinkedRow>
          </li>
        ))}
      </ul>
    </Card>
  )
}

function HumanInputForm({
  request,
  stale,
  onResponse,
  reload,
}: {
  request: PendingHumanInputRow
  stale: boolean
  onResponse: (completed: boolean) => void
  reload: () => Promise<void>
}) {
  const t = useTranslations("mobile.workflow.humanInput")
  const [requestValues, setRequestValues] = useState<Record<string, HumanInputValue>>({})
  const [requestErrors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [uploads, setUploads] = useState<Record<string, "pending" | "failed">>({})
  const setValue = useCallback((fieldId: string, value: HumanInputValue) => {
    setRequestValues((current) => ({ ...current, [fieldId]: value }))
    setErrors((current) => {
      if (!current[fieldId]) return current
      const next = { ...current }
      delete next[fieldId]
      return next
    })
  }, [])

  const clearUpload = (fieldId: string) =>
    setUploads((current) => {
      const next = { ...current }
      delete next[fieldId]
      return next
    })

  const uploadFiles = useCallback(
    async (request: PendingHumanInputRow, field: HumanInputField, input: HTMLInputElement) => {
      const files = input.files
      if (!files || files.length === 0) return
      const selected = Array.from(files).slice(0, field.type === "file-list" ? field.maxFiles : 1)
      setUploads((current) => ({ ...current, [field.id]: "pending" }))
      setValue(field.id, initialValue(field))
      try {
        const uploaded: string[] = []
        for (const file of selected) {
          const bytes = await readFileBytes(file)
          const result = await uploadSessionAttachment(
            `human-input:${request.id}`,
            { name: file.name, mediaType: file.type || "application/octet-stream", bytes },
            { onProgress: () => undefined }
          )
          uploaded.push(result.ref)
        }
        setValue(field.id, field.type === "file-list" ? uploaded : (uploaded[0] ?? null))
        clearUpload(field.id)
      } catch {
        input.value = ""
        setUploads((current) => ({ ...current, [field.id]: "failed" }))
        toast.error(t("uploadFailedToast"))
      }
    },
    [setValue, t]
  )

  const submit = useCallback(
    async (request: PendingHumanInputRow, actionId: string) => {
      const values = Object.fromEntries(
        request.fields.map((field) => [field.id, requestValues[field.id] ?? initialValue(field)])
      ) as Record<string, HumanInputValue>
      const errors = validateValues(request.fields, values, t)
      if (Object.keys(errors).length > 0) {
        setErrors(errors)
        return
      }

      setBusy(true)
      try {
        const result = (await transport.call("workflow_human_input_submit", {
          requestId: request.id,
          actionId,
          values,
        })) as { ok?: boolean; completed?: boolean; reason?: string; message?: string } | null
        if (!result?.ok) {
          if (result?.reason === "not-found" || result?.reason === "not-pending") {
            toast.info(t("goneToast"))
            void reload()
          } else if (result?.reason === "already-submitted") {
            onResponse(false)
          } else {
            toast.error(result?.message || t("submitRejectedToast"))
          }
          return
        }
        onResponse(Boolean(result.completed))
        if (result.completed) {
          toast.success(t("submittedToast"))
        } else {
          toast.info(t("waitingForOthersToast"))
        }
      } catch {
        toast.error(t("submitFailedToast"))
      } finally {
        setBusy(false)
      }
    },
    [reload, t, requestValues, onResponse]
  )

  return (
    <fieldset disabled={busy || stale} className="space-y-3">
      {request.fields.map((field) => {
        const controlId = `human-input-${request.id}-${field.id}`
        const value = requestValues[field.id] ?? initialValue(field)
        const error = requestErrors[field.id]
        const label = field.required ? `${field.label} *` : field.label
        return (
          <div key={field.id} className="space-y-1.5">
            {field.type !== "boolean" ? (
              <Label htmlFor={controlId} className="text-xs">
                {label}
              </Label>
            ) : null}
            {field.sensitive && (
              <span className="text-xs text-muted-foreground">{t("sensitive")}</span>
            )}
            {field.description ? (
              <p className="text-xs text-muted-foreground">{field.description}</p>
            ) : null}

            {field.type === "short-text" ? (
              <Input
                id={controlId}
                type={field.sensitive ? "password" : "text"}
                autoComplete={field.sensitive ? "off" : undefined}
                value={typeof value === "string" ? value : ""}
                aria-invalid={Boolean(error)}
                onChange={(event) => setValue(field.id, event.target.value)}
              />
            ) : null}
            {field.type === "long-text" ? (
              <Textarea
                id={controlId}
                rows={3}
                value={typeof value === "string" ? value : ""}
                aria-invalid={Boolean(error)}
                onChange={(event) => setValue(field.id, event.target.value)}
              />
            ) : null}
            {field.type === "number" ? (
              <Input
                id={controlId}
                type="number"
                min={field.min}
                max={field.max}
                value={typeof value === "number" ? String(value) : ""}
                aria-invalid={Boolean(error)}
                onChange={(event) =>
                  setValue(field.id, event.target.value === "" ? null : Number(event.target.value))
                }
              />
            ) : null}
            {field.type === "boolean" ? (
              <div className="flex items-center gap-2">
                <Checkbox
                  id={controlId}
                  checked={value === true}
                  aria-invalid={Boolean(error)}
                  onCheckedChange={(checked) => setValue(field.id, checked === true)}
                />
                <Label htmlFor={controlId} className="text-xs">
                  {label}
                </Label>
              </div>
            ) : null}
            {field.type === "single-select" ? (
              <NativeSelect
                id={controlId}
                wrapperClassName="w-full"
                value={typeof value === "string" ? value : ""}
                aria-invalid={Boolean(error)}
                onChange={(event) => setValue(field.id, event.target.value)}
              >
                <NativeSelectOption value="">{t("selectPlaceholder")}</NativeSelectOption>
                {(field.options ?? []).map((option) => (
                  <NativeSelectOption key={option.value} value={option.value}>
                    {option.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            ) : null}
            {field.type === "multi-select" ? (
              <div className="space-y-2" role="group" aria-label={field.label}>
                {(field.options ?? []).map((option) => {
                  const selected = Array.isArray(value) && value.includes(option.value)
                  const optionId = `${controlId}-${option.value}`
                  return (
                    <div key={option.value} className="flex items-center gap-2">
                      <Checkbox
                        id={optionId}
                        checked={selected}
                        onCheckedChange={(checked) => {
                          const current = Array.isArray(value) ? value : []
                          setValue(
                            field.id,
                            checked === true
                              ? [...current.filter((item) => item !== option.value), option.value]
                              : current.filter((item) => item !== option.value)
                          )
                        }}
                      />
                      <Label htmlFor={optionId} className="text-xs">
                        {option.label}
                      </Label>
                    </div>
                  )
                })}
              </div>
            ) : null}
            {field.type === "file" || field.type === "file-list" ? (
              <div className="space-y-1.5">
                <Input
                  id={controlId}
                  type="file"
                  accept={field.accept?.join(",")}
                  multiple={field.type === "file-list"}
                  aria-invalid={Boolean(error)}
                  disabled={uploads[field.id] === "pending"}
                  onChange={(event) => void uploadFiles(request, field, event.currentTarget)}
                />
                {uploads[field.id] === "failed" && (
                  <div
                    className="flex items-center justify-between text-xs text-destructive"
                    role="alert"
                  >
                    {t("uploadFailedToast")}
                    <Button variant="outline" size="sm" onClick={() => clearUpload(field.id)}>
                      {t("removeFile")}
                    </Button>
                  </div>
                )}
                {uploads[field.id] === "pending" ? (
                  <p className="flex items-center gap-1 text-xs text-muted-foreground">
                    <UploadIcon className="size-3" aria-hidden="true" />
                    {t("uploading")}
                  </p>
                ) : null}
              </div>
            ) : null}
            {error ? (
              <p className="text-xs text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </div>
        )
      })}
      <div className="flex flex-wrap gap-2">
        {request.actions.map((action) => (
          <Button
            key={action.id}
            size="sm"
            variant={actionVariant(action)}
            disabled={Object.keys(uploads).length > 0}
            onClick={() => void submit(request, action.id)}
          >
            {action.label}
          </Button>
        ))}
      </div>
    </fieldset>
  )
}
