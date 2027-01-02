"use client"

import { useMemo, useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import type { ServiceConnectionStatus } from "@cognia/plugin-contract/types/external-service"

import {
  getExternalServiceCatalogRevision,
  listExternalServices,
  subscribeExternalServiceCatalog,
} from "@/lib/external-services/catalog"
import { isOpenApiProviderDeclared } from "@/lib/external-services/openapi/catalog-projection"
import {
  isImportOf,
  listOfferedOpenApis,
  type OfferedOpenApi,
} from "@/lib/external-services/openapi/plugin-source"
import {
  getOpenApiWorkflowAccess,
  listOpenApiServices,
  type BrokenOpenApiService,
  type OpenApiService,
} from "@/lib/external-services/openapi/services"
import { usePluginStore } from "@/stores/plugin-runtime"

/** `unreadable`: its document no longer compiles. `plugin-off`: its plugin does not offer it now. */
export type ImportedOpenApiState = ServiceConnectionStatus | "unreadable" | "plugin-off"

export interface ImportedOpenApi {
  service: OpenApiService | BrokenOpenApiService
  state: ImportedOpenApiState
  /** The changes workflows may make without asking. */
  workflowAccess: readonly string[]
  /** What the plugin it came from offers now. */
  offer?: OfferedOpenApi
}

const NONE: readonly Pick<ImportedOpenApi, "service" | "workflowAccess">[] = []

function stateOf(service: OpenApiService | BrokenOpenApiService): ImportedOpenApiState {
  if (!service.provider) return "unreadable"
  return isOpenApiProviderDeclared(service.row) ? service.connection.status : "plugin-off"
}

/** The imported APIs, and the ones running plugins offer that nobody set up yet. */
export function useOpenApiServices(): {
  apis: ImportedOpenApi[]
  offers: OfferedOpenApi[]
  loading: boolean
} {
  const plugins = usePluginStore((state) => state.plugins)
  const revision = useSyncExternalStore(
    subscribeExternalServiceCatalog,
    getExternalServiceCatalogRevision,
    getExternalServiceCatalogRevision
  )
  const rows = useLiveQuery(
    async () =>
      Promise.all(
        (await listOpenApiServices()).map(async (service) => ({
          service,
          workflowAccess: await getOpenApiWorkflowAccess(service.connection.id),
        }))
      ),
    []
  )
  const loading = rows === undefined
  const stored = rows ?? NONE
  return useMemo(() => {
    // Read through the catalog below: a plugin that stops takes its APIs along.
    void revision
    const offers = listOfferedOpenApis(listExternalServices(), plugins)
    return {
      apis: stored.map((entry) => ({
        ...entry,
        state: stateOf(entry.service),
        offer: offers.find((offer) => isImportOf(offer, entry.service.row)),
      })),
      offers: offers.filter(
        (offer) => !stored.some(({ service }) => isImportOf(offer, service.row))
      ),
      loading,
    }
  }, [stored, loading, plugins, revision])
}
