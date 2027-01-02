"use client"

import { useCallback } from "react"
import { useFormatter, useTranslations } from "next-intl"

import { OpenApiCredentialError } from "@/lib/external-services/openapi/credentials"
import { OpenApiCompileError } from "@/lib/external-services/openapi/document"
import { OpenApiImportError } from "@/lib/external-services/openapi/importer"

/** Say in the person's language why an API could not be read, connected or changed. */
export function useOpenApiError(): (error: unknown) => string {
  const t = useTranslations("settings.externalServices.openapi.error")
  const format = useFormatter()
  return useCallback(
    (error: unknown) => {
      if (error instanceof OpenApiImportError)
        return t(`import.${error.code}`, { detail: format.list(error.details) })
      if (error instanceof OpenApiCompileError)
        return t(`document.${error.code}`, { detail: error.detail ?? "" })
      if (error instanceof OpenApiCredentialError) return t(`signIn.${error.code}`)
      return t("unknown", { detail: error instanceof Error ? error.message : String(error) })
    },
    [t, format]
  )
}
