/**
 * Websites a person connected, each with a browser profile of its own.
 *
 * A site is three kinds of rows: the connection, the profile that holds its
 * sign-in, and one grant per domain under the site's own workspace id. They are
 * only ever written or removed together, in one transaction, so a failed step
 * leaves none of them behind.
 *
 * A site is identified by its connection id. Its name is what the person typed
 * and two sites may share it. Rows from before ids were random can also share a
 * `serviceId` (`website:<slug>`, empty for a name with no Latin letters); nothing
 * groups sites by it, so they stay separate without being rewritten.
 */

import type {
  BrowserSiteReadiness,
  ServiceConnection,
  ServiceConnectionStatus,
} from "@cognia/plugin-contract/types/external-service"

import {
  browserDomainGrantRow,
  normalizeBrowserGrantDomain,
  type BrowserProfileDataHome,
  type BrowserProfileRow,
} from "./browser-profiles"
import { getDb } from "./schema"

const SITE_WORKSPACE_PREFIX = "external-service:"

export type BrowserSite = ServiceConnection & {
  providerRef: Extract<ServiceConnection["providerRef"], { kind: "browser" }>
}

export type BrowserSiteErrorCode =
  | "name-required"
  | "domain-required"
  | "domain-invalid"
  | "login-invalid"
  | "login-outside-domains"
  | "not-found"
  | "project-conflict"
  | "profile-taken"
  | "paused"
  | "sign-in-needed"
  | "check-needed"
  | "page-changed"
  | "signed-in-elsewhere"
  | "unreachable"
  | "busy"
  | "no-browser"
  | "approval-needed"
  | "left-domains"
  | "uploads-off"
  | "data-in-use"
  | "data-unreachable"

/** A refusal with a code the settings page translates. `detail` is the name or value it is about. */
export class BrowserSiteError extends Error {
  constructor(
    readonly code: BrowserSiteErrorCode,
    message: string,
    readonly detail = "",
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = "BrowserSiteError"
  }
}

export function isBrowserSite(row: ServiceConnection): row is BrowserSite {
  return row.providerRef.kind === "browser"
}

export function browserSiteName(site: BrowserSite): string {
  return site.accountLabel?.trim() || site.providerRef.allowedDomains[0] || site.id
}

/** The workspace id a site's own grants and profile are stored under. */
export function browserSiteWorkspaceId(connectionId: string): string {
  return `${SITE_WORKSPACE_PREFIX}${connectionId}`
}

/** Whether a grant or profile belongs to a site rather than to a project. */
export function isBrowserSiteWorkspace(workspaceId: string): boolean {
  return workspaceId.startsWith(SITE_WORKSPACE_PREFIX)
}

/** A domain covers itself and its subdomains, as the browser runtime reads a grant. */
export function domainCovers(domain: string, host: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

function hostOf(url: string): string | null {
  try {
    return normalizeBrowserGrantDomain(url)
  } catch {
    return null
  }
}

/** The domain of `site` that covers `url`, or null. */
export function coveringDomain(
  site: { providerRef: { allowedDomains: readonly string[] } },
  url: string
): string | null {
  const host = hostOf(url)
  if (!host) return null
  return (
    site.providerRef.allowedDomains
      .filter((domain) => domainCovers(domain, host))
      .sort((left, right) => right.length - left.length)[0] ?? null
  )
}

export async function listBrowserSites(): Promise<BrowserSite[]> {
  const rows = (await getDb().serviceConnections.toArray()).filter(isBrowserSite)
  return rows.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
}

export async function getBrowserSite(id: string): Promise<BrowserSite | undefined> {
  const row = await getDb().serviceConnections.get(id)
  return row && isBrowserSite(row) ? row : undefined
}

function siteTables() {
  const db = getDb()
  return [
    db.serviceConnections,
    db.capabilityGrants,
    db.browserProfiles,
    db.browserDomainGrants,
  ] as const
}

/** Change one site from its stored row, never from a copy a caller is holding. */
async function changeSite(
  id: string,
  change: (site: BrowserSite, others: BrowserSite[]) => Partial<BrowserSite["providerRef"]>,
  status?: Exclude<ServiceConnectionStatus, "suspended">
): Promise<BrowserSite> {
  const db = getDb()
  return db.transaction("rw", db.serviceConnections, async () => {
    const sites = await listBrowserSites()
    const site = sites.find((row) => row.id === id)
    if (!site) throw new BrowserSiteError("not-found", "This website is no longer connected.", id)
    const row: BrowserSite = {
      ...site,
      // A paused site stays paused. What is learned about it counts once it resumes.
      ...(status
        ? site.status === "suspended"
          ? { suspendedFromStatus: status }
          : { status }
        : {}),
      providerRef: {
        ...site.providerRef,
        ...change(
          site,
          sites.filter((other) => other.id !== id)
        ),
      },
      updatedAt: new Date().toISOString(),
    }
    await db.serviceConnections.put(row)
    return row
  })
}

function assertProjectFree(
  projectId: string,
  domains: readonly string[],
  others: BrowserSite[]
): void {
  const conflict = others.find(
    ({ providerRef }) =>
      providerRef.projectId === projectId &&
      providerRef.allowedDomains.some((theirs) =>
        domains.some((ours) => domainCovers(theirs, ours) || domainCovers(ours, theirs))
      )
  )
  if (!conflict) return
  const name = browserSiteName(conflict)
  throw new BrowserSiteError(
    "project-conflict",
    `"${name}" already covers this domain in the same workspace. Take it out of the workspace first.`,
    name
  )
}

export interface CreateBrowserSiteInput {
  name: string
  domains: string[]
  runtimeTargetId: string
  loginStartUrl?: string
  allowUploads: boolean
  projectId?: string
  /** Browser data kept from a removed site, to sign in with again. */
  keptProfileId?: string
}

/** Write a site's profile, domain grants and connection, or none of them. */
export async function createBrowserSite(input: CreateBrowserSiteInput): Promise<BrowserSite> {
  const db = getDb()
  const id = `browser:${crypto.randomUUID()}`
  const workspaceId = browserSiteWorkspaceId(id)
  const now = new Date()
  return db.transaction("rw", [...siteTables()], async () => {
    if (input.projectId) assertProjectFree(input.projectId, input.domains, await listBrowserSites())
    const kept = input.keptProfileId ? await db.browserProfiles.get(input.keptProfileId) : undefined
    if (input.keptProfileId && (!kept || !(await isKeptProfile(kept))))
      throw new BrowserSiteError("profile-taken", "This browser data is no longer available.")
    const profile: BrowserProfileRow = {
      ...(kept ?? { id: crypto.randomUUID(), createdAt: now.getTime() }),
      workspaceId,
      name: input.name,
      updatedAt: now.getTime(),
    }
    await db.browserProfiles.put(profile)
    await db.browserDomainGrants.bulkPut(
      input.domains.map((domain) => browserDomainGrantRow(workspaceId, domain, now.getTime()))
    )
    const site: BrowserSite = {
      id,
      pluginId: "user",
      serviceId: `website:${id.slice("browser:".length)}`,
      providerId: "browser",
      runtimeTargetId: input.runtimeTargetId,
      accountLabel: input.name,
      status: input.loginStartUrl ? "needs-auth" : "pending",
      providerFingerprint: `browser:${input.domains.join(",")}`,
      providerRef: {
        kind: "browser",
        profileId: profile.id,
        workspaceId,
        allowedDomains: input.domains,
        allowUploads: input.allowUploads,
        ...(input.loginStartUrl ? { loginStartUrl: input.loginStartUrl } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
      },
      enabledSurfaces: ["chat", "workflow"],
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }
    await db.serviceConnections.add(site)
    return site
  })
}

/** Choose the project whose chats and workflows use the site, or none. */
export function setBrowserSiteProject(
  id: string,
  projectId: string | undefined
): Promise<BrowserSite> {
  return changeSite(id, (site, others) => {
    if (projectId) assertProjectFree(projectId, site.providerRef.allowedDomains, others)
    return { projectId }
  })
}

/** Change what the person entered for a site. Its profile, and so its sign-in, stays. */
export async function updateBrowserSite(
  id: string,
  input: Pick<CreateBrowserSiteInput, "name" | "domains" | "loginStartUrl" | "allowUploads">
): Promise<BrowserSite> {
  const db = getDb()
  const { name, domains, loginStartUrl, allowUploads } = input
  return db.transaction("rw", [...siteTables()], async () => {
    const before = await changeSite(id, (site, others) => {
      if (site.providerRef.projectId) assertProjectFree(site.providerRef.projectId, domains, others)
      return {}
    })
    const { readiness, loginStartUrl: oldLogin, ...ref } = before.providerRef
    // What proved the sign-in counts only for the address it was seen on.
    const proven =
      readiness &&
      oldLogin === loginStartUrl &&
      coveringDomain({ providerRef: { allowedDomains: domains } }, readiness.url)
    const site: BrowserSite = {
      ...before,
      accountLabel: name,
      providerFingerprint: `browser:${domains.join(",")}`,
      providerRef: {
        ...ref,
        allowedDomains: domains,
        allowUploads,
        ...(loginStartUrl ? { loginStartUrl } : {}),
        ...(proven ? { readiness } : {}),
      },
    }
    if (!proven) {
      const status = loginStartUrl ? "needs-auth" : "pending"
      if (site.status === "suspended") site.suspendedFromStatus = status
      else site.status = status
    }
    await db.serviceConnections.put(site)
    await db.browserProfiles.update(ref.profileId, { name, updatedAt: Date.now() })
    await db.browserDomainGrants.where("workspaceId").equals(ref.workspaceId).delete()
    await db.browserDomainGrants.bulkPut(
      domains.map((domain) => browserDomainGrantRow(ref.workspaceId, domain, Date.now()))
    )
    return site
  })
}

/** What a check saw. Only `ready` makes a site usable. */
export type BrowserSiteCheck =
  { state: "ready"; readiness: BrowserSiteReadiness } | { state: "signed-out" } | { state: "moved" }

export function recordBrowserSiteCheck(id: string, check: BrowserSiteCheck): Promise<BrowserSite> {
  return changeSite(
    id,
    () => (check.state === "ready" ? { readiness: check.readiness } : {}),
    check.state === "ready" ? "connected" : check.state === "moved" ? "degraded" : "needs-auth"
  )
}

/**
 * Remove a site's connection, grants and permissions, and its profile row unless
 * the browser data is being kept. Nothing of any other connection is touched.
 */
export async function removeBrowserSiteRows(id: string, keepData: boolean): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [...siteTables()], async () => {
    const site = await getBrowserSite(id)
    if (!site) return
    await db.browserDomainGrants.where("workspaceId").equals(site.providerRef.workspaceId).delete()
    await db.capabilityGrants.where("connectionId").equals(id).delete()
    await db.serviceConnections.delete(id)
    if (!keepData) await db.browserProfiles.delete(site.providerRef.profileId)
  })
}

async function isKeptProfile(profile: BrowserProfileRow): Promise<boolean> {
  if (!isBrowserSiteWorkspace(profile.workspaceId)) return false
  return !(await listBrowserSites()).some((site) => site.providerRef.profileId === profile.id)
}

/**
 * Site profiles with no site: kept on purpose when a site was removed, or left
 * by a connection that failed halfway before the three writes were one.
 */
export async function listKeptBrowserProfiles(): Promise<BrowserProfileRow[]> {
  const db = getDb()
  return db.transaction("r", db.browserProfiles, db.serviceConnections, async () => {
    const used = new Set((await listBrowserSites()).map((site) => site.providerRef.profileId))
    const profiles = await db.browserProfiles
      .where("workspaceId")
      .startsWith(SITE_WORKSPACE_PREFIX)
      .toArray()
    return profiles.filter((profile) => !used.has(profile.id))
  })
}

/** Forget a kept profile and any grant a failed connection left under its workspace. */
export async function deleteKeptBrowserProfile(profileId: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [...siteTables()], async () => {
    const profile = await db.browserProfiles.get(profileId)
    if (!profile || !(await isKeptProfile(profile))) return
    await db.browserDomainGrants.where("workspaceId").equals(profile.workspaceId).delete()
    await db.browserProfiles.delete(profileId)
  })
}

/** Note where a profile keeps data, so that removing it can erase every copy. */
export async function recordBrowserProfileHome(
  profileId: string,
  home: BrowserProfileDataHome
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.browserProfiles, async () => {
    const profile = await db.browserProfiles.get(profileId)
    if (!profile)
      throw new BrowserSiteError("not-found", "This website's browser data is no longer here.")
    const homes = profile.dataHomes ?? []
    const known = homes.some(
      (entry) => entry.backend === home.backend && entry.workspaceId === home.workspaceId
    )
    await db.browserProfiles.update(profileId, {
      lastUsedAt: Date.now(),
      ...(known ? {} : { dataHomes: [...homes, home] }),
    })
  })
}

/**
 * The site a project uses for `url`, whatever state it is in. Two sites of one
 * project never cover the same host (`assertProjectFree`), so there is one.
 */
export async function findProjectBrowserSite(
  projectId: string | undefined,
  url: string
): Promise<BrowserSite | undefined> {
  if (!projectId) return undefined
  return (await listBrowserSites()).find(
    (site) => site.providerRef.projectId === projectId && coveringDomain(site, url) !== null
  )
}

/** Projects that may reach one of `domains` without this site. */
export async function listIndependentGrants(
  domains: readonly string[]
): Promise<{ workspaceId: string; domain: string }[]> {
  const grants = await getDb().browserDomainGrants.toArray()
  return grants
    .filter(
      (grant) =>
        !isBrowserSiteWorkspace(grant.workspaceId) &&
        domains.some(
          (domain) => domainCovers(grant.domain, domain) || domainCovers(domain, grant.domain)
        )
    )
    .map(({ workspaceId, domain }) => ({ workspaceId, domain }))
}
