"use client"

import { useEffect, useState } from "react"

/** One operation of an imported API, as a person deciding about a call to it needs it. */
export interface NamedOpenApiOperation {
  /** What the person called the API. */
  api: string
  method: string
  /** The approved server and the path, or the path alone when no server applies. */
  address: string
  summary?: string
  destructive: boolean
}

/**
 * What a tool call means by a service and an operation id. `undefined` while it
 * is looked up, `null` when this device holds no such API or operation: a
 * phone answering for its Host sees only the ids.
 */
export function useOpenApiOperation(
  connectionId: string,
  operationId: string
): NamedOpenApiOperation | null | undefined {
  const [found, setFound] = useState<{
    connectionId: string
    operationId: string
    operation: NamedOpenApiOperation | null
  }>()
  useEffect(() => {
    let current = true
    // The document reader is large, and few approvals are about an API.
    Promise.all([
      import("@/lib/external-services/openapi/services"),
      import("@/lib/external-services/openapi/call"),
    ])
      .then(async ([{ getOpenApiService }, { openApiBaseUrl }]) => {
        const service = await getOpenApiService(connectionId)
        const operation = service?.provider.operations.find(
          (entry) => entry.operationId === operationId
        )
        if (!service || !operation) return null
        return {
          api: service.row.label,
          method: operation.method,
          address: `${openApiBaseUrl(service.row, operation)?.replace(/\/$/, "") ?? ""}${operation.path}`,
          ...(operation.summary ? { summary: operation.summary } : {}),
          destructive: operation.risk === "destructive",
        }
      })
      // A document that no longer reads names nothing; the call itself says why.
      .catch(() => null)
      .then((operation) => {
        if (current) setFound({ connectionId, operationId, operation })
      })
    return () => {
      current = false
    }
  }, [connectionId, operationId])
  return found?.connectionId === connectionId && found.operationId === operationId
    ? found.operation
    : undefined
}
