/**
 * Websites a person connects by hand, from the first form to removal.
 *
 * Connecting writes a profile, domain grants and a connection
 * (`lib/db/browser-sites.ts`). The person then signs in inside that profile's
 * own browser. Cognia never handles the password. A check that reopens the
 * profile decides whether the site is usable (`lib/browser/site-check.ts`).
 */

import type { Transport } from "@/lib/tauri/transport-types"
import { closeSiteSession, eraseSiteProfileData } from "@/lib/browser/site-session"
import { normalizeBrowserGrantDomain } from "@/lib/db/browser-profiles"
import {
  BrowserSiteError,
  createBrowserSite,
  deleteKeptBrowserProfile,
  domainCovers,
  getBrowserSite,
  removeBrowserSiteRows,
  updateBrowserSite,
  type BrowserSite,
} from "@/lib/db/browser-sites"
import { updateServiceConnectionStatus } from "@/lib/db/external-services"

/** What the person enters about a website. */
export interface BrowserSiteDetails {
  name: string
  domains: string[]
  loginStartUrl?: string
  allowUploads?: boolean
}

export interface ConnectBrowserSiteInput extends BrowserSiteDetails {
  runtimeTargetId: string
  projectId?: string
  /** Browser data kept from a website that was removed, to go on with its sign-in. */
  keptProfileId?: string
}

function normalizeDomains(domains: string[]): string[] {
  const normalized = new Set<string>()
  for (const entry of domains.map((domain) => domain.trim()).filter(Boolean)) {
    try {
      normalized.add(normalizeBrowserGrantDomain(entry))
    } catch (cause) {
      throw new BrowserSiteError(
        "domain-invalid",
        `"${entry}" is not a public domain name.`,
        entry,
        { cause }
      )
    }
  }
  if (normalized.size === 0)
    throw new BrowserSiteError("domain-required", "A website needs at least one domain.")
  return [...normalized]
}

function normalizeLoginUrl(input: string | undefined, domains: string[]): string | undefined {
  const text = input?.trim()
  if (!text) return undefined
  const url = URL.canParse(text) ? new URL(text) : null
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new BrowserSiteError("login-invalid", `"${text}" is not a web address.`, text)
  const host = url.hostname.toLowerCase().replace(/\.$/, "")
  if (!domains.some((domain) => domainCovers(domain, host)))
    throw new BrowserSiteError(
      "login-outside-domains",
      `The sign-in address is on ${host}, which is not one of the allowed domains.`,
      host
    )
  return url.href
}

function normalizeDetails(input: BrowserSiteDetails) {
  const name = input.name.trim()
  if (!name) throw new BrowserSiteError("name-required", "A website needs a name.")
  const domains = normalizeDomains(input.domains)
  return {
    name,
    domains,
    loginStartUrl: normalizeLoginUrl(input.loginStartUrl, domains),
    allowUploads: input.allowUploads ?? false,
  }
}

/** Connect a website: its profile, grants and connection are all written, or none are. */
export async function connectBrowserSite(input: ConnectBrowserSiteInput): Promise<BrowserSite> {
  return createBrowserSite({
    ...normalizeDetails(input),
    runtimeTargetId: input.runtimeTargetId,
    projectId: input.projectId,
    keptProfileId: input.keptProfileId,
  })
}

/**
 * Change a website's name, domains, sign-in address or upload switch. Its
 * browser closes, because an open one keeps the domains it was opened with.
 */
export async function editBrowserSite(
  connectionId: string,
  input: BrowserSiteDetails
): Promise<BrowserSite> {
  const site = await updateBrowserSite(connectionId, normalizeDetails(input))
  await closeSiteSession(connectionId)
  return site
}

/**
 * Pause or resume a website. Pausing withdraws its route from chats and
 * workflows and closes its browser. Resuming asks for a check again before use.
 */
export async function setBrowserSitePaused(connectionId: string, paused: boolean): Promise<void> {
  await updateServiceConnectionStatus(connectionId, paused ? "suspended" : "resume")
  await closeSiteSession(connectionId)
}

/**
 * Remove a website with its grants and permissions. Its browser data is erased
 * first, or kept as a profile that a later website can take over. When a copy of
 * the data cannot be erased, nothing is removed and the error says why.
 */
export async function removeBrowserSite(
  connectionId: string,
  options: { keepData: boolean; caller?: Pick<Transport, "call"> }
): Promise<void> {
  const site = await getBrowserSite(connectionId)
  if (!site) return
  await closeSiteSession(connectionId)
  if (!options.keepData) await eraseSiteProfileData(site.providerRef.profileId, options.caller)
  await removeBrowserSiteRows(connectionId, options.keepData)
}

/** Erase browser data that was kept from a removed website. */
export async function deleteKeptBrowserData(
  profileId: string,
  caller?: Pick<Transport, "call">
): Promise<void> {
  await eraseSiteProfileData(profileId, caller)
  await deleteKeptBrowserProfile(profileId)
}
