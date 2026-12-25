/**
 * Sign-in state of MCP endpoints (ADR-0279), through the native module that
 * keeps the tokens (`crates/cognia-companion-rpc/src/mcp_oauth/endpoint.rs`).
 */

import { isTauri } from "@/lib/native/utils"
import { invokePluginHost } from "@/lib/plugin/core/transport"

/** The device the person sits at, when it is this Host itself. */
export const LOCAL_DEVICE = "this-device"

export type SignInCallback =
  /** The device that signs in listens there, or the person copies the address. */
  | { kind: "loopback"; url: string }
  /** This Host's own public callback route. */
  | { kind: "public" }

export type SignInStart =
  | { status: "authorized" }
  /** `public` was asked for, and this Host has no address of its own. */
  | { status: "no-public-address" }
  | { status: "pending"; attemptId: string; authorizationUrl: string; expiresAtMs: number }

export interface SignInStatus {
  signedIn: boolean
  expiresAtMs: number | null
  pendingAttemptId: string | null
}

/** Set when the server refused the token, until a sign-in or a call succeeds. */
const refused = new Set<string>()

export function needsSignIn(endpointId: string): boolean {
  return refused.has(endpointId)
}

export function noteSignInNeeded(endpointId: string, needed: boolean): void {
  if (needed) refused.add(endpointId)
  else refused.delete(endpointId)
}

/** The endpoint of each sign-in that is open, by its attempt. */
const attempts = new Map<string, string>()

function settle(attemptId: string): void {
  const endpointId = attempts.get(attemptId)
  if (endpointId !== undefined) noteSignInNeeded(endpointId, false)
  attempts.delete(attemptId)
}

/** The desktop starts its own helper. A headless Host finds the packaged one. */
async function helperPath(): Promise<string | undefined> {
  if (!isTauri()) return undefined
  const { getBuiltinMcpRuntimeContext } = await import("@/lib/mcp/builtin/runtime-context")
  const context = await getBuiltinMcpRuntimeContext()
  return context ? `${context.sidecarDir}/mcp-oauth-helper.mjs` : undefined
}

async function call<T>(op: string, request: Record<string, unknown>): Promise<T> {
  const helper = await helperPath()
  return invokePluginHost<T>("plugin_endpoint_sign_in", {
    request: { op, ...request },
    ...(helper === undefined ? {} : { helperPath: helper }),
  })
}

export async function startEndpointSignIn(request: {
  pluginId: string
  endpointId: string
  callback: SignInCallback
  deviceId: string
}): Promise<SignInStart> {
  const answer = await call<{
    ok: boolean
    status: string
    message: string
    attempt_id?: string
    authorization_url?: string
    expires_at_ms?: number
  }>("start", request)
  if (answer.ok && answer.status === "authorized") {
    noteSignInNeeded(request.endpointId, false)
    return { status: "authorized" }
  }
  if (answer.status === "no-public-address") return { status: "no-public-address" }
  if (!answer.ok || !answer.attempt_id || !answer.authorization_url) {
    throw new Error(answer.message || "the sign-in could not start")
  }
  for (const [attemptId, endpointId] of attempts) {
    if (endpointId === request.endpointId) attempts.delete(attemptId)
  }
  attempts.set(answer.attempt_id, request.endpointId)
  return {
    status: "pending",
    attemptId: answer.attempt_id,
    authorizationUrl: answer.authorization_url,
    expiresAtMs: answer.expires_at_ms ?? 0,
  }
}

export async function completeEndpointSignIn(request: {
  attemptId: string
  deviceId: string
  code: string
  state: string
  iss?: string
}): Promise<void> {
  await call("complete", request)
  settle(request.attemptId)
}

export function cancelEndpointSignIn(attemptId: string, deviceId: string): Promise<boolean> {
  attempts.delete(attemptId)
  return call("cancel", { attemptId, deviceId })
}

export async function endpointSignInStatus(
  pluginId: string,
  endpointId: string
): Promise<SignInStatus> {
  const status = await call<SignInStatus>("status", { pluginId, endpointId })
  // The public callback route finishes a sign-in without this module.
  if (status.signedIn && !status.pendingAttemptId) {
    for (const [attemptId, id] of attempts) if (id === endpointId) settle(attemptId)
  }
  return status
}

/** The token for one call. With `renew`, only one that was refreshed just now. */
export function endpointAccessToken(
  pluginId: string,
  endpointId: string,
  renew = false
): Promise<string | null> {
  return call("access", { pluginId, endpointId, renew })
}

export async function signOutOfEndpoint(pluginId: string, endpointId: string): Promise<void> {
  await call("sign-out", { pluginId, endpointId })
}
