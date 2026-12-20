"use client"

// The Configure tab's JSON view: the same draft as the form, as text.
//
// Credentials are not part of the text. They are edited in the credentials
// card, so a stored secret's stand-in, or a value typed and not saved yet,
// never lands in a textarea where it could be copied out or read over a
// shoulder; they ride along with every edit unchanged.
//
// Every keystroke that parses to an object updates the draft, so switching to
// the form shows the edit and the save bar counts it. Text that does not parse
// stays on screen with the reason, the draft keeps its last valid state, and
// the form switch waits (the scope bar says why). Schema problems are listed
// under the text with their field paths; keys the schema does not know are a
// warning, since the plugin ignores them.

import { useEffect, useId, useState } from "react"
import { useTranslations } from "next-intl"
import { TriangleAlertIcon, XCircleIcon } from "lucide-react"

import { Textarea } from "@/components/ui/textarea"

export interface PluginConfigJsonIssue {
  path: string
  message: string
}

export interface PluginConfigJsonEditorProps {
  /** The draft, secrets included; they are left out of the text. */
  values: Record<string, unknown>
  /** Keys kept out of the text (the plugin's secret fields). */
  secretKeys: readonly string[]
  /** Top-level keys the schema declares. */
  schemaKeys: readonly string[]
  /** Replace the draft. */
  onChange: (next: Record<string, unknown>) => void
  /** Field problems in the current draft. */
  issues: readonly PluginConfigJsonIssue[]
  /** Whether the text parses (false blocks the save and the form view). */
  onValidityChange: (valid: boolean) => void
  readOnly?: boolean
}

function withoutKeys(
  values: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([key]) => !keys.includes(key)))
}

function serialize(values: Record<string, unknown>): string {
  return JSON.stringify(values, null, 2)
}

type Parsed =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: "syntax"; detail: string }
  | { ok: false; reason: "notObject" }
  | { ok: false; reason: "secret"; keys: string[] }

function parse(text: string, secretKeys: readonly string[]): Parsed {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { ok: false, reason: "syntax", detail: error instanceof Error ? error.message : "" }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "notObject" }
  }
  const record = value as Record<string, unknown>
  const secrets = secretKeys.filter((key) => Object.hasOwn(record, key))
  if (secrets.length > 0) return { ok: false, reason: "secret", keys: secrets }
  return { ok: true, value: record }
}

export function PluginConfigJsonEditor({
  values,
  secretKeys,
  schemaKeys,
  onChange,
  issues,
  onValidityChange,
  readOnly = false,
}: PluginConfigJsonEditorProps) {
  const t = useTranslations("plugins.configForm.json")
  const id = useId()
  const plainText = serialize(withoutKeys(values, secretKeys))
  // `source` is the draft the text was last in step with. When the draft
  // moves for another reason (a discard, a reset, a save landing), the text
  // follows; while the person is typing, it is theirs.
  const [state, setState] = useState(() => ({ text: plainText, source: plainText }))
  let { text } = state
  if (state.source !== plainText) {
    text = plainText
    setState({ text: plainText, source: plainText })
  }
  const parsed = parse(text, secretKeys)
  const unknownKeys = parsed.ok
    ? Object.keys(parsed.value).filter((key) => !schemaKeys.includes(key))
    : []

  // The parent blocks the save and the form view on text that does not parse,
  // and forgets that once this view is gone (its draft is the last valid one).
  useEffect(() => onValidityChange(parsed.ok), [parsed.ok, onValidityChange])
  useEffect(() => () => onValidityChange(true), [onValidityChange])

  const handleChange = (next: string) => {
    const result = parse(next, secretKeys)
    if (!result.ok) {
      setState({ text: next, source: plainText })
      return
    }
    const secrets = Object.fromEntries(
      secretKeys.filter((key) => Object.hasOwn(values, key)).map((key) => [key, values[key]])
    )
    // What the draft will serialize to once the parent takes it.
    setState({ text: next, source: serialize(result.value) })
    onChange({ ...result.value, ...secrets })
  }

  const errorId = `${id}-errors`
  return (
    <div className="space-y-2" data-testid="plugin-config-json">
      <Textarea
        id={id}
        value={text}
        onChange={(event) => handleChange(event.target.value)}
        readOnly={readOnly}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        rows={Math.min(24, Math.max(8, text.split("\n").length + 1))}
        className="font-mono text-[11px] leading-relaxed"
        aria-label={t("aria")}
        aria-invalid={!parsed.ok || issues.length > 0 ? true : undefined}
        aria-describedby={errorId}
        data-testid="plugin-config-json-text"
      />
      <div id={errorId} className="space-y-1" aria-live="polite">
        {secretKeys.length > 0 ? (
          <p className="text-[11px] text-muted-foreground">{t("secretsOmitted")}</p>
        ) : null}
        {!parsed.ok ? (
          <div className="flex items-start gap-1.5 text-xs text-destructive" role="alert">
            <XCircleIcon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5">
              <p>
                {parsed.reason === "syntax"
                  ? t("syntax")
                  : parsed.reason === "notObject"
                    ? t("notObject")
                    : t("secretKeys", { keys: parsed.keys.join(", ") })}
              </p>
              {/* The engine's own pointer to the broken spot. */}
              {parsed.reason === "syntax" && parsed.detail ? (
                <p className="break-words font-mono text-[10px] opacity-80">{parsed.detail}</p>
              ) : null}
            </div>
          </div>
        ) : (
          <>
            {issues.length > 0 ? (
              <ul className="space-y-0.5 text-xs text-destructive" data-testid="plugin-config-json-issues">
                {issues.map((issue) => (
                  <li key={`${issue.path}:${issue.message}`} className="flex min-w-0 gap-1.5">
                    <code className="shrink-0 font-mono text-[11px]">{issue.path}</code>
                    <span className="min-w-0 break-words">{issue.message}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {unknownKeys.length > 0 ? (
              <p className="flex items-start gap-1.5 text-[11px] text-warning-ink">
                <TriangleAlertIcon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">
                  {t("unknownKeys", { keys: unknownKeys.join(", ") })}
                </span>
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}
