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
 *   - `/share/import`, the app's copy inside the runtime. A handoff keeps
 *     the public endpoint. A direct import uses the account's settings.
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
 * locked costs no full message catalog. Rich renderers that need more
 * namespaces load them after decryption. The app copy has every namespace.
 */

import { NOOP_SUBSCRIBE as NEVER_CHANGES } from "@/hooks/ui/use-is-client"
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react"
import Image from "next/image"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { Link2Off, LockKeyhole, MailOpen, Orbit, ShieldCheck } from "lucide-react"
import { useTranslations } from "next-intl"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { FullMessagesGate } from "@/components/providers/full-messages-gate"
import { defaultShareBaseUrl } from "@/lib/share/default-endpoint"
import {
  decryptEnvelope,
  loadShare,
  openShare,
  type ShareLoadErrorReason,
  type ShareLoadState,
} from "@/lib/share/load"
import type { SharePayload } from "@/lib/share/types"
import { shareImportHref, shareViewerRunsInApp } from "@/lib/share/viewer-context"
import { detectPlatform } from "@/lib/platform/detect"
import { WEBSITE_URL } from "@/lib/constants/external-urls"
import { ShareText } from "./share-text"
import styles from "./share-view.module.css"

/** The payload dispatcher loads rich renderers by kind. */
const loadPayloadView = () => import("@/components/share/payload-view")
const PayloadView = lazy(() =>
  loadPayloadView().then((module) => ({ default: module.PayloadView }))
)

/** Where a copy of the viewer reads from, and what it may offer. */
export interface ShareViewSource {
  readonly mode: "public" | "app"
  /** The share service base URL envelopes are read from. */
  readBaseUrl: (search?: string) => Promise<string>
  /** Whether the importable kinds may offer to write into a library here. */
  resolveCanImport: (search?: string) => Promise<boolean>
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

export function ShareView({ source = PUBLIC_SHARE_VIEW_SOURCE }: { source?: ShareViewSource }) {
  return (
    <Suspense fallback={<ShareReader source={source} route={null} />}>
      <CurrentShare source={source} />
    </Suspense>
  )
}

function subscribeToLocation(update: () => void) {
  window.addEventListener("hashchange", update)
  window.addEventListener("popstate", update)
  return () => {
    window.removeEventListener("hashchange", update)
    window.removeEventListener("popstate", update)
  }
}

function activeRoute() {
  const { search, hash } = window.location
  const params = new URLSearchParams(search)
  const query = new URLSearchParams()
  const code = params.get("c")
  const source = params.get("source")
  if (code) query.set("c", code)
  if (source) query.set("source", source)
  const key = new URLSearchParams(hash.slice(1)).get("k")
  return (query.size ? "?" + query : "") + (key ? "#k=" + encodeURIComponent(key) : "")
}

function CurrentShare({ source }: { source: ShareViewSource }) {
  useSearchParams()
  const route = useSyncExternalStore(subscribeToLocation, activeRoute, () => null)
  return <ShareReader key={route} route={route} source={source} />
}

function ShareReader({ source, route }: { source: ShareViewSource; route: string | null }) {
  const t = useTranslations("share.view")
  const appServesOrigin = useAppServesThisOrigin()
  // The public page on the public share deployment: there `/` redirects back
  // to the viewer, and there is no app to open. Default to the product site
  // before hydration (`appServesOrigin === null`) so the static HTML of
  // `/share/view` never emits `<Link prefetch={false} href="/">` on the public share host.
  const publicHost = source.mode === "public" && appServesOrigin !== true
  const [search, key] = (route ?? "").split("#")
  const hash = key ? "#" + key : ""
  const [state, setState] = useState<ShareLoadState>({ status: "loading" })
  const [spentLimitedView, setSpentLimitedView] = useState(false)
  const importHref =
    source.mode === "public" &&
    appServesOrigin &&
    search &&
    hash &&
    !spentLimitedView &&
    (state.status === "ready" ||
      state.status === "passphrase-pending" ||
      state.status === "confirm")
      ? shareImportHref(search, hash)
      : null
  /**
   * Starts false so a reader is never briefly offered a library they do not
   * have; only the app copy ever resolves it to true.
   */
  const [canImport, setCanImport] = useState(false)

  useEffect(() => {
    if (route === null) return
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      try {
        const baseUrl = await source.readBaseUrl(search)
        if (signal.aborted) return
        const next = await loadShare(baseUrl, search, hash, undefined, signal)
        if (!signal.aborted) setState(next)
      } catch {
        if (!signal.aborted) setState({ status: "error", reason: "network" })
      }
    })()
    return () => controller.abort()
  }, [hash, route, search, source])

  // The catalog gate owns the locale request. Start the renderer alongside
  // it only after a successful read, including passphrase and burn-after-read.
  useEffect(() => {
    if (state.status === "ready" && source.mode === "public" && needsCatalog(state.payload.kind)) {
      void loadPayloadView().catch(() => undefined)
    }
  }, [state, source.mode])

  useEffect(() => {
    if (route === null) return
    let active = true
    void source
      .resolveCanImport(search)
      .then((inApp) => {
        if (active) setCanImport(inApp)
      })
      .catch(() => {
        if (active) setCanImport(false)
      })
    return () => {
      active = false
    }
  }, [route, search, source])

  useEffect(() => {
    if (state.status === "ready" && state.payload.title) {
      let active = true
      let previous: string | undefined
      const next = `${state.payload.title} · cognia`
      // Next can commit the layout title later in this same hydration task.
      queueMicrotask(() => {
        if (!active) return
        previous = document.title
        document.title = next
      })
      return () => {
        active = false
        if (previous !== undefined && document.title === next) document.title = previous
      }
    }
  }, [state])

  const gated = source.mode === "public" && state.status !== "ready"
  const StateIcon =
    state.status === "loading"
      ? Orbit
      : state.status === "confirm"
        ? MailOpen
        : state.status === "error" || state.status === "unavailable"
          ? Link2Off
          : LockKeyhole
  const body = (
    <Body
      state={state}
      onState={(next) => {
        if (
          state.status === "confirm" ||
          (state.status === "passphrase-pending" &&
            (state.burnAfterRead || state.maxViews !== undefined))
        )
          setSpentLimitedView(true)
        setState(next)
      }}
      canImport={canImport}
      fullCatalog={source.mode === "public"}
    />
  )

  return (
    // `w-full`: inside the app shell this page is a flex item of a row, where
    // it would otherwise shrink to its content.
    <div
      className={cn(
        "flex min-h-[100dvh] w-full min-w-0 flex-col bg-background text-foreground",
        gated && styles.page,
        source.mode === "public" && state.status === "ready" && styles.opened
      )}
      data-share-state={state.status}
      data-testid="share-view-root"
      data-share-view-mode={source.mode}
    >
      {!gated && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-64 bg-gradient-to-b from-primary/10 to-transparent"
        />
      )}
      <header className="relative flex items-center justify-between gap-3 px-4 py-3 sm:px-8">
        <HomeLink
          publicHost={publicHost}
          className="flex items-center gap-2 font-semibold tracking-tight"
        >
          <Image
            src="/apple-icon.png"
            width={32}
            height={32}
            alt=""
            className="shrink-0 rounded-[23%]"
          />
          {t("brand")}
        </HomeLink>
        {importHref ? (
          <Button asChild variant="outline" size="sm">
            <Link prefetch={false} href={importHref} data-testid="share-open-in-app">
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
        {gated ? (
          <div className={styles.gate}>
            <div className={styles.scene} aria-hidden>
              <div />
            </div>
            <div className={styles.message}>
              <div className={styles.badge} aria-hidden>
                <StateIcon />
              </div>
              {body}
            </div>
          </div>
        ) : (
          body
        )}
      </main>
      <footer className="relative flex flex-col items-center gap-1 border-t border-border px-4 py-3 text-center text-xs text-muted-foreground">
        <span>{t("footer")}</span>
        <HomeLink
          publicHost={publicHost}
          className="inline-flex min-h-7 items-center font-medium text-primary hover:underline"
        >
          {t("createYourOwn")}
        </HomeLink>
      </footer>
    </div>
  )
}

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
    <Link prefetch={false} href="/" className={className}>
      {children}
    </Link>
  )
}

function needsCatalog(kind: SharePayload["kind"]) {
  return (
    kind === "chat-md" ||
    kind === "workflow-result" ||
    kind === "a2ui" ||
    kind === "template-definition" ||
    kind === "chat-template"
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
  const loading = (
    <p role="status" className="text-sm text-muted-foreground">
      {t("loading")}
    </p>
  )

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
          {state.retry && state.retryUntil ? (
            <RecoverClaim
              until={state.retryUntil}
              onRetry={async () => {
                if (!state.retry) return
                onState({ status: "loading" })
                onState(await openShare(state.retry))
              }}
            />
          ) : null}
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
          maxViews={state.maxViews}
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
      const { kind, title } = state.payload
      const reading =
        fullCatalog && (kind === "chat-text" || kind === "chat-md" || kind === "chat-json")
      const plain =
        fullCatalog &&
        (kind === "chat-text" || kind === "chat-json") &&
        !state.payload.files?.length &&
        !state.payload.provenance?.length
      const payload = plain ? (
        <ShareText text={state.payload.data} className={styles.paper} />
      ) : (
        <Suspense fallback={loading}>
          <PayloadView
            // Text renderers normally print the title above the content. The public
            // reader places it on the cover, keeping attachments and disclosures intact.
            payload={reading ? { ...state.payload, title: undefined } : state.payload}
            files={state.files}
            className={reading ? styles.paper : "w-full"}
            canImport={canImport}
          />
        </Suspense>
      )
      const content =
        fullCatalog && needsCatalog(kind) ? (
          <FullMessagesGate fullCatalog fallback={loading}>
            {payload}
          </FullMessagesGate>
        ) : (
          payload
        )
      if (!reading) return content
      const heading = title || t("conversationTitle")
      return (
        <section className={styles.reader} aria-label={heading}>
          <header className={styles.cover}>
            <svg className={styles.flight} viewBox="0 0 300 170" aria-hidden="true" fill="none">
              <g stroke="currentColor">
                <circle cx="218" cy="84" r="120" opacity=".16" />
                <circle cx="218" cy="84" r="98" strokeDasharray="1 6" opacity=".5" />
                <circle cx="218" cy="84" r="65" opacity=".22" />
                <path d="M25 151 Q120 106 297 118 M33 169 Q160 95 310 91" opacity=".16" />
                <path
                  d="M2 117C104 181 183 111 136 91S90 155 194 106"
                  strokeDasharray="4 5"
                  strokeLinecap="round"
                  opacity=".8"
                />
              </g>
              <g fill="#d3f8ff">
                <circle cx="99" cy="68" r="2.5" />
                <circle cx="192" cy="21" r="1.5" />
                <circle cx="273" cy="119" r="2" />
                <path d="M153 29l2 7 7 2-7 2-2 7-2-7-7-2 7-2zM276 49l1.5 5 5 1.5-5 1.5-1.5 5-1.5-5-5-1.5 5-1.5z" />
              </g>
              <g className={styles.plane} strokeLinejoin="round" stroke="#e0faff">
                <path d="M171 77 256 44 228 122 207 97 194 112 195 89Z" fill="#95cdff" />
                <path d="M195 89 256 44 207 97 194 112Z" fill="#3588df" />
                <path d="M171 77 256 44 195 89Z" fill="#f1fcff" />
                <path d="M207 97 256 44 228 122Z" fill="#bcecff" />
              </g>
            </svg>
            <div className={styles.seal}>
              <ShieldCheck size={16} aria-hidden />
              {t("files.encrypted")}
            </div>
            <h1>{heading}</h1>
          </header>
          <div className={styles.sheet} data-format={kind}>
            {content}
          </div>
        </section>
      )
    }
  }
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex max-w-md flex-col items-center gap-2 text-center">{children}</div>
}

function RecoverClaim({ until, onRetry }: { until: number; onRetry: () => void }) {
  const t = useTranslations("share.view")
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, until - Date.now()))
    return () => clearTimeout(timer)
  }, [until])
  if (expired) return null
  return (
    <Button type="button" onClick={onRetry}>
      {t("retryClaim")}
    </Button>
  )
}

function PassphraseGate({
  wrong,
  burnAfterRead,
  maxViews,
  onSubmit,
}: {
  wrong?: boolean
  burnAfterRead?: boolean
  maxViews?: number
  onSubmit: (passphrase: string) => void
}) {
  const t = useTranslations("share.view")
  const [value, setValue] = useState("")
  return (
    <div className="flex max-w-md flex-col items-center gap-3 text-center">
      <h1 className="text-xl font-semibold">{t("passphraseTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("passphraseBody")}</p>
      {burnAfterRead || maxViews === 1 ? (
        <p className="text-sm text-muted-foreground">{t("passphraseBurnWarning")}</p>
      ) : maxViews !== undefined ? (
        <p className="text-sm text-muted-foreground">
          {t("passphraseLimitedWarning", { count: maxViews })}
        </p>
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
