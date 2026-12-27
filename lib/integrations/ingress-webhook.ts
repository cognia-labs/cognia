/**
 * Changing how an account's events arrive: the secret its webhook signs with
 * and the public address that forwards to this device.
 *
 * Both belong to the account's endpoint, not to a subscription. Adding a
 * subscription reuses the endpoint as it is, so this is the only place that
 * changes an existing one, and it always takes along every account that shares
 * it and, where Cognia manages the remote webhook, the remote configuration.
 */

import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import type { IntegrationIngressEndpoint } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getIntegrationAccount, listIntegrationSubscriptions } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { isGithubIntegration } from "@/lib/policy/action-review/github-targets"
import { syncGithubRepoWebhook } from "./github-repo-webhook"
import { rotateGithubWebhookSecret } from "./github-webhook"
import {
  getIntegrationIngressPublicUrl,
  IngressRouteSyncError,
  syncIntegrationIngressRoutes,
} from "./ingress-client"
import { getRegisteredIntegration } from "./registry"
import { toPublicWebhookUrl } from "./webhook-url"

export interface ChangeIngressWebhookInput {
  pluginId: string
  accountId: string
  /** The new signing secret; absent keeps the current one. */
  secret?: string
  /** A normalized public https base; absent keeps the current one. */
  publicBaseUrl?: string
  credentialContext?: PersonalCredentialContext
}

export interface ChangeIngressWebhookResult {
  /**
   * `updated`: the service was told too. `manual`: only this device changed,
   * and a person has to enter the same values where the webhook is set up.
   */
  remote: "updated" | "manual"
  /** The public address events are to be sent to, once there is one. */
  url?: string
  /** Repositories whose own webhook could not be updated. */
  failedRepositories: string[]
}

/** Write the endpoint to every account that receives at its route, all or none. */
async function writeEndpoint(
  routeId: string,
  patch: Partial<Pick<IntegrationIngressEndpoint, "secretHandle" | "publicBaseUrl">>
): Promise<void> {
  const db = getDb()
  const updatedAt = new Date().toISOString()
  await db.transaction("rw", db.integrationAccounts, async () => {
    for (const account of await db.integrationAccounts
      .filter((row) => row.ingressEndpoint?.routeId === routeId)
      .toArray()) {
      await db.integrationAccounts.update(account.id, {
        ingressEndpoint: { ...account.ingressEndpoint!, ...patch, updatedAt },
        updatedAt,
      })
    }
  })
}

/** Put a new secret into use. The old one keeps working until the listener has the new one. */
async function replaceSecret(
  endpoint: IntegrationIngressEndpoint,
  secret: string,
  store = createKeyringStore("integration-ingress")
): Promise<void> {
  const secretHandle = crypto.randomUUID()
  await store.save(secretHandle, secret)
  try {
    await writeEndpoint(endpoint.routeId, { secretHandle })
    await syncIntegrationIngressRoutes().catch((error) => {
      // Another account's route is not this change's concern.
      if (!(error instanceof IngressRouteSyncError) || error.failures.has(endpoint.routeId))
        throw error
    })
  } catch (error) {
    await writeEndpoint(endpoint.routeId, { secretHandle: endpoint.secretHandle })
    await store.delete(secretHandle)
    throw error
  }
  await store.delete(endpoint.secretHandle)
}

export async function changeIngressWebhook(
  input: ChangeIngressWebhookInput
): Promise<ChangeIngressWebhookResult> {
  const load = async (): Promise<IntegrationAccountRow> => {
    const account = await getIntegrationAccount(input.pluginId, input.accountId)
    if (!account?.ingressEndpoint) throw new Error("The account has no webhook endpoint")
    return account
  }
  const before = (await load()).ingressEndpoint!
  if (input.publicBaseUrl) {
    await writeEndpoint(before.routeId, { publicBaseUrl: input.publicBaseUrl })
  }
  let account = await load()
  const url = toPublicWebhookUrl(
    await getIntegrationIngressPublicUrl(before.routeId),
    account.ingressEndpoint!.publicBaseUrl
  )
  const definition = getRegisteredIntegration(account.pluginId, account.integrationId)?.definition
  const github = definition !== undefined && isGithubIntegration(definition)

  if (github && account.providerId === "github-app" && account.dedicatedAppConfirmed && url) {
    const secret =
      input.secret ?? (await createKeyringStore("integration-ingress").load(before.secretHandle))
    if (!secret) throw new Error("The webhook secret is missing from this device's keyring")
    try {
      await rotateGithubWebhookSecret(account, url, secret)
    } catch (error) {
      // GitHub refused: it still sends to the previous address. A change whose
      // outcome is open stays on record with the new one and is finished later.
      if (!(await load()).webhookChange) {
        await writeEndpoint(before.routeId, { publicBaseUrl: before.publicBaseUrl })
      }
      throw error
    }
    return { remote: "updated", url, failedRepositories: [] }
  }

  if (input.secret) await replaceSecret(before, input.secret)
  if (!github || account.providerId !== "github-pat" || !url) {
    return { remote: "manual", ...(url ? { url } : {}), failedRepositories: [] }
  }

  account = await load()
  // One name per repository, whatever its spelling.
  const repositories = new Map<string, string>()
  for (const { repository } of account.repoWebhooks ?? []) repositories.set(repository, repository)
  for (const { resourceId } of await listIntegrationSubscriptions(account.pluginId, account.id)) {
    if (resourceId) repositories.set(resourceId.toLowerCase(), resourceId)
  }
  const failedRepositories: string[] = []
  for (const repoFullName of repositories.values()) {
    await syncGithubRepoWebhook({
      account,
      repoFullName,
      webhookUrl: url,
      credentialContext: input.credentialContext,
    }).catch(() => failedRepositories.push(repoFullName))
  }
  return { remote: repositories.size > 0 ? "updated" : "manual", url, failedRepositories }
}
