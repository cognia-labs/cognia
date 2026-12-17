"use client"

import type { DeeplinkRoute } from "./deeplink"
import { loggers } from "@cognia/logging"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import { shareViewImportHref } from "./share-view-link"

const log = loggers.shell

/**
 * OAuth callback deep links handled by dedicated sibling listeners
 * (`ConnectorDeepLinkRouter` for connector / docs-provider OAuth, and
 * `OAuthLoginButton` for provider OAuth). Mirror `desktop-deeplink-dispatch.ts`
 * so the shell does not treat them as unknown routes or log their raw URLs.
 */
const DELEGATED_OAUTH_ROUTE_RE = /^cognia:\/\/(?:connector|docs-provider|provider)\/oauth\/[^?#/]+/

/**
 * Strip query parameters, hash fragments, and credentials from a deep-link URL
 * before logging it so OAuth codes, states, share keys, and pairing payloads
 * never land in console output or the local observability spool.
 */
export function sanitizeDeeplinkForLog(raw: string): string {
  try {
    const parsed = new URL(raw)
    parsed.username = ""
    parsed.password = ""
    parsed.search = ""
    parsed.hash = ""
    return parsed.href
  } catch {
    return "<unparseable>"
  }
}

/**
 * Framework-agnostic deeplink dispatcher.
 *
 * The Capacitor `appUrlOpen` channel and the push-notifications tap path
 * both surface the same logical destinations — a session, a share-target
 * compose surface, a pair QR redemption, an invitation, or an OAuth callback. Rather
 * than maintain inline switches in each subscriber, we route them all
 * through `dispatchRoute(route, navigators)` so the routing decisions
 * live in one place and have one test surface.
 *
 * The OAuth callback resolves via the awaitCallback registry inside
 * `lib/oauth/mobile-flow.ts` — there is no navigation to perform here.
 */

export interface DeeplinkNavigators {
  /** Navigate to a chat session (`/?session=<id>`). */
  pushSession(sessionId: string): void
  /** Navigate to the share-target page with the captured text/url and its share id. */
  openShareTarget(opts: {
    title?: string
    text?: string
    url?: string
    shareId?: string
    files?: true
  }): void
  /** Hand a pair QR payload to the `/pair` page for redemption. */
  redeemPair(payload: string): void
  /**
   * Open a public share link in the app's own copy of the viewer
   * (`/share/import`), with the link's query and fragment.
   */
  openShareView(opts: { search: string; hash: string }): void
  /** Navigate to a workflow run detail (`/workflows/<wfId>/runs/<runId>`). */
  openWorkflowRun(opts: { workflowId: string; runId: string }): void
  /**
   * Hand an invitation token to `/invite`, which keeps it until there is a
   * session to redeem it with (F41).
   */
  openInvite(token: string): void
  /**
   * Whether a running in-app sign-in will take this callback URL. Absent:
   * assume it will (no orphan reporting).
   */
  isSignInCallbackAwaited?(raw: string): boolean
  /**
   * A sign-in callback arrived that nothing in this process was waiting for
   * (the app was closed or reclaimed mid-sign-in): tell the person to sign in
   * again instead of showing nothing.
   */
  reportOrphanSignInCallback?(): void
}

export function dispatchRoute(route: DeeplinkRoute, navigators: DeeplinkNavigators): void {
  switch (route.kind) {
    case "plugin_auth_callback":
      void import("@/lib/plugin/auth/callback-acceptor")
        .then(({ routeHostAuthCallbackOutcome }) => routeHostAuthCallbackOutcome(route.raw))
        .then((outcome) => {
          if (outcome === "unclaimed") navigators.reportOrphanSignInCallback?.()
        })
        .catch(() => log.warn("deeplink-router: auth callback could not be accepted"))
      return
    case "open_session":
      // A conversation files link (`route.files`, ADR-0222) opens just the
      // conversation here: the phone has no workspace filesystem backend, so
      // there is no editor or Files panel to land on.
      if (route.sessionId) navigators.pushSession(route.sessionId)
      return
    case "share_target":
      navigators.openShareTarget({
        title: route.title,
        text: route.text,
        url: route.url,
        shareId: route.shareId,
        ...(route.files ? { files: true as const } : {}),
      })
      return
    case "pair_qr":
      navigators.redeemPair(route.payload)
      return
    case "open_share_view":
      navigators.openShareView({ search: route.search, hash: route.hash })
      return
    case "open_invite":
      // `/invite` answers a missing or malformed token itself, in words, so
      // even an empty one goes there rather than vanishing.
      navigators.openInvite(route.token)
      return
    case "open_workflow_run":
      if (route.workflowId && route.runId) {
        navigators.openWorkflowRun({ workflowId: route.workflowId, runId: route.runId })
      } else {
        log.warn("deeplink-router: workflow-run missing ids", {
          route: sanitizeDeeplinkForLog(route.raw),
        })
      }
      return
    case "oauth_callback":
      // Resolved by lib/oauth/mobile-flow.ts:awaitCallback — no nav.
      return
    case "logto_callback":
      // Resolved by the cloud sign-in drivers waiting on the deep link — no
      // nav. With no wait left (a cold start after the OS reclaimed the app
      // mid-sign-in, so the PKCE verifier and state are gone) the callback
      // cannot complete anything; say so instead of dropping it.
      if (navigators.isSignInCallbackAwaited && !navigators.isSignInCallbackAwaited(route.raw)) {
        navigators.reportOrphanSignInCallback?.()
      }
      return
    case "open_im":
    case "open_scheduler_task":
    case "open_settings":
    case "open_workspace":
    // The Browser Companion's issue and agent-task links. The extension runs
    // beside the desktop that hosts the work and hands them to that desktop's
    // `cognia://` handler; a phone is never the one asked to open them.
    case "open_issue":
    case "open_agent_task":
      // Desktop-owned routes; the mobile shell intentionally has no action.
      return
    case "unknown":
      if (DELEGATED_OAUTH_ROUTE_RE.test(route.raw)) return
      log.warn("deeplink-router: unknown route", {
        route: sanitizeDeeplinkForLog(route.raw),
      })
      return
  }
}

/**
 * Build a `DeeplinkNavigators` adapter from a Next.js `useRouter()`
 * instance. Centralises the URL encoding so callers don't have to
 * remember which params take what shape.
 */
export interface NextRouterShape {
  push: (url: string) => void
  replace?: (url: string) => void
}

export function makeRouterNavigators(router: NextRouterShape): DeeplinkNavigators {
  return {
    pushSession: (sessionId) => {
      router.push(`/${buildSessionHref(sessionId)}`)
    },
    openShareTarget: ({ title, text, url, shareId, files }) => {
      const search = new URLSearchParams()
      if (title) search.set("title", title)
      if (text) search.set("text", text)
      if (url) search.set("url", url)
      if (shareId) search.set("shareId", shareId)
      if (shareId && files) search.set("files", "1")
      const qs = search.toString()
      router.push(qs ? `/share-target?${qs}` : "/share-target")
    },
    redeemPair: (payload) => {
      router.push(`/pair?payload=${encodeURIComponent(payload)}`)
    },
    openShareView: ({ search, hash }) => {
      router.push(shareViewImportHref(search, hash))
    },
    openWorkflowRun: ({ workflowId, runId }) => {
      router.push(
        `/workflows/run?id=${encodeURIComponent(workflowId)}&runId=${encodeURIComponent(runId)}`
      )
    },
    openInvite: (token) => {
      router.push(`/invite?token=${encodeURIComponent(token)}`)
    },
  }
}
