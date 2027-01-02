/**
 * Plugin lifecycle management for external service connections, managed MCP
 * presets, consumer access revocation, and terminal uninstall cleanup.
 */

import type { McpServer } from "@cognia/agent-config-types"
import { loggers } from "@cognia/logging"

import { deleteBrowserProfile } from "@/lib/db/browser-profiles"
import {
  getServiceConnection,
  invalidateCapabilityGrants,
  listServiceConnections,
  managedMcpConnectionId,
  putServiceConnection,
  removePluginExternalServiceState,
  removeServiceConnection,
  resumePluginServiceConnections,
  suspendPluginServiceConnections,
} from "@/lib/db/external-services"
import {
  createMcpServer,
  deleteMcpServer,
  getMcpServer,
  listMcpServersByPlugin,
  updateMcpServer,
} from "@/lib/db/mcp-servers"
import { deleteIntegrationAccount } from "@/lib/integrations/ingress-client"
import { getDb } from "@/lib/db/schema"
import { revokeConsumerAccess } from "@/lib/plugin/auth/revoke-consumer-access"
import { queueAccessTeardown, runAccessTeardown } from "./access-teardown"
import { createOpenApiCredentialStore } from "./openapi/credentials"
import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"
import { deleteMcpCredentials } from "@/lib/mcp/credentials"
import { sha256Hex } from "@/lib/share/hash"
import type {
  ExternalServiceSurface,
  ServiceConnection,
  ServiceConnectionStatus,
} from "@cognia/plugin-contract/types/external-service"
import type {
  PluginManifest,
  PluginMcpServerPresetDef,
} from "@cognia/plugin-contract/types/plugin/index"

const log = loggers.mcp.child("managed-services")

/** Show again what a server offered before its plugin was off, from the saved discovery. */
async function restoreManagedCapabilities(serverId: string): Promise<void> {
  const { hydrateMcpChatSurfacesForServer } = await import("./providers/mcp-chat")
  await hydrateMcpChatSurfacesForServer(serverId)
}

interface ExternalServiceLifecycleDeps {
  listMcpServersByPlugin: typeof listMcpServersByPlugin
  createMcpServer: typeof createMcpServer
  updateMcpServer: typeof updateMcpServer
  deleteMcpServer: typeof deleteMcpServer
  getServiceConnection: typeof getServiceConnection
  listServiceConnections: typeof listServiceConnections
  putServiceConnection: typeof putServiceConnection
  removeServiceConnection: typeof removeServiceConnection
  invalidateCapabilityGrants: typeof invalidateCapabilityGrants
  resumePluginServiceConnections: typeof resumePluginServiceConnections
  restoreManagedCapabilities: typeof restoreManagedCapabilities
}

const defaultDeps: ExternalServiceLifecycleDeps = {
  listMcpServersByPlugin,
  createMcpServer,
  updateMcpServer,
  deleteMcpServer,
  getServiceConnection,
  listServiceConnections,
  putServiceConnection,
  removeServiceConnection,
  invalidateCapabilityGrants,
  resumePluginServiceConnections,
  restoreManagedCapabilities,
}

function hasExternalServicePersistence(): boolean {
  return typeof indexedDB !== "undefined"
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)])
  )
}

/** Compute a deterministic SHA-256 fingerprint for a plugin-managed MCP preset definition. */
export async function managedMcpPresetFingerprint(input: {
  pluginId: string
  pluginVersion: string
  serviceId: string
  providerId: string
  preset: PluginMcpServerPresetDef
}): Promise<string> {
  return sha256Hex(
    JSON.stringify(
      canonicalize({
        pluginId: input.pluginId,
        pluginVersion: input.pluginVersion,
        serviceId: input.serviceId,
        providerId: input.providerId,
        contributionId: input.preset.id,
        transport: input.preset.transport,
        config: input.preset.config,
        fields: input.preset.fields,
        toolRiskRules: input.preset.toolRiskRules,
      })
    )
  )
}

function managedServerName(pluginId: string, serviceId: string, providerId: string): string {
  return `${pluginId}-${serviceId}-${providerId}`
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
}

type ManagedDeclaration = NonNullable<NonNullable<McpServer["managedBy"]>["declaration"]>

/** The MCP providers a manifest offers, each with the preset that defines its server. */
function declaredMcpProviders(manifest: PluginManifest) {
  return (manifest.services ?? []).flatMap((service) =>
    service.providers.flatMap((provider) => {
      const preset =
        provider.kind === "mcp" &&
        manifest.mcpServerPresets?.find((entry) => entry.id === provider.contributionId)
      return preset ? [{ service, provider, preset }] : []
    })
  )
}

function sameDeclaration(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right))
}

/**
 * Where the service may be used after an upgrade: what the package declares
 * now, minus what the user had switched off of what it declared before.
 */
function reconciledSurfaces(
  declared: readonly ExternalServiceSurface[],
  previous: readonly ExternalServiceSurface[] | undefined,
  enabled: readonly ExternalServiceSurface[] | undefined
): { surfaces: ExternalServiceSurface[]; widened: boolean } {
  if (!enabled) return { surfaces: [...declared], widened: false }
  const switchedOff = (previous ?? enabled).filter((surface) => !enabled.includes(surface))
  const kept = declared.filter((surface) => !switchedOff.includes(surface))
  // A package that now offers only surfaces the user had switched off is a
  // different offer. It starts over, and the review below says so.
  const surfaces = kept.length > 0 ? kept : [...declared]
  return { surfaces, widened: surfaces.some((surface) => !enabled.includes(surface)) }
}

/**
 * Whether there is anything to bring in line with `manifest`: something it
 * offers, or something an earlier version offered and this one dropped.
 */
export async function hasPluginExternalServices(
  pluginId: string,
  manifest: PluginManifest
): Promise<boolean> {
  if (manifest.services?.length || manifest.integrations?.length) return true
  return hasExternalServicePersistence() && (await listServiceConnections({ pluginId })).length > 0
}

/**
 * Install, update and retire a plugin's managed MCP servers so that they match
 * `manifest`, without connecting to any service.
 *
 * The rows themselves are the previous declaration: one the manifest no longer
 * offers is removed with its connection, grants and entries in other apps.
 * Servers the user created are not managed rows and are never touched.
 */
export async function reconcilePluginExternalServiceConnections(
  pluginId: string,
  manifest: PluginManifest,
  deps: ExternalServiceLifecycleDeps = defaultDeps
): Promise<number> {
  const declared = declaredMcpProviders(manifest)
  const isDeclared = (row: { serviceId: string; providerId: string }) =>
    declared.some(
      ({ service, provider }) => service.id === row.serviceId && provider.id === row.providerId
    )
  const managed = (await deps.listMcpServersByPlugin(pluginId)).filter(
    (server) => server.managedBy?.pluginId === pluginId
  )
  for (const server of managed)
    if (server.managedBy && !isDeclared(server.managedBy)) await deps.deleteMcpServer(server.id)
  for (const connection of await deps.listServiceConnections({ pluginId }))
    if (connection.providerRef.kind === "mcp" && !isDeclared(connection))
      await deps.removeServiceConnection(connection.id)

  const serverIds: string[] = []
  for (const { service, provider, preset } of declared) {
    const specFingerprint = await managedMcpPresetFingerprint({
      pluginId,
      pluginVersion: manifest.version,
      serviceId: service.id,
      providerId: provider.id,
      preset,
    })
    const declaration: ManagedDeclaration = {
      transport: preset.transport,
      config: preset.config,
      surfaces: [...provider.surfaces],
      disallowedTools: [...(preset.defaultDisallowedTools ?? [])],
    }
    const managedBy = {
      pluginId,
      serviceId: service.id,
      providerId: provider.id,
      contributionId: provider.contributionId,
      sourceVersion: manifest.version,
      specFingerprint,
      declaration,
    }
    const id = managedMcpConnectionId(pluginId, service.id, provider.id)
    const existing = await deps.getServiceConnection(id)
    const server = managed.find(
      ({ managedBy: owner }) => owner?.serviceId === service.id && owner.providerId === provider.id
    )
    const previous = server?.managedBy?.declaration
    const { surfaces, widened } = reconciledSurfaces(
      provider.surfaces,
      previous?.surfaces,
      server && existing?.enabledSurfaces
    )
    const changed = Boolean(server) && server?.managedBy?.specFingerprint !== specFingerprint
    const reopen = changed || widened
    let serverId: string
    if (!server) {
      const created = await deps.createMcpServer({
        name: managedServerName(pluginId, service.id, provider.id),
        displayName: preset.name,
        transport: preset.transport,
        config: preset.config as McpServer["config"],
        enabled: false,
        origin: "plugin",
        pluginId,
        trust: { state: "pending" },
        managedBy,
        toolRiskRules: preset.toolRiskRules,
        disallowedTools: preset.defaultDisallowedTools,
      })
      serverId = created.id
    } else {
      serverId = server.id
      // The user's own edits, such as leave to reach a local address, stay
      // until the package itself points the server somewhere else.
      const redefined = previous
        ? !sameDeclaration(
            [previous.transport, previous.config],
            [declaration.transport, declaration.config]
          )
        : changed
      const newlyOff = declaration.disallowedTools.filter(
        (tool) => !previous?.disallowedTools.includes(tool)
      )
      if (reopen || !sameDeclaration(previous, declaration))
        await deps.updateMcpServer(server.id, {
          managedBy,
          // Only ever adds: a tool the user took away stays away, whatever the
          // package allows now.
          disallowedTools: [...(server.disallowedTools ?? []), ...newlyOff],
          ...(changed ? { displayName: preset.name, toolRiskRules: preset.toolRiskRules } : {}),
          ...(redefined
            ? { transport: preset.transport, config: preset.config as McpServer["config"] }
            : {}),
          ...(reopen ? { trust: { state: "pending" } } : {}),
        })
    }

    const now = new Date().toISOString()
    await deps.putServiceConnection({
      id,
      pluginId,
      serviceId: service.id,
      providerId: provider.id,
      runtimeTargetId: "local",
      accountLabel: preset.name,
      status: reconciledStatus(
        provider.availability === "vendor-pending",
        server && !reopen ? existing : undefined
      ),
      providerFingerprint: specFingerprint,
      providerRef: { kind: "mcp", serverId },
      enabledSurfaces: surfaces,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
    if (existing && (!server || reopen)) await deps.invalidateCapabilityGrants(id, specFingerprint)
    serverIds.push(serverId)
  }
  await deps.resumePluginServiceConnections(pluginId)
  for (const serverId of serverIds) {
    try {
      await deps.restoreManagedCapabilities(serverId)
    } catch (error) {
      // The server works without its last tool list; the next test fills it in.
      log.warn("could not restore a managed MCP server's saved capabilities", {
        serverId,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return serverIds.length
}

/**
 * The status to store for a managed MCP connection. `blocked` always means the
 * vendor does not admit Cognia, so it goes as soon as the package lifts that.
 */
function reconciledStatus(
  vendorPending: boolean,
  reviewed: ServiceConnection | undefined
): ServiceConnectionStatus {
  if (vendorPending) return "blocked"
  const status = reviewed?.status === "suspended" ? reviewed.suspendedFromStatus : reviewed?.status
  return !status || status === "blocked" ? "pending" : status
}

/** Suspend all active external service connections owned by `pluginId`. */
export async function suspendPluginExternalServices(pluginId: string): Promise<number> {
  if (!hasExternalServicePersistence()) return 0
  return suspendPluginServiceConnections(pluginId)
}

/** Revoke a consumer, never its shared Host connections. Runs before runtime teardown. */
export async function removePluginConnectionAccess(
  pluginId: string,
  purgeData = false
): Promise<void> {
  if (!hasExternalServicePersistence()) return
  const db = getDb()
  const refs = new Set<AuthConnectionRef>()
  for (const account of await db.integrationAccounts.where("pluginId").equals(pluginId).toArray())
    if (account.connectionId) refs.add(account.connectionId as AuthConnectionRef)
  for (const binding of await db.connectionBindings
    .filter((row) => row.consumerPluginId === pluginId)
    .toArray())
    refs.add(binding.connectionRef)
  for (const ref of refs) await revokeConsumerAccess(ref, pluginId, { removeAccounts: true })
  await db.transaction("rw", db.connectionBindings, db.capabilityGrants, async () => {
    await db.connectionBindings.filter((row) => row.consumerPluginId === pluginId).delete()
    await db.capabilityGrants.filter((row) => row.consumerPluginId === pluginId).delete()
  })
  if (purgeData) {
    const target = { kind: "plugin-data" as const, pluginId }
    await queueAccessTeardown(target)
    await runAccessTeardown(target)
  }
}

/** Terminal lifecycle cleanup including provider-owned credentials and profiles. */
export async function purgePluginExternalServices(pluginId: string): Promise<void> {
  if (!hasExternalServicePersistence()) return
  const target = { kind: "plugin-data" as const, pluginId }
  await queueAccessTeardown(target)
  await runAccessTeardown(target)
  const removed = await removePluginExternalServiceState(pluginId)
  for (const serverId of removed.mcpServerIds) {
    const server = await getMcpServer(serverId)
    if (server) await deleteMcpCredentials(server)
    await deleteMcpServer(serverId)
  }
  const openApiCredentials = createOpenApiCredentialStore()
  for (const importId of removed.openApiImportIds) await openApiCredentials.delete(importId)
  for (const integrationAccountId of removed.integrationAccountIds) {
    // Keep the account/route identity while a best-effort purger still owes
    // work. A startup retry can then find data beyond the dead-letter window.
    const account = await getDb().integrationAccounts.get(integrationAccountId)
    if (
      account?.connectionId &&
      (await getDb()
        .integrationAudit.where("kind")
        .equals("access.cleanup.pending")
        .filter((row) => {
          const target = row.detail?.target as
            | { kind?: string; ref?: string; consumerPluginId?: string; pluginId?: string }
            | undefined
          return target?.kind === "plugin-data"
            ? target.pluginId === pluginId
            : target !== undefined &&
                target.ref === account.connectionId &&
                (target.kind === "connection" || target.consumerPluginId === pluginId)
        })
        .count())
    )
      continue
    await deleteIntegrationAccount(pluginId, integrationAccountId)
  }
  for (const profileId of removed.browserProfileIds) {
    await deleteBrowserProfile(profileId)
  }
}
