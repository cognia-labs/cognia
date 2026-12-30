"use client"

import { useEffect, useId, useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { connectIntegrationAccount } from "@/lib/integrations/connect-account"
import {
  discoverGithubAppInstallations,
  type GithubAppInstallationOption,
} from "@/lib/integrations/github-auth"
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

/** Connects through whatever the integration's manifest asks for. */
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
  const [installations, setInstallations] = useState<GithubAppInstallationOption[]>([])
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState<string>()

  const isGithubApp = strategy.providerId === "github-app"
  const schema = strategy.configSchema as
    { properties?: Record<string, Record<string, unknown>>; required?: unknown } | undefined
  const properties = schema?.properties ?? {}
  const required = Array.isArray(schema?.required) ? (schema.required as unknown[]) : []
  // The App names its own accounts, one for each installation.
  const fields = Object.entries(properties).filter(
    ([name]) => name !== "accountLabel" && !(isGithubApp && name === "installationId")
  )
  const asksLabel = strategy.type !== "connection" && !isGithubApp
  const ready =
    fields.every(([name]) => !required.includes(name) || !!values[name]?.trim()) &&
    (!isGithubApp || !!values.installationId) &&
    (strategy.type !== "app" || confirmed)

  useEffect(() => onReadyChange(ready), [ready, onReadyChange])

  function change(name: string, value: string) {
    const next = { ...values, [name]: value }
    if (isGithubApp) {
      // The installations belong to the credentials they were found with.
      delete next.installationId
      setInstallations([])
      setConfirmed(false)
    }
    setValues(next)
    setError(undefined)
  }

  async function findInstallations() {
    onBusyChange(true)
    setError(undefined)
    try {
      setInstallations(await discoverGithubAppInstallations(values))
    } catch {
      setError(t("errors.installationDiscovery"))
    } finally {
      onBusyChange(false)
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!ready || busy) return
    onBusyChange(true)
    setError(undefined)
    try {
      const installation = installations.find(({ id }) => id === values.installationId)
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
            ...(installation ? { accountLabel: installation.label } : {}),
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
      {isGithubApp && (
        <div className="grid gap-2">
          <Button
            type="button"
            variant="outline"
            className="justify-self-start"
            disabled={busy || !values.appId || !values.privateKey}
            onClick={() => void findInstallations()}
          >
            {t("accounts.discoverInstallations")}
          </Button>
          {installations.length > 0 && (
            <NativeSelect
              aria-label={t("accounts.installation")}
              wrapperClassName="w-full"
              disabled={busy}
              value={values.installationId ?? ""}
              onChange={({ target }) => {
                setValues({ ...values, installationId: target.value })
                setConfirmed(false)
              }}
            >
              <option value="">{t("accounts.selectInstallation")}</option>
              {installations.map((installation) => (
                <option key={installation.id} value={installation.id}>
                  {installation.label}
                </option>
              ))}
            </NativeSelect>
          )}
        </div>
      )}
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
