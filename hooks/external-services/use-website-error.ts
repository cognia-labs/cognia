"use client"

import { useTranslations } from "next-intl"
import { useCallback } from "react"

import { BrowserSiteError } from "@/lib/db/browser-sites"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

/** Say in the person's language why something about a website did not work. */
export function useWebsiteError(): (error: unknown) => string {
  const t = useTranslations("settings.externalServices.website.error")
  return useCallback(
    (error: unknown) => {
      if (error instanceof BrowserSiteError) {
        const backend =
          error.detail === "local-chromium" || error.detail === "remote-chromium"
            ? t(`browser.${error.detail}`)
            : error.detail
        return t(error.code, { detail: backend })
      }
      if (error instanceof HostConsentRequiredError)
        return t("consent", { code: error.consentCode ?? "" })
      return t("unknown", { detail: error instanceof Error ? error.message : String(error) })
    },
    [t]
  )
}
