import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import { getPluginTelemetryGeneration } from "@/lib/plugin/telemetry/recorder"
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

/** Whether this runtime can show anything. The headless Host and the CLI have no page. */
export function pluginHostHasScreen(): boolean {
  return resolvePluginApiPlatform() !== "headless"
}

/**
 * Host-side platform compatibility extensions over the pinned plugin-contract
 * catalog.
 *
 * `remoteDesktop.registerProvider` registers into the in-memory frontend
 * provider registry (`lib/remote-desktop/provider-registry.ts`), and all three
 * first-party remote-desktop plugins (`web-console`, `vnc`, `rustdesk`) declare
 * `"browser"` and `"mobile"` supported per ADR-0234 (while blocking `headless`).
 * Extending `"web"` and `"mobile"` here keeps runtime, permission
 * (`remote-desktop:provide`), and `headless` enforcement intact through
 * `evaluatePluginApiCall` without mutating the authoring-kit-pinned catalog.
 */
const HOST_SUPPORTED_PLATFORMS: Readonly<Record<string, readonly PluginApiPlatform[]>> = {
  "remoteDesktop.registerProvider": ["web", "mobile"],
}

const nothingToDispose = () => () => {}
const nothing = () => undefined

/**
 * Calls that only add something to a screen, or only watch one, and what they
 * answer where this runtime has no such screen part: a Host without a display,
 * a browser tab without a tray, a phone without keyboard shortcuts.
 *
 * Plugins usually make them next to their tools and jobs, so refusing one there
 * stopped the whole plugin, whether or not its author had thought of that
 * runtime. Nothing is lost by skipping them, and the audit still records each.
 *
 * A call stays refused when skipping it would hide a loss: it acts on a screen
 * or needs an answer (`window.create`), it watches something the Host may well
 * have but does not serve here (`git.onStatusChange`), or others rely on it
 * (`terminal.registerCommandSafetyRule`). The test beside this file makes every
 * registration and listener in the catalog take one of the two sides.
 */
export const SCREEN_ONLY_CALLS: Readonly<Record<string, () => unknown>> = {
  "a2ui.registerComponent": nothing,
  "a2ui.registerTemplate": nothing,
  "chat.registerLinkMatcher": nothingToDispose,
  "contextMenu.register": nothingToDispose,
  "contextMenu.registerMany": nothingToDispose,
  "contextPanels.onDidChangeActiveContext": nothingToDispose,
  "contextPanels.onDidChangeVisibility": nothingToDispose,
  "contextPanels.onDidChangeWorkbenchState": nothingToDispose,
  "contextPanels.register": nothingToDispose,
  // Answers whether the panel exists.
  "contextPanels.setBadge": () => false,
  "editor.onDidChangeActiveEditor": nothingToDispose,
  "glance.onVisibilityChange": nothingToDispose,
  "glance.register": nothingToDispose,
  "glance.update": nothing,
  "media.effects.register": nothing,
  "media.filters.register": nothing,
  "media.transitions.register": nothing,
  "messagePart.registerPartRenderer": nothingToDispose,
  "notifications.onAction": nothingToDispose,
  "pet.onEvent": nothingToDispose,
  "quickActions.register": nothingToDispose,
  "quickActions.registerMany": nothingToDispose,
  "shortcuts.register": nothingToDispose,
  "shortcuts.registerMany": nothingToDispose,
  "terminal.registerCompletionProvider": nothingToDispose,
  "theme.applyScopedColors": nothingToDispose,
  "theme.onThemeChange": nothingToDispose,
  "tray.register": nothingToDispose,
  "tray.registerMany": nothingToDispose,
  "uri.registerHandler": nothingToDispose,
}

export class PluginApiPolicyError extends Error {
  constructor(
    readonly pluginId: string,
    readonly methodId: string,
    readonly reason: "unmapped" | "runtime" | "platform" | "permission",
    readonly requiredPermissions?: readonly PluginPermission[]
  ) {
    super(
      reason === "permission" && requiredPermissions?.length
        ? `Plugin "${pluginId}" cannot call "${methodId}": permission (${requiredPermissions.join(", ")})`
        : `Plugin "${pluginId}" cannot call "${methodId}": ${reason}`
    )
    this.name = "PluginApiPolicyError"
  }
}

export class PluginApiTimeoutError extends Error {
  constructor(
    readonly pluginId: string,
    readonly methodId: string,
    readonly timeoutMs: number
  ) {
    super(`Plugin "${pluginId}" call "${methodId}" timed out after ${timeoutMs}ms`)
    this.name = "PluginApiTimeoutError"
  }
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Keep generator methods and stream handle fields visible while observing consumption. */
function observeStream(source: object, succeed: () => void, fail: (error: unknown) => never) {
  const wrap = (value: object): object => {
    const proxy: object = new Proxy(value, {
      get(target, key) {
        const member = Reflect.get(target, key, target)
        if (typeof member !== "function") return member
        if (key === Symbol.asyncIterator) {
          return () => {
            try {
              const iterator = member.call(target)
              return iterator === target ? proxy : wrap(iterator)
            } catch (error) {
              return fail(error)
            }
          }
        }
        if (key !== "next" && key !== "return" && key !== "throw") return member.bind(target)
        return async (...args: unknown[]) => {
          try {
            const step = await member.apply(target, args)
            if (step.done) succeed()
            return step
          } catch (error) {
            return fail(error)
          }
        }
      },
    })
    return proxy
  }
  return wrap(source)
}

export interface GovernedPluginContextOptions {
  pluginId: string
  runtime?: PluginApiRuntime
  platform?: PluginApiPlatform
  hasPermission(permission: PluginPermission): boolean
  /** Host proof for the private proposal queue, checked on every call. */
  canStageWorkflowProposal?(): boolean
}

/** Applies catalog policy and metadata-only audit to every callable ctx.* path. */
export function withGovernedPluginContext<T extends object>(
  context: T,
  options: GovernedPluginContextOptions
): T {
  const generation = getPluginTelemetryGeneration()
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
          const platform = options.platform ?? resolvePluginApiPlatform()
          const extendedPlatforms = HOST_SUPPORTED_PLATFORMS[methodId]
          const effectivePlatform: PluginApiPlatform =
            extendedPlatforms && extendedPlatforms.includes(platform) ? "desktop" : platform
          const decision = evaluatePluginApiCall({
            methodId,
            runtime,
            platform: effectivePlatform,
            // The pinned catalog groups proposals with canvas writes. Only
            // the Host's isolated proposal sink has a separate grant.
            hasPermission: (permission) =>
              methodId === "workflow.stageProposal" &&
              permission === "canvas:write" &&
              options.canStageWorkflowProposal?.()
                ? options.hasPermission("workflow:read")
                : options.hasPermission(permission),
          })
          let finished = false
          const finish = (outcome: "allowed" | "denied" | "error", errorCode?: string) => {
            if (finished || generation !== getPluginTelemetryGeneration()) return
            finished = true
            const finishedAt = globalThis.performance?.now() ?? Date.now()
            recordPluginApiAudit({
              pluginId: options.pluginId,
              methodId,
              runtime,
              outcome,
              durationMs: Math.max(0, finishedAt - startedAt),
              dataClassification: decision.descriptor?.namespace.dataClassification ?? "unknown",
              errorCode,
              timestamp: Date.now(),
            })
          }

          if (!decision.allowed && (decision.mode === "active" || decision.reason === "unmapped")) {
            finish("denied", decision.reason.toUpperCase())
            const skipped = SCREEN_ONLY_CALLS[methodId]
            if (decision.reason === "platform" && skipped) return skipped()
            throw new PluginApiPolicyError(
              options.pluginId,
              methodId,
              decision.reason,
              decision.missingPermissions
            )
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

          const recordFailure = (error: unknown) =>
            finish("error", error instanceof Error ? error.name : "UNKNOWN")
          const fail = (error: unknown): never => {
            recordFailure(error)
            throw error
          }
          const observe = (result: unknown) => {
            if (result && typeof result === "object" && Symbol.asyncIterator in result) {
              // Agent runs own their execution binding and can complete without
              // ever being iterated. Observe the terminal promise in place.
              if (
                methodId === "agent.runStreamed" &&
                "result" in result &&
                result.result instanceof Promise
              ) {
                void result.result.then(finishSuccess, recordFailure)
                return result
              }
              return observeStream(result, finishSuccess, fail)
            }
            finishSuccess()
            return result
          }
          try {
            const result = member.apply(target, args)
            if (!(result instanceof Promise)) return observe(result)

            const timeoutMs = decision.descriptor?.namespace.timeoutMs
            if (typeof timeoutMs !== "number" || timeoutMs <= 0) {
              return result.then(observe, fail)
            }

            let timer: ReturnType<typeof setTimeout> | undefined
            const bounded = new Promise<unknown>((resolve, reject) => {
              timer = setTimeout(() => {
                reject(new PluginApiTimeoutError(options.pluginId, methodId, timeoutMs))
              }, timeoutMs)
              result.then(
                (value) => {
                  if (timer !== undefined) clearTimeout(timer)
                  resolve(value)
                },
                (err) => {
                  if (timer !== undefined) clearTimeout(timer)
                  reject(err)
                }
              )
            })
            return bounded.then(observe, fail)
          } catch (error) {
            return fail(error)
          }
        }
      },
    })

  return wrap(context, "ctx")
}
