/**
 * Changing the secret and address of a GitHub App's webhook.
 *
 * It takes five steps: the new secret is stored, GitHub is given it, the App's
 * accounts are pointed at it, the listener gets it, and the old secret is
 * deleted. The change is recorded on the account before GitHub hears of it, so
 * an interrupted one is picked up by the next run. Until the accounts point at
 * the new secret a refusal undoes the change; afterwards it only goes forward.
 */

import type { GithubWebhookChange, IntegrationAccountRow } from "@/lib/db/integration-types"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { getIntegrationAccount, listIntegrationAccounts } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { loggers } from "@cognia/logging"
import { accountsOfGithubApp } from "./github-app-endpoint"
import { authenticatedGithubAppRequest } from "./github-auth"
import { IngressRouteSyncError, syncIntegrationIngressRoutes } from "./ingress-client"
import { isPubliclyDeliverableUrl } from "./webhook-url"

export interface GithubWebhookDependencies {
  request<T>(
    sessionId: string,
    path: string,
    init?: { method?: string; body?: Record<string, unknown> }
  ): Promise<{ status: number; headers: Record<string, string>; data: T }>
  loadSecret(handle: string): Promise<string | null | undefined>
  saveSecret(handle: string, secret: string): Promise<void>
  deleteSecret(handle: string): Promise<void>
  /** The accounts whose events arrive at the App's webhook. */
  accountsOfApp(account: IntegrationAccountRow): Promise<IntegrationAccountRow[]>
  syncIngress(): Promise<number>
}

function dependencies(): GithubWebhookDependencies {
  const store = createKeyringStore("integration-ingress")
  return {
    request: authenticatedGithubAppRequest,
    loadSecret: (handle) => store.load(handle),
    saveSecret: (handle, secret) => store.save(handle, secret),
    deleteSecret: (handle) => store.delete(handle),
    accountsOfApp: accountsOfGithubApp,
    syncIngress: syncIntegrationIngressRoutes,
  }
}

let last: Promise<unknown> = Promise.resolve()

/** One change at a time: the timer must not take up one that is still going on. */
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const turn = last.then(work)
  last = turn.catch(() => undefined)
  return turn
}

/** GitHub looked at the new configuration and turned it down. */
class GithubWebhookRefused extends Error {}

/** Replace the change recorded on an account, or drop it. */
async function recordChange(
  accountId: string,
  webhookChange: GithubWebhookChange | undefined
): Promise<void> {
  await getDb().integrationAccounts.update(accountId, { webhookChange })
}

async function configureGithub(
  account: IntegrationAccountRow,
  change: GithubWebhookChange,
  deps: GithubWebhookDependencies
): Promise<void> {
  const secret = await deps.loadSecret(change.secretHandle)
  if (!secret) throw new GithubWebhookRefused("The new webhook secret is missing from the keyring")
  const { status } = await deps.request(account.authSessionId, "/app/hook/config", {
    method: "PATCH",
    body: { url: change.webhookUrl, content_type: "json", insecure_ssl: "0", secret },
  })
  if (status >= 200 && status < 300) return
  const message = `GitHub webhook update failed with status ${status}`
  // After anything else GitHub may already use the new secret. Setting the
  // same configuration once more is harmless, and the next run does.
  const refused = status >= 400 && status < 500 && ![408, 429].includes(status)
  throw refused ? new GithubWebhookRefused(message) : new Error(message)
}

/** Point every account of the App at the new secret, all or none. */
async function switchAccounts(
  account: IntegrationAccountRow,
  change: GithubWebhookChange,
  deps: GithubWebhookDependencies
): Promise<GithubWebhookChange> {
  const ids = (await deps.accountsOfApp(account)).map((other) => other.id)
  const db = getDb()
  const updatedAt = new Date().toISOString()
  return db.transaction("rw", db.integrationAccounts, async () => {
    const lead = await db.integrationAccounts.get(account.id)
    if (!lead?.ingressEndpoint) throw new Error("GitHub webhook ingress endpoint is unavailable")
    const shared = { ...lead.ingressEndpoint, secretHandle: change.secretHandle, updatedAt }
    const retired = new Set(change.retiredHandles)
    for (const row of await db.integrationAccounts.bulkGet(ids)) {
      if (!row) continue
      if (row.ingressEndpoint) retired.add(row.ingressEndpoint.secretHandle)
      await db.integrationAccounts.update(row.id, {
        ingressEndpoint: {
          ...shared,
          accountId: row.id,
          enabled: row.ingressEndpoint?.enabled ?? true,
        },
        githubWebhookUrl: change.webhookUrl,
        updatedAt,
      })
    }
    retired.delete(change.secretHandle)
    const switched = { ...change, switched: true as const, retiredHandles: [...retired] }
    await db.integrationAccounts.update(account.id, { webhookChange: switched })
    return switched
  })
}

/** Take a recorded change through the steps it still has ahead. */
async function finishChange(
  account: IntegrationAccountRow,
  recorded: GithubWebhookChange,
  deps: GithubWebhookDependencies
): Promise<void> {
  let change = recorded
  if (!change.switched) {
    try {
      await configureGithub(account, change, deps)
    } catch (error) {
      if (error instanceof GithubWebhookRefused) {
        await recordChange(account.id, undefined)
        for (const handle of [change.secretHandle, ...change.retiredHandles])
          await deps.deleteSecret(handle)
      }
      throw error
    }
    change = await switchAccounts(account, change, deps)
  }
  try {
    await deps.syncIngress().catch((error: unknown) => {
      const routeId = account.ingressEndpoint?.routeId
      // Another account's route is not this change's concern.
      if (!(error instanceof IngressRouteSyncError) || !routeId || error.failures.has(routeId))
        throw error
    })
    for (const handle of change.retiredHandles) await deps.deleteSecret(handle)
    await recordChange(account.id, undefined)
  } catch (error) {
    // GitHub and the accounts agree, and the listener follows on its own timer.
    loggers.plugin.warn("GitHub webhook change is not finished yet", {
      accountId: account.id,
      error,
    })
  }
}

/**
 * Give the App's webhook a new secret and address. Resolves once GitHub and
 * the accounts agree on them; what is left after that is finished later.
 */
export async function rotateGithubWebhookSecret(
  account: IntegrationAccountRow,
  webhookUrl: string,
  newSecret: string,
  deps: GithubWebhookDependencies = dependencies()
): Promise<void> {
  await inTurn(() => rotate(account, webhookUrl, newSecret, deps))
}

async function rotate(
  account: IntegrationAccountRow,
  webhookUrl: string,
  newSecret: string,
  deps: GithubWebhookDependencies
): Promise<void> {
  if (
    account.pluginId !== "github-delivery" ||
    account.integrationId !== "github" ||
    account.providerId !== "github-app"
  ) {
    throw new Error("Remote webhook management requires a GitHub App account")
  }
  if (!account.dedicatedAppConfirmed) {
    throw new Error("Remote webhook management requires dedicated App confirmation")
  }
  if (!account.ingressEndpoint) throw new Error("GitHub webhook ingress endpoint is unavailable")
  // The listener binds to loopback. Writing its local URL into the App's hook
  // config would replace a working (tunnelled) URL with one GitHub refuses, so
  // only a public https URL may be pushed.
  if (!isPubliclyDeliverableUrl(webhookUrl)) {
    throw new Error("GitHub can only deliver to a public https webhook URL")
  }
  // GitHub may hold the secret of a change that was interrupted. Settle that
  // one first, so there are never two whose fate is open.
  if (account.webhookChange) {
    await finishChange(account, account.webhookChange, deps).catch((error: unknown) => {
      if (!(error instanceof GithubWebhookRefused)) throw error
    })
  }
  const left = (await getIntegrationAccount(account.pluginId, account.id))?.webhookChange
  const change: GithubWebhookChange = {
    secretHandle: crypto.randomUUID(),
    webhookUrl,
    retiredHandles: left?.retiredHandles ?? [],
  }
  // Recorded before it is stored, so no secret is ever left that nothing names.
  await recordChange(account.id, change)
  try {
    await deps.saveSecret(change.secretHandle, newSecret)
  } catch (error) {
    await recordChange(account.id, left)
    throw error
  }
  await finishChange(account, change, deps)
}

/** Take up the changes a failure or a restart interrupted. */
export async function finishGithubWebhookChanges(
  deps: GithubWebhookDependencies = dependencies()
): Promise<void> {
  await inTurn(async () => {
    const accounts = await listIntegrationAccounts("github-delivery", "github")
    const outcomes = await Promise.allSettled(
      accounts.flatMap((account) =>
        account.webhookChange && account.ingressEndpoint
          ? [finishChange(account, account.webhookChange, deps)]
          : []
      )
    )
    const failed = outcomes.find((outcome) => outcome.status === "rejected")
    if (failed) throw failed.reason
  })
}
