"use client"

/**
 * Capability-aware editor for every handler the selected runtime proves.
 *
 * Renders inside `HookGroupEditor`, which owns the array of handlers in a
 * single `HookGroup`. This form is controlled — the parent passes the current
 * value and gets `onChange` for every keystroke. Validation lives in the
 * parent's "Save" gate via the exported `validateHandler`, and is echoed
 * inline here for feedback.
 */

import { useId } from "react"
import { useTranslations } from "next-intl"
import { InfoIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { LightCodeEditor } from "@/components/editor/light-code-editor"
import { cn } from "@/lib/utils"
import { DORMANT_HOOK_HANDLER_FIELDS } from "@/lib/ai/agent/execution/hooks/types"
import type { HookEvent, HookHandler, HookHandlerType } from "@/lib/ai/agent/execution/hooks/types"
import { knownHookRuntimeCapabilities } from "@/lib/ai/agent/execution/hooks/runtime-capabilities"

const DEFAULT_HANDLER_TYPES = knownHookRuntimeCapabilities("claude").handlerTypes

// Keep unfinished fields on their own handler across event switches and removals.
// Symbol keys cannot collide with settings fields and never enter the JSON file.
const inputText = Symbol("inputText")
const headerRows = Symbol("headerRows")
const allowedEnvVarsText = Symbol("allowedEnvVarsText")
const syncPolicy = Symbol("syncPolicy")
type HeaderRow = [string, string]
type HandlerDraft = HookHandler & {
  if?: string
  onFailure?: "continue" | "block"
  [inputText]?: string
  [headerRows]?: HeaderRow[]
  [allowedEnvVarsText]?: string
  [syncPolicy]?: { failClosed?: boolean; onFailure?: "block" }
}

const VALID_ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export function hasUnparsedFields(value: HandlerDraft): boolean {
  return (
    value[headerRows] !== undefined ||
    (value.type === "mcp_tool" && value[inputText] !== undefined && value.input === undefined)
  )
}

function parseInput(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
  } catch {
    // The draft stays editable until it is a complete JSON object.
  }
}

function timeoutCap(value: HookHandler) {
  if (value.type === "plugin") return undefined
  if (
    value.type === "http" ||
    value.type === "webhook" ||
    (value.type === "command" && !value.async)
  )
    return 30
  return 600
}

function defaultTimeout(value: HookHandler, event?: HookEvent) {
  if (event === "PreModelSwitch") return 30
  if (value.type === "command" && value.async) return 600
  if (value.type === "agent") return 60
  if (value.type === "prompt" || value.type === "mcp_tool") return 30
  return 5
}

interface Props {
  value: HandlerDraft
  onChange: (next: HandlerDraft) => void
  onRemove: () => void
  supportedHandlerTypes?: readonly HookHandlerType[]
  event?: HookEvent
  userScope?: boolean
}

export function emptyHandlerForType(type: HookHandlerType): HookHandler {
  switch (type) {
    case "command":
      return { type, command: "" }
    case "http":
      return { type, url: "", headers: {} }
    case "mcp_tool":
      return { type, server: "", tool: "", input: {} }
    case "prompt":
    case "agent":
      return { type, prompt: "" }
    case "plugin":
      return { type, pluginId: "", hookId: "" }
  }
}

export function HookHandlerForm({
  value,
  onChange,
  onRemove,
  supportedHandlerTypes = DEFAULT_HANDLER_TYPES,
  event,
  userScope = true,
}: Props) {
  const t = useTranslations("settings.hooks.handler")
  const timeoutId = useId()
  const inputId = useId()
  const asyncId = useId()
  const policyId = useId()
  const ifId = useId()
  const allowedEnvId = useId()
  const maxSeconds = timeoutCap(value)
  const canFailClosed = userScope && !(value.type === "command" && value.async)
  const blocksOnFailure = value.failClosed === true || value.onFailure === "block"
  const handlerType = value.type === "webhook" ? "http" : value.type
  const supported = supportedHandlerTypes.includes(handlerType)

  const setType = (type: HookHandlerType) => {
    onChange(emptyHandlerForType(type))
  }

  const error = validateHandler(value)
  // Fields this handler carries that no runner executes. They only appear on a
  // handler that came from a hand-edited settings.json (or a config pasted from
  // Claude Code), so the notice shows exactly when it is actionable rather than
  // as permanent boilerplate. See `DORMANT_HOOK_HANDLER_FIELDS`.
  const inertFields = DORMANT_HOOK_HANDLER_FIELDS.filter(
    (f) => (value as Record<string, unknown>)[f] !== undefined
  )

  return (
    <div
      className="space-y-2 rounded-md border border-transparent bg-muted/60 p-3"
      data-testid="hook-handler-form"
      data-handler-type={value.type}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Label className="text-xs text-muted-foreground">{t("typeLabel")}</Label>
          <Select
            value={handlerType}
            disabled={supportedHandlerTypes.length === 0}
            onValueChange={(v) => setType(v as HookHandlerType)}
          >
            <SelectTrigger className="h-7 w-36 text-xs" data-testid="handler-type-select">
              <SelectValue>{supported ? undefined : handlerType}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {supportedHandlerTypes.map((type) => (
                <SelectItem key={type} value={type}>
                  {t(`types.${type}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-destructive"
          onClick={onRemove}
          aria-label={t("removeAria")}
          data-testid="handler-remove"
        >
          <Trash2Icon className="size-3.5" />
        </Button>
      </div>

      {!supported ? (
        <p className="text-[11px] text-amber-600 dark:text-amber-500">
          {t("unavailable", { type: handlerType })}
        </p>
      ) : null}

      {inertFields.length > 0 ? (
        <p
          className="flex items-start gap-1.5 text-[11px] text-amber-600 dark:text-amber-500"
          data-testid="handler-inert-fields"
        >
          <InfoIcon className="mt-0.5 size-3 shrink-0" />
          {t("inertFields", { fields: inertFields.join(", ") })}
        </p>
      ) : null}

      {value.type === "command" ? (
        <div className="space-y-1">
          <Label className="text-xs">{t("commandLabel")}</Label>
          {/* Shell command surface: reuse the shared CodeMirror `LightCodeEditor`
              for syntax highlighting + soft word-wrap. It runs identically across
              all three shells (browser / Tauri / Capacitor), so no per-platform
              editor swap is needed here — Monaco would be overkill for a compact
              inline field. Gutter/search/diagnostics are off to keep it minimal. */}
          <div
            className={cn(
              "max-h-40 min-h-[3.5rem] overflow-hidden rounded-md border border-transparent bg-muted/60",
              error === "commandRequired" && "border-destructive"
            )}
          >
            <LightCodeEditor
              value={value.command ?? ""}
              onChange={(next) => onChange({ ...value, command: next })}
              language="shell"
              lineNumbers={false}
              search={false}
              diagnostics={false}
              statusBar={false}
              wordWrap
              fontSize={12}
              aria-label={t("commandLabel")}
              data-testid="handler-command"
            />
          </div>
          {error === "commandRequired" ? (
            <p className="text-[0.6875rem] text-muted-foreground">
              {t("commandHint", { example: t("commandPlaceholder") })}
            </p>
          ) : null}
          <div className="flex items-start gap-2 pt-0.5">
            <Checkbox
              id={asyncId}
              checked={value.async === true}
              onCheckedChange={(checked) => {
                const next: HandlerDraft = { ...value, async: checked === true ? true : undefined }
                if (checked === true) {
                  if (value.failClosed !== undefined || value.onFailure === "block") {
                    next[syncPolicy] = {
                      ...(value.failClosed !== undefined ? { failClosed: value.failClosed } : {}),
                      ...(value.onFailure === "block" ? { onFailure: value.onFailure } : {}),
                    }
                  }
                  delete next.failClosed
                  if (next.onFailure === "block") delete next.onFailure
                } else if (value[syncPolicy]) {
                  Object.assign(next, value[syncPolicy])
                  delete next[syncPolicy]
                }
                onChange(next)
              }}
              data-testid="handler-async"
            />
            <div className="space-y-0.5">
              <Label htmlFor={asyncId} className="text-xs font-normal">
                {t("asyncLabel")}
              </Label>
              <p className="text-[0.6875rem] text-muted-foreground">{t("asyncHint")}</p>
            </div>
          </div>
        </div>
      ) : value.type === "http" || value.type === "webhook" ? (
        <>
          <p
            className="flex items-start gap-1.5 rounded border border-dashed bg-muted/40 p-1.5 text-[0.6875rem] text-muted-foreground"
            data-testid="handler-http-capability"
          >
            <InfoIcon className="mt-px size-3 shrink-0" aria-hidden />
            <span>{t("httpCapability")}</span>
          </p>
          <div className="space-y-1">
            <Label className="text-xs">{t("urlLabel")}</Label>
            <Input
              type="url"
              value={value.url ?? ""}
              onChange={(e) => onChange({ ...value, url: e.target.value })}
              placeholder={t("urlPlaceholder")}
              className="text-xs"
              aria-invalid={error === "urlRequired" || error === "urlInvalid"}
              data-testid="handler-url"
            />
          </div>
          <HeadersEditor
            entries={value[headerRows] ?? Object.entries(value.headers ?? {})}
            onChange={(rows) => {
              const headers = Object.fromEntries(rows)
              if (Object.keys(headers).length !== rows.length) {
                onChange({ ...value, [headerRows]: rows })
                return
              }
              const next = { ...value, headers }
              delete next[headerRows]
              onChange(next)
            }}
          />
          <div className="space-y-1">
            <Label htmlFor={allowedEnvId} className="text-xs">
              {t("allowedEnvVarsLabel")}
            </Label>
            <Input
              id={allowedEnvId}
              value={
                value[allowedEnvVarsText] ??
                (Array.isArray(value.allowedEnvVars) ? value.allowedEnvVars.join(", ") : "")
              }
              onChange={(e) => {
                const raw = e.target.value
                const vars = raw
                  .split(/[,\s]+/)
                  .map((item) => item.trim())
                  .filter(Boolean)
                const next: HandlerDraft = {
                  ...value,
                  allowedEnvVars: vars.length > 0 ? vars : undefined,
                  [allowedEnvVarsText]: raw,
                }
                onChange(next)
              }}
              aria-invalid={error === "allowedEnvVarsInvalid"}
              placeholder={t("allowedEnvVarsPlaceholder")}
              className="font-mono text-xs"
              data-testid="handler-allowed-env-vars"
            />
            <p className="text-[0.6875rem] text-muted-foreground">{t("allowedEnvVarsHint")}</p>
          </div>
        </>
      ) : value.type === "mcp_tool" ? (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label className="text-xs">{t("serverLabel")}</Label>
              <Input
                value={value.server ?? ""}
                onChange={(e) => onChange({ ...value, server: e.target.value })}
                data-testid="handler-server"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">{t("toolLabel")}</Label>
              <Input
                value={value.tool ?? ""}
                onChange={(e) => onChange({ ...value, tool: e.target.value })}
                data-testid="handler-tool"
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={inputId} className="text-xs">
              {t("inputLabel")}
            </Label>
            <Textarea
              id={inputId}
              value={value[inputText] ?? JSON.stringify(value.input ?? {})}
              onChange={(e) => {
                const text = e.target.value
                onChange({ ...value, input: parseInput(text), [inputText]: text })
              }}
              aria-invalid={error === "inputInvalid"}
              className="font-mono text-xs"
              data-testid="handler-input"
            />
          </div>
        </>
      ) : value.type === "plugin" ? (
        <>
          <div className="space-y-1">
            <Label className="text-xs">{t("pluginIdLabel")}</Label>
            <Input
              value={value.pluginId ?? ""}
              onChange={(e) => onChange({ ...value, pluginId: e.target.value })}
              placeholder={t("pluginIdPlaceholder")}
              className="font-mono text-xs"
              data-testid="handler-plugin-id"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{t("hookIdLabel")}</Label>
            <Input
              value={value.hookId ?? ""}
              onChange={(e) => onChange({ ...value, hookId: e.target.value })}
              placeholder={t("hookIdPlaceholder")}
              className="font-mono text-xs"
              data-testid="handler-hook-id"
            />
            <p className="text-[11px] text-muted-foreground">{t("pluginHint")}</p>
          </div>
        </>
      ) : (
        <>
          <div className="space-y-1">
            <Label className="text-xs">{t("promptLabel")}</Label>
            <LightCodeEditor
              value={value.prompt ?? ""}
              onChange={(prompt) => onChange({ ...value, prompt })}
              language="markdown"
              lineNumbers={false}
              search={false}
              diagnostics={false}
              statusBar={false}
              wordWrap
              fontSize={12}
              aria-label={t("promptLabel")}
              data-testid="handler-prompt"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{t("modelLabel")}</Label>
            <Input
              value={value.model ?? ""}
              onChange={(e) => onChange({ ...value, model: e.target.value || undefined })}
              data-testid="handler-model"
            />
          </div>
        </>
      )}

      {error ? (
        <p className="text-[0.6875rem] text-destructive" role="alert" data-testid="handler-error">
          {t(error)}
        </p>
      ) : null}

      <div className="space-y-1">
        <Label htmlFor={ifId} className="text-xs">
          {t("ifLabel")}
        </Label>
        <Input
          id={ifId}
          value={typeof value.if === "string" ? value.if : ""}
          onChange={(e) => {
            const raw = e.target.value
            onChange({ ...value, if: raw.trim() === "" ? undefined : raw })
          }}
          aria-invalid={error === "ifInvalid"}
          placeholder={t("ifPlaceholder")}
          className="font-mono text-xs"
          data-testid="handler-if"
        />
        <p className="text-[0.6875rem] text-muted-foreground">{t("ifHint")}</p>
      </div>

      <div className="flex items-start gap-2">
        <Checkbox
          id={policyId}
          checked={canFailClosed && blocksOnFailure}
          disabled={!canFailClosed}
          onCheckedChange={(checked) => {
            const next = { ...value }
            if (checked === true) {
              next.failClosed = true
            } else {
              delete next.failClosed
              if (next.onFailure === "block") delete next.onFailure
            }
            onChange(next)
          }}
        />
        <div className="space-y-0.5">
          <Label htmlFor={policyId} className="text-xs font-normal">
            {t("failClosedLabel")}
          </Label>
          <p className="text-[0.6875rem] text-muted-foreground">
            {t(canFailClosed ? "failClosedHint" : "failClosedIgnored")}
          </p>
        </div>
      </div>
      <div className="space-y-1">
        <Label htmlFor={timeoutId} className="text-xs">
          {t("timeoutLabel")}
        </Label>
        <Input
          type="number"
          id={timeoutId}
          min={1}
          max={maxSeconds}
          aria-invalid={error === "timeoutInvalid"}
          aria-describedby={maxSeconds ? timeoutId + "-limit" : undefined}
          value={value.timeout ?? ""}
          onChange={(e) => {
            const raw = e.target.value
            const n = raw === "" ? undefined : Number(raw)
            onChange({ ...value, timeout: Number.isFinite(n) ? n : undefined })
          }}
          placeholder={t("timeoutPlaceholder", { seconds: defaultTimeout(value, event) })}
          className="h-7 w-32 text-xs"
          data-testid="handler-timeout"
        />
        {maxSeconds && (
          <p id={timeoutId + "-limit"} className="text-[11px] text-muted-foreground">
            {t("timeoutLimit", { seconds: maxSeconds })}
          </p>
        )}
      </div>
    </div>
  )
}

/**
 * Returns a stable error code (also the i18n key under `settings.hooks.handler`)
 * when a handler is not runnable, else `null`. A command needs a non-empty
 * command; a webhook needs a syntactically valid http(s) URL.
 */
export function validateHandler(
  h: HandlerDraft
):
  | "commandRequired"
  | "urlRequired"
  | "urlInvalid"
  | "headersInvalid"
  | "allowedEnvVarsInvalid"
  | "ifInvalid"
  | "inputInvalid"
  | "timeoutInvalid"
  | "serverRequired"
  | "toolRequired"
  | "promptRequired"
  | "pluginIdRequired"
  | "hookIdRequired"
  | null {
  if (h.if !== undefined) {
    if (typeof h.if !== "string") return "ifInvalid"
    const trimmedIf = h.if.trim()
    if (trimmedIf.length > 0) {
      const open = trimmedIf.indexOf("(")
      if (open !== -1 && (open === 0 || !trimmedIf.endsWith(")"))) {
        return "ifInvalid"
      }
      if (open === -1 && trimmedIf.includes(")")) return "ifInvalid"
    }
  }
  const limit = timeoutCap(h)
  if (
    h.timeout !== undefined &&
    (!Number.isSafeInteger(h.timeout) ||
      h.timeout < 1 ||
      (limit !== undefined && h.timeout > limit))
  ) {
    return "timeoutInvalid"
  }
  if (h.type === "command") {
    return !h.command?.trim() ? "commandRequired" : null
  }
  if (h.type === "mcp_tool") {
    if (!h.server?.trim()) return "serverRequired"
    if (!h.tool?.trim()) return "toolRequired"
    if (
      hasUnparsedFields(h) ||
      (h.input !== undefined && (!h.input || typeof h.input !== "object" || Array.isArray(h.input)))
    )
      return "inputInvalid"
    return null
  }
  if (h.type === "prompt" || h.type === "agent") {
    return h.prompt?.trim() ? null : "promptRequired"
  }
  if (h.type === "plugin") {
    // Both halves are load-bearing: a wrong id fails OPEN and silently, so the
    // save gate is the only place a typo can still be caught.
    if (!h.pluginId?.trim()) return "pluginIdRequired"
    return h.hookId?.trim() ? null : "hookIdRequired"
  }
  if (h.type !== "http" && h.type !== "webhook") return null
  const url = h.url?.trim()
  if (!url) return "urlRequired"
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "urlInvalid"
  } catch {
    return "urlInvalid"
  }
  if (hasUnparsedFields(h)) return "headersInvalid"
  const names = new Set<string>()
  for (const [key, value] of Object.entries(h.headers ?? {})) {
    const name = key.toLowerCase()
    if (names.has(name) || !/^[\w!#$%&'*+.^`|~-]+$/.test(name) || /[\r\n\0]/.test(value))
      return "headersInvalid"
    names.add(name)
  }
  if (h.allowedEnvVars !== undefined) {
    if (
      !Array.isArray(h.allowedEnvVars) ||
      !h.allowedEnvVars.every((v) => typeof v === "string" && VALID_ENV_VAR_NAME.test(v))
    ) {
      return "allowedEnvVarsInvalid"
    }
  }
  return null
}

interface HeadersProps {
  entries: HeaderRow[]
  onChange: (next: HeaderRow[]) => void
}

function HeadersEditor({ entries, onChange }: HeadersProps) {
  const t = useTranslations("settings.hooks.handler")
  const addRow = () => onChange([...entries, ["", ""]])
  const update = (index: number, row: HeaderRow) =>
    onChange(entries.map((entry, i) => (i === index ? row : entry)))
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <Label className="text-xs">{t("headersLabel")}</Label>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 text-xs"
          onClick={addRow}
          data-testid="handler-headers-add"
        >
          {t("headersAdd")}
        </Button>
      </div>
      {entries.length === 0 ? (
        <p className="text-[0.6875rem] italic text-muted-foreground">{t("headersEmpty")}</p>
      ) : (
        <div className="space-y-1">
          {/* Key rows by position, not by the (mutable) header name — keying by
              name remounts the row on every keystroke into the key field and
              steals focus. Index is stable while a key is edited in place. */}
          {entries.map(([k, v], i) => (
            <div key={i} className="flex items-center gap-1">
              <Input
                value={k}
                onChange={(e) => update(i, [e.target.value, v])}
                placeholder={t("headerKeyPlaceholder")}
                className="h-7 text-xs"
                data-testid="handler-header-key"
              />
              <Input
                value={v}
                onChange={(e) => update(i, [k, e.target.value])}
                placeholder={t("headerValuePlaceholder")}
                className="h-7 text-xs"
                data-testid="handler-header-value"
              />
              <Button
                variant="ghost"
                size="icon"
                className="size-7 text-destructive"
                onClick={() => onChange(entries.filter((_, idx) => idx !== i))}
                aria-label={t("headerRemoveAria")}
                data-testid="handler-header-remove"
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
