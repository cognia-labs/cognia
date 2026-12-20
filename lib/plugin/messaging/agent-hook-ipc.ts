/**
 * Renderer-side handler for `plugin_hook_exec` — the settings.json ⇄ plugin
 * lifecycle-hook bridge.
 *
 * A user writes `{ "type": "plugin", "pluginId": "…", "hookId": "onPreToolUse" }`
 * as a hook handler in `settings.json`; the sidecar round-trips here to run the
 * plugin's in-process callback. See `sidecar/dispatch/plugin-hook-exec.mjs` for
 * the wire protocol, and for why `host_rpc` could not carry it.
 *
 * ## Two independent gates
 *
 * Writing the handler into `settings.json` is the USER's authorization. The
 * plugin's declared `hooks:chat-intercept` capability is the PLUGIN's. Both must
 * pass for a hook bound to an event whose result can change the run — deny or
 * ask about it, rewrite an input or output, or add context the model reads
 * (ADR-0040, Q3). An observational hook needs no extra permission beyond the
 * plugin already being installed and enabled.
 *
 * ## Failure policy
 *
 * Fail OPEN. An unknown plugin, a disabled plugin, a missing hook, a refused
 * permission or a throwing handler all resolve to "no decision" — never a
 * block. A misconfigured bridge must not be able to lock a user out of their
 * own agent. Only a decision the plugin itself returned can block.
 */

import { toolCallExecutionRunId } from "@/lib/execution/acting-authority"
import { getPluginHookHandler, listHookContributors } from "@/lib/plugin/registries/hook-registry"
import { mergePreCompactResults } from "@/lib/plugin/messaging/hooks-system"
import type { PreCompactResult } from "@cognia/plugin-contract/types/plugin/plugin-hooks"
import type { PluginHooksAll } from "@cognia/plugin-contract/types/plugin/plugin-hooks"
import { createLogger } from "@cognia/logging"
import { transformModelStreamPart } from "@/lib/plugin/interceptors/consumers"
import { dispatchGuard } from "@/lib/plugin/interceptors/dispatch"
import { HOST_BACKGROUND, withPluginContentDispatch } from "@/lib/plugin/core/invocation-identity"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { HOOK_ENTRY_POINTS } from "@/lib/ai/agent/execution/hooks/entry-point-effects"

const log = createLogger("claude.plugin-hook-ipc")

/**
 * Hook events where a plugin handler's result only observes the run: those
 * whose cell in the Claude Agent SDK row — the rail that reads every field a
 * hook can return — has no effect beyond `observe`.
 */
const OBSERVING_HOOK_EVENTS: ReadonlySet<string> = new Set(
  Object.entries(HOOK_ENTRY_POINTS["claude-agent-sdk"]!.events)
    .filter(([, cell]) => cell.effects.every((effect) => effect === "observe"))
    .map(([event]) => event)
)

/**
 * Hook events where a plugin handler's result can change the run. Bound to
 * one of these, the handler additionally requires the plugin to hold
 * `hooks:chat-intercept` — the same permission the in-process System-A
 * intercept hooks require (`lib/plugin/core/manager.ts:CHAT_INTERCEPT_HOOKS`).
 * A payload naming no event, or one the table does not know, is held to it
 * too: a call the Host cannot show to be observational may not change a run.
 */
export const INTERCEPTING_HOOK_EVENTS: readonly string[] = Object.keys(
  HOOK_ENTRY_POINTS["claude-agent-sdk"]!.events
).filter((event) => !OBSERVING_HOOK_EVENTS.has(event))

/** Whether a handler bound to `event` needs the plugin to hold `hooks:chat-intercept`. */
export function requiresHookInterceptPermission(event: string): boolean {
  return !OBSERVING_HOOK_EVENTS.has(event)
}

/** The permission a plugin must declare to gate a turn. */
export const HOOK_INTERCEPT_PERMISSION = "hooks:chat-intercept"

/**
 * Sentinel `pluginId` meaning "every plugin contributing this hook", used by the
 * host's own seams (compaction) rather than by a user's settings.json entry —
 * a user always names one plugin. Mirrors `PLUGIN_HOOK_BROADCAST` in
 * `sidecar/dispatch/plugin-hook-exec.mjs`.
 */
export const PLUGIN_HOOK_BROADCAST = "*"

export interface PluginHookExecRequest {
  sessionId: string
  execId: string
  pluginId: string
  hookId: string
  payload: Record<string, unknown>
}

export interface PluginHookExecOutcome {
  result?: unknown
  error?: string
}

export interface HandlePluginHookDeps {
  /** Host-correlated execution only; the wire request cannot supply proof. */
  credentialContext?: PersonalCredentialContext
  /** Resolve a live plugin's hook handler. Defaults to the shared registry. */
  resolveHandler?: typeof getPluginHookHandler
  /** Does `pluginId` hold `permission`? Injected so this stays testable. */
  hasPermission?: (pluginId: string, permission: string) => boolean | Promise<boolean>
}

async function defaultHasPermission(pluginId: string, permission: string): Promise<boolean> {
  try {
    const { usePluginStore } = await import("@/stores/plugin-runtime")
    const row = usePluginStore.getState().plugins[pluginId] as
      { manifest?: { permissions?: string[] } } | undefined
    return Boolean(row?.manifest?.permissions?.includes(permission))
  } catch {
    // Cannot read the manifest ⇒ cannot prove the grant ⇒ do not let it gate.
    return false
  }
}

/**
 * Run one plugin lifecycle-hook round-trip. Never throws — every failure is
 * returned as a structured `error` so a faulty plugin cannot break the event
 * router, and the sidecar turns it into a non-blocking warning.
 */
export async function handlePluginHookExec(
  req: PluginHookExecRequest,
  deps: HandlePluginHookDeps = {}
): Promise<PluginHookExecOutcome> {
  if (!deps.credentialContext) {
    const frame = req as PluginHookExecRequest & { turnId?: string; attemptId?: string }
    deps = {
      ...deps,
      credentialContext: {
        sessionId: req.sessionId,
        executionRunId:
          toolCallExecutionRunId(req.sessionId, frame.turnId, frame.attemptId) ||
          `unresolved-hook:${req.sessionId}`,
      },
    }
  }
  const resolveHandler = deps.resolveHandler ?? getPluginHookHandler
  const hasPermission = deps.hasPermission ?? defaultHasPermission
  const label = `${req.pluginId}:${req.hookId}`

  if (req.pluginId === PLUGIN_HOOK_BROADCAST) {
    if (
      req.hookId === "interceptor:model.stream.transform" ||
      req.hookId === "interceptor:agent.turn.decide"
    ) {
      if (
        typeof req.payload.operationId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          req.payload.operationId
        )
      )
        return { error: "Invalid semantic operation identity" }
      const operationId = `semantic:${req.sessionId}:${req.payload.operationId}`
      try {
        if (req.hookId === "interceptor:model.stream.transform")
          return {
            result: {
              part: await transformModelStreamPart(req.payload.part, {
                operationId,
                sessionId: req.sessionId,
                credentialContext: deps.credentialContext ?? HOST_BACKGROUND,
              }),
            },
          }
        if (!Number.isInteger(req.payload.step) || Number(req.payload.step) < 0)
          return { error: "Invalid model step" }
        const { verdict } = await dispatchGuard(
          "agent.turn.decide",
          {
            sessionId: req.sessionId,
            step: req.payload.step,
          },
          {
            operationId,
            sessionId: req.sessionId,
            collectApprovals: true,
            credentialContext: deps.credentialContext ?? HOST_BACKGROUND,
          }
        )
        return { result: verdict }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
    return runBroadcast(req, resolveHandler, deps.credentialContext)
  }

  const handler = resolveHandler(req.pluginId, req.hookId)
  if (!handler) {
    // Absent, disabled, or simply does not contribute this hook. All three are
    // "nothing to run" — a stale settings.json entry must not block a turn.
    return { error: `no live handler for ${label}` }
  }

  const event = typeof req.payload?.hook_event_name === "string" ? req.payload.hook_event_name : ""
  if (requiresHookInterceptPermission(event)) {
    const granted = await hasPermission(req.pluginId, HOOK_INTERCEPT_PERMISSION)
    if (!granted) {
      // The plugin never asked to be able to change a turn. Refuse the binding
      // rather than silently running it observationally — the user configured
      // a hook that decides and deserves to know it does not.
      return {
        error: `${label} is bound to ${event || "an unnamed event"} but the plugin does not declare ${HOOK_INTERCEPT_PERMISSION}`,
      }
    }
  }

  try {
    const result = await withPluginContentDispatch(
      req.pluginId,
      deps.credentialContext ?? HOST_BACKGROUND,
      () => handler(req.payload as never)
    )
    return { result: result ?? null }
  } catch (e) {
    log.warn("plugin_hook_failed", { plugin: req.pluginId, hook: req.hookId, error: String(e) })
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * Fan a host-owned hook out to every plugin contributing it and merge the
 * results shallowly, later contributors winning per key.
 *
 * Only used for host seams (compaction), never for a settings.json entry, so
 * the `hooks:chat-intercept` gate does not apply: the host chose to ask, and
 * these hooks are transformative rather than turn-gating. A throwing plugin is
 * skipped rather than failing the whole fan-out.
 */
async function runBroadcast(
  req: PluginHookExecRequest,
  resolveHandler: typeof getPluginHookHandler,
  credentialContext?: PersonalCredentialContext
): Promise<PluginHookExecOutcome> {
  const contributors = listHookContributors(req.hookId as keyof PluginHooksAll)
  if (contributors.length === 0) return { result: null }

  const merged: Record<string, unknown> = {}
  const compaction: PreCompactResult[] = []
  for (const pluginId of contributors) {
    const handler = resolveHandler(pluginId, req.hookId)
    if (!handler) continue
    try {
      const value = await withPluginContentDispatch(
        pluginId,
        credentialContext ?? HOST_BACKGROUND,
        () => handler(req.payload as never)
      )
      if (value && typeof value === "object") {
        if (req.hookId === "onPreCompact") compaction.push(value as PreCompactResult)
        else Object.assign(merged, value)
      }
    } catch (e) {
      log.warn("plugin_broadcast_hook_failed", {
        plugin: pluginId,
        hook: req.hookId,
        error: String(e),
      })
    }
  }
  return { result: req.hookId === "onPreCompact" ? mergePreCompactResults(compaction) : merged }
}
