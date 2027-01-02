"use client"

import { useEffect, useState } from "react"
import { defaultLocale, type Locale } from "@/i18n/config"
import {
  BOOT_LOCALE_STORAGE_KEY,
  readBootLocalePreference,
  readStoredLocalePreference,
  resolveLocalePreference,
  subscribeSystemLocale,
  type LocalePreference,
} from "@/lib/i18n/locale-preference"

/**
 * The language of a public document: the share viewer, `/status` and the two
 * OAuth returns.
 *
 * It is the preference the app last mirrored into this browser, else the
 * browser's own languages, and it follows a system change while the mode is
 * `system`. Unlike `useAppLocaleState` it never touches the settings store:
 * importing that store loads the plugin message bus and the settings
 * database code, which a visitor on the public share or status host must not
 * download, and nothing on these pages could load the row anyway. Nor does it
 * mirror the native preferences file; that is the main window's job.
 *
 * The first client render matches the static export (`defaultLocale`, not
 * ready); the preference is read right after hydration.
 */
export function usePublicDocumentLocale(): { locale: Locale; ready: boolean } {
  const [preference, setPreference] = useState<LocalePreference | null>(null)
  useEffect(() => {
    const update = () =>
      setPreference(
        (previous) =>
          readStoredLocalePreference() ??
          (previous ? resolveLocalePreference(previous) : readBootLocalePreference())
      )
    const followMainWindow = (event: StorageEvent) => {
      if (event.key === BOOT_LOCALE_STORAGE_KEY || event.key === null)
        setPreference(readBootLocalePreference())
    }
    update()
    const unsubscribe = subscribeSystemLocale(update)
    window.addEventListener("storage", followMainWindow)
    return () => {
      unsubscribe()
      window.removeEventListener("storage", followMainWindow)
    }
  }, [])
  const locale = preference?.language ?? defaultLocale
  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])
  return { locale, ready: preference !== null }
}
