/**
 * The Host's answers to `discovery_read`, `discovery_mutate` and `mcp_sign_in`
 * (ADR-0279).
 *
 * The desktop's own window calls these handlers directly. For another device
 * the native side has checked its grant, its approval and the shape of the
 * request, and it stamped `callerDeviceId`.
 */

import {
  confirmEndpoint,
  EndpointAddingError,
  prepareEndpoint,
  removeEndpoint,
} from "@/lib/plugin/endpoints/adding"
import {
  cancelEndpointSignIn,
  completeEndpointSignIn,
  endpointSignInStatus,
  LOCAL_DEVICE,
  startEndpointSignIn,
} from "@/lib/plugin/endpoints/sign-in"
import { loggers } from "@/lib/plugin/core/logger"

import {
  discoveryOverview,
  discoveryWorktreeSources,
  forgetEndpointReads,
  previewDiscoveryAction,
  readDiscoveryRecords,
  runDiscoveryAction,
} from "./coordinator"
import { plainLine } from "./records"
import type {
  DiscoveryMutateRequest,
  DiscoveryMutateResults,
  DiscoveryReadRequest,
  DiscoveryReadResults,
  DiscoveryWireResult,
  McpSignInRequest,
  McpSignInResults,
} from "./protocol"

type Stamped = { callerDeviceId?: unknown }

function deviceOf(payload: unknown): string {
  const id = (payload as Stamped | null)?.callerDeviceId
  return typeof id === "string" && id ? id : LOCAL_DEVICE
}

async function answer<T>(op: string, run: () => Promise<T>): Promise<DiscoveryWireResult<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    if (error instanceof EndpointAddingError) return { ok: false, error: { code: error.code } }
    loggers.manager.warn(`[discovery] ${op} failed: ${plainLine(String(error), 300) ?? ""}`)
    return { ok: false, error: { code: "failed" } }
  }
}

/** Reads that a device may cancel, by the id it gave them. */
const open = new Map<string, AbortController>()

async function cancellable<T>(
  deviceId: string,
  requestId: string,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const key = JSON.stringify([deviceId, requestId])
  const stop = new AbortController()
  open.get(key)?.abort()
  open.set(key, stop)
  try {
    return await run(stop.signal)
  } finally {
    if (open.get(key) === stop) open.delete(key)
  }
}

export function handleDiscoveryRead(
  payload: unknown
): Promise<DiscoveryWireResult<DiscoveryReadResults[DiscoveryReadRequest["op"]]>> {
  const request = payload as DiscoveryReadRequest
  const deviceId = deviceOf(payload)
  return answer<DiscoveryReadResults[DiscoveryReadRequest["op"]]>(request.op, async () => {
    switch (request.op) {
      case "overview":
        return discoveryOverview(request.locale)
      case "records": {
        const { pluginId, endpointId, sourceId, readId, locale, refresh } = request
        return cancellable(deviceId, request.requestId, (signal) =>
          readDiscoveryRecords(
            { pluginId, endpointId, sourceId, readId },
            { signal, locale, refresh }
          )
        )
      }
      case "worktree_sources":
        return cancellable(deviceId, request.requestId, (signal) =>
          discoveryWorktreeSources(request.paths, { signal, locale: request.locale })
        )
      case "cancel":
        open.get(JSON.stringify([deviceId, request.requestId]))?.abort()
        return null
      case "action_preview": {
        const { pluginId, endpointId, sourceId, readId, actionId, recordId, locale } = request
        const target = { pluginId, endpointId, sourceId, readId }
        return previewDiscoveryAction({ ...target, actionId, recordId, locale, deviceId })
      }
      case "sign_in_status":
        return endpointSignInStatus(request.pluginId, request.endpointId)
    }
  })
}

export function handleDiscoveryMutate(
  payload: unknown
): Promise<DiscoveryWireResult<DiscoveryMutateResults[DiscoveryMutateRequest["op"]]>> {
  const request = payload as DiscoveryMutateRequest
  const deviceId = deviceOf(payload)
  return answer<DiscoveryMutateResults[DiscoveryMutateRequest["op"]]>(request.op, async () => {
    switch (request.op) {
      case "add_prepare": {
        const { pluginId, declarationId, value, replaces, locale } = request
        return prepareEndpoint({ pluginId, declarationId, value, replaces, locale, deviceId })
      }
      case "add_confirm": {
        const added = await confirmEndpoint({
          token: request.token,
          label: plainLine(request.label),
          deviceId,
        })
        forgetEndpointReads(added.endpointId)
        return added
      }
      case "remove":
        await removeEndpoint(request.pluginId, request.endpointId)
        forgetEndpointReads(request.endpointId)
        return null
      case "action_run":
        return runDiscoveryAction({ token: request.token, deviceId })
    }
  })
}

export function handleMcpSignIn(
  payload: unknown
): Promise<DiscoveryWireResult<McpSignInResults[McpSignInRequest["op"]]>> {
  const request = payload as McpSignInRequest
  const deviceId = deviceOf(payload)
  return answer<McpSignInResults[McpSignInRequest["op"]]>(`sign-in ${request.op}`, async () => {
    switch (request.op) {
      case "start": {
        const { pluginId, endpointId, callback } = request
        return startEndpointSignIn({ pluginId, endpointId, callback, deviceId })
      }
      case "complete": {
        const { attemptId, code, state, iss } = request
        await completeEndpointSignIn({
          attemptId,
          code,
          state,
          deviceId,
          ...(iss === undefined ? {} : { iss }),
        })
        return null
      }
      case "cancel":
        await cancelEndpointSignIn(request.attemptId, deviceId)
        return null
    }
  })
}
