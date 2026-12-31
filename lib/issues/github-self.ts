/**
 * The GitHub logins linked on this device: who the person is on a mirrored
 * GitHub row, where actors carry a login instead of a local identity. Only
 * what GitHub itself said counts: an App account names an installation, and an
 * account that was not checked yet carries whatever somebody typed. Empty when
 * no GitHub account is linked, so nothing there reads as "me".
 */

import { listAllIntegrationAccounts } from "@/lib/db/integrations"
import { listGithubConnections } from "@/lib/integrations/github-connection"

const GITHUB_INTEGRATION_ID = "github"

export async function readGithubSelfLogins(): Promise<readonly string[]> {
  const accounts = await listAllIntegrationAccounts({ integrationId: GITHUB_INTEGRATION_ID })
  const linked = new Set(
    accounts.flatMap((account) => (account.enabled ? (account.connectionId ?? []) : []))
  )
  const connections = await listGithubConnections()
  return connections.filter((row) => linked.has(row.id)).map((row) => row.accountLabel)
}
