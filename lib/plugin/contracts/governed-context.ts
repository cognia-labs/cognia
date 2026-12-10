import type { PluginPermission } from "@/types/plugin"
import { detectPlatform, isCliHost } from "@/lib/platform/detect"
import {
  evaluatePluginApiCall,
  recordPluginApiAudit,
  type PluginApiPlatform,
  type PluginApiRuntime,
} from "./interface-catalog"

/** Resolve the executing host, including the CLI's browser-free runtime. */
export function resolvePluginApiPlatform(): PluginApiPlatform {
  if (isCliHost()) return "headless"
  const platform = detectPlatform()
  return platform === "tauri" ? "desktop" : platform
}

export class PluginApiPolicyError extends Error {
  constructor(
    readonly pluginId: string,
    readonly methodId: string,
    readonly reason: "unmapped" | "runtime" | "platform" | "permission"
  ) {
    super(`Plugin "${pluginId}" cannot call "${methodId}": ${reason}`)
    this.name = "PluginApiPolicyError"
  }
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export interface GovernedPluginContextOptions {
  pluginId: string
  runtime?: PluginApiRuntime
  platform?: PluginApiPlatform
  hasPermission(permission: PluginPermission): boolean
}

/** Applies catalog policy and metadata-only audit to every callable ctx.* path. */
export function withGovernedPluginContext<T extends object>(
  context: T,
  options: GovernedPluginContextOptions
): T {
  const nested = new WeakMap<object, object>()

  const wrap = <TValue extends object>(value: TValue, path: string): TValue =>
    new Proxy(value, {
      get(target, property, receiver) {
        const member = Reflect.get(target, property, receiver)
        const memberPath = `${path}.${String(property)}`
        if (member && typeof member === "object" && isPlainObject(member)) {
          const cached = nested.get(member)
          if (cached) return cached
          const governed = wrap(member, memberPath)
          nested.set(member, governed)
          return governed
        }
        if (typeof member !== "function") return member

        return (...args: unknown[]) => {
          const startedAt = globalThis.performance?.now() ?? Date.now()
          const methodId = memberPath.slice("ctx.".length)
          const runtime = options.runtime ?? "frontend"
          const decision = evaluatePluginApiCall({
            methodId,
            runtime,
            platform: options.platform ?? resolvePluginApiPlatform(),
            hasPermission: options.hasPermission,
          })
          const finish = (outcome: "allowed" | "denied" | "error", errorCode?: string) => {
            const finishedAt = globalThis.performance?.now() ?? Date.now()
            recordPluginApiAudit({
              pluginId: options.pluginId,
              methodId,
              runtime,
              outcome,
              durationMs: Math.max(0, finishedAt - startedAt),
              dataClassification: decision.descriptor?.namespace.dataClassification ?? "unknown",
              errorCode,
            })
          }

          if (!decision.allowed && (decision.mode === "active" || decision.reason === "unmapped")) {
            finish("denied", decision.reason.toUpperCase())
            throw new PluginApiPolicyError(options.pluginId, methodId, decision.reason)
          }

          const shadowDenialCode = !decision.allowed
            ? `SHADOW_${decision.reason.toUpperCase()}`
            : undefined
          const finishSuccess = () => {
            if (shadowDenialCode) {
              finish("denied", shadowDenialCode)
            } else {
              finish("allowed")
            }
          }

          try {
            const result = member.apply(target, args)
            if (result instanceof Promise) {
              return result.then(
                (resolved) => {
                  finishSuccess()
                  return resolved
                },
                (error: unknown) => {
                  finish("error", error instanceof Error ? error.name : "UNKNOWN")
                  throw error
                }
              )
            }
            finishSuccess()
            return result
          } catch (error) {
            finish("error", error instanceof Error ? error.name : "UNKNOWN")
            throw error
          }
        }
      },
    })

  return wrap(context, "ctx")
}
