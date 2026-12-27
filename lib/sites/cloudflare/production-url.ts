/**
 * The address to show, open and hand to other features for a live Site.
 *
 * It used to be "the first Custom Domain, else workers.dev", whether or not
 * `workers.dev` was open. A Site published on routes alone was announced at an
 * address that had been switched off.
 */
import { routeProbeUrl } from "./entry-probe"

/** The ways into a Worker, reduced to what an address can be made from. */
export interface SiteEntryPoints {
  hostnames: readonly string[]
  routePatterns: readonly string[]
  /** Set only while `workers.dev` is open. */
  workersDevUrl?: string
}

/** `example.com/*`: the route is the whole host, so its root is the Site's. */
function wholeHost(pattern: string): string | undefined {
  return /^[^/*]+\/\*$/.test(pattern) ? pattern.slice(0, -2) : undefined
}

/**
 * The best address among the entries that are open, or `undefined` when none
 * names one place to go (only wildcard hosts).
 *
 * A route below the root (`example.com/api/*`) comes last: it is reachable, but
 * the rest of that host belongs to something else.
 */
export function productionUrlFor(entries: SiteEntryPoints): string | undefined {
  const [hostname] = entries.hostnames
  if (hostname) return `https://${hostname}`
  const host = entries.routePatterns.map(wholeHost).find(Boolean)
  if (host) return `https://${host}`
  if (entries.workersDevUrl) return entries.workersDevUrl
  return entries.routePatterns.map(routeProbeUrl).find(Boolean)
}
