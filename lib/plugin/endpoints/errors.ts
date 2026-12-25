/** Errors of `ctx.endpoints`, with the code that the contract names. */

import { nanoid } from "nanoid"
import type { PluginEndpointErrorCode } from "@cognia/plugin-contract/types/plugin/plugin-endpoint"
import { PluginGatewayError } from "@/lib/plugin/core/transport"

export function endpointError(
  pluginId: string,
  api: string,
  code: PluginEndpointErrorCode | "NOT_SUPPORTED" | "INVALID_REQUEST",
  message: string
): PluginGatewayError {
  return new PluginGatewayError({ code, message, requestId: nanoid(), api, pluginId })
}
