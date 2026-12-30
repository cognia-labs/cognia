import { GITHUB_PAT_PROVIDER_ID, isGithubProvider } from "./github-account"
import { recheckGithubAppKey } from "./github-app"
import { githubHostOfConnection, recheckGithubToken } from "./github-connection"
import { GithubAccountUnverified } from "./github-request"
import { getAuthConnection } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getIntegrationAccount, updateIntegrationAccount } from "@/lib/db/integrations"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { HOST_BACKGROUND, withPluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import type {
  IntegrationAccountStatus,
  IntegrationProviderContext,
  IntegrationResourcePage,
  IntegrationResourceQuery,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  authenticatedIntegrationRequest,
  integrationApiBaseUrl,
  integrationConnectionMetadata,
  type VerifiedBotAccount,
} from "./action-runner"
import {
  getIntegrationAccountStatusProvider,
  getIntegrationResourceProvider,
  getRegisteredIntegration,
} from "./registry"

async function providerContext(
  pluginId: string,
  integrationId: string,
  integrationAccountId: string,
  /** ADR-0176: the deployment this account's credential belongs to. */
  apiBaseUrl?: string,
  credentialContext?: PersonalCredentialContext,
  verifiedBotAccount?: VerifiedBotAccount
): Promise<IntegrationProviderContext> {
  const account = await requireAccount(pluginId, integrationAccountId)
  return {
    connection: await integrationConnectionMetadata(account),
    pluginId,
    integrationId,
    accountId: integrationAccountId,
    authenticatedRequest: (input, init) =>
      authenticatedIntegrationRequest(
        pluginId,
        integrationAccountId,
        input,
        init,
        credentialContext,
        verifiedBotAccount,
        true
      ),
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
  }
}

async function requireAccount(pluginId: string, integrationAccountId: string) {
  const account = await getIntegrationAccount(pluginId, integrationAccountId)
  if (!account) throw new Error(`Integration account "${integrationAccountId}" was not found`)
  return account
}

export async function listIntegrationResources(
  pluginId: string,
  query: IntegrationResourceQuery,
  credentialContext?: PersonalCredentialContext,
  verifiedBotAccount?: VerifiedBotAccount
): Promise<IntegrationResourcePage> {
  const account = await requireAccount(pluginId, query.accountId)
  const registered = getRegisteredIntegration(pluginId, account.integrationId)
  const provider = getIntegrationResourceProvider(pluginId, account.integrationId)
  if (!registered?.definition.resourceProvider || !provider) {
    throw new Error(`Integration "${account.integrationId}" does not provide resource discovery`)
  }
  if (!registered.definition.resourceProvider.kinds.includes(query.kind)) {
    throw new Error(`Integration resource kind "${query.kind}" is not discoverable`)
  }
  const context = await providerContext(
    pluginId,
    account.integrationId,
    account.id,
    await integrationApiBaseUrl(account),
    credentialContext,
    verifiedBotAccount
  )
  const page = await withPluginExecutionContext(
    pluginId,
    credentialContext ?? HOST_BACKGROUND,
    () => provider({ ...query, limit: Math.min(Math.max(query.limit ?? 50, 1), 100) }, context)
  )
  if (page.items.some((item) => item.kind !== query.kind)) {
    throw new Error("Integration resource provider returned an unexpected resource kind")
  }
  return page
}

/**
 * The Host knows whose credential it is and which endpoint answers for it, so
 * a plugin's probe has nothing to find out (ADR-0287). A person has every token
 * checked, the refused ones too. Anyone else sends one ordinary request, which
 * asks nothing of a token GitHub refused before.
 */
async function checkGithubAccount(
  account: IntegrationAccountRow,
  credentialContext?: PersonalCredentialContext,
  verifiedBotAccount?: VerifiedBotAccount
): Promise<IntegrationAccountStatus> {
  const connection = account.connectionId
    ? await getAuthConnection(account.connectionId)
    : undefined
  if (!connection?.keys) throw new GithubAccountUnverified(account.id)
  if (account.providerId !== GITHUB_PAT_PROVIDER_ID) {
    const byPerson = credentialContext?.localAuthorization === LOCAL_PERSON_RUN
    for (const key of connection.keys)
      if (byPerson || key.status === "valid") await recheckGithubAppKey(connection.id, key.id)
    const { health, status } = await requireAccount(account.pluginId, account.id)
    return status ?? { health, checkedAt: new Date().toISOString() }
  }
  if (credentialContext?.localAuthorization === LOCAL_PERSON_RUN) {
    for (const key of connection.keys)
      await recheckGithubToken(connection.id, key.id, credentialContext)
  } else {
    await authenticatedIntegrationRequest(
      account.pluginId,
      account.id,
      `${githubHostOfConnection(connection).apiBaseUrl}/user`,
      { headers: { accept: "application/vnd.github+json" } },
      credentialContext,
      verifiedBotAccount,
      true
    )
  }
  const { health, status } = await requireAccount(account.pluginId, account.id)
  if (health === "revoked" && status) return status
  const checked = { health, checkedAt: new Date().toISOString() }
  await updateIntegrationAccount(account.pluginId, account.id, { status: checked })
  return checked
}

export async function checkIntegrationAccountHealth(
  pluginId: string,
  integrationAccountId: string,
  credentialContext?: PersonalCredentialContext,
  verifiedBotAccount?: VerifiedBotAccount
): Promise<IntegrationAccountStatus> {
  const account = await requireAccount(pluginId, integrationAccountId)
  if (isGithubProvider(account.providerId))
    return checkGithubAccount(account, credentialContext, verifiedBotAccount)
  const provider = getIntegrationAccountStatusProvider(pluginId, account.integrationId)
  if (!provider) {
    throw new Error(`Integration "${account.integrationId}" does not provide health checks`)
  }
  let status: IntegrationAccountStatus
  try {
    const context = await providerContext(
      pluginId,
      account.integrationId,
      account.id,
      await integrationApiBaseUrl(account),
      credentialContext,
      verifiedBotAccount
    )
    status = await withPluginExecutionContext(pluginId, credentialContext ?? HOST_BACKGROUND, () =>
      provider(context)
    )
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !["ConnectionUnavailableError", "ConnectionRevisionChanged"].includes(error.name)
    )
      throw error
    status = {
      health: "degraded",
      code:
        error.name === "ConnectionRevisionChanged"
          ? "connection-revision-changed"
          : "connection-unavailable",
      checkedAt: new Date().toISOString(),
      recoveryAction: "reauthorize",
    }
  }
  const normalized = {
    ...status,
    requiredPermissions: status.requiredPermissions
      ? [...new Set(status.requiredPermissions)].sort()
      : undefined,
    grantedPermissions: status.grantedPermissions
      ? [...new Set(status.grantedPermissions)].sort()
      : undefined,
  }
  await updateIntegrationAccount(pluginId, account.id, {
    health: normalized.health,
    status: normalized,
  })
  return normalized
}
