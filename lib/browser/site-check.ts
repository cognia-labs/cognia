/**
 * Whether a website's profile reaches the site signed in.
 *
 * Seen from outside a page does not say "signed in". Two things do, and the
 * one that worked is stored so the next check repeats it:
 *
 * - `login-redirect`: the login page sends a signed-in visitor somewhere else;
 * - `page`: the page the person was on after signing in still opens, and it
 *   neither asks for a password nor offers a sign-in.
 *
 * A page that did not load proves nothing either way. It throws, and what was
 * known about the site is kept.
 */

import { requireBrowserAction } from "@/lib/browser/action-outcome"
import type { BrowserEngine } from "@/lib/browser/agent-engine"
import type { SnapshotNode } from "@/lib/browser/protocol"
import {
  BrowserSiteError,
  coveringDomain,
  type BrowserSite,
  type BrowserSiteCheck,
} from "@/lib/db/browser-sites"
import type {
  BrowserSiteBackend,
  BrowserSiteReadiness,
} from "@cognia/plugin-contract/types/external-service"

const LOAD_TIMEOUT_MS = 20_000
/** A page that signs the visitor out does so from a script, just after it loads. */
const SETTLE_TIMEOUT_MS = 5_000
const SETTLE_QUIET_MS = 500

const LOGIN_PATH =
  /(^|[/_-])(log-?in|log-?on|sign-?in|sign-?on|sso|authorize|identifier|challenge)([/_.-]|$)/i
const SIGN_IN_LABEL = /^(log|sign)[\s-]?(in|on)$|^(登录|登入|登錄|立即登录)$/i

interface PageSeen {
  url: string
  title: string
  nodes: SnapshotNode[]
  truncated?: boolean
  /** The site answered 401 or 403 for the page. */
  denied: boolean
}

/** Origin and path. A query or hash can carry a token and is never stored. */
export function sitePageUrl(url: string): string {
  const { origin, pathname } = new URL(url)
  return `${origin}${pathname}`
}

function samePage(left: string, right: string): boolean {
  const bare = (url: string) => sitePageUrl(url).replace(/\/+$/, "")
  return bare(left) === bare(right)
}

/**
 * Open `url`, wait until the page settles, and read what is on it. A page that
 * could not be opened throws `unreachable`. `mayDeny`: a refusal means signed
 * out, not out of order.
 */
export async function visitPage(
  engine: BrowserEngine,
  url: string,
  { mayDeny = false, includeText = false }: { mayDeny?: boolean; includeText?: boolean } = {}
): Promise<PageSeen> {
  const unreachable = (reason: string, cause?: unknown) =>
    new BrowserSiteError("unreachable", `${url} could not be opened: ${reason}`, reason, { cause })
  try {
    requireBrowserAction(await engine.navigate(url), "Opening the page")
  } catch (error) {
    throw unreachable(error instanceof Error ? error.message : String(error), error)
  }
  const loaded = await engine.waitForLoad({ timeoutMs: LOAD_TIMEOUT_MS })
  if (!loaded.ok) throw unreachable("it did not finish loading")
  // A page that never falls quiet is read as it stands.
  await engine.waitForNetworkIdle({ timeoutMs: SETTLE_TIMEOUT_MS, idleMs: SETTLE_QUIET_MS })
  const page = await engine.getPage()
  if (!/^https?:/i.test(page.url)) throw unreachable("the browser showed an error page")
  const answer = (await engine.readNetwork()).findLast((entry) => samePageSafe(entry.url, page.url))
  const denied = answer?.status === 401 || answer?.status === 403
  if (answer && answer.status >= 400 && !(denied && mayDeny))
    throw unreachable(`the site answered ${answer.status}`)
  const { nodes, truncated } = await engine.snapshot({ includeText })
  return { ...page, nodes, truncated, denied }
}

function samePageSafe(left: string, right: string): boolean {
  return URL.canParse(left) && samePage(left, right)
}

/** The page is a sign-in page, or one that only a signed-in visitor gets to see. */
export function asksToSignIn(page: PageSeen): boolean {
  return (
    page.denied ||
    page.nodes.some((node) => node.secret) ||
    LOGIN_PATH.test(new URL(page.url).pathname)
  )
}

function offersSignIn(page: PageSeen): boolean {
  return page.nodes.some(
    (node) =>
      (node.role === "link" || node.role === "button") && SIGN_IN_LABEL.test(node.name.trim())
  )
}

/**
 * Check `site` with `engine`, already on its profile. `signedInUrl` is the page
 * the person was on when they said they were signed in.
 */
export async function checkSiteSignIn(
  site: BrowserSite,
  engine: BrowserEngine,
  backend: BrowserSiteBackend,
  signedInUrl?: string
): Promise<BrowserSiteCheck> {
  const { loginStartUrl, allowedDomains, readiness } = site.providerRef
  const ready = (url: string, proof: BrowserSiteReadiness["proof"]): BrowserSiteCheck => ({
    state: "ready",
    readiness: { backend, url: sitePageUrl(url), proof, checkedAt: new Date().toISOString() },
  })
  // What confirmed a sign-in in the other browser says nothing about this one.
  const known = readiness?.backend === backend ? readiness : undefined

  if (!loginStartUrl) {
    const page = await visitPage(engine, known?.url ?? `https://${allowedDomains[0]}/`)
    return coveringDomain(site, page.url) ? ready(page.url, "page") : { state: "moved" }
  }

  if (signedInUrl || known?.proof !== "page") {
    const page = await visitPage(engine, loginStartUrl, { mayDeny: true })
    if (
      coveringDomain(site, page.url) &&
      !samePage(page.url, loginStartUrl) &&
      !asksToSignIn(page) &&
      !offersSignIn(page)
    )
      return ready(page.url, "login-redirect")
    if (known?.proof === "login-redirect" && !signedInUrl) return { state: "signed-out" }
  }

  // Some sites show the login page to everyone. Then a page behind it has to open.
  const target = signedInUrl ? sitePageUrl(signedInUrl) : known?.url
  if (!target || !coveringDomain(site, target) || samePage(target, loginStartUrl))
    return { state: "signed-out" }
  const page = await visitPage(engine, target, { mayDeny: true })
  if (asksToSignIn(page) || offersSignIn(page)) return { state: "signed-out" }
  if (!coveringDomain(site, page.url)) return { state: "signed-out" }
  if (!signedInUrl && !samePage(page.url, target)) return { state: "moved" }
  return ready(page.url, "page")
}
