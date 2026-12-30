"use client"

import { createContext, useContext, useEffect, useMemo, useState } from "react"
import {
  NextIntlClientProvider,
  useLocale,
  useTimeZone,
  useTranslations,
  type AbstractIntlMessages,
} from "next-intl"
import { usePathname } from "next/navigation"
import { loadMessages, type Messages } from "@/i18n/messages"
import { loadRouteMessages, routeMessageScope, type RouteMessageScope } from "@/i18n/route-messages"
import type { Locale } from "@/i18n/config"
import { PageLoading } from "@/components/ui/loading-states"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { APP_TIMING_MEASURES, startTiming } from "@/lib/perf/app-timing"
import { Button } from "@/components/ui/button"
import { CloseLabelProvider } from "@/components/shared/close-label"

export const LocaleReadyContext = createContext(true)

/** Mount only where the complete UI is allowed to start, after account entry.
 * Settings hydration and native window/splash handoff must remain outside.
 * Overlay callers can use this without importing the plugin/account runtime.
 * A route with a scoped catalog (`i18n/route-messages.ts`, e.g. the public
 * `/status` document) loads only that catalog instead of every namespace;
 * `fullCatalog` asks for every namespace there anyway, for the part of such a
 * page that needs them (the share viewer's payload).
 */
export function FullMessagesGate({
  children,
  additionalMessages,
  ready = true,
  fullCatalog = false,
  scope: explicitScope,
  fallback = <PageLoading variant="workspace" milestone="interface" allowReload />,
}: {
  children: React.ReactNode
  additionalMessages?: Partial<Record<Locale, AbstractIntlMessages>>
  ready?: boolean
  /** Load every namespace even where the route declares a scoped catalog. */
  fullCatalog?: boolean
  /** Explicit scoped catalog override (e.g. root 404 whose pathname is arbitrary). */
  scope?: RouteMessageScope
  /** Transparent secondary windows stay empty until their catalog is ready. */
  fallback?: React.ReactNode
}) {
  const localeReady = useContext(LocaleReadyContext)
  const locale = useLocale() as Locale
  const timeZone = useTimeZone()
  const t = useTranslations("loading")
  const routeScope = routeMessageScope(usePathname())
  const scope = fullCatalog ? null : (explicitScope ?? routeScope)
  const [bundle, setBundle] = useState<{
    locale: Locale
    scope: RouteMessageScope | null
    // The full catalog, or a route's scoped catalog (a subset of namespaces).
    messages: Messages | AbstractIntlMessages
  } | null>(null)
  const [failure, setFailure] = useState<Locale | null>(null)
  const [attempt, setAttempt] = useState(0)

  // The interface milestone also covers the desktop shell. Measure only the
  // blocking catalog request after settings are ready, excluding locale swaps.
  const beginCatalogWait = useStableCallback(() =>
    !scope && !bundle && fallback != null ? startTiming(APP_TIMING_MEASURES.catalogWait) : null
  )

  useEffect(() => {
    if (!localeReady || !ready) return
    let active = true
    const finishWait = beginCatalogWait()
    const load: Promise<Messages | AbstractIntlMessages> = scope
      ? loadRouteMessages(scope, locale)
      : loadMessages(locale)
    void load.then(
      (messages) => {
        if (active) {
          finishWait?.()
          setBundle({ locale, scope, messages })
          setFailure(null)
        }
      },
      () => {
        if (active) setFailure(locale)
      }
    )
    return () => {
      active = false
    }
  }, [locale, scope, attempt, localeReady, ready, beginCatalogWait])

  const messages = useMemo(
    () => (bundle ? { ...bundle.messages, ...additionalMessages?.[bundle.locale] } : undefined),
    [bundle, additionalMessages]
  )

  // Keep an already mounted workspace alive while switching languages. The
  // provider changes locale and messages together only after the chunk arrives.
  return (
    <>
      {failure === locale && (
        <div role="alert" className="flex items-center justify-center gap-3 p-4">
          <span>{t("languageLoadFailed")}</span>
          <Button
            variant="outline"
            onClick={() => {
              setFailure(null)
              setAttempt((value) => value + 1)
            }}
          >
            {t("retryLanguage")}
          </Button>
        </div>
      )}
      {bundle && bundle.scope === scope ? (
        <NextIntlClientProvider locale={bundle.locale} messages={messages} timeZone={timeZone}>
          <CloseLabelProvider>{children}</CloseLabelProvider>
        </NextIntlClientProvider>
      ) : failure === locale ? null : (
        fallback
      )}
    </>
  )
}
