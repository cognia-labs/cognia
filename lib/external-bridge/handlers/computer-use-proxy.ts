/** Node transport for the canonical automation proxy; contains no renderer dependencies. */
import {
  createSharedTcpProxyClient,
  tcpProxyRequestId,
  type TcpProxyEnvelope,
} from "../tcp-ndjson-proxy-client"
import type { ComputerUseInput, ComputerUseOutput } from "./computer-use"

const sharedClient = createSharedTcpProxyClient({
  label: "automation_proxy",
  envVarName: "COGNIA_AUTOMATION_PROXY",
})

export async function computerUse(input: ComputerUseInput): Promise<ComputerUseOutput> {
  try {
    return { ok: true, result: await sidecarPath(input) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function sidecarPath(input: ComputerUseInput): Promise<unknown> {
  const addr = typeof process !== "undefined" ? process.env?.COGNIA_AUTOMATION_PROXY : undefined
  const token =
    typeof process !== "undefined" ? process.env?.COGNIA_AUTOMATION_PROXY_TOKEN : undefined
  if (!addr || !token) {
    throw new Error(
      "computer_use over MCP requires the Cognia desktop runtime — set " +
        "COGNIA_AUTOMATION_PROXY and COGNIA_AUTOMATION_PROXY_TOKEN"
    )
  }
  const response = await sharedClient.send(addr, toEnvelope(input, token))
  if (!response.ok) {
    throw new Error(response.error ?? `${input.operation} failed`)
  }
  return response.result
}

function toEnvelope(input: ComputerUseInput, token: string): TcpProxyEnvelope {
  const base = { id: tcpProxyRequestId(), token }
  switch (input.operation) {
    case "listApps":
      return { ...base, command: "desktop_list_apps", args: {} }
    case "getAppState":
      return {
        ...base,
        command: "desktop_get_app_state",
        args: {
          sessionId: input.sessionId,
          turnKey: requireNonEmpty(input.turnKey, "turnKey"),
          locator: input.locator,
          options: input.options ?? {},
        },
      }
    case "queryElements":
      return {
        ...base,
        command: "desktop_query_elements",
        args: {
          sessionId: input.sessionId,
          lineageId: input.lineageId,
          revision: input.revision,
          locator: input.locator,
          limit: input.limit,
        },
      }
    case "expandElement":
      return {
        ...base,
        command: "desktop_expand_element",
        args: {
          handle: input.handle,
          continuationToken: input.continuationToken,
          limit: input.limit,
        },
      }
    case "performAction":
      return {
        ...base,
        command: "desktop_perform_action",
        args: {
          turnKey: requireNonEmpty(input.turnKey, "turnKey"),
          request: input.request,
        },
      }
    case "zoom":
      return {
        ...base,
        command: "desktop_zoom",
        args: {
          sessionId: input.sessionId,
          lineageId: input.lineageId,
          revision: input.revision,
          region: input.region,
        },
      }
  }
}

function requireNonEmpty(value: string, label: string): string {
  if (!value.trim()) {
    throw new Error(`${label} must be a non-empty authenticated turn identifier`)
  }
  return value
}

export const __testing__ = {
  resetProxyClient(): void {
    sharedClient.reset()
  },
}
