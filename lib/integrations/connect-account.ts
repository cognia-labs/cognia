/**
 * Connecting an account the way its integration declares, for every service
 * but a GitHub person, who has a flow of their own (`github-connection.ts`).
 */
import type {
  IntegrationAuthStrategy,
  PluginIntegrationDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import { getAuthConnection } from "@/lib/db/auth-connections"
import { listConsumerGrants, listServiceConnections } from "@/lib/db/external-services"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { createIntegrationAccount } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { getHostAuthSession } from "@/lib/plugin/api/auth-api"
import { createIntegrationsAPI } from "@/lib/plugin/api/integrations-api"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import { createAuthConnectionsAPI } from "@/lib/plugin/auth/connections-api"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { joinGithubAppEndpoint } from "./github-app-endpoint"
import { checkIntegrationAccountHealth } from "./providers"

export interface ConnectAccountInput {
  pluginId: string
  definition: PluginIntegrationDef
  strategy: IntegrationAuthStrategy
  /** The strategy's own fields. A credential among them goes to the secret store only. */
  configuration: Record<string, unknown>
  label?: string
  dedicatedAppConfirmed?: boolean
}

export async function connectIntegrationAccount({
  pluginId,
  definition,
  strategy,
  configuration,
  label,
  dedicatedAppConfirmed,
}: ConnectAccountInput): Promise<IntegrationAccountRow> {
  if (strategy.type === "connection")
    return authorizeIntegrationConnection({ pluginId, definition, access: "read", label })
  if (!strategy.providerId) throw new Error("The integration names no sign-in provider")
  const session = await getHostAuthSession(
    strategy.providerId,
    strategy.scopes ?? [],
    { createIfNone: true, forceNewSession: true, configuration },
    { localAuthorization: LOCAL_PERSON_RUN }
  )
  if (!session) throw new Error("The sign-in did not finish")
  let account: IntegrationAccountRow
  try {
    account = await createIntegrationAccount(pluginId, {
      integrationId: definition.id,
      providerId: strategy.providerId,
      authSessionId: session.id,
      remoteAccountId: session.account.id,
      label: label || session.account.label,
      dedicatedAppConfirmed: strategy.type === "app" ? dedicatedAppConfirmed : undefined,
    })
  } catch (error) {
    // Nobody could see or delete a credential without an account.
    const used = await getDb()
      .integrationAccounts.filter((row) => row.authSessionId === session.id)
      .count()
    if (!used) await getProvider(strategy.providerId)?.removeSession?.(session.id)
    throw error
  }
  await joinGithubAppEndpoint(account)
  // The account stays when the first check fails; it says what is wrong.
  await checkIntegrationAccountHealth(pluginId, account.id, {
    localAuthorization: LOCAL_PERSON_RUN,
  }).catch(() => undefined)
  return (await getDb().integrationAccounts.get(account.id)) ?? account
}

export interface AuthorizeConnectionInput {
  pluginId: string
  definition: PluginIntegrationDef
  access: "read" | "write"
  /** The connection the account already has; signing in as someone else is refused. */
  expectedRef?: string
  label?: string
}

/** Asks the person to sign in where needed, then to let the plugin read or write. */
export async function authorizeIntegrationConnection({
  pluginId,
  definition,
  access,
  expectedRef,
  label,
}: AuthorizeConnectionInput): Promise<IntegrationAccountRow> {
  const strategy = definition.authStrategies.find((item) => item.type === "connection")
  if (!strategy?.service || !strategy.consumerOperations)
    throw new Error("The integration does not sign in through a Host connection")
  const allowed = (permission: string) =>
    getPermissionGuard().check(pluginId, permission as PluginPermission)
  const auth = createAuthConnectionsAPI(pluginId, allowed)
  const connection = await auth.get({
    service: strategy.service,
    scopes: strategy.scopes,
    interactive: true,
  })
  if (!connection || (expectedRef && connection.ref !== expectedRef))
    throw new Error("The sign-in belongs to a different account or did not finish")
  const write = access === "write"
  const grant = await auth.requestGrant(connection.ref, {
    operations: write ? strategy.consumerOperations.write : strategy.consumerOperations.read,
    scopes: write ? strategy.writeScopes : strategy.scopes,
  })
  if (!grant.granted) throw new Error(grant.reason)
  const integrations = createIntegrationsAPI(pluginId, allowed)
  const account = (await integrations.listAccounts(definition.id)).find(
    (row) => row.connectionId === connection.ref
  )
  if (!account) throw new Error("The plugin did not add an account for the connection")
  if (label && !expectedRef) await integrations.updateAccount(account.id, { label })
  await integrations.checkAccountHealth(account.id)
  return (await getDb().integrationAccounts.get(account.id))!
}

/**
 * What the person let the account's own plugin do through a Host connection.
 * A decision about an earlier sign-in no longer counts, as when an action runs.
 */
export async function readConnectionAccess(
  account: Pick<IntegrationAccountRow, "id" | "pluginId" | "connectionId">,
  definition: PluginIntegrationDef
): Promise<{ read: boolean; write: boolean }> {
  const operations = definition.authStrategies.find(
    (item) => item.type === "connection"
  )?.consumerOperations
  const connection = account.connectionId && (await getAuthConnection(account.connectionId))
  if (!operations || !connection || connection.status !== "connected")
    return { read: false, write: false }
  if (connection.ownerPluginId === account.pluginId) return { read: true, write: true }
  const projections = (await listServiceConnections({ pluginId: account.pluginId })).filter(
    ({ providerRef }) =>
      providerRef.kind === "integration" &&
      providerRef.accountId === account.id &&
      providerRef.authConnectionRef === account.connectionId
  )
  const granted = await Promise.all(
    projections.map(async (projection) => {
      const grants = await listConsumerGrants(projection.id, account.pluginId)
      return new Set(
        grants
          .filter(
            (grant) =>
              grant.connectionRevision === connection.revision &&
              grant.providerFingerprint === projection.providerFingerprint
          )
          .flatMap((grant) => grant.operationPatterns)
      )
    })
  )
  const allows = (wanted: readonly string[]) =>
    granted.length > 0 && granted.every((set) => wanted.every((operation) => set.has(operation)))
  return { read: allows(operations.read), write: allows(operations.write) }
}
