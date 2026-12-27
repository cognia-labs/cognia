"use client"

/**
 * The GitHub logins linked on this device, live: who the person is on a
 * mirrored GitHub row, where actors carry a login instead of a local identity.
 * Empty when no GitHub account is linked, so nothing there reads as "me".
 */

import { useClientLiveQuery } from "@/hooks/data"
import { listAllIntegrationAccounts } from "@/lib/db/integrations"

const GITHUB_INTEGRATION_ID = "github"
const NO_LOGINS: readonly string[] = []

async function readGithubSelfLogins(): Promise<readonly string[]> {
  const accounts = await listAllIntegrationAccounts({ integrationId: GITHUB_INTEGRATION_ID })
  return accounts.filter((account) => account.enabled).map((account) => account.remoteAccountId)
}

export function useGithubSelfLogins(): readonly string[] {
  return useClientLiveQuery(readGithubSelfLogins, [], NO_LOGINS) ?? NO_LOGINS
}
