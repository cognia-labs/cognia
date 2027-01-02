/**
 * Capability projector translating managed MCP server discovery snapshots
 * (tools, UI resources, resources, and prompts) into catalog entries and chat surfaces.
 */

import type { McpCapabilityCacheRow, McpServer } from "@cognia/agent-config-types"

import type {
  ExternalCapability,
  ExternalServiceSurface,
  ServiceConnection,
} from "@cognia/plugin-contract/types/external-service"

import { canRunMcpServer } from "@/lib/mcp/server-definition"
import { defaultMcpRuntimeGateway } from "@/lib/mcp/runtime-gateway"
import { matchesToolPattern, resolveDeniedToolNames } from "@/lib/mcp/tool-rules"
import { getExternalService, registerExternalCapabilities } from "../catalog"
import { syncManagedMcpChatSurfaces } from "./mcp-chat"

export async function withdrawManagedMcpCapabilities({
  pluginId,
  serviceId,
  providerId,
  providerRef,
}: Pick<
  ServiceConnection,
  "pluginId" | "serviceId" | "providerId" | "providerRef"
>): Promise<void> {
  if (providerRef.kind !== "mcp") return
  const service = pluginId && getExternalService(pluginId, serviceId)
  if (
    pluginId &&
    service &&
    service.definition.providers.some(
      (provider) => provider.id === providerId && provider.kind === "mcp"
    )
  ) {
    registerExternalCapabilities(pluginId, serviceId, providerId, [], "replace")
  }
  await defaultMcpRuntimeGateway.closeServer(providerRef.serverId)
}

/**
 * Project discovered capabilities of a plugin-managed MCP server into the catalog and chat surfaces.
 * `enabledSurfaces` is where its connection may be used, which can be less than the package declares.
 */
export function projectManagedMcpCapabilities(
  server: McpServer,
  discovery: Pick<McpCapabilityCacheRow, "tools" | "resources" | "prompts">,
  enabledSurfaces: readonly ExternalServiceSurface[]
): boolean {
  const managed = server.managedBy
  if (!managed) return false
  const service = getExternalService(managed.pluginId, managed.serviceId)
  const provider = service?.definition.providers.find(
    (candidate) => candidate.id === managed.providerId && candidate.kind === "mcp"
  )
  if (!provider || provider.availability === "vendor-pending") return false

  const surfaces = provider.surfaces.filter((surface) => enabledSurfaces.includes(surface))
  const visible = canRunMcpServer(server) ? discovery : { tools: [], resources: [], prompts: [] }
  const denied = new Set(
    resolveDeniedToolNames(
      server,
      visible.tools.map((tool) => tool.name)
    )
  )
  const capabilities = visible.tools.flatMap<ExternalCapability>((tool) => {
    if (denied.has(tool.name)) return []
    const rule = server.toolRiskRules?.find((candidate) =>
      matchesToolPattern(tool.name, candidate.pattern)
    )
    const entries: ExternalCapability[] = [
      {
        pluginId: managed.pluginId,
        serviceId: managed.serviceId,
        providerId: managed.providerId,
        capabilityId: tool.name,
        operationId: rule?.operationId ?? `${managed.serviceId}.${tool.name}`,
        kind: "tool" as const,
        risk: rule?.risk ?? ("write" as const),
        policyKnown: Boolean(rule),
        inputSchema:
          tool.inputSchema && typeof tool.inputSchema === "object"
            ? (tool.inputSchema as Record<string, unknown>)
            : undefined,
        outputSchema:
          tool.outputSchema && typeof tool.outputSchema === "object"
            ? (tool.outputSchema as Record<string, unknown>)
            : undefined,
        scopeSelectors: rule?.selectors,
        surfaces,
      },
    ]
    const ui = tool._meta?.ui
    if (
      ui &&
      typeof ui === "object" &&
      typeof (ui as Record<string, unknown>).resourceUri === "string"
    ) {
      entries.push({
        pluginId: managed.pluginId,
        serviceId: managed.serviceId,
        providerId: managed.providerId,
        capabilityId: `ui:${tool.name}`,
        kind: "ui" as const,
        risk: "read" as const,
        policyKnown: true,
        inputSchema: undefined,
        outputSchema: undefined,
        scopeSelectors: undefined,
        operationId: undefined,
        surfaces,
      })
    }
    return entries
  })
  for (const resource of visible.resources) {
    capabilities.push({
      pluginId: managed.pluginId,
      serviceId: managed.serviceId,
      providerId: managed.providerId,
      capabilityId: resource.uri,
      kind: "resource",
      risk: "read",
      policyKnown: true,
      inputSchema: undefined,
      outputSchema: undefined,
      scopeSelectors: undefined,
      operationId: undefined,
      surfaces,
    })
  }
  for (const prompt of visible.prompts) {
    capabilities.push({
      pluginId: managed.pluginId,
      serviceId: managed.serviceId,
      providerId: managed.providerId,
      capabilityId: prompt.name,
      kind: "prompt",
      risk: "read",
      policyKnown: true,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(
          (prompt.arguments ?? []).map((argument) => [
            argument.name,
            { type: "string", description: argument.description },
          ])
        ),
        required: (prompt.arguments ?? [])
          .filter((argument) => argument.required)
          .map((argument) => argument.name),
        additionalProperties: false,
      },
      outputSchema: undefined,
      scopeSelectors: undefined,
      operationId: undefined,
      surfaces,
    })
  }
  registerExternalCapabilities(
    managed.pluginId,
    managed.serviceId,
    managed.providerId,
    capabilities,
    "replace"
  )
  syncManagedMcpChatSurfaces(server, visible)
  return true
}
