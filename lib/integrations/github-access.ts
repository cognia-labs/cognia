/**
 * What a GitHub account may be used for (ADR-0287).
 *
 * A connection by itself allows nothing: ADR-0246 asks for a grant that names
 * the operations. A person decides in three steps, and the Host turns the
 * decision into the grant. Each write still goes through its own approval.
 */
import type {
  IntegrationAccount,
  PluginIntegrationDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type {
  CapabilityGrant,
  ServiceConnection,
} from "@cognia/plugin-contract/types/external-service"
import { getAuthConnection, type AuthConnectionRow } from "@/lib/db/auth-connections"
import { getDb } from "@/lib/db/schema"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  listConsumerGrants,
  listServiceConnections,
  putCapabilityGrant,
} from "@/lib/db/external-services"
import { getRegisteredIntegration } from "./registry"

/** `full` adds what cannot be undone: merging, closing, releasing, deleting. */
export type GithubAccess = "read" | "write" | "full"

const ALLOWED_RISKS = {
  read: ["read"],
  write: ["read", "write"],
  full: ["read", "write", "destructive"],
} as const satisfies Record<GithubAccess, readonly string[]>

const ALLOWED_METHODS = {
  read: ["GET", "HEAD", "OPTIONS"],
  write: ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH"],
  full: ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"],
} as const satisfies Record<GithubAccess, readonly string[]>

/** The plugin's GitHub integration is not running, so there is nothing to grant access to. */
export class GithubAccessUnavailable extends Error {
  constructor() {
    super("The GitHub integration is not running")
    this.name = "GithubAccessUnavailable"
  }
}

export function githubAccessOperations(
  definition: Pick<PluginIntegrationDef, "id" | "actions">,
  access: GithubAccess
): string[] {
  const risks: readonly string[] = ALLOWED_RISKS[access]
  return [
    ...definition.actions
      .filter((action) => risks.includes(action.risk))
      .map((action) => action.operationId ?? `${definition.id}.${action.id}`),
    ...ALLOWED_METHODS[access].map((method) => `${definition.id}.request.${method}`),
  ]
}

type BoundAccount = Pick<IntegrationAccount, "id" | "pluginId" | "integrationId" | "connectionId">
type StoredAccount = BoundAccount & Pick<IntegrationAccountRow, "accessWhenReady">

const grantId = (projection: ServiceConnection) => `github-access:${projection.id}`

async function projectionsOf(account: BoundAccount): Promise<ServiceConnection[]> {
  if (!account.connectionId) return []
  return (await listServiceConnections({ pluginId: account.pluginId })).filter(
    ({ providerRef }) =>
      providerRef.kind === "integration" &&
      providerRef.accountId === account.id &&
      providerRef.authConnectionRef === account.connectionId
  )
}

async function storedGrant(
  projection: ServiceConnection,
  account: BoundAccount
): Promise<CapabilityGrant | undefined> {
  return (await listConsumerGrants(projection.id, account.pluginId)).find(
    (grant) => grant.id === grantId(projection)
  )
}

function accessOf(grant: CapabilityGrant): GithubAccess {
  if (grant.allowDestructive) return "full"
  return grant.operationPatterns.some((pattern) => pattern.endsWith(".request.POST"))
    ? "write"
    : "read"
}

/** What a person allowed this account, or undefined when nothing is. */
export async function readGithubAccess(account: BoundAccount): Promise<GithubAccess | undefined> {
  for (const projection of await projectionsOf(account)) {
    const grant = await storedGrant(projection, account)
    if (grant) return accessOf(grant)
  }
  return undefined
}

async function putAccess(
  account: BoundAccount,
  connection: AuthConnectionRow,
  definition: PluginIntegrationDef,
  projection: ServiceConnection,
  access: GithubAccess,
  previous?: CapabilityGrant
): Promise<void> {
  const now = new Date().toISOString()
  await putCapabilityGrant({
    id: grantId(projection),
    connectionId: projection.id,
    consumerPluginId: account.pluginId,
    connectionRevision: connection.revision,
    providerFingerprint: projection.providerFingerprint,
    accountId: account.id,
    operationPatterns: githubAccessOperations(definition, access),
    allowDestructive: access === "full",
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  })
}

/** Applies a person's decision. It replaces the previous one, wider or narrower. */
export async function setGithubAccess(account: BoundAccount, access: GithubAccess): Promise<void> {
  await applyAccess(account, access)
  await forgetWaitingAccess(account)
}

/** For a new account: a plugin that stopped meanwhile gets the access when it runs again. */
export async function startGithubAccess(
  account: BoundAccount,
  access: GithubAccess
): Promise<void> {
  try {
    await setGithubAccess(account, access)
  } catch (error) {
    if (!(error instanceof GithubAccessUnavailable)) throw error
    await getDb().integrationAccounts.update(account.id, { accessWhenReady: access })
  }
}

const forgetWaitingAccess = (account: BoundAccount) =>
  getDb().integrationAccounts.update(account.id, { accessWhenReady: undefined })

async function applyAccess(account: BoundAccount, access: GithubAccess): Promise<void> {
  const connection = account.connectionId
    ? await getAuthConnection(account.connectionId)
    : undefined
  const definition = getRegisteredIntegration(account.pluginId, account.integrationId)?.definition
  const projections = await projectionsOf(account)
  if (!connection || !definition || !projections.length) throw new GithubAccessUnavailable()
  for (const projection of projections)
    await putAccess(
      account,
      connection,
      definition,
      projection,
      access,
      await storedGrant(projection, account)
    )
}

/**
 * A plugin update changes the operations a grant was written for, which ends
 * it. The person decided on a level, not on that list, so the level goes on.
 * An account whose access was taken away has no grant left and gets none,
 * unless it came from an earlier version while the plugin was not running.
 */
export async function refreshGithubAccess(accounts: readonly StoredAccount[]): Promise<void> {
  for (const account of accounts) {
    const connection = account.connectionId
      ? await getAuthConnection(account.connectionId)
      : undefined
    const definition = getRegisteredIntegration(account.pluginId, account.integrationId)?.definition
    if (!connection?.keys || !definition) continue
    if (account.accessWhenReady) {
      if ((await projectionsOf(account)).length)
        await setGithubAccess(account, account.accessWhenReady)
      continue
    }
    for (const projection of await projectionsOf(account)) {
      const grant = await storedGrant(projection, account)
      if (!grant) continue
      const access = accessOf(grant)
      const current =
        grant.providerFingerprint === projection.providerFingerprint &&
        grant.connectionRevision === connection.revision &&
        JSON.stringify(grant.operationPatterns) ===
          JSON.stringify(githubAccessOperations(definition, access))
      if (!current) await putAccess(account, connection, definition, projection, access, grant)
    }
  }
}
