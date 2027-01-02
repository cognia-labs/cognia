/**
 * The imported APIs of this device: read back from storage, paused, signed in
 * to, opened to workflows, and removed.
 */

import type {
  CapabilityGrant,
  ExternalServiceRisk,
  OpenApiImportRow,
  ServiceConnection,
} from "@cognia/plugin-contract/types/external-service"

import {
  getAccountEpoch,
  isCurrentAccountEpoch,
  registerAccountTeardownHook,
} from "@/lib/accounts/switch-barrier"
import {
  getOpenApiImport,
  getServiceConnection,
  listCapabilityGrants,
  listOpenApiImports,
  listServiceConnections,
  putCapabilityGrant,
  removeCapabilityGrant,
  removeOpenApiImport,
  updateServiceConnectionStatus,
} from "@/lib/db/external-services"
import { unregisterExternalServicesByPlugin } from "../catalog"
import {
  hideOpenApiOperations,
  isOpenApiProviderDeclared,
  openApiOwner,
  projectOpenApiImport,
  USER_OPENAPI_OWNER,
} from "./catalog-projection"
import { isCallable, type CompiledOpenApiOperation, type CompiledOpenApiProvider } from "./compiler"
import {
  cleanOpenApiCredentials,
  createOpenApiCredentialStore,
  isOpenApiSignedIn,
  mergeOpenApiCredentials,
  type OpenApiCredentialChanges,
  type OpenApiCredentialStore,
} from "./credentials"
import { compileOpenApiImport } from "./importer"

/** One imported API with its connection and its operations as they were reviewed. */
export interface OpenApiService {
  row: OpenApiImportRow
  connection: ServiceConnection
  provider: CompiledOpenApiProvider
}

/** An import whose document no longer compiles: it can be looked at and removed. */
export interface BrokenOpenApiService extends Omit<OpenApiService, "provider"> {
  provider: null
  error: unknown
}

/**
 * The last compilation of each import. Parsing a document on every call would
 * cost more than the call; an entry is replaced as soon as its row changes.
 */
const compiled = new Map<string, { updatedAt: string; provider: CompiledOpenApiProvider }>()

function providerOf(row: OpenApiImportRow): CompiledOpenApiProvider {
  const known = compiled.get(row.id)
  if (known?.updatedAt === row.updatedAt) return known.provider
  const provider = compileOpenApiImport(row)
  compiled.set(row.id, { updatedAt: row.updatedAt, provider })
  return provider
}

function joined(
  row: OpenApiImportRow,
  connection: ServiceConnection
): OpenApiService | BrokenOpenApiService {
  try {
    return { row, connection, provider: providerOf(row) }
  } catch (error) {
    return { row, connection, provider: null, error }
  }
}

/** Every imported API, by name. */
export async function listOpenApiServices(): Promise<(OpenApiService | BrokenOpenApiService)[]> {
  const [rows, connections] = await Promise.all([listOpenApiImports(), listServiceConnections()])
  return rows
    .flatMap((row) => {
      const connection = connections.find(
        ({ providerRef }) => providerRef.kind === "openapi" && providerRef.importId === row.id
      )
      return connection ? [joined(row, connection)] : []
    })
    .sort((left, right) => left.row.label.localeCompare(right.row.label))
}

/**
 * The kinds of operation a run on `surface` could call, from the stored
 * reviews alone: asked before every turn, so no document is compiled for it.
 */
export async function listOpenApiRisks(
  surface: "chat" | "workflow"
): Promise<Set<ExternalServiceRisk>> {
  const [rows, connections] = await Promise.all([listOpenApiImports(), listServiceConnections()])
  const risks = new Set<ExternalServiceRisk>()
  for (const connection of connections) {
    const { providerRef } = connection
    if (providerRef.kind !== "openapi") continue
    const row = rows.find(({ id }) => id === providerRef.importId)
    if (!row || !isOpenApiServiceActive({ row, connection }, surface)) continue
    for (const { risk, disabled } of Object.values(row.operations)) if (!disabled) risks.add(risk)
  }
  return risks
}

/** The imported API behind a connection. */
export async function getOpenApiService(connectionId: string): Promise<OpenApiService | null> {
  const connection = await getServiceConnection(connectionId)
  if (connection?.providerRef.kind !== "openapi") return null
  const row = await getOpenApiImport(connection.providerRef.importId)
  return row ? { row, connection, provider: providerOf(row) } : null
}

/** Whether the service can be called now from `surface`. */
export function isOpenApiServiceActive(
  service: Pick<OpenApiService, "row" | "connection">,
  surface: "chat" | "workflow"
): boolean {
  return (
    service.connection.status === "connected" &&
    service.connection.enabledSurfaces.includes(surface) &&
    service.row.trust !== "blocked" &&
    isOpenApiProviderDeclared(service.row)
  )
}

/** The schemes with a stored secret, with their user names and never the secrets. */
export async function listOpenApiSignIns(
  importId: string,
  store: OpenApiCredentialStore = createOpenApiCredentialStore()
): Promise<Record<string, { username?: string }>> {
  return Object.fromEntries(
    Object.entries(await store.load(importId)).map(([id, { username }]) => [
      id,
      username === undefined ? {} : { username },
    ])
  )
}

/** Change the stored sign-in and let the connection say whether it is enough. */
export async function changeOpenApiCredentials(
  service: OpenApiService,
  changes: OpenApiCredentialChanges,
  store: OpenApiCredentialStore = createOpenApiCredentialStore()
): Promise<ServiceConnection> {
  const clean = cleanOpenApiCredentials(
    service.provider.securitySchemes,
    mergeOpenApiCredentials(await store.load(service.row.id), changes)
  )
  await store.save(service.row.id, clean)
  return updateServiceConnectionStatus(
    service.connection.id,
    isOpenApiSignedIn(service.provider, clean) ? "connected" : "needs-auth"
  )
}

export function setOpenApiServicePaused(
  connectionId: string,
  paused: boolean
): Promise<ServiceConnection> {
  return updateServiceConnectionStatus(connectionId, paused ? "suspended" : "resume")
}

const workflowGrantId = (connectionId: string) => `openapi-workflow:${connectionId}`

/** The changes workflows may make without asking: a run has nobody to ask. */
export async function getOpenApiWorkflowAccess(connectionId: string): Promise<string[]> {
  const grants = await listCapabilityGrants(connectionId)
  return grants.find((grant) => grant.id === workflowGrantId(connectionId))?.operationPatterns ?? []
}

/** The changes workflows can be allowed to make. */
export function listOpenApiWorkflowChanges(
  provider: CompiledOpenApiProvider
): CompiledOpenApiOperation[] {
  return provider.operations.filter(
    (operation) =>
      operation.risk !== "read" &&
      isCallable(operation) &&
      // A grant reads a trailing `*` as "everything that starts with this".
      !operation.operationId.includes("*")
  )
}

/** Let workflows make exactly these changes. An empty list takes the access back. */
export async function setOpenApiWorkflowAccess(
  service: OpenApiService,
  operationIds: readonly string[]
): Promise<void> {
  const id = workflowGrantId(service.connection.id)
  const operations = listOpenApiWorkflowChanges(service.provider).filter(({ operationId }) =>
    operationIds.includes(operationId)
  )
  if (operations.length === 0) {
    await removeCapabilityGrant(id)
    return
  }
  const now = new Date().toISOString()
  const grant: CapabilityGrant = {
    id,
    connectionId: service.connection.id,
    providerFingerprint: service.connection.providerFingerprint,
    operationPatterns: operations.map((operation) => operation.operationId),
    ...(operations.some((operation) => operation.risk === "destructive")
      ? { allowDestructive: true }
      : {}),
    createdAt: now,
    updatedAt: now,
  }
  await putCapabilityGrant(grant)
}

/**
 * Remove an imported API: its sign-in first, so a failure halfway leaves a
 * visible service without a secret and never a secret without a service.
 */
export async function removeOpenApiService(
  importId: string,
  store: OpenApiCredentialStore = createOpenApiCredentialStore()
): Promise<void> {
  const row = await getOpenApiImport(importId)
  await store.delete(importId)
  await removeOpenApiImport(importId)
  compiled.delete(importId)
  if (row?.sourceKind === "plugin") hideOpenApiOperations(row)
  else await projectOpenApiServices(USER_OPENAPI_OWNER)
}

/**
 * Show the stored imports in the catalog, all of them or one owner's. An
 * owner's are rebuilt whole, so one that was removed disappears.
 */
export async function projectOpenApiServices(owner?: string): Promise<number> {
  const epoch = getAccountEpoch()
  const services = await listOpenApiServices()
  // The next profile's catalog must not list this one's services.
  if (!isCurrentAccountEpoch(epoch)) return 0
  if (owner === undefined || owner === USER_OPENAPI_OWNER) {
    unregisterExternalServicesByPlugin(USER_OPENAPI_OWNER)
  }
  let projected = 0
  for (const { row, connection, provider } of services) {
    if (!provider || (owner !== undefined && openApiOwner(row) !== owner)) continue
    projectOpenApiImport(row, connection, provider)
    projected += 1
  }
  return projected
}

registerAccountTeardownHook("openapi-services", () => {
  compiled.clear()
  unregisterExternalServicesByPlugin(USER_OPENAPI_OWNER)
})
