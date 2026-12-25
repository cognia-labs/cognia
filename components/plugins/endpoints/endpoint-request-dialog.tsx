"use client"

/**
 * The question behind `ctx.endpoints.request` (ADR-0279). Mounted once at the
 * app root. In a window without it the call answers that it cannot ask.
 */

import { useEffect, useState } from "react"

import {
  answerEndpointRequest,
  mountEndpointRequestHost,
  useEndpointRequestStore,
  type EndpointRequest,
} from "@/lib/plugin/endpoints/request"

import { AddEndpointDialog, type AddedEndpoint } from "./add-endpoint-dialog"
import { EndpointSignInDialog } from "./endpoint-sign-in-dialog"

export function EndpointRequestDialog() {
  const request = useEndpointRequestStore((state) => state.queue[0])
  useEffect(() => mountEndpointRequestHost(), [])
  return request ? <Question key={request.id} request={request} /> : null
}

function Question({ request }: { request: EndpointRequest }) {
  const [added, setAdded] = useState<AddedEndpoint | null>(null)
  if (added) {
    // It is added either way. Without a sign-in its calls say what is missing.
    return (
      <EndpointSignInDialog
        host={null}
        endpoint={added}
        onClose={() => answerEndpointRequest(request.id, added.endpointId)}
      />
    )
  }
  return (
    <AddEndpointDialog
      host={null}
      pluginId={request.pluginId}
      declarationId={request.declarationId}
      onAdded={(answer) =>
        answer.kind === "mcp"
          ? setAdded(answer)
          : answerEndpointRequest(request.id, answer.endpointId)
      }
      onClose={() => answerEndpointRequest(request.id, null)}
    />
  )
}
