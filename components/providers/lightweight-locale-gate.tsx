"use client"

import { useMemo, useSyncExternalStore } from "react"
import { NextIntlClientProvider } from "next-intl"
import { startupMessages } from "@/i18n/messages"
import { useAppLocaleState } from "@/hooks/ui/use-app-locale"
import { useSettingsStore } from "@/stores/settings"
import { deviceTimeZone, resolveFormattingTimeZone } from "@/lib/profile/timezone"
import { LocaleReadyContext } from "./full-messages-gate"

export const LIGHTWEIGHT_LOCALE_PREF = "appearance.locale"

/** Locale shell for overlays; no account, plugin or notification runtime. */
export function LightweightLocaleGate({ children }: { children: React.ReactNode }) {
  const { locale, ready } = useAppLocaleState()
  const loaded = useSettingsStore((s) => s.loaded)
  const profileTimeZone = useSettingsStore((s) => s.settings?.profile?.timezone)
  const timeZone = useMemo(
    () => (loaded ? resolveFormattingTimeZone({ timezone: profileTimeZone }) : "UTC"),
    [loaded, profileTimeZone]
  )
  return (
    <NextIntlClientProvider locale={locale} messages={startupMessages[locale]} timeZone={timeZone}>
      <LocaleReadyContext.Provider value={ready && loaded}>{children}</LocaleReadyContext.Provider>
    </NextIntlClientProvider>
  )
}

const NEVER_CHANGES = () => () => {}
const serverTimeZone = () => "UTC"

/**
 * Locale shell for public documents: `/status` and the two OAuth callbacks.
 *
 * They read no settings, so they must not wait for any. A visitor on the
 * public status host has no account, and loading the settings row there would
 * open (and create) the legacy app database in a stranger's browser; a
 * callback popup must hand its code back even when the local database is slow
 * or blocked by an upgrade in another tab. The language comes from the boot
 * preference (`useAppLocaleState`, ready once the browser's preference is
 * read) and dates print in the device's zone.
 */
export function PublicDocumentLocaleGate({ children }: { children: React.ReactNode }) {
  const { locale, ready } = useAppLocaleState()
  const timeZone = useSyncExternalStore(NEVER_CHANGES, deviceTimeZone, serverTimeZone)
  return (
    <NextIntlClientProvider locale={locale} messages={startupMessages[locale]} timeZone={timeZone}>
      <LocaleReadyContext.Provider value={ready}>{children}</LocaleReadyContext.Provider>
    </NextIntlClientProvider>
  )
}

export default LightweightLocaleGate
