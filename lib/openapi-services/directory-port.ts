// The openapi-services module's implementation of the `openapi-directory` port
// (`types/modules/ports/openapi-directory.ts`, ADR-0250 §14). The list follows
// the database while a form is open, and is empty while nobody listens.

import { liveQuery, type Subscription } from "dexie"

import { loggers } from "@cognia/logging"
import {
  getOpenApiWorkflowAccess,
  isOpenApiServiceActive,
  listOpenApiServices,
} from "@/lib/external-services/openapi/services"
import type {
  OpenApiDirectoryEntry,
  OpenApiDirectoryPort,
} from "@/types/modules/ports/openapi-directory"

const LOCATIONS = ["path", "query", "header", "cookie"] as const
const EMPTY: readonly OpenApiDirectoryEntry[] = []

let entries: readonly OpenApiDirectoryEntry[] = EMPTY
let subscription: Subscription | undefined
const listeners = new Set<() => void>()

/** What a workflow can call now, by name. */
export async function readOpenApiDirectory(): Promise<OpenApiDirectoryEntry[]> {
  const services = await listOpenApiServices()
  return Promise.all(
    services.flatMap((service) => {
      const { connection, row, provider } = service
      if (!provider || !isOpenApiServiceActive(service, "workflow")) return []
      return [
        getOpenApiWorkflowAccess(connection.id).then((granted): OpenApiDirectoryEntry => ({
          connectionId: connection.id,
          label: row.label,
          operations: provider.operations.map((operation) => {
            const body = operation.inputSchema.properties as Record<
              string,
              { properties?: Record<string, unknown> } | undefined
            >
            return {
              operationId: operation.operationId,
              label: operation.summary ?? `${operation.method} ${operation.path}`,
              method: operation.method,
              path: operation.path,
              risk: operation.risk,
              allowed: operation.risk === "read" || granted.includes(operation.operationId),
              arguments: {
                ...Object.fromEntries(
                  LOCATIONS.flatMap((location) => {
                    const names = operation.parameters
                      .filter((parameter) => parameter.in === location)
                      .map((parameter) => parameter.name)
                    return names.length > 0 ? [[location, names]] : []
                  })
                ),
                ...(operation.requestBody
                  ? { body: Object.keys(body.body?.properties ?? {}) }
                  : {}),
              },
            }
          }),
        })),
      ]
    })
  )
}

export const port: OpenApiDirectoryPort = {
  list: () => entries,
  subscribe(onChange) {
    listeners.add(onChange)
    subscription ??= liveQuery(readOpenApiDirectory).subscribe({
      next: (next) => {
        entries = next
        for (const listener of listeners) listener()
      },
      error: (error) => {
        loggers.app.error("imported APIs could not be read", { error: String(error) })
      },
    })
    return () => {
      listeners.delete(onChange)
      if (listeners.size > 0) return
      subscription?.unsubscribe()
      subscription = undefined
      entries = EMPTY
    }
  },
}
