/**
 * Repository webhooks for GitHub personal-access-token accounts.
 *
 * A GitHub App has one webhook, configured through `PATCH /app/hook/config`
 * (`github-webhook.ts`). A PAT has no App, so its events arrive only through a
 * per-repository hook (`/repos/{owner}/{repo}/hooks`). Without this module a PAT
 * user had to find the ingress URL and secret in the hub and paste them into
 * each repository's settings page by hand, with nothing in the app saying so.
 *
 * A hook asks for what the account's subscriptions on the repository need. The
 * host keeps note of the hooks it created and the events it put on them, so an
 * event nobody needs any more goes and one somebody else added stays.
 *
 * One ingress endpoint, one secret, per account: every repository hook of the
 * account signs with the same secret, so this reads the endpoint's current
 * secret rather than minting a new one. Rotating it here would silently break
 * every other repository already delivering to the endpoint.
 *
 * The request is host-owned and does not go through the plugin PII gate: its
 * body is the user's own webhook secret going to the user's own GitHub, which
 * the gate would (correctly, for plugin traffic) refuse as a secret.
 */

import {
  admitPersonalCredential,
  LOCAL_PERSON,
  PersonalCredentialRefusedError,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import type {
  IntegrationAccount,
  IntegrationSubscription,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import type { GithubRepoWebhook, IntegrationAccountRow } from "@/lib/db/integration-types"
import { getIntegrationAccount, listIntegrationSubscriptions } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import { integrationApiBaseUrl } from "./action-runner"
import { neededRepositoryEvents } from "./github-event-needs"
import { isPubliclyDeliverableUrl } from "./webhook-url"

/** Event families a repository hook can carry; App lifecycle events are not among them. */
const APP_ONLY_EVENT_PREFIXES = ["installation", "github_app_authorization"]

interface RepoHook {
  id: number
  events?: string[]
  config?: { url?: string }
}

export interface GithubRepoWebhookDeps {
  request<T>(
    account: IntegrationAccount,
    path: string,
    init?: { method?: string; body?: Record<string, unknown> }
  ): Promise<{ status: number; data: T }>
  loadSecret(handle: string): Promise<string | null>
  listSubscriptions(account: IntegrationAccount): Promise<IntegrationSubscription[]>
  /** Which of these webhook events something other than a subscription listens to. */
  stillNeeded(
    account: IntegrationAccount,
    repoFullName: string,
    events: string[]
  ): Promise<Set<string>>
}

async function hostRequest<T>(
  account: IntegrationAccount,
  path: string,
  init: { method?: string; body?: Record<string, unknown> } = {},
  credentialContext?: PersonalCredentialContext
): Promise<{ status: number; data: T }> {
  const admission = await admitPersonalCredential(credentialContext, {
    source: "github-user",
    person: LOCAL_PERSON,
  })
  if (!admission.ok) throw new PersonalCredentialRefusedError(admission)
  const provider = getProvider(account.providerId)
  if (!provider?.resolveRequestCredential) {
    throw new Error(`Auth provider "${account.providerId}" cannot resolve a credential`)
  }
  const base = (await integrationApiBaseUrl(account)) ?? "https://api.github.com"
  const credential = await provider.resolveRequestCredential(account.authSessionId, {
    connectorAccountId: account.id,
    origin: new URL(base).origin,
  })
  const response = await proxyFetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${credential.accessToken}`,
      "x-github-api-version": "2022-11-28",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  })
  const contentType = response.headers.get("content-type") ?? ""
  const data = contentType.includes("application/json")
    ? ((await response.json()) as T)
    : ((await response.text()) as T)
  return { status: response.status, data }
}

function defaultDeps(credentialContext?: PersonalCredentialContext): GithubRepoWebhookDeps {
  const store = createKeyringStore("integration-ingress")
  return {
    request: (account, path, init) => hostRequest(account, path, init, credentialContext),
    loadSecret: (handle) => store.load(handle),
    listSubscriptions: (account) => listIntegrationSubscriptions(account.pluginId, account.id),
    stillNeeded: neededRepositoryEvents,
  }
}

/**
 * The GitHub webhook event names for a subscription's event types:
 * `issues.closed` → `issues`, `push.received` → `push`. App lifecycle events
 * are dropped, a repository hook cannot subscribe to them.
 */
export function repoHookEvents(eventTypes: readonly string[]): string[] {
  const names = eventTypes
    .map((eventType) => eventType.split(".")[0] ?? "")
    .filter((name) => name && !APP_ONLY_EVENT_PREFIXES.some((prefix) => name.startsWith(prefix)))
  return [...new Set(names)].sort()
}

/** Why a repository hook could not be configured, as a code the UI can translate. */
export class GithubRepoWebhookError extends Error {
  readonly code: "not-pat" | "not-public" | "no-endpoint" | "no-secret" | "forbidden" | "failed"

  constructor(code: GithubRepoWebhookError["code"], message: string) {
    super(message)
    this.name = "GithubRepoWebhookError"
    this.code = code
    Object.setPrototypeOf(this, GithubRepoWebhookError.prototype)
  }
}

export interface SyncGithubRepoWebhookInput {
  credentialContext?: PersonalCredentialContext
  account: IntegrationAccount
  repoFullName: string
  /** The PUBLIC delivery URL, never the loopback listener address. */
  webhookUrl: string
}

export type SyncGithubRepoWebhookResult =
  | { status: "created" | "updated"; hookId: number; events: string[] }
  | { status: "removed"; hookId: number }
  /** Nothing listens to the repository, and it has no webhook of ours. */
  | { status: "skipped" }

const sameRepository = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Note the hook this Host keeps on a repository, or that it keeps none. */
async function recordHook(
  accountId: string,
  repository: string,
  hook: GithubRepoWebhook | undefined
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.integrationAccounts, async () => {
    const account = await db.integrationAccounts.get(accountId)
    if (!account) return
    const others = (account.repoWebhooks ?? []).filter((entry) => entry.repository !== repository)
    await db.integrationAccounts.update(accountId, {
      repoWebhooks: hook ? [...others, hook] : others,
    })
  })
}

/**
 * Bring the repository's hook in line with what listens to it here. Safe to
 * repeat: it finds the hook by its address, or by the id noted when this Host
 * created it, so a new public address moves the hook instead of adding one.
 */
export async function syncGithubRepoWebhook(
  input: SyncGithubRepoWebhookInput,
  provided?: GithubRepoWebhookDeps
): Promise<SyncGithubRepoWebhookResult> {
  const { account, repoFullName, webhookUrl } = input
  if (
    account.pluginId !== "github-delivery" ||
    account.integrationId !== "github" ||
    account.providerId !== "github-pat"
  ) {
    // An App account already receives every repository's events through its
    // App hook; a repository hook on top would deliver each event twice.
    throw new GithubRepoWebhookError("not-pat", "Repository webhooks are for PAT accounts")
  }
  if (!isPubliclyDeliverableUrl(webhookUrl)) {
    throw new GithubRepoWebhookError(
      "not-public",
      "GitHub can only deliver to a public https URL; the local listener is not reachable"
    )
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(repoFullName)) {
    throw new GithubRepoWebhookError("failed", `Not an "owner/repository" name: ${repoFullName}`)
  }
  const endpoint = account.ingressEndpoint
  if (!endpoint) {
    throw new GithubRepoWebhookError("no-endpoint", "The account has no webhook endpoint yet")
  }
  const deps = provided ?? defaultDeps(input.credentialContext)
  const secret = await deps.loadSecret(endpoint.secretHandle)
  if (!secret) {
    throw new GithubRepoWebhookError("no-secret", "The webhook secret is missing from the keyring")
  }

  const repository = repoFullName.toLowerCase()
  const stored: IntegrationAccountRow | undefined = await getIntegrationAccount(
    account.pluginId,
    account.id
  )
  const recorded = stored?.repoWebhooks?.find((entry) => entry.repository === repository)
  const wanted = repoHookEvents(
    (await deps.listSubscriptions(account))
      .filter(
        ({ resourceId }) => resourceId === undefined || sameRepository(resourceId, repoFullName)
      )
      .flatMap((subscription) => subscription.eventTypes)
  )
  if (wanted.length === 0 && !recorded) return { status: "skipped" }

  const hooksPath = `/repos/${repoFullName}/hooks`
  let existing: RepoHook | undefined
  for (let page = 1; page <= 10 && existing?.config?.url !== webhookUrl; page += 1) {
    const listed = await deps.request<RepoHook[]>(account, `${hooksPath}?per_page=100&page=${page}`)
    if (listed.status === 403 || listed.status === 404) {
      throw new GithubRepoWebhookError(
        "forbidden",
        `The token cannot manage webhooks on ${repoFullName} (status ${listed.status})`
      )
    }
    if (listed.status < 200 || listed.status >= 300 || !Array.isArray(listed.data)) {
      throw new GithubRepoWebhookError("failed", `Listing webhooks failed (${listed.status})`)
    }
    existing =
      listed.data.find((hook) => hook.config?.url === webhookUrl) ??
      existing ??
      listed.data.find((hook) => hook.id === recorded?.hookId)
    if (listed.data.length < 100) break
  }

  const ours = recorded && recorded.hookId === existing?.id ? recorded : undefined
  const unwanted = (ours?.events ?? []).filter((event) => !wanted.includes(event))
  const needed = unwanted.length
    ? await deps.stillNeeded(account, repoFullName, unwanted)
    : new Set<string>()
  const dropped = unwanted.filter((event) => !needed.has(event))
  const present = existing?.events ?? []
  const events = [
    ...new Set([...present.filter((event) => !dropped.includes(event)), ...wanted]),
  ].sort()

  if (events.length === 0) {
    if (existing && ours) {
      const removed = await deps.request(account, `${hooksPath}/${existing.id}`, {
        method: "DELETE",
      })
      if (removed.status !== 404) assertConfigured(removed.status, repoFullName)
    }
    await recordHook(account.id, repository, undefined)
    return existing && ours ? { status: "removed", hookId: existing.id } : { status: "skipped" }
  }

  const config = { url: webhookUrl, content_type: "json", insecure_ssl: "0", secret }
  const response = existing
    ? await deps.request<RepoHook>(account, `${hooksPath}/${existing.id}`, {
        method: "PATCH",
        body: { active: true, events, config },
      })
    : await deps.request<RepoHook>(account, hooksPath, {
        method: "POST",
        body: { name: "web", active: true, events, config },
      })
  assertConfigured(response.status, repoFullName)
  const hookId = existing?.id ?? response.data.id
  if (!existing || ours) {
    await recordHook(account.id, repository, {
      repository,
      hookId,
      events: events.filter((event) => ours?.events.includes(event) || !present.includes(event)),
    })
  }
  return { status: existing ? "updated" : "created", hookId, events }
}

function assertConfigured(status: number, repoFullName: string): void {
  if (status === 403 || status === 404) {
    throw new GithubRepoWebhookError(
      "forbidden",
      `The token cannot manage webhooks on ${repoFullName} (status ${status})`
    )
  }
  if (status < 200 || status >= 300) {
    throw new GithubRepoWebhookError("failed", `Configuring the webhook failed (${status})`)
  }
}
