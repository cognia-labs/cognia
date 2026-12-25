/** `ctx.endpoints` (ADR-0279). */

import { nanoid } from "nanoid"
import type { PluginManifest, PluginPermission } from "@cognia/plugin-contract/types/plugin/plugin"
import type {
  PluginEndpoint,
  PluginEndpointCallOptions,
  PluginEndpointDef,
  PluginEndpointKind,
  PluginEndpointsAPI,
} from "@cognia/plugin-contract/types/plugin/plugin-endpoint"
import { runPersonalEgressOperation } from "@/lib/execution/personal-egress"
import { pluginEgressContextResolver } from "@/lib/plugin/core/invocation-identity"
import { invokePluginApi, isPluginGatewayAvailable } from "@/lib/plugin/core/transport"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { getPluginRateLimiter } from "@/lib/plugin/security/rate-limiter"

import { callEndpointTool } from "./call-tool"
import { endpointError } from "./errors"
import { canRequestEndpoint, requestEndpoint } from "./request"
import { needsSignIn } from "./sign-in"

export const ENDPOINT_PERMISSIONS: Record<PluginEndpointKind, PluginPermission> = {
  program: "endpoint:program",
  http: "endpoint:http",
  mcp: "endpoint:mcp",
}

export function createEndpointsAPI(plugin: {
  id: string
  manifest: Pick<PluginManifest, "endpoints">
}): PluginEndpointsAPI {
  const pluginId = plugin.id
  const egressContext = pluginEgressContextResolver(pluginId)
  const limiter = getPluginRateLimiter()

  const requireHost = (api: string) => {
    if (isPluginGatewayAvailable()) return
    throw endpointError(pluginId, api, "NOT_SUPPORTED", "endpoints need a Cognia Host")
  }

  /** One native call that `signal` can stop. */
  const call = async <T>(
    op: "run" | "fetch",
    kind: PluginEndpointKind,
    payload: Record<string, unknown>,
    options: PluginEndpointCallOptions = {}
  ): Promise<T> => {
    const api = `endpoint:${op}`
    requireHost(api)
    const cancelled = () => endpointError(pluginId, api, "CANCELLED", "the call was cancelled")
    if (options.signal?.aborted) throw cancelled()
    limiter.check(pluginId, ENDPOINT_PERMISSIONS[kind])
    const callId = nanoid()
    // The native side answers the call itself with `CANCELLED`, after the
    // program has ended.
    const stop = () =>
      void invokePluginApi(pluginId, "endpoint:cancel", { callId }).catch(() => undefined)
    options.signal?.addEventListener("abort", stop, { once: true })
    try {
      return await runPersonalEgressOperation(egressContext(), () => {
        // Stopped before the call was sent: there is nothing to cancel yet.
        if (options.signal?.aborted) throw cancelled()
        return invokePluginApi<T>(pluginId, api, {
          ...payload,
          callId,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(options.actionRunId === undefined ? {} : { actionRunId: options.actionRunId }),
        })
      })
    } finally {
      options.signal?.removeEventListener("abort", stop)
    }
  }

  const list: PluginEndpointsAPI["list"] = async (declarationId) => {
    if (!isPluginGatewayAvailable()) return []
    const endpoints = await invokePluginApi<PluginEndpoint[]>(
      pluginId,
      "endpoint:list",
      declarationId === undefined ? {} : { declarationId }
    )
    return endpoints.map((endpoint) =>
      endpoint.state === "ready" && needsSignIn(endpoint.id)
        ? { ...endpoint, state: "sign-in-required" }
        : endpoint
    )
  }

  return {
    list,

    async request(declarationId) {
      const api = "endpoint:request"
      requireHost(api)
      const def: PluginEndpointDef | undefined = plugin.manifest.endpoints?.find(
        ({ id }) => id === declarationId
      )
      if (!def) {
        throw endpointError(
          pluginId,
          api,
          "INVALID_REQUEST",
          `the manifest declares no endpoint "${declarationId}"`
        )
      }
      if (!getPermissionGuard().check(pluginId, ENDPOINT_PERMISSIONS[def.kind])) {
        throw endpointError(pluginId, api, "PERMISSION_DENIED", "the permission is not granted")
      }
      if (!canRequestEndpoint()) {
        throw endpointError(
          pluginId,
          api,
          "NOT_SUPPORTED",
          "this Host has no window to ask in. The user can add the endpoint on its device page"
        )
      }
      const endpointId = await requestEndpoint(pluginId, declarationId)
      if (!endpointId) return null
      return (await list(declarationId)).find(({ id }) => id === endpointId) ?? null
    },

    run: (endpointId, args, options) =>
      call("run", "program", { endpointId, args: [...args] }, options),

    fetch: (endpointId, path, init, options) =>
      call(
        "fetch",
        "http",
        {
          endpointId,
          path,
          method: init?.method ?? "GET",
          ...(init?.body === undefined ? {} : { body: init.body }),
        },
        options
      ),

    async callTool(endpointId, tool, args, options = {}) {
      requireHost("endpoint:callTool")
      if (options.signal?.aborted) {
        throw endpointError(pluginId, "endpoint:callTool", "CANCELLED", "the call was cancelled")
      }
      limiter.check(pluginId, ENDPOINT_PERMISSIONS.mcp)
      return runPersonalEgressOperation(egressContext(), (operation) =>
        callEndpointTool(pluginId, endpointId, tool, args, options, operation)
      )
    },
  }
}
