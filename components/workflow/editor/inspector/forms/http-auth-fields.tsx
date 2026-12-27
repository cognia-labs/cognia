"use client"

/**
 * How an HTTP step signs in. The step keeps the scheme in `params.auth` and a
 * reference to its key in `credentialRefs.auth` (see `step-key-field.tsx`).
 */

import { useTranslations } from "next-intl"

import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  HTTP_AUTH_TYPES,
  HTTP_CREDENTIAL_SLOT,
  httpCredentialKind,
  isHttpAuthType,
} from "@/lib/workflow/credentials/http-auth"

import type { ConfigProps } from "./form-support"
import { Field, patchParam, readString } from "./shared"
import { useInspectorExpressionCtx } from "./shared/inspector-context"
import { bindStepKey, StepKeyField } from "./step-key-field"

const NO_AUTH = "none"

export function HttpAuthFields({ params, onChange }: ConfigProps) {
  const t = useTranslations("workflows.forms.httpRequest.auth")
  const inspector = useInspectorExpressionCtx()
  const auth = (params.auth ?? {}) as { type?: unknown; header?: unknown }
  const type = isHttpAuthType(auth.type) ? auth.type : undefined
  const header = typeof auth.header === "string" ? auth.header : ""

  const changeType = (next: string) => {
    const nextType = isHttpAuthType(next) ? next : undefined
    onChange(
      patchParam(
        params,
        "auth",
        nextType && { type: nextType, ...(header && nextType === "header" ? { header } : {}) }
      )
    )
    const keepsKey = type && nextType && httpCredentialKind(type) === httpCredentialKind(nextType)
    if (inspector && !keepsKey) bindStepKey(inspector, HTTP_CREDENTIAL_SLOT, undefined)
  }

  return (
    <>
      <Field label={t("type.label")} htmlFor="http-auth-type" hint={t("type.hint")}>
        <Select value={type ?? NO_AUTH} onValueChange={changeType}>
          <SelectTrigger id="http-auth-type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_AUTH}>{t("type.none")}</SelectItem>
            {HTTP_AUTH_TYPES.map((option) => (
              <SelectItem key={option} value={option}>
                {t(`type.${option}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {type === "header" || (type && header) ? (
        <Field
          label={t("header.label")}
          htmlFor="http-auth-header"
          name="auth"
          required={type === "header"}
        >
          <Input
            id="http-auth-header"
            value={header}
            onChange={(event) => {
              const next = event.target.value
              onChange(patchParam(params, "auth", { type, ...(next ? { header: next } : {}) }))
            }}
            placeholder={type === "header" ? "X-API-Key" : "Authorization"}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      ) : null}
      {type ? (
        <StepKeyField
          key={httpCredentialKind(type)}
          slot={HTTP_CREDENTIAL_SLOT}
          url={readString(params, "url")}
          basic={type === "basic"}
        />
      ) : null}
    </>
  )
}
