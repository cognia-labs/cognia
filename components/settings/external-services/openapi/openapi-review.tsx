"use client"

import { useId, useMemo, useState } from "react"
import { useTranslations } from "next-intl"

import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import type { CompiledOpenApiServerVariable } from "@/lib/external-services/openapi/compiler"
import type { OpenApiInspection } from "@/lib/external-services/openapi/importer"
import {
  openApiReviewChange,
  reviewedOpenApiOperations,
  toggleOpenApiOrigin,
  type OpenApiReview as Review,
} from "@/lib/external-services/openapi/review"
import type { OpenApiService } from "@/lib/external-services/openapi/services"
import { OpenApiOperationList, type OperationNews } from "./openapi-operation-list"

export interface OpenApiServerSettings {
  serverBaseUrl?: string
  serverVariables?: Record<string, string>
}

/** What a document says it can do, and the person's decisions about it. */
export function OpenApiReview({
  inspection,
  before,
  review,
  onReviewChange,
  onServersChange,
}: {
  inspection: OpenApiInspection
  /** The import this document takes the place of. */
  before?: OpenApiService
  review: Review
  onReviewChange: (review: Review) => void
  onServersChange: (servers: OpenApiServerSettings) => void
}) {
  const t = useTranslations("settings.externalServices.openapi")
  const id = useId()
  const { provider, serverBaseUrl, serverVariables } = inspection
  const news = useMemo(
    () =>
      new Map(
        provider.operations.flatMap((operation): [string, OperationNews][] => {
          const change = openApiReviewChange(operation, before)
          return change ? [[operation.operationId, change]] : []
        })
      ),
    [provider, before]
  )
  const needsBase =
    serverBaseUrl !== undefined ||
    provider.unusableServers.some(({ reason }) => reason === "relative")
  const usable = provider.servers.filter(({ origin }) => review.approvedOrigins.includes(origin))
  const callable = reviewedOpenApiOperations(provider, review).length
  const setServers = (change: OpenApiServerSettings) =>
    onServersChange({ serverBaseUrl, serverVariables, ...change })

  return (
    <div className="space-y-5">
      <p className="text-xs text-muted-foreground">
        {t("review.document", { title: provider.title, version: provider.documentVersion })}
      </p>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{t("review.origins")}</legend>
        <p className="text-xs text-muted-foreground">{t("review.originsHint")}</p>
        {provider.allowedOrigins.map((origin, index) => (
          <div key={origin} className="flex items-center gap-2">
            <Checkbox
              id={`${id}-origin-${index}`}
              checked={review.approvedOrigins.includes(origin)}
              onCheckedChange={(checked) =>
                onReviewChange(toggleOpenApiOrigin(review, provider, origin, checked === true))
              }
            />
            <Label
              htmlFor={`${id}-origin-${index}`}
              className="min-w-0 break-all font-mono text-xs"
            >
              {origin}
            </Label>
          </div>
        ))}
        {provider.unusableServers.length > 0 && (
          <ul className="space-y-0.5 text-xs text-muted-foreground">
            {provider.unusableServers.map(({ url, reason }) => (
              <li key={url} className="break-words">
                {t(`review.unusable.${reason}`, { url })}
              </li>
            ))}
          </ul>
        )}
        {needsBase && (
          <ServerText
            id={`${id}-base`}
            label={t("review.baseUrl")}
            hint={t("review.baseUrlHint")}
            placeholder="https://api.example.com"
            value={serverBaseUrl ?? ""}
            onCommit={(value) => setServers({ serverBaseUrl: value || undefined })}
          />
        )}
        {provider.serverVariables.map((variable) => (
          <ServerVariable
            key={variable.name}
            id={`${id}-variable-${variable.name}`}
            variable={variable}
            value={serverVariables?.[variable.name] ?? variable.default}
            onCommit={(value) =>
              setServers({ serverVariables: { ...serverVariables, [variable.name]: value } })
            }
          />
        ))}
        {usable.length > 1 && (
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-server`}>{t("review.server")}</Label>
            <NativeSelect
              id={`${id}-server`}
              wrapperClassName="w-full"
              value={review.serverUrl ?? ""}
              onChange={(event) => onReviewChange({ ...review, serverUrl: event.target.value })}
            >
              {usable.map(({ url, description }) => (
                <NativeSelectOption key={url} value={url}>
                  {description ? `${description} (${url})` : url}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </fieldset>

      <fieldset className="min-w-0 space-y-2">
        <legend className="text-sm font-medium">{t("review.operations")}</legend>
        <p className="text-xs text-muted-foreground">{t("review.operationsHint")}</p>
        <OpenApiOperationList
          operations={provider.operations}
          news={news}
          review={review}
          onChange={onReviewChange}
        />
        <p role="status" className="text-xs text-muted-foreground">
          {t("review.callable", { callable, total: provider.operations.length })}
        </p>
        {provider.webhooks.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {t("review.webhooks", { count: provider.webhooks.length })}
          </p>
        )}
      </fieldset>
    </div>
  )
}

/** A text that changes the servers. It is read when the person leaves the field, not on every key. */
function ServerText({
  id,
  label,
  hint,
  placeholder,
  value,
  onCommit,
}: {
  id: string
  label: string
  hint?: string
  placeholder?: string
  value: string
  onCommit: (value: string) => void
}) {
  const [draft, setDraft] = useState(value)
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={draft}
        placeholder={placeholder}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => draft.trim() !== value && onCommit(draft.trim())}
      />
      {hint && (
        <p id={`${id}-hint`} className="break-words text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  )
}

function ServerVariable({
  id,
  variable,
  value,
  onCommit,
}: {
  id: string
  variable: CompiledOpenApiServerVariable
  value: string
  onCommit: (value: string) => void
}) {
  const t = useTranslations("settings.externalServices.openapi")
  const label = t("review.variable", { name: variable.name })
  if (!variable.enum) {
    return (
      <ServerText
        id={id}
        label={label}
        hint={variable.description}
        value={value}
        onCommit={onCommit}
      />
    )
  }
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <NativeSelect
        id={id}
        wrapperClassName="w-full"
        value={value}
        onChange={(event) => onCommit(event.target.value)}
      >
        {variable.enum.map((choice) => (
          <NativeSelectOption key={choice} value={choice}>
            {choice}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {variable.description && (
        <p className="break-words text-xs text-muted-foreground">{variable.description}</p>
      )}
    </div>
  )
}
