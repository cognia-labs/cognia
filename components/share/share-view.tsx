"use client"

/**
 * The share viewer (ADR-0037 Phase 4): fetch, decrypt and render one link.
 *
 * It renders on two routes, which differ only in where they read from and
 * whether a payload may be imported (plan
 * docs/plans/2026-12-03-frontend-route-entry-split.md, Q1):
 *
 *   - `/share/view`, the public document. Anyone holding a link reads it there,
 *     with no account and no application runtime, from the build-time share
 *     endpoint; nothing is offered for import. Where the app serves the same
 *     origin (a self-hosted deployment, a native shell), the header links to
 *     the app's copy so an account can import what the link carries.
 *   - `/share/import`, the app's copy inside the runtime, which reads the
 *     endpoint from the open account's settings and offers import where the
 *     reader has a library.
 *
 * The decryption key arrives in the URL `#fragment` and never leaves the
 * browser: `loadShare` reads it after hydration. For a local, no-network
 * preview-before-publish, callers render `<PayloadView>` directly (see
 * `share-link-dialog`); this component always does the fetch+decrypt flow.
 *
 * This file imports nothing that reads settings or the app database: the
 * public route's closure gate holds it to that, and the app copy passes its
 * settings-backed reads in through `source`.
 *
 * The public route renders with the `share` namespace alone
 * (`i18n/route-messages.ts`), so a link that turns out to be gone, broken or
 * locked costs no full message catalog. The payload renderers read many more
 * namespaces: there the payload mounts inside a full-catalog gate, whose
 * download starts with the envelope's. The app copy already has every
 * namespace.
 */

import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react"
import Link from "next/link"
import { useLocale, useTranslations } from "next-intl"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { FullMessagesGate } from "@/components/providers/full-messages-gate"
import { preloadMessages } from "@/i18n/messages"
import type { Locale } from "@/i18n/config"
import { defaultShareBaseUrl } from "@/lib/share/default-endpoint"
import {
  decryptEnvelope,
  hasValidShareLocation,
  loadShare,
  openShare,
  type ShareLoadErrorReason,
  type ShareLoadState,
} from "@/lib/share/load"
import { shareImportHref, shareViewerRunsInApp } from "@/lib/share/viewer-context"
import { detectPlatform } from "@/lib/platform/detect"
import { WEBSITE_URL } from "@/lib/constants/external-urls"

/** What the payload view weighs: chat Markdown, A2UI, workflow and image renderers. */
const loadPayloadView = () => import("@/components/share/payload-view")
const PayloadView = lazy(() =>
  loadPayloadView().then((module) => ({ default: module.PayloadView }))
)

/** Where a copy of the viewer reads from, and what it may offer. */
export interface ShareViewSource {
  readonly mode: "public" | "app"
  /** The share service base URL envelopes are read from. */
  readBaseUrl: () => Promise<string>
  /** Whether the importable kinds may offer to write into a library here. */
  resolveCanImport: () => Promise<boolean>
}

/** `/share/view`: the build-time endpoint, and never an import. */
export const PUBLIC_SHARE_VIEW_SOURCE: ShareViewSource = {
  mode: "public",
  readBaseUrl: async () => defaultShareBaseUrl(),
  resolveCanImport: async () => false,
}

const ERROR_KEY: Record<ShareLoadErrorReason, string> = {
  "not-a-link": "error.notLink",
  network: "error.network",
  "invalid-key": "error.invalidKey",
  integrity: "error.integrity",
}

export function ShareView({ source }: { source: ShareViewSource }) {
  const t = useTranslations("share.view")
  const locale = useLocale() as Locale
  const appServesOrigin = useAppServesThisOrigin()
  // The public page on the public share deployment: there `/` redirects back
  // to the viewer, and there is no app to open. Default to the product site
  // before hydration (`appServesOrigin === null`) so the static HTML of
  // `/share/view` never emits `<Link href="/">` on the public share host.
  const publicHost = source.mode === "public" && appServesOrigin !== true
  const importHref = useImportHref(source.mode === "public" && appServesOrigin === true)
  const [state, setState] = useState<ShareLoadState>({ status: "loading" })
  /**
   * Starts false so a reader is never briefly offered a library they do not
   * have; only the app copy ever resolves it to true.
   */
  const [canImport, setCanImport] = useState(false)

  // Strict Mode replays effects. Keep one load per source so an automatic read
  // cannot spend two views on the same mount.
  const initialLoad = useRef<{
    source: ShareViewSource
    promise: Promise<ShareLoadState>
  } | null>(null)
  useEffect(() => {
    let active = true
    if (!initialLoad.current || initialLoad.current.source !== source) {
      const hasShareLink = hasValidShareLocation(window.location.search, window.location.hash)
      // Download the renderer while the envelope is in flight, only when the
      // URL carries a share code and valid key (bare or malformed /share/view
      // never renders a payload).
      if (hasShareLink) void loadPayloadView().catch(() => undefined)
      initialLoad.current = {
        source,
        promise: (async () => {
          try {
            const baseUrl = await source.readBaseUrl()
            return await loadShare(baseUrl, window.location.search, window.location.hash)
          } catch {
            return { status: "error", reason: "network" } as const
          }
        })(),
      }
    }
    void initialLoad.current.promise.then((next) => {
      if (active) setState(next)
    })
    return () => {
      active = false
    }
  }, [source])

  // The public route's payload mounts under the full catalog: download it
  // while the envelope is in flight, only when the URL actually carries a
  // share link (otherwise a bare or invalid visit keeps only the small
  // `publicShare` catalog). The bundler keeps one request per chunk, so the
  // gate's own load later resolves from it.
  useEffect(() => {
    if (
      source.mode === "public" &&
      hasValidShareLocation(window.location.search, window.location.hash)
    ) {
      preloadMessages(locale)
    }
  }, [source.mode, locale])

  useEffect(() => {
    let active = true
    void source
      .resolveCanImport()
      .then((inApp) => {
        if (active) setCanImport(inApp)
      })
      .catch(() => {
        if (active) setCanImport(false)
      })
    return () => {
      active = false
    }
  }, [source])

  useEffect(() => {
    if (state.status === "ready" && state.payload.title) {
      document.title = `${state.payload.title} · cognia`
    }
  }, [state])

  return (
    // `w-full`: inside the app shell this page is a flex item of a row, where
    // it would otherwise shrink to its content.
    <div
      className="flex min-h-[100dvh] w-full min-w-0 flex-col bg-background text-foreground"
      data-testid="share-view-root"
      data-share-view-mode={source.mode}
    >
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-64 bg-gradient-to-b from-primary/10 to-transparent"
      />
      <header className="relative flex items-center justify-between gap-3 px-4 py-3 sm:px-8">
        <HomeLink
          publicHost={publicHost}
          className="flex items-center gap-2 font-semibold tracking-tight"
        >
          <span className="grid size-6 place-items-center rounded-md bg-primary text-xs text-primary-foreground">
            C
          </span>
          {t("brand")}
        </HomeLink>
        {importHref ? (
          <Button asChild variant="outline" size="sm">
            <Link href={importHref} data-testid="share-open-in-app">
              {t("openInApp")}
            </Link>
          </Button>
        ) : null}
      </header>
      <main
        className={cn(
          "relative flex flex-1 justify-center p-4 sm:p-8",
          state.status === "ready" ? "items-start" : "items-center"
        )}
      >
        <Body
          state={state}
          onState={setState}
          canImport={canImport}
          fullCatalog={source.mode === "public"}
        />
      </main>
      <footer className="relative flex flex-col items-center gap-1 border-t border-border px-4 py-3 text-center text-xs text-muted-foreground">
        <span>{t("footer")}</span>
        <HomeLink publicHost={publicHost} className="font-medium text-primary hover:underline">
          {t("createYourOwn")}
        </HomeLink>
      </footer>
    </div>
  )
}

const NEVER_CHANGES = () => () => {}

/**
 * Whether the app serves this origin (a self-hosted deployment, a development
 * server, a native shell) rather than this being the public share host, or
 * null before hydration. The same origin rule decides the import offer
 * (`lib/share/viewer-context`).
 */
function useAppServesThisOrigin(): boolean | null {
  const origin = useSyncExternalStore(
    NEVER_CHANGES,
    () => window.location.origin,
    () => null
  )
  if (origin === null) return null
  const platform = detectPlatform()
  return shareViewerRunsInApp({
    origin,
    shareBaseUrl: defaultShareBaseUrl(),
    nativeShell: platform === "tauri" || platform === "mobile",
  })
}

/** The app copy of this very link, or null where there is no app to open it in. */
function useImportHref(offer: boolean): string | null {
  const href = useSyncExternalStore(
    NEVER_CHANGES,
    () => shareImportHref(window.location.search, window.location.hash),
    () => null
  )
  return offer ? href : null
}

/**
 * Where the brand mark and "make your own" lead.
 *
 * In the app, or on a public page the app also serves, that is the app's home,
 * where a visitor can create an account. On the public share deployment every
 * route but the viewer redirects back to the viewer (public/_worker.js), so
 * `/` would reload this page: the link goes to the product site instead, as a
 * plain anchor, so the router never prefetches the home payload for a link it
 * cannot follow.
 */
function HomeLink({
  publicHost,
  className,
  children,
}: {
  publicHost: boolean
  className: string
  children: React.ReactNode
}) {
  if (publicHost) {
    return (
      <a href={WEBSITE_URL} className={className}>
        {children}
      </a>
    )
  }
  return (
    <Link href="/" className={className}>
      {children}
    </Link>
  )
}

function Body({
  state,
  onState,
  canImport,
  fullCatalog,
}: {
  state: ShareLoadState
  onState: (s: ShareLoadState) => void
  canImport: boolean
  /** Mount the payload under every namespace (the public route's catalog is scoped). */
  fullCatalog: boolean
}) {
  const t = useTranslations("share.view")
  const loading = <p className="text-sm text-muted-foreground">{t("loading")}</p>

  switch (state.status) {
    case "loading":
      return loading
    case "unavailable":
      return (
        <Centered>
          <h1 className="text-xl font-semibold">{t("unavailableTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("unavailableBody")}</p>
        </Centered>
      )
    case "error":
      return (
        <Centered>
          <h1 className="text-xl font-semibold">{t("errorTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t(ERROR_KEY[state.reason])}</p>
        </Centered>
      )
    case "confirm":
      return (
        <Centered>
          <h1 className="text-xl font-semibold">{t("confirmTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("confirmBody")}</p>
          <Button
            type="button"
            onClick={async () => {
              onState({ status: "loading" })
              onState(await openShare(state.request))
            }}
          >
            {t("confirmSubmit")}
          </Button>
        </Centered>
      )
    case "passphrase-pending":
      return (
        <PassphraseGate
          burnAfterRead={state.burnAfterRead}
          onSubmit={async (pass) => {
            onState({ status: "loading" })
            onState(await openShare(state.request, pass))
          }}
        />
      )
    case "passphrase":
      return (
        <PassphraseGate
          wrong={state.wrong}
          onSubmit={async (pass) => {
            onState({ status: "loading" })
            onState(await decryptEnvelope(state.envelope, state.key, pass, state.read))
          }}
        />
      )
    case "ready": {
      const payload = (
        <Suspense fallback={loading}>
          <PayloadView
            payload={state.payload}
            files={state.files}
            className="w-full"
            canImport={canImport}
          />
        </Suspense>
      )
      return fullCatalog ? (
        <FullMessagesGate fullCatalog fallback={loading}>
          {payload}
        </FullMessagesGate>
      ) : (
        payload
      )
    }
  }
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex max-w-md flex-col items-center gap-2 text-center">{children}</div>
}

function PassphraseGate({
  wrong,
  burnAfterRead,
  onSubmit,
}: {
  wrong?: boolean
  burnAfterRead?: boolean
  onSubmit: (passphrase: string) => void
}) {
  const t = useTranslations("share.view")
  const [value, setValue] = useState("")
  return (
    <div className="flex max-w-md flex-col items-center gap-3 text-center">
      <h1 className="text-xl font-semibold">{t("passphraseTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("passphraseBody")}</p>
      {burnAfterRead ? (
        <p className="text-sm text-muted-foreground">{t("passphraseBurnWarning")}</p>
      ) : null}
      <form
        className="flex w-full flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (value) onSubmit(value)
        }}
      >
        <Input
          type="password"
          aria-label={t("passphraseLabel")}
          aria-invalid={wrong || undefined}
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t("passphrasePlaceholder")}
        />
        <Button type="submit">{t("passphraseSubmit")}</Button>
      </form>
      {wrong ? <p className="text-sm text-destructive">{t("passphraseWrong")}</p> : null}
    </div>
  )
}
