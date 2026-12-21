/**
 * Permission gate for context APIs whose permissions live in the
 * PluginAPIPermission space (`ai:chat`, `vector:read`, `project:delete`, …).
 *
 * Mirrors `createGuardedAPI` (lib/plugin/security/permission-guard.ts) —
 * same Proxy shape, same fail-closed rule for unlisted function properties —
 * but checks the API-permission store (`pluginHasApiPermission`, which holds
 * manifest-mapped grants plus the default grants like `theme:read`) and
 * falls back to the PermissionGuard so a guard-side grant of the same string
 * also passes. `createGuardedAPI` alone cannot gate these APIs: the guard is
 * seeded raw from the manifest and never receives the default API grants.
 */

import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import type { PluginAPIPermission } from "@cognia/plugin-contract/types/plugin/plugin"
import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import {
  getPermissionGuard,
  PermissionError,
  invokeEgressMethod,
} from "@/lib/plugin/security/permission-guard"
import { getPluginConsentBroker } from "@/lib/plugin/security/consent-broker"
import { pluginHasApiPermission } from "./permission-api"

export interface ApiGuardOptions<T> {
  /**
   * Method names intentionally NOT permission-gated — pure helpers,
   * introspection, or contribution-registration methods. Listing them is
   * REQUIRED: a function property that is neither in the permission map nor
   * here fails closed (throws on call), so a method added to the API without
   * updating the map can't drift into being unprotected.
   */
  unguarded?: ReadonlyArray<keyof T>
  egressMethods?: ReadonlyArray<keyof T>
}

/**
 * How a permission-mapped method that does not return a promise behaves when
 * the user set its permission to "Confirm each call":
 *
 * - `read`   — changes no stored data: a query, a subscription, or moving
 *              the user's view (opening a document). It still needs the grant,
 *              but returns synchronously and so cannot wait for a prompt (the
 *              same rule as `consentExempt` in `createGuardedAPI`).
 * - `effect` — a change made synchronously. No prompt can run before it
 *              returns, so it is refused rather than done unasked.
 * - `stream` — an async iterable. The prompt is answered before the first
 *              item is produced.
 *
 * A method returning a promise needs no entry: it waits for the prompt.
 */
export type ApiCallKind = "read" | "effect" | "stream"

type MappedKeys<T, M> = Extract<keyof M, keyof T>
type ReturnOf<F> = F extends (...args: never[]) => infer R ? R : never
type NonPromiseKeys<T, M> = {
  [K in MappedKeys<T, M>]: [ReturnOf<T[K]>] extends [PromiseLike<unknown>] ? never : K
}[MappedKeys<T, M>]
type CallKindOf<F> = [ReturnOf<F>] extends [AsyncIterable<unknown>] ? "stream" : "read" | "effect"

/** Every mapped method that cannot simply await consent, classified. */
export type ApiCallKinds<T, M> = { [K in NonPromiseKeys<T, M>]: CallKindOf<T[K]> }

type ApiGuardArgs<T, M> = [NonPromiseKeys<T, M>] extends [never]
  ? [options?: ApiGuardOptions<T>]
  : [options: ApiGuardOptions<T> & { callKinds: ApiCallKinds<T, M> }]

export function hasApiOrGuardPermission(
  pluginId: string,
  permission: PluginAPIPermission
): boolean {
  const guard = getPermissionGuard()
  if (
    guard.getTier(pluginId, permission as PluginPermission) === "forbid" ||
    guard.isRevoked(pluginId, permission as PluginPermission)
  )
    return false
  return (
    pluginHasApiPermission(pluginId, permission) ||
    guard.check(pluginId, permission as unknown as PluginPermission, "api-gate")
  )
}

function lacksPermission(pluginId: string, permission: PluginAPIPermission, method: string) {
  return new PermissionError(
    `Plugin "${pluginId}" lacks the "${permission}" permission required by "${method}"`,
    pluginId,
    permission as unknown as PluginPermission
  )
}

/**
 * The grant, then — when the user set this permission to "Confirm each call" —
 * the user's answer to a prompt for this call. Rejects with a PermissionError
 * when either is missing; the grant is checked again after the prompt, since
 * the user may revoke or forbid it while the prompt is open. Callers run their
 * side effect only after this resolves.
 */
export async function requireApiPermissionWithConsent(
  pluginId: string,
  permission: PluginAPIPermission,
  context: string
): Promise<void> {
  if (!hasApiOrGuardPermission(pluginId, permission)) {
    throw lacksPermission(pluginId, permission, context)
  }
  const guard = getPermissionGuard()
  if (guard.getTier(pluginId, permission as PluginPermission) !== "confirm") return
  const allowed = await guard.checkWithConsent(
    pluginId,
    permission as PluginPermission,
    getPluginConsentBroker(),
    { reason: context, context }
  )
  if (!allowed) {
    throw new PermissionError(
      `Consent denied for permission "${permission}"`,
      pluginId,
      permission as unknown as PluginPermission
    )
  }
  if (!hasApiOrGuardPermission(pluginId, permission)) {
    throw lacksPermission(pluginId, permission, context)
  }
}

export function createApiGuardedAPI<
  T extends object,
  const M extends Partial<Record<keyof T, PluginAPIPermission>>,
>(pluginId: string, api: T, permissionMap: M, ...args: ApiGuardArgs<T, M>): T {
  const options = (args[0] ?? {}) as ApiGuardOptions<T> & {
    callKinds?: Partial<Record<keyof T, ApiCallKind>>
  }
  const unguarded = new Set<keyof T>(options.unguarded ?? [])
  const callKinds: Partial<Record<keyof T, ApiCallKind>> = options.callKinds ?? {}

  return new Proxy(api, {
    get(target, prop: string | symbol) {
      const value = target[prop as keyof T]

      if (typeof value !== "function") {
        return value
      }

      if (unguarded.has(prop as keyof T)) {
        return value
      }

      const required = permissionMap[prop as keyof M & keyof T] as PluginAPIPermission | undefined
      if (!required) {
        // Fail closed: an unmapped method is a drift bug, not a free pass.
        return () => {
          throw new PermissionError(
            `Method "${String(prop)}" is not permission-mapped for plugin "${pluginId}" — ` +
              `add it to the permission map or the unguarded list`,
            pluginId,
            "unmapped" as PluginPermission
          )
        }
      }

      const method = String(prop)
      return (...callArgs: unknown[]) => {
        if (!hasApiOrGuardPermission(pluginId, required)) {
          throw lacksPermission(pluginId, required, method)
        }
        // Consent may settle during a different invocation of the same plugin.
        const source = options.egressMethods?.includes(prop as keyof T)
          ? (pluginExecutionContext(pluginId) ?? {})
          : undefined
        const invoke = () =>
          source
            ? invokeEgressMethod(
                source,
                value as (...a: unknown[]) => unknown,
                target,
                callArgs,
                pluginId
              )
            : (value as (...a: unknown[]) => unknown).apply(target, callArgs)
        const tier = getPermissionGuard().getTier(pluginId, required as PluginPermission)
        if (tier !== "confirm") return invoke()

        const kind = callKinds[prop as keyof T]
        const context = `API call: ${method}`
        if (kind === "read") return invoke()
        if (kind === "effect") {
          throw new PermissionError(
            `"${method}" needs "${required}", which is set to confirm each call; a synchronous call cannot wait for that confirmation, so it was refused`,
            pluginId,
            required as unknown as PluginPermission
          )
        }
        if (kind === "stream") {
          return (async function* () {
            await requireApiPermissionWithConsent(pluginId, required, context)
            yield* invoke() as AsyncIterable<unknown>
          })()
        }
        return requireApiPermissionWithConsent(pluginId, required, context).then(invoke)
      }
    },
  })
}
