/**
 * A GitHub App has one webhook URL and one secret, whichever installation an
 * event is about. So the accounts of one App on this device share one
 * endpoint, and a delivery's account is the one whose installation it names.
 */

import type { IntegrationVerifiedDelivery } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getIntegrationAccount, listIntegrationAccounts } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { githubAppKey } from "./github-auth"

/** The accounts here that are installations of `account`'s App, itself included. */
export async function accountsOfGithubApp(
  account: IntegrationAccountRow
): Promise<IntegrationAccountRow[]> {
  const key =
    account.providerId === "github-app" ? await githubAppKey(account.authSessionId) : undefined
  if (!key) return [account]
  const installations: IntegrationAccountRow[] = []
  for (const other of await listIntegrationAccounts(account.pluginId, account.integrationId)) {
    if (
      other.id === account.id ||
      (other.providerId === "github-app" && (await githubAppKey(other.authSessionId)) === key)
    ) {
      installations.push(other)
    }
  }
  return installations
}

/**
 * Give an account the endpoint its App already uses, so events about its
 * installation reach it. Returns the account as it is stored now.
 */
export async function joinGithubAppEndpoint(
  account: IntegrationAccountRow
): Promise<IntegrationAccountRow> {
  if (account.providerId !== "github-app" || account.ingressEndpoint) return account
  // The App reports to the endpoint that was set up last.
  const [sibling] = (await accountsOfGithubApp(account))
    .filter((other) => other.ingressEndpoint)
    .sort((a, b) => b.ingressEndpoint!.updatedAt.localeCompare(a.ingressEndpoint!.updatedAt))
  if (!sibling) return account
  const db = getDb()
  await db.transaction("rw", db.integrationAccounts, async () => {
    const current = await db.integrationAccounts.get(account.id)
    if (!current || current.ingressEndpoint) return
    await db.integrationAccounts.update(account.id, {
      ingressEndpoint: { ...sibling.ingressEndpoint!, accountId: account.id, enabled: true },
      ...(sibling.githubWebhookUrl ? { githubWebhookUrl: sibling.githubWebhookUrl } : {}),
      updatedAt: new Date().toISOString(),
    })
  })
  return (await getIntegrationAccount(account.pluginId, account.id)) ?? account
}

/** A delivery about an installation no account here stands for. */
export interface UnclaimedGithubDelivery {
  unclaimedInstallation: string
}

/**
 * Whose delivery this is, out of the accounts that share its endpoint.
 * `undefined` when it names no installation, or the endpoint is not an App's.
 */
export function githubDeliveryAccount(
  delivery: Pick<IntegrationVerifiedDelivery, "body">,
  sharing: readonly IntegrationAccountRow[]
): IntegrationAccountRow | UnclaimedGithubDelivery | undefined {
  if (!sharing.some((account) => account.providerId === "github-app")) return undefined
  let installation: unknown
  try {
    installation = (JSON.parse(delivery.body) as { installation?: { id?: unknown } } | null)
      ?.installation?.id
  } catch {
    return undefined
  }
  if (typeof installation !== "number" && typeof installation !== "string") return undefined
  const id = String(installation)
  return (
    sharing.find(
      (account) => account.providerId === "github-app" && account.remoteAccountId === id
    ) ?? { unclaimedInstallation: id }
  )
}
