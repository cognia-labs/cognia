/**
 * Shows imported APIs in the external service catalog, which the composer and
 * the service cards read. Calls never depend on it: they resolve the stored
 * import itself, so nothing waits for this after a restart.
 */

import type {
  OpenApiImportRow,
  ServiceConnection,
} from "@cognia/plugin-contract/types/external-service"

import {
  getExternalService,
  registerExternalCapabilities,
  registerExternalServices,
} from "../catalog"
import type { CompiledOpenApiProvider } from "./compiler"
import { projectOpenApiCapabilities } from "./runtime"

/** The owner of imports that no plugin declares. */
export const USER_OPENAPI_OWNER = "user"

/** Whose catalog entry an import is. */
export function openApiOwner(row: Pick<OpenApiImportRow, "pluginId">): string {
  return row.pluginId ?? USER_OPENAPI_OWNER
}

/**
 * Register a stored import and its callable operations. An API a plugin
 * declares shows under that plugin's own service, and not at all while the
 * plugin is off.
 */
export function projectOpenApiImport(
  row: OpenApiImportRow,
  connection: ServiceConnection,
  provider: CompiledOpenApiProvider
): void {
  const pluginId = openApiOwner(row)
  if (row.sourceKind !== "plugin") {
    registerExternalServices(pluginId, [
      {
        id: row.serviceId,
        label: row.label,
        fallbackPolicy: "never",
        providers: [
          {
            id: row.providerId,
            kind: "openapi",
            contributionId: row.id,
            priority: 100,
            surfaces: connection.enabledSurfaces,
          },
        ],
      },
    ])
  } else if (!isOpenApiProviderDeclared(row)) return
  // An operation that left the document must leave the catalog with it.
  hideOpenApiOperations(row)
  projectOpenApiCapabilities({
    pluginId,
    serviceId: row.serviceId,
    providerId: row.providerId,
    surfaces: connection.enabledSurfaces,
    provider,
  })
}

/** Take an import's operations out of the catalog and leave its service there. */
export function hideOpenApiOperations(
  row: Pick<OpenApiImportRow, "pluginId" | "serviceId" | "providerId" | "sourceKind">
): void {
  const service = getExternalService(openApiOwner(row), row.serviceId)
  if (!service?.definition.providers.some((provider) => provider.id === row.providerId)) return
  registerExternalCapabilities(service.pluginId, row.serviceId, row.providerId, [], "replace")
}

/** Whether the plugin an import came from runs here and still offers the API. */
export function isOpenApiProviderDeclared(
  row: Pick<OpenApiImportRow, "pluginId" | "serviceId" | "providerId" | "sourceKind">
): boolean {
  if (row.sourceKind !== "plugin") return true
  return (
    getExternalService(openApiOwner(row), row.serviceId)?.definition.providers.some(
      (provider) => provider.id === row.providerId && provider.kind === "openapi"
    ) ?? false
  )
}
