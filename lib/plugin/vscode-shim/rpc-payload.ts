/**
 * Shared payload validation and permission checks for VS Code shim RPC handlers.
 *
 * Kept separate from `./rpc-dispatcher` so handler tests that mock
 * `registerMethod` on `./rpc-dispatcher` still exercise real payload validation.
 */

import type { RpcContext } from "./rpc-dispatcher"

/** Validate that an inbound VS Code RPC payload is a non-array plain object. */
export function rpcObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("VS Code RPC payload must be an object")
  }
  return payload as Record<string, unknown>
}

/** Validate an inbound VS Code RPC payload and assert optional `extensionId` ownership. */
export function rpcOwnedPayload<T extends Record<string, unknown> = Record<string, unknown>>(
  payload: unknown,
  context: RpcContext
): T {
  const value = rpcObject(payload) as T
  if (value.extensionId !== undefined && value.extensionId !== context.pluginId) {
    throw new Error(
      `VS Code RPC extension ownership mismatch: ${String(value.extensionId)} != ${context.pluginId}`
    )
  }
  return value
}

/** Extract a required non-empty string field from an RPC payload object. */
export function rpcRequiredString(value: Record<string, unknown>, field: string): string {
  const result = value[field]
  if (typeof result !== "string" || !result) {
    throw new Error(`VS Code RPC payload requires non-empty ${field}`)
  }
  return result
}

/** Assert that a VS Code extension has been granted the named Cognia permission. */
export async function assertExtensionPermission(
  getPermissions: (pluginId: string) => Promise<readonly string[]> | readonly string[],
  pluginId: string,
  permission: string
): Promise<void> {
  const granted = await getPermissions(pluginId)
  if (!granted.includes(permission)) {
    throw new Error(`VS Code extension ${pluginId} requires permission ${permission}`)
  }
}
