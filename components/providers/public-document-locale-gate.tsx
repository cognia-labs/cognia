"use client"

import { NOOP_SUBSCRIBE as NEVER_CHANGES } from "@/hooks/ui/use-is-client"
import { useSyncExternalStore } from "react"
import { NextIntlClientProvider } from "next-intl"
import { startupMessages } from "@/i18n/messages"
import { usePublicDocumentLocale } from "@/hooks/ui/use-public-document-locale"
import { deviceTimeZone } from "@/lib/profile/timezone"
import { CloseLabelProvider } from "@/components/shared/close-label"
import { LocaleReadyContext } from "./full-messages-gate"

const serverTimeZone = () => "UTC"

/**
 * Locale shell for public documents: the share viewer, `/status` and the two
 * OAuth returns.
 *
 * They read no settings, so they must not wait for any, and this file imports
 * nothing that does (the public entry closure gate holds it to that). A
 * visitor on the public share or status host has no account, and loading the
 * settings row there would open (and create) the legacy app database in a
 * stranger's browser; a callback popup must hand its code back even when the
 * local database is slow or blocked by an upgrade in another tab. The
 * language comes from the boot preference (`usePublicDocumentLocale`, ready
 * once the browser's preference is read) and dates print in the device's
 * zone.
 */
export function PublicDocumentLocaleGate({ children }: { children: React.ReactNode }) {
  const { locale, ready } = usePublicDocumentLocale()
  const timeZone = useSyncExternalStore(NEVER_CHANGES, deviceTimeZone, serverTimeZone)
  return (
    <NextIntlClientProvider locale={locale} messages={startupMessages[locale]} timeZone={timeZone}>
      <LocaleReadyContext.Provider value={ready}>
        <CloseLabelProvider>{children}</CloseLabelProvider>
      </LocaleReadyContext.Provider>
    </NextIntlClientProvider>
  )
}

export default PublicDocumentLocaleGate
