/**
 * Reading a service on its website while its API cannot answer.
 *
 * A service may declare its website as another way to reach it (`kind: "browser"`).
 * The Host honours that for reads only. It names the page, lets the person pick
 * one of the websites they signed in to, and then opens and reads that page, on
 * the site's own profile. Nothing is clicked or typed. A change never comes
 * here: whether it was applied has to be known, and a page does not say.
 *
 * Which page answers an operation is the Host's table, not the plugin's, so a
 * plugin cannot name an address to open with somebody's sign-in.
 */

import { loggers } from "@cognia/logging"
import type { IntegrationActionJob } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { wrapUntrustedContent } from "@cognia/plugin-contract/lib/web/untrusted-content"

import { readPageText } from "@/lib/browser/page-text"
import { asksToSignIn, visitPage } from "@/lib/browser/site-check"
import { holdReadySite } from "@/lib/browser/site-session"
import { browserSiteName, coveringDomain, listBrowserSites } from "@/lib/db/browser-sites"
import { listServiceConnections } from "@/lib/db/external-services"
import { getIntegrationAccount, listIntegrationAudit } from "@/lib/db/integrations"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { capturedTurnOf } from "@/lib/policy/action-review/captured-turns"
import { getExternalCapability, listExternalServices } from "./catalog"
import { resolveCapabilityRoute } from "./routing"

/** How long the person has to pick a website. */
export const WEBSITE_READ_ASK_MS = 5 * 60_000
/** The budget of a tool call that may ask, then open and read a page. */
export const WEBSITE_READ_TOOL_TIMEOUT_MS = WEBSITE_READ_ASK_MS + 2 * 60_000

const MAX_NODES = 2000
const GITHUB_API = "https://api.github.com"

interface ReadPage {
  url: string
  /** Where the page may end up: GitHub sends the address of an issue on to its pull request. */
  lands: RegExp
}

/** `value` as part of a path, or null when it would climb out of the one before it. */
function pathOf(value: unknown): string | null {
  const parts = String(value ?? "").split("/")
  return parts.some((part) => part === "" || part === "." || part === "..")
    ? null
    : parts.map(encodeURIComponent).join("/")
}

function githubRepo(args: Record<string, unknown>): string | null {
  const name = pathOf(args.repoFullName)
  return name?.split("/").length === 2 ? `https://github.com/${name}` : null
}

function githubItem(
  args: Record<string, unknown>,
  kind: "issues" | "pull",
  number: unknown
): ReadPage | null {
  const repo = githubRepo(args)
  if (!repo || !Number.isSafeInteger(number) || Number(number) < 1) return null
  return { url: `${repo}/${kind}/${number}`, lands: new RegExp(`/(issues|pull)/${number}/?$`) }
}

/** The page that shows what an operation returns. An operation that is not here has none. */
const PAGES: Record<string, (args: Record<string, unknown>) => ReadPage | null> = {
  "github.getIssue": (args) => githubItem(args, "issues", args.issueNumber),
  "github.listIssueComments": (args) => githubItem(args, "issues", args.issueNumber),
  "github.getPullRequest": (args) => githubItem(args, "pull", args.prNumber),
  "github.getCommitStatus": (args) => {
    const repo = githubRepo(args)
    const ref = pathOf(args.ref)
    return repo && ref ? { url: `${repo}/commits/${ref}`, lands: /\/commits\// } : null
  },
  "github.searchIssues": (args) => {
    const repo = githubRepo(args)
    if (!repo || !args.query) return null
    const query = new URLSearchParams({ q: String(args.query) })
    return { url: `${repo}/issues?${query}`, lands: /\/(issues|pulls)\/?$/ }
  },
}

export interface WebsiteReadInput {
  pluginId: string
  integrationId: string
  actionId: string
  accountId: string
  args: Record<string, unknown>
  /** What the API did: no usable connection, or the read that failed. */
  failure: "connection-unavailable" | IntegrationActionJob
  sessionId?: string
  signal?: AbortSignal
}

export interface WebsiteRead {
  source: "website"
  website: string
  url: string
  title: string
  /** The text of the page, framed as somebody else's words. */
  text: string
  truncated: boolean
  note: string
}

export type WebsiteReadOutcome =
  | { status: "read"; result: WebsiteRead }
  /** Not read. `reason` says why, and is absent when this is no case for a website at all. */
  | { status: "not-read"; reason?: string }

const NO_CASE: WebsiteReadOutcome = { status: "not-read" }

/** Read on the service's website what its API could not return. The person decides each time. */
export async function readOnWebsite(input: WebsiteReadInput): Promise<WebsiteReadOutcome> {
  const route = websiteRoute(input)
  const page = route && PAGES[route.operationId]?.(input.args)
  if (!route || !page) return NO_CASE
  const unavailable =
    input.failure === "connection-unavailable"
      ? !(await pausedByPerson(input))
      : await refusedByService(input.failure)
  if (!unavailable || (await isSelfHosted(input))) return NO_CASE
  // A scheduled task, a Bot or an IM thread runs for somebody who is not at this computer.
  if (!input.sessionId || capturedTurnOf(input.sessionId)) return NO_CASE

  const { label } = route
  const host = new URL(page.url).host
  const sites = (await listBrowserSites()).filter(
    (site) => site.status === "connected" && coveringDomain(site, page.url)
  )
  if (sites.length === 0)
    return {
      status: "not-read",
      reason:
        `${label} could be read on ${host} instead, but no website for ${host} is connected and ` +
        `signed in. The person can connect one under Settings, External services.`,
    }

  const chosen = await pickSite(sites, label, page.url, input.sessionId, input.signal)
  if (!chosen)
    return { status: "not-read", reason: `The person did not choose to read it on ${host}.` }
  // The plugin may have been switched off while the question was open.
  if (route.resolve(true).status !== "resolved") return NO_CASE

  const website = browserSiteName(chosen)
  try {
    const session = await holdReadySite(chosen.id, "read")
    try {
      const seen = await visitPage(session.engine, page.url, { mayDeny: true, includeText: true })
      const { pathname } = new URL(seen.url)
      if (!page.lands.test(pathname)) {
        const why = asksToSignIn(seen) ? "asks to sign in" : `shows ${seen.url} instead`
        return { status: "not-read", reason: `"${website}" ${why}.` }
      }
      const { text, truncated } = readPageText(seen, MAX_NODES)
      return {
        status: "read",
        result: {
          source: "website",
          website,
          url: seen.url,
          title: seen.title,
          text: wrapUntrustedContent(text),
          truncated,
          note:
            `The ${label} API could not answer, so the person let you read this page through their ` +
            `website "${website}". It is the text of the page, not the API's data, and may show ` +
            `only part of it. Nothing was changed, and changes cannot be made this way.`,
        },
      }
    } finally {
      await session.release()
    }
  } catch (error) {
    loggers.plugin.warn("a website could not stand in for an API read", {
      pluginId: input.pluginId,
      actionId: input.actionId,
      error,
    })
    return {
      status: "not-read",
      reason: `"${website}" could not be read: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** The declared website of a service whose API is this integration, when this is a read. */
function websiteRoute({ pluginId, integrationId, actionId }: WebsiteReadInput) {
  for (const { definition } of listExternalServices(pluginId)) {
    const apis = definition.providers.filter(
      (provider) => provider.kind === "integration" && provider.contributionId === integrationId
    )
    const capability = apis
      .map(({ id }) =>
        getExternalCapability({
          pluginId,
          serviceId: definition.id,
          providerId: id,
          capabilityId: actionId,
        })
      )
      .find((entry) => entry)
    const operationId = capability?.operationId
    if (!operationId || capability.risk !== "read") continue
    const resolve = (browserFallbackConfirmed: boolean) =>
      resolveCapabilityRoute({
        pluginId,
        serviceId: definition.id,
        operationId,
        surface: "chat",
        unavailableProviderIds: definition.providers
          .filter(({ kind }) => kind !== "browser")
          .map(({ id }) => id),
        browserFallbackConfirmed,
      })
    const route = resolve(false)
    if (route.status !== "confirmation-required") continue
    const website = getExternalCapability({
      pluginId,
      serviceId: definition.id,
      providerId: route.providerId,
      capabilityId: route.capabilityId,
    })
    if (website?.risk === "read") return { operationId, label: definition.label, resolve }
  }
  return null
}

/**
 * Whether the service turned the read away for now or for this account: it
 * answered 401, 403, 429 or a server error, or the job waits for its limit.
 * Any other answer is the answer, and a website would only give it again.
 */
async function refusedByService(job: IntegrationActionJob): Promise<boolean> {
  if (job.status !== "retry_wait" && job.status !== "failed" && job.status !== "deadlettered")
    return false
  const failure = (await listIntegrationAudit()).find(
    ({ outcome, detail }) => outcome === "failed" && detail?.jobId === job.id
  )
  // Waiting for a limit is no failure, so it is not in the audit log.
  if (!failure) return job.status === "retry_wait"
  const status = failure.detail?.status
  return typeof status === "number" && ([401, 403, 429].includes(status) || status >= 500)
}

/** A service that the person paused is not to be reached another way. */
async function pausedByPerson({ pluginId, accountId }: WebsiteReadInput): Promise<boolean> {
  return (await listServiceConnections({ pluginId })).some(
    ({ status, providerRef }) =>
      status === "suspended" &&
      providerRef.kind === "integration" &&
      providerRef.accountId === accountId
  )
}

/** The pages above are github.com's. An account on a server of its own has other ones. */
async function isSelfHosted({ pluginId, accountId }: WebsiteReadInput): Promise<boolean> {
  const account = await getIntegrationAccount(pluginId, accountId)
  if (!account) return false
  const { integrationApiBaseUrl } = await import("@/lib/integrations/action-runner")
  const api = await integrationApiBaseUrl(account)
  return api !== undefined && new URL(api).origin !== GITHUB_API
}

async function pickSite(
  sites: Awaited<ReturnType<typeof listBrowserSites>>,
  service: string,
  url: string,
  sessionId: string,
  signal: AbortSignal | undefined
) {
  const [t, { useAskUserStore }, { whilePersonAsked }] = await Promise.all([
    getRuntimeTranslator("settings.externalServices.website.readInstead"),
    import("@/stores/agent/ask-user-store"),
    import("@/lib/automation/ask-person"),
  ])
  const expiry = AbortSignal.timeout(WEBSITE_READ_ASK_MS)
  const answer = await whilePersonAsked(sessionId, () =>
    useAskUserStore.getState().enqueue(
      {
        question: t("question", { service, url }),
        options: sites.map((site) => ({
          value: site.id,
          label: t("option", {
            name: browserSiteName(site),
            domains: site.providerRef.allowedDomains.join(", "),
          }),
        })),
        multiSelect: false,
        allowText: false,
      },
      sessionId,
      signal ? AbortSignal.any([signal, expiry]) : expiry
    )
  )
  return answer.cancelled ? undefined : sites.find((site) => site.id === answer.selected[0])
}
