"use client"

import { useEffect, useId, useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"

import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { connectIntegrationAccount } from "@/lib/integrations/connect-account"
import type { IntegrationAuthStrategy } from "@cognia/plugin-contract/types/plugin/plugin-integration"

import type { IntegrationEntry } from "./integration-labels"

const FIELD_LABELS = ["accountLabel", "appId", "hostUrl", "privateKey", "token"] as const

export interface StrategyFormProps {
  id: string
  entry: IntegrationEntry
  strategy: IntegrationAuthStrategy
  busy: boolean
  onBusyChange: (busy: boolean) => void
  onReadyChange: (ready: boolean) => void
  onConnected: (account: IntegrationAccountRow) => void
}

/** Connects through whatever the integration's manifest asks for. GitHub has forms of its own. */
export function StrategyForm({
  id,
  entry,
  strategy,
  busy,
  onBusyChange,
  onReadyChange,
  onConnected,
}: StrategyFormProps) {
  const t = useTranslations("integrations")
  const fieldId = useId()
  const [values, setValues] = useState<Record<string, string>>({})
  const [label, setLabel] = useState("")
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState<string>()

  const schema = strategy.configSchema as
    { properties?: Record<string, Record<string, unknown>>; required?: unknown } | undefined
  const properties = schema?.properties ?? {}
  const required = Array.isArray(schema?.required) ? (schema.required as unknown[]) : []
  const fields = Object.entries(properties).filter(([name]) => name !== "accountLabel")
  const asksLabel = strategy.type !== "connection"
  const ready =
    fields.every(([name]) => !required.includes(name) || !!values[name]?.trim()) &&
    (strategy.type !== "app" || confirmed)

  useEffect(() => onReadyChange(ready), [ready, onReadyChange])

  function change(name: string, value: string) {
    setValues({ ...values, [name]: value })
    setError(undefined)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!ready || busy) return
    onBusyChange(true)
    setError(undefined)
    try {
      onConnected(
        await connectIntegrationAccount({
          pluginId: entry.pluginId,
          definition: entry.definition,
          strategy,
          configuration: {
            ...Object.fromEntries(
              Object.entries(values)
                .filter(([, value]) => value !== "")
                .map(([name, value]) => [
                  name,
                  properties[name]?.type === "integer" ? Number(value) : value,
                ])
            ),
            ...(asksLabel && label.trim() && properties.accountLabel
              ? { accountLabel: label.trim() }
              : {}),
          },
          label: label.trim() || undefined,
          dedicatedAppConfirmed: confirmed,
        })
      )
    } catch {
      setError(t("connect.errors.failed"))
    } finally {
      onBusyChange(false)
    }
  }

  return (
    <form id={id} className="grid gap-5" onSubmit={(event) => void submit(event)}>
      {strategy.type === "connection" && (
        <p className="text-sm text-pretty text-muted-foreground">
          {t("connect.authorizeHint", { service: entry.definition.label })}
        </p>
      )}
      {asksLabel && (
        <div className="grid gap-1.5">
          <Label htmlFor={`${fieldId}-label`}>{t("accounts.label")}</Label>
          <Input
            id={`${fieldId}-label`}
            value={label}
            disabled={busy}
            required={required.includes("accountLabel")}
            onChange={(event) => setLabel(event.target.value)}
          />
        </div>
      )}
      {fields.map(([name, field]) => {
        const known = FIELD_LABELS.find((candidate) => candidate === name)
        const control = {
          id: `${fieldId}-${name}`,
          value: values[name] ?? "",
          disabled: busy,
          required: required.includes(name),
          spellCheck: false,
          "aria-describedby": name === "hostUrl" ? `${fieldId}-${name}-hint` : undefined,
        }
        return (
          <div key={name} className="grid gap-1.5">
            <Label htmlFor={control.id}>
              {known
                ? t(`accounts.configFields.${known}`)
                : typeof field.title === "string"
                  ? field.title
                  : name}
            </Label>
            {name === "privateKey" ? (
              <Textarea
                {...control}
                rows={4}
                autoComplete="off"
                className="font-mono text-xs"
                onChange={(event) => change(name, event.target.value)}
              />
            ) : (
              <Input
                {...control}
                type={
                  field.format === "secret"
                    ? "password"
                    : field.type === "integer"
                      ? "number"
                      : "text"
                }
                autoComplete={field.format === "secret" ? "off" : undefined}
                onChange={(event) => change(name, event.target.value)}
              />
            )}
            {name === "hostUrl" && (
              <p
                id={`${fieldId}-${name}-hint`}
                className="text-xs leading-relaxed text-muted-foreground"
              >
                {t("accounts.configFields.hostUrlHint")}
              </p>
            )}
          </div>
        )
      })}
      {strategy.type === "app" && (
        <Label className="flex cursor-pointer items-center gap-2.5 font-normal">
          <Checkbox
            checked={confirmed}
            disabled={busy}
            onCheckedChange={(checked) => setConfirmed(checked === true)}
          />
          {t("accounts.dedicatedAppConfirmation")}
        </Label>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-destructive">
          {error}
        </p>
      )}
    </form>
  )
}
