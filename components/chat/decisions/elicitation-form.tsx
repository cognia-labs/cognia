"use client"

/**
 * The fields of an elicitation, without any container.
 *
 * Extracted from `agent/external-agent/elicitation-dialog.tsx` so the remote
 * session queue can render the same form inside a Drawer alongside other open
 * decisions, instead of growing a second, poorer one. Everything protocol-shaped
 * stays here — how a choice, a secret, a prefilled body of text or a required
 * field is drawn — while the caller owns the chrome and the submit affordance.
 *
 * **Controlled on purpose.** The value lives with the caller, because the remote
 * surface has to survive a re-render when another decision arrives, a
 * reconnect, or a tab switch; state hidden inside the form would be lost each
 * time. {@link initialElicitationValues} and {@link isElicitationComplete} are
 * exported so a caller gets the defaults and the required-field rule without
 * reimplementing either.
 */

import { useTranslations } from "next-intl"
import { ExternalLink, TriangleAlert } from "lucide-react"

import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Textarea } from "@/components/ui/textarea"
import { DecisionCallout, DecisionSurfaceBox } from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import type {
  AcpElicitationPropertySchema,
  AcpElicitationRequest,
  AcpElicitationValue,
} from "@cognia/plugin-contract/types/agent/external-agent"

export type ElicitationValues = Record<string, AcpElicitationValue>

interface ChoiceOrTextQuestion {
  id: string
  notesField?: string
  question: string
  required: boolean
  options: Array<{ label: string; description?: string; preview?: string }>
}

/** Paired choice/text fields (and option descriptions) supplied by a runtime's question adapter. */
function choiceOrTextQuestions(request?: AcpElicitationRequest): ChoiceOrTextQuestion[] {
  const userInput = request?._meta?.userInput
  if (!userInput || typeof userInput !== "object" || Array.isArray(userInput)) return []
  const questions = (userInput as Record<string, unknown>).questions
  if (!Array.isArray(questions)) return []
  const properties = request?.requestedSchema?.properties ?? {}
  return questions.flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return []
    const group = value as Record<string, unknown>
    const notesField =
      typeof group.notesField === "string" && group.notesField.length > 0
        ? group.notesField
        : undefined
    if (
      typeof group.id !== "string" ||
      (notesField !== undefined &&
        (group.id === notesField || properties[notesField]?.type !== "string")) ||
      typeof group.question !== "string" ||
      !Object.hasOwn(properties, group.id) ||
      !Array.isArray(group.options)
    )
      return []
    const options = group.options.flatMap((option: unknown) => {
      if (!option || typeof option !== "object" || Array.isArray(option)) return []
      const entry = option as Record<string, unknown>
      if (typeof entry.label !== "string") return []
      return [
        {
          label: entry.label,
          ...(typeof entry.description === "string" ? { description: entry.description } : {}),
          ...(typeof entry.preview === "string" ? { preview: entry.preview } : {}),
        },
      ]
    })
    return [
      {
        id: group.id,
        ...(notesField ? { notesField } : {}),
        question: group.question,
        required: group.required !== false,
        options,
      },
    ]
  })
}

/**
 * A schema fragment that can offer choices — a property, or an array's `items`.
 * Open-ended for the same reason `AcpElicitationPropertySchema` is: callers pass
 * whole schema objects, and the extra keys are none of this helper's business.
 */
interface ChoiceBearing {
  enum?: string[]
  enumNames?: string[]
  oneOf?: Array<{ const: string; title?: string }>
  anyOf?: Array<{ const: string; title?: string }>
  [key: string]: unknown
}

/**
 * The choices a schema offers, from any MCP / ACP spelling.
 *
 * Used at both levels: directly on a string property (a single choice) and on
 * an array's `items` (a multi-select). Reading `oneOf`/`anyOf` first is what
 * preserves human labels, with `enumNames` as the 2025-06-18 fallback.
 */
export function elicitationChoices(schema: ChoiceBearing): Array<{ value: string; label: string }> {
  if (schema.oneOf?.length) {
    return schema.oneOf.map((option) => ({
      value: option.const,
      label: option.title ?? option.const,
    }))
  }
  if (schema.anyOf?.length) {
    return schema.anyOf.map((option) => ({
      value: option.const,
      label: option.title ?? option.const,
    }))
  }
  if (schema.enum?.length) {
    return schema.enum.map((value, idx) => ({
      value,
      label: typeof schema.enumNames?.[idx] === "string" ? schema.enumNames[idx] : value,
    }))
  }
  return []
}

/**
 * Convert form state into JSON-Schema-typed values before sending back to an
 * MCP server or ACP runtime. Numeric inputs are edited as strings in `<Input>`,
 * so `number`/`integer` properties must be coerced to JS numbers (and blank
 * optional numeric inputs omitted rather than sent as `""`).
 */
export function coerceElicitationValues(
  properties: Record<string, AcpElicitationPropertySchema>,
  values: ElicitationValues
): ElicitationValues {
  const out: ElicitationValues = {}
  for (const [key, value] of Object.entries(values)) {
    const schema = properties[key]
    if (schema?.type === "integer" || schema?.type === "number") {
      if (typeof value === "number") {
        if (Number.isFinite(value)) out[key] = value
      } else if (typeof value === "string") {
        const trimmed = value.trim()
        if (trimmed !== "") {
          const parsed = Number(trimmed)
          if (Number.isFinite(parsed)) out[key] = parsed
        }
      }
      continue
    }
    out[key] = value
  }
  return out
}

/** The value a field starts at, so a supplied default is not silently dropped. */
function initialValue(schema: AcpElicitationPropertySchema): AcpElicitationValue {
  if (schema.default !== undefined) return schema.default
  switch (schema.type) {
    case "boolean":
      return false
    case "array":
      return []
    case "integer":
    case "number":
      return ""
    default:
      return ""
  }
}

export function initialElicitationValues(
  properties: Record<string, AcpElicitationPropertySchema>
): ElicitationValues {
  return Object.fromEntries(
    Object.entries(properties).map(([key, schema]) => [key, initialValue(schema)])
  )
}

function isFieldConstraintValid(
  schema: AcpElicitationPropertySchema,
  value: AcpElicitationValue | undefined
): boolean {
  if (value === undefined) return true
  if (schema.type === "integer" || schema.type === "number") {
    const raw =
      typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : ""
    if (!raw) return true
    const num = Number(raw)
    if (!Number.isFinite(num)) return false
    if (schema.type === "integer" && !Number.isInteger(num)) return false
    if (typeof schema.minimum === "number" && num < schema.minimum) return false
    if (typeof schema.maximum === "number" && num > schema.maximum) return false
    return true
  }
  if (schema.type === "array" && Array.isArray(value)) {
    if (value.length === 0) return true
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false
    return true
  }
  if (schema.type === "string" && typeof value === "string" && value.length > 0) {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false
    if (schema.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return false
    if (schema.format === "uri") {
      try {
        return Boolean(new URL(value).protocol)
      } catch {
        return false
      }
    }
    if (
      schema.format === "date" &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)))
    ) {
      return false
    }
    if (
      schema.format === "date-time" &&
      (!value.includes("T") || !Number.isFinite(Date.parse(value)))
    ) {
      return false
    }
  }
  return true
}

/** Is every required field filled in and every populated field valid? */
export function isElicitationComplete(
  properties: Record<string, AcpElicitationPropertySchema>,
  required: string[],
  values: ElicitationValues,
  request?: AcpElicitationRequest
): boolean {
  const hasAnswer = (value: AcpElicitationValue | undefined) =>
    Array.isArray(value)
      ? value.length > 0
      : typeof value === "number"
        ? Number.isFinite(value)
        : typeof value === "string" && value.trim().length > 0
  return (
    choiceOrTextQuestions(request).every(
      (question) =>
        !question.required ||
        hasAnswer(values[question.id]) ||
        (question.notesField ? hasAnswer(values[question.notesField]) : false)
    ) &&
    required.every((key) => {
      if (!(key in properties)) return true
      const value = values[key]
      // A boolean is answered by being either true or false — `false` is a real
      // answer to "confirm?", not a missing one.
      if (properties[key].type === "boolean") return typeof value === "boolean"
      if (Array.isArray(value)) return value.length > 0
      return typeof value === "string" ? value.trim().length > 0 : value !== undefined
    }) &&
    Object.entries(properties).every(([key, schema]) => isFieldConstraintValid(schema, values[key]))
  )
}

export interface ElicitationFormProps {
  request: AcpElicitationRequest
  values: ElicitationValues
  onValuesChange: (next: ElicitationValues) => void
  /** Read-only rendering for a watcher who may see the question but not answer it. */
  disabled?: boolean
}

export function ElicitationForm({
  request,
  values,
  onValuesChange,
  disabled = false,
}: ElicitationFormProps) {
  const t = useTranslations("externalAgent.elicitation")
  const properties = request.requestedSchema?.properties ?? {}
  const questions = choiceOrTextQuestions(request)
  const orderedKeys = [
    ...new Set([...(request.propertyOrder ?? []), ...Object.keys(properties)]),
  ].filter((key) => Object.hasOwn(properties, key))

  const setValue = (key: string, value: AcpElicitationValue) =>
    onValuesChange({ ...values, [key]: value })

  if (request.mode === "url") {
    return (
      <div className="space-y-2.5 text-sm" data-testid="elicitation-url">
        {request.hasPunycodeWarning ? (
          <DecisionCallout tone="warning" icon={<TriangleAlert />}>
            {t("punycodeWarning")}
          </DecisionCallout>
        ) : null}
        <DecisionSurfaceBox>
          <div className="space-y-1 px-3 py-2.5">
            <a
              href={request.url}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1.5 break-all font-mono text-xs underline underline-offset-4"
            >
              <ExternalLink className="size-3.5 shrink-0" aria-hidden />
              {request.url}
            </a>
            {request.origin ? (
              <p className="text-xs text-muted-foreground">{request.origin}</p>
            ) : null}
          </div>
        </DecisionSurfaceBox>
      </div>
    )
  }

  return (
    <div className="space-y-3.5" data-testid="elicitation-form">
      {orderedKeys.map((key) => {
        const schema = properties[key]
        const fieldId = `elicitation-${request.id}-${key}`
        const notesQuestion = questions.find((question) => question.notesField === key)
        const question = questions.find((question) => question.id === key)
        if (question?.options.length === 0) return null
        const label = notesQuestion
          ? t("otherResponse", { question: notesQuestion.question })
          : schema.title || key
        const optionDescription = (value: string) =>
          question?.options.find((option) => option.label === value)?.description
        const choices = elicitationChoices(schema)
        const value = values[key]
        const preview = question?.options.find((option) => option.label === value)?.preview

        const selected = Array.isArray(value)
          ? value.filter((v): v is string => typeof v === "string")
          : []

        return (
          <div key={key} className="space-y-1.5">
            {schema.type === "boolean" ? (
              <Label
                htmlFor={fieldId}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg bg-muted/70 px-3 py-2 text-xs leading-snug font-medium transition-colors",
                  disabled ? "cursor-default opacity-60" : "cursor-pointer hover:bg-muted",
                  value === true && "bg-popover ring-1 ring-foreground/25"
                )}
              >
                <Checkbox
                  id={fieldId}
                  disabled={disabled}
                  checked={value === true}
                  onCheckedChange={(checked) => setValue(key, checked === true)}
                />
                <span className="min-w-0 flex-1">{label}</span>
              </Label>
            ) : schema.type === "array" ? (
              // A multi-select. This used to fall through to the single-line
              // text input below, so an agent that asked the user to pick
              // several options got a box to type them into by hand.
              <fieldset className="space-y-1.5" aria-label={label}>
                <legend className="mb-1 text-xs font-medium text-muted-foreground">{label}</legend>
                {elicitationChoices(schema.items ?? {}).map((choice) => {
                  const checked = selected.includes(choice.value)
                  return (
                    <Label
                      key={choice.value}
                      htmlFor={`${fieldId}-${choice.value}`}
                      className={cn(
                        "flex items-start gap-2.5 rounded-lg bg-muted/70 px-3 py-2 leading-snug font-normal transition-colors",
                        disabled ? "cursor-default opacity-60" : "cursor-pointer hover:bg-muted",
                        checked && "bg-popover ring-1 ring-foreground/25"
                      )}
                    >
                      <Checkbox
                        id={`${fieldId}-${choice.value}`}
                        className="mt-0.5"
                        disabled={disabled}
                        checked={checked}
                        onCheckedChange={(next) =>
                          setValue(
                            key,
                            next === true
                              ? [...selected, choice.value]
                              : selected.filter((entry) => entry !== choice.value)
                          )
                        }
                      />
                      <span className="min-w-0 flex-1 space-y-0.5">
                        <span className="block text-[13px] font-medium">{choice.label}</span>
                        {optionDescription(choice.value) && (
                          <span className="block text-xs text-muted-foreground">
                            {optionDescription(choice.value)}
                          </span>
                        )}
                      </span>
                    </Label>
                  )
                })}
              </fieldset>
            ) : (
              <>
                <Label htmlFor={fieldId} className="text-xs font-medium text-muted-foreground">
                  {label}
                </Label>
                {choices.length > 0 ? (
                  <>
                    <RadioGroup
                      className="gap-1.5"
                      value={typeof value === "string" ? value : ""}
                      disabled={disabled}
                      onValueChange={(next) => setValue(key, next)}
                    >
                      {choices.map((choice) => {
                        const active = value === choice.value
                        return (
                          <Label
                            key={choice.value}
                            htmlFor={`${fieldId}-${choice.value}`}
                            className={cn(
                              "flex items-start gap-2.5 rounded-lg bg-muted/70 px-3 py-2 leading-snug font-normal transition-colors",
                              disabled
                                ? "cursor-default opacity-60"
                                : "cursor-pointer hover:bg-muted",
                              active && "bg-popover ring-1 ring-foreground/25"
                            )}
                          >
                            <RadioGroupItem
                              id={`${fieldId}-${choice.value}`}
                              value={choice.value}
                              className="mt-0.5"
                            />
                            <span className="min-w-0 flex-1 space-y-0.5">
                              <span className="block text-[13px] font-medium">{choice.label}</span>
                              {optionDescription(choice.value) && (
                                <span className="block text-xs text-muted-foreground">
                                  {optionDescription(choice.value)}
                                </span>
                              )}
                            </span>
                          </Label>
                        )
                      })}
                    </RadioGroup>
                    {preview && (
                      <pre className="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">
                        {preview}
                      </pre>
                    )}
                  </>
                ) : schema.format === "multiline" ||
                  (schema.type === "string" &&
                    schema.default !== undefined &&
                    !schema.writeOnly &&
                    !schema.format &&
                    !request._meta?.mcpElicitation) ? (
                  // A prefilled string is an `editor` dialog: the user is meant
                  // to revise a body of text, not retype one line.
                  <Textarea
                    id={fieldId}
                    rows={6}
                    disabled={disabled}
                    value={typeof value === "string" ? value : ""}
                    placeholder={schema.description}
                    onChange={(event) => setValue(key, event.target.value)}
                  />
                ) : (
                  <Input
                    id={fieldId}
                    disabled={disabled}
                    type={
                      schema.writeOnly
                        ? "password"
                        : schema.type === "integer" || schema.type === "number"
                          ? "number"
                          : schema.format === "email"
                            ? "email"
                            : schema.format === "uri"
                              ? "url"
                              : schema.format === "date"
                                ? "date"
                                : "text"
                    }
                    step={schema.type === "integer" ? 1 : undefined}
                    min={typeof schema.minimum === "number" ? schema.minimum : undefined}
                    max={typeof schema.maximum === "number" ? schema.maximum : undefined}
                    value={
                      typeof value === "string"
                        ? value
                        : typeof value === "number"
                          ? String(value)
                          : ""
                    }
                    placeholder={schema.description}
                    onChange={(event) => setValue(key, event.target.value)}
                  />
                )}
              </>
            )}
            {schema.description &&
            (choices.length > 0 || schema.type === "array" || schema.type === "boolean") ? (
              <p className="text-muted-foreground text-xs">{schema.description}</p>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
