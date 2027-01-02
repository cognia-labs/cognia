import type { PluginServiceDef } from "@cognia/plugin-contract/types/plugin/plugin-service"
import { MCP_PRESETS, type McpPreset } from "@/lib/mcp/presets"
import { listMcpServerPresetEntries } from "@/lib/plugin/registries/mcp-server-preset-registry"

/** A service some plugin declares, as the external service catalog lists it. */
interface DeclaredService {
  pluginId: string
  definition: PluginServiceDef
}

/** The managed service a plugin's own definitions run from this preset, if any. */
function managedServiceOf(
  services: readonly DeclaredService[],
  pluginId: string,
  presetId: string
): McpPreset["managedService"] {
  for (const { pluginId: owner, definition } of services) {
    if (owner !== pluginId) continue
    const provider = definition.providers.find(
      (entry) => entry.kind === "mcp" && entry.contributionId === presetId
    )
    if (provider)
      return {
        serviceId: definition.id,
        vendorPending: provider.availability === "vendor-pending",
      }
  }
  return undefined
}

/**
 * Static curated presets followed by enabled plugin contributions; static ids cannot be shadowed.
 * `services` is what the plugins declare now: it marks the presets Cognia already runs for one.
 */
export function listMcpPresetCatalog(services: readonly DeclaredService[]): McpPreset[] {
  const ids = new Set(MCP_PRESETS.map((preset) => preset.id))
  const dynamic = listMcpServerPresetEntries().flatMap(({ id, entry, pluginId }) => {
    if (ids.has(id)) return []
    ids.add(id)
    const managedService = pluginId ? managedServiceOf(services, pluginId, id) : undefined
    return [
      {
        id,
        name: entry.name,
        description: entry.description ?? "",
        icon: entry.icon ?? "🔌",
        transport: entry.transport,
        config: entry.config,
        fields: entry.fields ?? [],
        defaultDisallowedTools: entry.defaultDisallowedTools,
        docsUrl: entry.docsUrl,
        tags: entry.tags,
        ...(managedService ? { managedService } : {}),
      },
    ] satisfies McpPreset[]
  })
  return [...MCP_PRESETS, ...dynamic]
}
