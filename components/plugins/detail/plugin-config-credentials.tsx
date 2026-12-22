"use client"

// The Configure tab's credentials: every `secret: true` field of the plugin's
// settings, where the host keeps them, and the plugin's own connection test
// (ADR-0271 §7).
//
// A credential has one value whichever scope the form is on: a workspace save
// sends it to the global config, and a reset always clears it globally. Each
// field is in one of three modes:
//
//   - stored: the saved config holds only the `$KEYCHAIN` stand-in. The field
//     says whether the keychain really holds a value, never what it is, and
//     offers to replace it.
//   - a value: a masked input. On the desktop the save moves it into the
//     keychain; elsewhere it stays in the saved config, and the card says so.
//   - an environment reference (`$ENV:NAME`): the variable's name, and whether
//     Cognia's own environment sets it.
//
// "Test connection" runs the plugin's declared `configTest` against the values
// on screen, saved or not. Secrets the person did not retype are read back by
// the host; the result is the plugin's verdict or the reason there is none.

import { useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import {
  CheckCircle2Icon,
  KeyRoundIcon,
  Loader2Icon,
  RotateCcwIcon,
  TriangleAlertIcon,
  XCircleIcon,
  ZapIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { usePluginConfigTest } from "@/hooks/plugins/use-plugin-config-test"
import { usePluginConfigValueDescription } from "@/hooks/plugins/use-plugin-config-value-description"
import { usePluginSettingsErrorText } from "@/hooks/plugins/use-plugin-settings-error-text"
import {
  PLUGIN_CONFIG_KEYCHAIN_REFERENCE,
  type PluginSecretStorage,
} from "@/lib/plugin/core/config-references"
import type { PluginConfigTestResult } from "@/lib/plugin/core/plugin-config-test"
import { cn } from "@/lib/utils"

import { PluginConfigEnvReferenceStatus } from "./plugin-config-env-reference"
import { PluginDetailGroup } from "./plugin-detail-group"
import type { SchemaField } from "./plugin-config-form"
import { SecretInput } from "./plugin-config-secret-input"

const ENV_PREFIX = "$ENV:"

export interface PluginConfigCredentialsProps {
  pluginId: string
  /** The plugin's secret fields, in display order. */
  fields: ReadonlyArray<{ key: string; field: SchemaField }>
  /** The draft (every field, secrets as typed or as their stand-ins). */
  values: Record<string, unknown>
  /** The saved config of the scope on screen. */
  saved: Record<string, unknown>
  errors: Record<string, string>
  dirtyKeys: readonly string[]
  onChange: (key: string, value: unknown) => void
  secretStorage: PluginSecretStorage
  /** `$ENV:` references can resolve on this runtime. */
  environmentReferences: boolean
  /** The manifest declares `configTest`. */
  testDeclared: boolean
  readOnly?: boolean
  /** Clear a saved credential (always global). */
  onReset: (key: string) => void
  resettingKey: string | null
  idPrefix: string
}

export function PluginConfigCredentials({
  pluginId,
  fields,
  values,
  saved,
  errors,
  dirtyKeys,
  onChange,
  secretStorage,
  environmentReferences,
  testDeclared,
  readOnly = false,
  onReset,
  resettingKey,
  idPrefix,
}: PluginConfigCredentialsProps) {
  const t = useTranslations("plugins.configForm.credentials")
  if (fields.length === 0 && !testDeclared) return null
  return (
    <PluginDetailGroup
      title={fields.length > 0 ? t("title") : t("titleTestOnly")}
      icon={<KeyRoundIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />}
      testId="plugin-config-credentials"
    >
      <div className="space-y-3">
        {fields.length > 0 ? (
          <p
            className="text-[11px] text-muted-foreground"
            data-testid="plugin-config-secret-storage"
          >
            {secretStorage === "keychain" ? t("storageKeychain") : t("storageConfig")}{" "}
            {t("sharedAcrossScopes")}
          </p>
        ) : null}
        {fields.map(({ key, field }) => (
          <CredentialField
            // A save or a reset changes what is stored; the field starts over
            // from the new saved state rather than keeping a stale mode.
            key={`${key}:${String(saved[key] ?? "")}`}
            pluginId={pluginId}
            fieldKey={key}
            field={field}
            value={values[key]}
            savedValue={saved[key]}
            error={errors[key]}
            dirty={dirtyKeys.includes(key)}
            onChange={(next) => onChange(key, next)}
            environmentReferences={environmentReferences}
            readOnly={readOnly}
            onReset={() => onReset(key)}
            resetting={resettingKey === key}
            id={`${idPrefix}-${key}`}
          />
        ))}
        {testDeclared ? (
          <ConnectionTest
            pluginId={pluginId}
            candidate={values}
            saved={saved}
            disabled={readOnly}
          />
        ) : null}
      </div>
    </PluginDetailGroup>
  )
}

function CredentialField({
  pluginId,
  fieldKey,
  field,
  value,
  savedValue,
  error,
  dirty,
  onChange,
  environmentReferences,
  readOnly,
  onReset,
  resetting,
  id,
}: {
  pluginId: string
  fieldKey: string
  field: SchemaField
  value: unknown
  savedValue: unknown
  error: string | undefined
  dirty: boolean
  onChange: (value: string) => void
  environmentReferences: boolean
  readOnly: boolean
  onReset: () => void
  resetting: boolean
  id: string
}) {
  const t = useTranslations("plugins.configForm.credentials")
  const text = typeof value === "string" ? value : ""
  const [envMode, setEnvMode] = useState(() => text.startsWith(ENV_PREFIX))
  const stored = text === PLUGIN_CONFIG_KEYCHAIN_REFERENCE
  const savedStored = savedValue === PLUGIN_CONFIG_KEYCHAIN_REFERENCE
  const hasSaved = typeof savedValue === "string" && savedValue.length > 0
  const title = typeof field.raw.title === "string" ? field.raw.title : fieldKey
  const descriptionId = field.description ? `${id}-description` : undefined
  const errorId = error ? `${id}-error` : undefined
  const a11y = {
    "aria-invalid": error ? true : undefined,
    "aria-describedby": [errorId, descriptionId].filter(Boolean).join(" ") || undefined,
  }

  const useEnvironment = () => {
    setEnvMode(true)
    onChange(ENV_PREFIX)
  }
  const useValue = () => {
    setEnvMode(false)
    // Back to what is stored, when something is; otherwise an empty entry.
    onChange(savedStored ? PLUGIN_CONFIG_KEYCHAIN_REFERENCE : "")
  }

  return (
    <div className="space-y-1.5" data-testid={`config-credential-${fieldKey}`}>
      <div className="flex min-w-0 items-center gap-1.5">
        <Label htmlFor={id} className="min-w-0 truncate text-xs font-medium">
          {title}
        </Label>
        <code className="shrink-0 rounded-sm bg-muted px-1 font-mono text-[10px] text-muted-foreground">
          {fieldKey}
        </code>
        {dirty ? <UnsavedDot /> : null}
        {hasSaved && !readOnly ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="ml-auto h-6 shrink-0 gap-1 px-1.5 text-[11px] pointer-coarse:h-10"
            disabled={resetting}
            onClick={onReset}
            aria-label={t("removeAria", { name: title })}
            data-testid={`config-credential-remove-${fieldKey}`}
          >
            <RotateCcwIcon className="size-3" aria-hidden="true" />
            {resetting ? t("removing") : t("remove")}
          </Button>
        ) : null}
      </div>
      {field.description ? (
        <p id={descriptionId} className="text-xs text-muted-foreground">
          {field.description}
        </p>
      ) : null}

      {envMode ? (
        <div className="space-y-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <div className="flex h-9 min-w-0 flex-1 items-center rounded-md border bg-transparent pl-2 focus-within:ring-2 focus-within:ring-ring pointer-coarse:h-10">
              <span className="shrink-0 font-mono text-xs text-muted-foreground" aria-hidden="true">
                {ENV_PREFIX}
              </span>
              <input
                id={id}
                className="h-full min-w-0 flex-1 bg-transparent px-1 font-mono text-xs outline-none disabled:opacity-50"
                value={text.startsWith(ENV_PREFIX) ? text.slice(ENV_PREFIX.length) : ""}
                onChange={(event) => onChange(`${ENV_PREFIX}${event.target.value.trim()}`)}
                placeholder={t("envPlaceholder")}
                aria-label={t("envNameAria", { name: title })}
                autoComplete="off"
                spellCheck={false}
                disabled={readOnly}
                data-testid={`config-credential-env-${fieldKey}`}
                {...a11y}
              />
            </div>
            {!readOnly ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-9 shrink-0 text-xs pointer-coarse:h-10"
                onClick={useValue}
              >
                {t("useValue")}
              </Button>
            ) : null}
          </div>
          <PluginConfigEnvReferenceStatus path={[fieldKey]} value={value} />
        </div>
      ) : stored ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <KeychainStatus pluginId={pluginId} fieldKey={fieldKey} value={value} />
          {!readOnly ? (
            <div className="ml-auto flex shrink-0 gap-1.5">
              <Button
                id={id}
                type="button"
                size="sm"
                variant="outline"
                className="h-7 text-xs pointer-coarse:h-10"
                onClick={() => onChange("")}
              >
                {t("replace")}
              </Button>
              {environmentReferences ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 font-mono text-xs pointer-coarse:h-10"
                  onClick={useEnvironment}
                  aria-label={t("useEnvAria", { name: title })}
                >
                  {t("useEnv")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-1">
          <div className="flex min-w-0 items-start gap-1.5">
            <div className="min-w-0 flex-1">
              <SecretInput
                id={id}
                value={text}
                onChange={onChange}
                a11y={a11y}
                disabled={readOnly}
                placeholder={savedStored ? t("replacePlaceholder") : undefined}
              />
            </div>
            {environmentReferences && !readOnly ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0 font-mono text-xs pointer-coarse:h-10"
                onClick={useEnvironment}
                aria-label={t("useEnvAria", { name: title })}
              >
                {t("useEnv")}
              </Button>
            ) : null}
          </div>
          {savedStored && !readOnly ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto px-0 text-[11px] pointer-coarse:h-10"
              onClick={() => onChange(PLUGIN_CONFIG_KEYCHAIN_REFERENCE)}
            >
              {t("keepStored")}
            </Button>
          ) : null}
        </div>
      )}
      {error ? (
        <p id={errorId} className="text-[10px] text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

/** Whether the keychain really holds the stored credential; never the value. */
function KeychainStatus({
  pluginId,
  fieldKey,
  value,
}: {
  pluginId: string
  fieldKey: string
  value: unknown
}) {
  const t = useTranslations("plugins.configForm.credentials.keychain")
  const description = usePluginConfigValueDescription(pluginId, [fieldKey], value)
  const state = description.resolved ? "resolved" : (description.reason ?? "pending")
  const warn = state === "missing" || state === "unavailable"
  const Icon = description.resolved ? CheckCircle2Icon : warn ? TriangleAlertIcon : Loader2Icon
  const text =
    state === "resolved"
      ? t("resolved")
      : state === "missing"
        ? t("missing")
        : state === "unavailable"
          ? t("unavailable")
          : t("pending")
  return (
    <p
      className={cn(
        "flex min-w-0 items-center gap-1.5 text-xs",
        description.resolved && "text-success-ink",
        warn && "text-warning-ink",
        !description.resolved && !warn && "text-muted-foreground"
      )}
      role="status"
      data-state={state}
      data-testid={`config-credential-keychain-${fieldKey}`}
    >
      <Icon
        className={cn("size-3.5 shrink-0", state === "pending" && "animate-spin")}
        aria-hidden="true"
      />
      <span className="min-w-0 break-words">{text}</span>
    </p>
  )
}

function UnsavedDot() {
  const t = useTranslations("plugins.configForm")
  return (
    <span className="inline-flex shrink-0 items-center" title={t("unsavedField")}>
      <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" />
      <span className="sr-only">{t("unsavedField")}</span>
    </span>
  )
}

/** "Test connection": the plugin's `configTest` against the values on screen. */
function ConnectionTest({
  pluginId,
  candidate,
  saved,
  disabled,
}: {
  pluginId: string
  candidate: Record<string, unknown>
  saved: Record<string, unknown>
  disabled: boolean
}) {
  const t = useTranslations("plugins.configForm.test")
  const errorText = usePluginSettingsErrorText()
  const test = usePluginConfigTest(pluginId, { candidate, saved })

  return (
    <div className="space-y-1.5 border-t pt-2" data-testid="plugin-config-test">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 text-xs pointer-coarse:h-10"
          disabled={disabled || test.running}
          onClick={() => void test.run()}
          data-testid="plugin-config-test-run"
        >
          {test.running ? (
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <ZapIcon className="size-3.5" aria-hidden="true" />
          )}
          {test.running ? t("running") : t("run")}
        </Button>
        {test.running ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 text-xs pointer-coarse:h-10"
            onClick={test.cancel}
          >
            {t("cancel")}
          </Button>
        ) : null}
        <span className="text-[11px] text-muted-foreground">{t("hint")}</span>
      </div>
      {test.error ? (
        <p className="flex items-start gap-1.5 text-xs text-destructive" role="alert">
          <XCircleIcon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{errorText(test.error)}</span>
        </p>
      ) : test.result ? (
        <ConnectionTestResult result={test.result} />
      ) : null}
    </div>
  )
}

function ConnectionTestResult({ result }: { result: PluginConfigTestResult }) {
  const t = useTranslations("plugins.configForm.test")
  const format = useFormatter()
  const checkedAt = new Date(result.checkedAt)
  const when = Number.isNaN(checkedAt.getTime())
    ? null
    : format.dateTime(checkedAt, { timeStyle: "medium" })

  let headline: string
  if (result.ok) headline = t("passed")
  else if (result.code === "timeout") headline = t("timeout")
  else if (result.code === "error") headline = t("threw")
  else if (result.code === "unhandled") headline = t("unhandled")
  else if (result.code === "unavailable") headline = t("unavailable")
  else if (result.code === "invalid-config") {
    headline = t("invalidConfig", { fields: (result.invalidFields ?? []).join(", ") })
  } else headline = t("failed")

  const unresolved = (result.unresolvedFields ?? []).map((path) => path.join("."))
  return (
    <div
      className={cn(
        "space-y-0.5 rounded-md px-2 py-1.5 text-xs",
        result.ok ? "bg-success/10 text-success-ink" : "bg-destructive/10 text-destructive"
      )}
      role="status"
      data-testid="plugin-config-test-result"
      data-ok={result.ok}
      data-code={result.code}
    >
      <p className="flex items-start gap-1.5">
        {result.ok ? (
          <CheckCircle2Icon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <XCircleIcon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 break-words font-medium">{headline}</span>
        {when ? (
          <time
            dateTime={checkedAt.toISOString()}
            className="ml-auto shrink-0 tabular-nums text-[11px] opacity-80"
          >
            {t("checkedAt", { time: when })}
          </time>
        ) : null}
      </p>
      {/* The plugin's own words; plugin-authored text, shown as written. */}
      {result.message ? <p className="break-words pl-5 text-foreground">{result.message}</p> : null}
      {unresolved.length > 0 ? (
        <p className="break-words pl-5 text-warning-ink">
          {t("unresolved", { fields: unresolved.join(", ") })}
        </p>
      ) : null}
    </div>
  )
}
