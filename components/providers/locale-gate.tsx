"use client"

import { useEffect, useMemo, useSyncExternalStore } from "react"
import { NextIntlClientProvider, type AbstractIntlMessages } from "next-intl"
import type { Locale } from "@/i18n/config"
import { useSettingsStore } from "@/stores/settings"
import { preloadMessages, startupMessages } from "@/i18n/messages"
import { useAppLocaleState } from "@/hooks/ui/use-app-locale"
import {
  getMergedPluginMessages,
  getPluginI18nSnapshot,
  inflateFlatKeys,
  subscribeToPluginI18n,
} from "@/lib/i18n/plugin-i18n-registry"
import { resolveFormattingTimeZone } from "@/lib/profile/timezone"
import { CloseLabelProvider } from "@/components/shared/close-label"
import { FullMessagesGate, LocaleReadyContext } from "./full-messages-gate"

let cachedInflatedVersion = -1
let cachedMergedRef: Record<string, Record<string, string>> | null = null
let cachedInflatedByLocale: Partial<Record<Locale, AbstractIntlMessages>> = {}

function getCachedInflatedPluginMessagesForLocale(
  version: number,
  locale: Locale
): AbstractIntlMessages {
  const merged = getMergedPluginMessages()
  if (cachedInflatedVersion !== version || cachedMergedRef !== merged) {
    cachedInflatedVersion = version
    cachedMergedRef = merged
    cachedInflatedByLocale = {}
  }
  let inflated = cachedInflatedByLocale[locale]
  if (!inflated) {
    const flat = merged[locale]
    inflated = (flat ? inflateFlatKeys(flat) : {}) as AbstractIntlMessages
    cachedInflatedByLocale[locale] = inflated
  }
  return inflated
}

function usePluginMessagesForLocale(locale: Locale): AbstractIntlMessages {
  const version = useSyncExternalStore(subscribeToPluginI18n, getPluginI18nSnapshot, () => 0)
  return useMemo(() => getCachedInflatedPluginMessagesForLocale(version, locale), [version, locale])
}

function usePluginMessages(): Record<Locale, AbstractIntlMessages> {
  const version = useSyncExternalStore(subscribeToPluginI18n, getPluginI18nSnapshot, () => 0)
  return useMemo(() => {
    return {
      en: getCachedInflatedPluginMessagesForLocale(version, "en"),
      "zh-CN": getCachedInflatedPluginMessagesForLocale(version, "zh-CN"),
    } as Record<Locale, AbstractIntlMessages>
  }, [version])
}

/** The pre-account shell needs only startup messages, including recovery UI. */
export function LocaleGate({ children }: { children: React.ReactNode }) {
  const { locale, ready } = useAppLocaleState()
  // The full catalog is what the app waits for after the account gate and the
  // settings row. Fetch it for the boot locale now, while those are pending
  // (an unlock screen can stand for seconds), rather than after them.
  useEffect(() => {
    if (ready) preloadMessages(locale)
  }, [ready, locale])
  const loaded = useSettingsStore((s) => s.loaded)
  const profileTimeZone = useSettingsStore((s) => s.settings?.profile?.timezone)
  const timeZone = useMemo(
    () => (loaded ? resolveFormattingTimeZone({ timezone: profileTimeZone }) : "UTC"),
    [loaded, profileTimeZone]
  )
  const pluginMessagesForLocale = usePluginMessagesForLocale(locale)
  const messages = useMemo(
    () => ({ ...startupMessages[locale], ...pluginMessagesForLocale }),
    [locale, pluginMessagesForLocale]
  )
  return (
    <NextIntlClientProvider locale={locale} messages={messages} timeZone={timeZone}>
      <LocaleReadyContext.Provider value={ready}>
        <CloseLabelProvider>{children}</CloseLabelProvider>
      </LocaleReadyContext.Provider>
    </NextIntlClientProvider>
  )
}

/** The full app and anonymous share viewer opt into their chosen full catalog. */
export function FullLocaleGate({
  children,
  waitForSettings = false,
}: {
  children: React.ReactNode
  waitForSettings?: boolean
}) {
  const pluginMessages = usePluginMessages()
  const loaded = useSettingsStore((s) => s.loaded)
  return (
    <FullMessagesGate ready={!waitForSettings || loaded} additionalMessages={pluginMessages}>
      {children}
    </FullMessagesGate>
  )
}
