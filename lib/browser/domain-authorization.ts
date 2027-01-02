/**
 * "Is this URL's domain authorized to run in the cloud browser?"
 *
 * `routeEngine` has always taken a `domainAuthorized` flag and has never been
 * given one: both production callers passed a bare URL, so the
 * `tier === "public" && domainAuthorized === true` arm could not fire. That arm
 * is the only door to remote Chromium for a public site, so a user who granted
 * a domain in Settings got nothing for it.
 *
 * Two things make this awkward, and both are handled here rather than at the
 * call sites:
 *
 * 1. `routeEngine` is synchronous while grants live in Dexie. A snapshot keeps
 *    the read synchronous. `primeBrowserDomainGrants` reads it once AND starts
 *    a Dexie `liveQuery` subscription (ADR-0201), so a grant made or revoked in
 *    Settings takes effect on the very next tool call instead of after a
 *    plugin reload.
 * 2. Grants are stored per workspace. A project's grant says that the cloud
 *    browser may open the domain, whichever project made it, so a lookup with
 *    no workspace reads the union. A connected website keeps its grants under
 *    a workspace id of its own, and those say something else: what that site's
 *    own profile may open. They never authorize another browser, so they are
 *    left out. What a site adds is a route to its profile, for the chats of its
 *    project ({@link isRoutedToBrowserSite}), until it is paused.
 */

import Dexie from "dexie"

import { listAllBrowserDomainGrants, normalizeBrowserGrantDomain } from "@/lib/db/browser-profiles"
import {
  coveringDomain,
  domainCovers,
  isBrowserSiteWorkspace,
  listBrowserSites,
  type BrowserSite,
} from "@/lib/db/browser-sites"

/** domain -> the workspaces that granted it. */
let snapshot = new Map<string, Set<string>>()
/** Websites that a project uses in chat. */
let chatSites: BrowserSite[] = []

/** Replace the warmed snapshot. Returns the domains it now holds. */
export function setBrowserDomainGrantSnapshot(
  grants: readonly { workspaceId: string; domain: string }[]
): string[] {
  const next = new Map<string, Set<string>>()
  for (const grant of grants) {
    if (isBrowserSiteWorkspace(grant.workspaceId)) continue
    const existing = next.get(grant.domain)
    if (existing) existing.add(grant.workspaceId)
    else next.set(grant.domain, new Set([grant.workspaceId]))
  }
  snapshot = next
  return [...next.keys()]
}

/**
 * A paused site offers no route. One that is not signed in still does, and
 * using it says which step is missing. Opening the domain in the general browser
 * instead would act as someone else without anyone choosing that.
 */
export function setBrowserSiteSnapshot(sites: readonly BrowserSite[]): void {
  chatSites = sites.filter(
    (site) =>
      site.status !== "suspended" &&
      site.providerRef.projectId !== undefined &&
      site.enabledSurfaces.includes("chat")
  )
}

async function readAuthorization() {
  const [grants, sites] = await Promise.all([listAllBrowserDomainGrants(), listBrowserSites()])
  return { grants, sites }
}

/** The live subscription, while one is running. */
let watcher: { unsubscribe(): void } | null = null

/**
 * Keep the snapshot in step with Dexie. Idempotent: a second call while the
 * subscription runs is a no-op. A read error clears the snapshot (authorize
 * nothing — the safe direction) and drops the subscription so the next
 * `primeBrowserDomainGrants` can start a fresh one.
 */
export function watchBrowserDomainGrants(): () => void {
  if (!watcher) {
    try {
      // `Dexie.liveQuery`, not a named import: dexie's CJS build makes
      // `liveQuery` non-enumerable under SWC's interop (see lib/db/outbound-jobs.ts).
      const subscription = Dexie.liveQuery(readAuthorization).subscribe({
        next: ({ grants, sites }) => {
          setBrowserDomainGrantSnapshot(grants)
          setBrowserSiteSnapshot(sites)
        },
        error: () => {
          setBrowserDomainGrantSnapshot([])
          setBrowserSiteSnapshot([])
          stopWatchingBrowserDomainGrants()
        },
      })
      watcher = subscription
    } catch {
      watcher = null
    }
  }
  return stopWatchingBrowserDomainGrants
}

/** Stop the live subscription (the snapshot keeps its last value). */
export function stopWatchingBrowserDomainGrants(): void {
  const current = watcher
  watcher = null
  current?.unsubscribe()
}

/**
 * Read every grant from Dexie into the snapshot and make sure the live
 * subscription is running. Safe to call repeatedly.
 */
export async function primeBrowserDomainGrants(): Promise<string[]> {
  let domains: string[]
  try {
    const { grants, sites } = await readAuthorization()
    domains = setBrowserDomainGrantSnapshot(grants)
    setBrowserSiteSnapshot(sites)
  } catch {
    // No database (headless / first paint): nothing is authorized, which is
    // the safe direction — an un-authorized public site is never sent to a
    // shared cloud browser.
    setBrowserSiteSnapshot([])
    return setBrowserDomainGrantSnapshot([])
  }
  watchBrowserDomainGrants()
  return domains
}

/**
 * Whether `url`'s host is covered by a grant. A grant on `example.com` covers
 * its subdomains, matching how the runtime's own network policy reads it; an
 * unrelated host that merely *ends with* the same text (`notexample.com`) does
 * not.
 */
export function isBrowserDomainAuthorized(url: string, workspaceId?: string): boolean {
  let host: string
  try {
    host = normalizeBrowserGrantDomain(url)
  } catch {
    // Not a public DNS host (localhost, an IP, a bare path): never authorized,
    // and never needs to be — those stay on the embedded engine.
    return false
  }
  for (const [domain, workspaces] of snapshot) {
    if (!domain.includes(".") || (workspaceId !== undefined && !workspaces.has(workspaceId)))
      continue
    if (domainCovers(domain, host)) return true
  }
  return false
}

/**
 * Whether some project's chats open `url` on a connected website's own profile.
 * Which project a chat belongs to is not known synchronously: a yes only means
 * that the site engine has to look.
 */
export function isRoutedToBrowserSite(url: string): boolean {
  return chatSites.some((site) => coveringDomain(site, url) !== null)
}

/** Test seam: drop the warmed snapshot. */
export function __resetBrowserDomainGrantsForTests(): void {
  stopWatchingBrowserDomainGrants()
  snapshot = new Map()
  chatSites = []
}
