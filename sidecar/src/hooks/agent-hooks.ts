import type { HookDeps, HookCallback, HookMap, HooksConfig } from "./kernel/types.ts"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { SUPPORTED_EVENTS } from "./events.ts"
import { groupsForEvent } from "./run-groups.ts"
import { mapDecisionToOutput } from "./sdk-output.ts"
import { runSettingsHookEvent } from "./settings-event.ts"
import { HOOK_PII_BLOCK_REASON } from "./kernel/types.ts"
export {
  SUPPORTED_EVENTS,
  HOOK_MATCH_FIELDS,
  HOOK_EVENTS_WITHOUT_MATCHERS,
  hookMatchTarget,
} from "./events.ts"
export { resolveAgentIdentity } from "./matcher.ts"
export {
  matcherMatches,
  agentsMatch,
  extractDecision,
  parseZeroExitOutput,
  mergeOutcome,
} from "@cognia/hooks-kernel"
export { runGroups } from "./run-groups.ts"
export { runSettingsHookEvent } from "./settings-event.ts"
export { mapDecisionToOutput } from "./sdk-output.ts"
export { hookFireOutcome, buildHookFirePayload, buildHookAuditPayload } from "./timeline.ts"
export { HOOK_PII_BLOCK_REASON } from "./kernel/types.ts"

// --- SDK hooks-object assembly ----------------------------------------------

function makeEventCallback(
  eventName: string,
  hooksConfig: HooksConfig,
  deps: HookDeps
): HookCallback {
  return async (input, _toolUseId, ctx) => {
    const dec = await runSettingsHookEvent(eventName, hooksConfig, deps, input, ctx?.signal)
    if (!dec) return {}
    const output = mapDecisionToOutput(eventName, dec)
    return hasNoLeakingPiiDeep(output)
      ? output
      : mapDecisionToOutput(eventName, { block: HOOK_PII_BLOCK_REASON })
  }
}

/**
 * Build the SDK `options.hooks` fragment for the user's settings.json hooks.
 * Returns `undefined` when no supported event has any configured group, so the
 * caller can omit the field.
 *
 * @param {object|undefined} hooksConfig  `HooksConfig` (event → HookGroup[])
 * @param {{ emit: Function, emitAudit?: Function, log?: Function, sessionId: string, cwd?: string, provider?: string, agentKind?: string, agentRef?: string, pluginTools?: readonly { name?: unknown, pluginId?: unknown }[], executeNativeHandler?: Function, pendingPluginHookCalls?: Map<string, any>, newId?: () => string }} deps
 */
export function buildAgentHooks(
  hooksConfig: HooksConfig | undefined | null,
  deps: HookDeps
): HookMap | undefined {
  if (!hooksConfig || typeof hooksConfig !== "object") return undefined
  const map: HookMap = {}
  for (const eventName of SUPPORTED_EVENTS) {
    if (groupsForEvent(hooksConfig, eventName).length > 0) {
      if (eventName === "PreModelSwitch" || eventName === "PostModelSwitch") {
        map[eventName] = groupsForEvent(hooksConfig, eventName).map((group) => ({
          ...(group.matcher ? { matcher: group.matcher } : {}),
          hooks: [makeEventCallback(eventName, { [eventName]: [group] }, deps)],
        }))
      } else map[eventName] = [{ hooks: [makeEventCallback(eventName, hooksConfig, deps)] }]
    }
  }
  return Object.keys(map).length > 0 ? map : undefined
}

/**
 * Merge multiple SDK hooks objects (e.g. LSP + agent hooks) by concatenating
 * the matcher arrays per event. `undefined` inputs are skipped; returns
 * `undefined` when nothing is contributed so the `options.hooks` key is omitted.
 */
export function mergeHookMaps(...maps: (HookMap | undefined | null)[]): HookMap | undefined {
  const out: HookMap = {}
  for (const m of maps) {
    if (!m || typeof m !== "object") continue
    for (const [event, arr] of Object.entries(m)) {
      if (!Array.isArray(arr)) continue
      out[event] = (out[event] ?? []).concat(arr)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}
