"use client"

import { useId } from "react"
import { useTranslations } from "next-intl"

import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { CompiledOpenApiSecurityScheme } from "@/lib/external-services/openapi/compiler"
import type { OpenApiCredentialChanges } from "@/lib/external-services/openapi/credentials"

/** One group of fields for every way an API can be signed in to. Stored secrets are never shown. */
export function OpenApiSignInFields({
  schemes,
  stored,
  value,
  onChange,
  disabled,
}: {
  schemes: readonly CompiledOpenApiSecurityScheme[]
  stored: Readonly<Record<string, { username?: string }>>
  value: OpenApiCredentialChanges
  onChange: (value: OpenApiCredentialChanges) => void
  disabled?: boolean
}) {
  const t = useTranslations("settings.externalServices.openapi.signIn")
  const id = useId()
  return (
    <div className="space-y-4">
      {schemes.map((scheme, index) => {
        const basic = scheme.scheme === "basic"
        const entry = value[scheme.id]
        const username = entry?.username ?? stored[scheme.id]?.username ?? ""
        const secret = entry?.secret ?? ""
        const field = `${id}-${index}`
        const change = (next: { username?: string; secret?: string }) =>
          onChange({
            ...value,
            [scheme.id]: { secret, ...(basic ? { username } : {}), ...next },
          })
        return (
          <fieldset key={scheme.id} className="space-y-2" disabled={disabled}>
            <legend className="text-sm font-medium">{scheme.id}</legend>
            {scheme.description && (
              <p className="break-words text-xs text-muted-foreground">{scheme.description}</p>
            )}
            {basic && (
              <div className="space-y-1.5">
                <Label htmlFor={`${field}-user`}>{t("username")}</Label>
                <Input
                  id={`${field}-user`}
                  value={username}
                  autoComplete="off"
                  onChange={(event) => change({ username: event.target.value })}
                />
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor={`${field}-secret`}>
                {basic
                  ? t("password")
                  : scheme.type === "http"
                    ? t("token")
                    : t("key", {
                        name: scheme.name ?? "",
                        location: t(`location.${scheme.location ?? "header"}`),
                      })}
              </Label>
              <Input
                id={`${field}-secret`}
                type="password"
                value={secret}
                autoComplete="new-password"
                placeholder={Object.hasOwn(stored, scheme.id) ? t("stored") : undefined}
                onChange={(event) => change({ secret: event.target.value })}
              />
            </div>
          </fieldset>
        )
      })}
    </div>
  )
}
