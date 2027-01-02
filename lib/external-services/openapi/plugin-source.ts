/**
 * The APIs that plugins declare (`openApiProviders`). Enabling a plugin only
 * offers its API: the person goes through the same review as for a document of
 * their own, and nothing can be called before that. What the manifest adds is
 * where the document comes from, the risks the plugin suggests, and the only
 * server origins it may be used with.
 */

import type { OpenApiImportRow } from "@cognia/plugin-contract/types/external-service"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { PluginOpenApiProviderDef } from "@cognia/plugin-contract/types/plugin/plugin-service"

import { readContainedPluginFile } from "@/lib/plugin/bridge/plugin-file-path"
import type { RegisteredExternalService } from "../catalog"
import {
  inspectOpenApiDocument,
  loadOpenApiFromUrl,
  type ImporterDeps,
  type InspectOpenApiInput,
  type OpenApiInspection,
} from "./importer"

/** An API one service of a running plugin offers. */
export interface OfferedOpenApi {
  pluginId: string
  pluginName: string
  /** Where the plugin is installed, for a document it ships. */
  pluginPath: string
  serviceId: string
  providerId: string
  definition: PluginOpenApiProviderDef
}

/** The APIs the running plugins offer, by name. */
export function listOfferedOpenApis(
  services: readonly RegisteredExternalService[],
  plugins: Readonly<Record<string, { manifest: PluginManifest; path: string } | undefined>>
): OfferedOpenApi[] {
  return services
    .flatMap(({ pluginId, definition }) =>
      definition.providers.flatMap((provider): OfferedOpenApi[] => {
        const plugin = plugins[pluginId]
        const declared = plugin?.manifest.openApiProviders?.find(
          (entry) => provider.kind === "openapi" && entry.id === provider.contributionId
        )
        if (!plugin || !declared) return []
        return [
          {
            pluginId,
            pluginName: plugin.manifest.name,
            pluginPath: plugin.path,
            serviceId: definition.id,
            providerId: provider.id,
            definition: declared,
          },
        ]
      })
    )
    .sort((left, right) => left.definition.label.localeCompare(right.definition.label))
}

/** Whether a stored import is the reviewed form of this offer. */
export function isImportOf(
  offer: OfferedOpenApi,
  row: Pick<OpenApiImportRow, "sourceKind" | "pluginId" | "serviceId" | "providerId">
): boolean {
  return (
    row.sourceKind === "plugin" &&
    row.pluginId === offer.pluginId &&
    row.serviceId === offer.serviceId &&
    row.providerId === offer.providerId
  )
}

function originsOf(addresses: readonly string[]): string[] {
  return addresses.flatMap((address) => {
    try {
      return [new URL(address).origin]
    } catch {
      return []
    }
  })
}

/** Read the document a plugin offers, ready for the person's review. */
export async function loadOfferedOpenApi(
  offer: OfferedOpenApi,
  options: Pick<
    InspectOpenApiInput,
    "approvedExternalRefOrigins" | "serverBaseUrl" | "serverVariables"
  > = {},
  deps?: ImporterDeps,
  readFile: typeof readContainedPluginFile = readContainedPluginFile
): Promise<OpenApiInspection> {
  const { source, allowedOrigins, riskOverrides } = offer.definition
  const input = {
    ...options,
    sourceKind: "plugin" as const,
    ...(riskOverrides ? { riskOverrides } : {}),
    ...(allowedOrigins ? { allowedOrigins: originsOf(allowedOrigins) } : {}),
  }
  if (source.type === "url") return loadOpenApiFromUrl(source.url, input, deps)
  const document = await readFile(offer.pluginId, offer.pluginPath, source.path)
  return inspectOpenApiDocument({ ...input, document }, deps)
}
