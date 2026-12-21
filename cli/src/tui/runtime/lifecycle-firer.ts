/**
 * CLI lifecycle-hook firer.
 *
 * The renderer/desktop firer (`lib/ai/agent/execution/hooks/lifecycle-firer.ts`) reaches the
 * Rust System-B runtime through the `run_agent_hook` Tauri bridge. The CLI has
 * no Tauri host, so this adapter fires the same lifecycle events through the
 * CLI's own command-hook runner (`cli/src/hooks/*`), over the hooks the shared
 * resolver reads (`resolveCliHooksConfig`: every scope, source-tagged).
 *
 * `run-hooks` is the shared hook kernel, so a handler here decides exactly as
 * it would on the sidecar: exit 2 or a deny blocks, stdout JSON or text adds
 * context, and every other failure is a warning (a block under a fail-closed
 * policy). Used to bracket the CLI `/goal` judge call so a `UserPromptSubmit`
 * guard can still deny it.
 */
import { spawn as nodeSpawn } from "node:child_process"

import { resolveCliHooksConfig, type ResolveCliHooksDeps } from "../../hooks/resolve-hooks-config"
import { runHooks } from "../../hooks/run-hooks"
import { HOOK_EVENTS, type HookEvent } from "../../hooks/types"
import {
  lifecycleActs,
  type LifecycleHookFirer,
} from "@/lib/ai/agent/execution/hooks/lifecycle-firer"

export interface CliLifecycleFirerDeps extends ResolveCliHooksDeps {
  spawn?: typeof nodeSpawn
}

const KNOWN_EVENTS = new Set<string>(HOOK_EVENTS)

/**
 * Build a {@link LifecycleHookFirer} backed by the CLI command-hook runner. The
 * hook config is read once; each call costs one map lookup when no hooks are
 * configured for the event (the common case).
 */
export function createCliLifecycleFirer(deps: CliLifecycleFirerDeps): LifecycleHookFirer {
  const spawn = deps.spawn ?? nodeSpawn
  const { hooks, allowedHttpHookUrls } = resolveCliHooksConfig(deps)

  return async (event, ctx, opts) => {
    if (!KNOWN_EVENTS.has(event)) return null
    const groups = hooks[event as HookEvent] ?? []
    if (groups.length === 0) return null
    const res = await runHooks({
      event: event as HookEvent,
      toolName: opts?.toolName,
      payload: opts?.payload ?? {},
      groups,
      allowedHttpHookUrls,
      spawn,
      credentialContext: ctx.credentialContext,
      trace: { sessionId: ctx.sessionId, acts: lifecycleActs(event) },
    })
    return {
      block: res.deny ? (res.reason ?? "blocked by hook") : null,
      additionalContext: res.decision.additionalContext ?? null,
      warnings: res.decision.warnings,
    }
  }
}
