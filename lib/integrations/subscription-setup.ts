/**
 * Adding and removing an event subscription: what is stored here, and the
 * webhook GitHub sends the events to. The two are told apart, because the
 * first is done at once and the second can fail and be tried again.
 */

import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import type {
  IntegrationAccount,
  PluginIntegrationDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  createIntegrationSubscription,
  getIntegrationAccount,
  removeIntegrationSubscription,
  updateIntegrationSubscription,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { isGithubIntegration } from "@/lib/policy/action-review/github-targets"
import { accountsOfGithubApp, joinGithubAppEndpoint } from "./github-app-endpoint"
import {
  GithubRepoWebhookError,
  repoHookEvents,
  syncGithubRepoWebhook,
} from "./github-repo-webhook"
import { getIntegrationIngressPublicUrl, syncIntegrationIngressRoutes } from "./ingress-client"
import { changeIngressWebhook } from "./ingress-webhook"
import { toPublicWebhookUrl } from "./webhook-url"

type EventType = PluginIntegrationDef["eventTypes"][number]

/**
 * The event types a subscription can really bring in: those the account's kind
 * of webhook carries, that happen to the chosen kind of resource and that the
 * chosen inbox view shows.
 */
export function offeredEventTypes(
  definition: PluginIntegrationDef,
  account: Pick<IntegrationAccount, "providerId">,
  { resourceKind, inboxViewId }: { resourceKind?: string; inboxViewId?: string } = {}
): EventType[] {
  const view = definition.inboxProjections?.find((entry) => entry.id === inboxViewId)
  return definition.eventTypes.filter(
    ({ id, resourceKinds }) =>
      // A token's events come from repository webhooks, which carry no App events.
      (account.providerId !== "github-pat" || repoHookEvents([id]).length > 0) &&
      (!resourceKind || resourceKinds.includes(resourceKind)) &&
      (!inboxViewId || view?.eventTypes.includes(id))
  )
}

/** How far the side at the service is, once the subscription is stored here. */
export type SubscriptionRemote =
  /** The service sends nothing by webhook, or has no address to send to yet. */
  | { state: "none" }
  /** Cognia does not manage this webhook; a person enters the address there. */
  | { state: "manual"; url: string }
  | { state: "ready"; repository?: string }
  /** GitHub needs a public address that forwards to this device. */
  | { state: "needsPublicUrl" }
  /** A token has no webhook of its own; without a repository a person adds them. */
  | { state: "needsRepository"; url: string }
  /** The outcome is open. Cognia goes on by itself. */
  | { state: "pending" }
  | { state: "failed"; code?: GithubRepoWebhookError["code"]; repository?: string }

export interface AddSubscriptionInput {
  definition: PluginIntegrationDef
  account: IntegrationAccountRow
  resourceKind?: string
  resourceId?: string
  eventTypes: string[]
  inboxProjectionId?: string
  /** What the account's first webhook signs with; needed once per account. */
  ingressSecret?: string
  /** A normalized public https base. */
  publicBaseUrl?: string
  /** The subscription an earlier, unfinished submit stored: it is changed, not joined by another. */
  continueId?: string
  credentialContext?: PersonalCredentialContext
}

/** The account's first events by webhook need a secret, and the caller gave none. */
export class IngressSecretRequired extends Error {
  constructor() {
    super("The account's first webhook needs a signing secret")
    this.name = "IngressSecretRequired"
  }
}

export async function addIntegrationSubscription(
  input: AddSubscriptionInput
): Promise<{ subscriptionId: string; remote: SubscriptionRemote }> {
  const subscriptionId = await storeSubscription(input)
  // The listener's own timer tries a route again; GitHub does not depend on it.
  await syncIntegrationIngressRoutes().catch(() => undefined)
  const remote = await setUpRemote(input).catch(() => ({ state: "failed" as const }))
  return { subscriptionId, remote }
}

async function storeSubscription(input: AddSubscriptionInput): Promise<string> {
  const { eventTypes, inboxProjectionId, resourceId, resourceKind } = input
  const account = await joinGithubAppEndpoint(input.account)
  const store = createKeyringStore("integration-ingress")
  let ingressSecretHandle = account.ingressEndpoint?.secretHandle
  let stored: string | undefined
  if (input.definition.ingress && !ingressSecretHandle) {
    if (!input.ingressSecret) throw new IngressSecretRequired()
    ingressSecretHandle = stored = crypto.randomUUID()
    await store.save(stored, input.ingressSecret)
  }
  try {
    const continued = input.continueId
      ? await getDb().integrationSubscriptions.get(input.continueId)
      : undefined
    if (
      continued?.accountId === account.id &&
      (continued.resourceId ?? "") === (resourceId ?? "")
    ) {
      await updateIntegrationSubscription(account.pluginId, continued.id, {
        eventTypes: [...new Set(eventTypes)].sort(),
        inboxProjectionId,
      })
      return continued.id
    }
    const subscription = await createIntegrationSubscription(account.pluginId, {
      integrationId: account.integrationId,
      accountId: account.id,
      eventTypes,
      resourceKind: resourceId ? resourceKind : undefined,
      resourceId: resourceId || undefined,
      inboxProjectionId,
      ingressSecretHandle,
    })
    // Another window may have set the endpoint up first, with its own secret.
    if (stored && subscription.ingressSecretHandle !== stored) await store.delete(stored)
    // The unfinished one was for another repository, so this one replaces it.
    if (continued && continued.id !== subscription.id)
      await removeSubscription(account.pluginId, continued.id, input.credentialContext)
    for (const other of await accountsOfGithubApp(account)) await joinGithubAppEndpoint(other)
    return subscription.id
  } catch (error) {
    if (stored) await store.delete(stored)
    throw error
  }
}

async function setUpRemote(input: AddSubscriptionInput): Promise<SubscriptionRemote> {
  const { credentialContext, publicBaseUrl, resourceId } = input
  const { pluginId, id: accountId, providerId } = input.account
  const load = () => getIntegrationAccount(pluginId, accountId)
  const account = await load()
  if (!account?.ingressEndpoint) return { state: "none" }
  const change = () =>
    changeIngressWebhook({ pluginId, accountId, publicBaseUrl, credentialContext })
  const publicUrl = async () => {
    const endpoint = (await load())?.ingressEndpoint
    if (!endpoint) return undefined
    return toPublicWebhookUrl(
      await getIntegrationIngressPublicUrl(endpoint.routeId),
      endpoint.publicBaseUrl
    )
  }
  const github = isGithubIntegration(input.definition)
  if (!github || (providerId === "github-app" && !account.dedicatedAppConfirmed)) {
    if (publicBaseUrl) await change()
    const url = await publicUrl()
    return url ? { state: "manual", url } : { state: "none" }
  }

  if (providerId === "github-app") {
    const url = await publicUrl()
    if (!publicBaseUrl && !url) return { state: "needsPublicUrl" }
    if (!publicBaseUrl && account.githubWebhookUrl === url) return { state: "ready" }
    try {
      await change()
      return { state: "ready" }
    } catch {
      return (await load())?.webhookChange ? { state: "pending" } : { state: "failed" }
    }
  }

  if (publicBaseUrl) await change()
  const url = await publicUrl()
  if (!url) return { state: "needsPublicUrl" }
  if (!resourceId) return { state: "needsRepository", url }
  try {
    const { status } = await syncGithubRepoWebhook({
      account: (await load())!,
      repoFullName: resourceId,
      webhookUrl: url,
      credentialContext,
    })
    return status === "skipped" ? { state: "none" } : { state: "ready", repository: resourceId }
  } catch (error) {
    return {
      state: "failed",
      repository: resourceId,
      ...(error instanceof GithubRepoWebhookError ? { code: error.code } : {}),
    }
  }
}

/**
 * Remove a subscription, then take what only it needed off the webhooks this
 * Host keeps on repositories. Resolves with the repositories where that
 * failed: GitHub goes on sending those events, and they are ignored here.
 */
export async function removeSubscription(
  pluginId: string,
  subscriptionId: string,
  credentialContext?: PersonalCredentialContext
): Promise<{ failedRepositories: string[] }> {
  const subscription = await getDb().integrationSubscriptions.get(subscriptionId)
  if (!subscription || subscription.pluginId !== pluginId) return { failedRepositories: [] }
  await removeIntegrationSubscription(pluginId, subscriptionId)
  const account = await getIntegrationAccount(pluginId, subscription.accountId)
  const failedRepositories: string[] = []
  const wanted = subscription.resourceId?.toLowerCase()
  for (const { repository } of account?.repoWebhooks ?? []) {
    if (wanted && wanted !== repository) continue
    try {
      const endpoint = account!.ingressEndpoint
      const webhookUrl =
        endpoint &&
        toPublicWebhookUrl(
          await getIntegrationIngressPublicUrl(endpoint.routeId),
          endpoint.publicBaseUrl
        )
      if (!webhookUrl) throw new Error("The account has no public webhook address")
      await syncGithubRepoWebhook({
        account: account!,
        repoFullName: repository,
        webhookUrl,
        credentialContext,
      })
    } catch {
      failedRepositories.push(repository)
    }
  }
  return { failedRepositories }
}
