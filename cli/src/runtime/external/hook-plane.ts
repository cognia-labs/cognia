import { spawn as nodeSpawn } from "node:child_process"
import os from "node:os"

import { agentsMatch } from "@cognia/hooks-kernel"
import type { AgentHookContext, AgentHookDecision } from "@/lib/ai/agent/external/agent-hooks"
import type { InstalledExternalAgentHookPlane } from "@/lib/ai/agent/external/host/installed-host"

import { resolveHome } from "../../config/load"
import { resolveCliHooksConfig } from "../../hooks/resolve-hooks-config"
import { runHooks, type Spawn } from "../../hooks/run-hooks"
import { HOOK_EVENTS, type HookEvent, type HooksConfig } from "../../hooks/types"

/**
 * The CLI's external-agent hook plane (ADR-0040, 2026-11-24 amendment, D12):
 * the settings hooks the desktop runs through `run_agent_hook`, run here
 * through the shared kernel over the same scopes (`resolveCliHooksConfig`:
 * managed, user, a trusted folder's project and local files, plugins and
 * built-ins, each tagged with its source). The shared bridge
 * (`@/lib/ai/agent/external/agent-hooks`) decides what each event may do.
 *
 * The scopes are read for each event, so a trust revocation or a settings edit
 * reaches the agent's next event (D08), as the Host's loader does on the
 * desktop. Plugin event hooks (System A) stay with the CLI's external session,
 * which dispatches them itself.
 */
export interface CliAgentHookPlaneDeps {
  /** The hooks for a session's folder; defaults to the CLI resolver over the CLI home. */
  resolve?: (cwd: string | undefined) => HooksConfig
  spawn?: Spawn
}

const KNOWN_EVENTS: ReadonlySet<string> = new Set(HOOK_EVENTS)

function identityOf(ctx: AgentHookContext) {
  return { agent_kind: ctx.agentKind, agent_ref: ctx.agentRef ?? ctx.agentId }
}

export function createCliAgentHookPlane(
  deps: CliAgentHookPlaneDeps = {}
): InstalledExternalAgentHookPlane {
  const resolve =
    deps.resolve ??
    ((cwd: string | undefined) =>
      resolveCliHooksConfig({ home: resolveHome(process.env, os.homedir()), cwd }))
  const spawn = deps.spawn ?? (nodeSpawn as unknown as Spawn)

  return Object.freeze({
    async run(
      event: string,
      ctx: AgentHookContext,
      opts?: { toolName?: string; payload?: Record<string, unknown> }
    ): Promise<AgentHookDecision | null> {
      if (!KNOWN_EVENTS.has(event)) return null
      const groups = resolve(ctx.cwd)[event as HookEvent] ?? []
      if (groups.length === 0) return null
      const identity = identityOf(ctx)
      const res = await runHooks({
        event: event as HookEvent,
        toolName: opts?.toolName,
        payload: {
          session_id: ctx.sessionId,
          ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
          ...opts?.payload,
        },
        groups,
        spawn,
        identity: { agentKind: identity.agent_kind, agentRef: identity.agent_ref },
        ...(ctx.credentialContext ? { credentialContext: ctx.credentialContext } : {}),
      })
      // The decision as the desktop's runtime returns it: the bridge decides
      // where a block takes effect, and lands each entry's record (F09).
      return {
        block: res.decision.block ?? null,
        additionalContext: res.decision.additionalContext ?? null,
        warnings: res.decision.warnings,
        audit: res.audit,
      }
    },

    async managedEvents(ctx: AgentHookContext): Promise<string[]> {
      const config = resolve(ctx.cwd)
      const identity = identityOf(ctx)
      return HOOK_EVENTS.filter((event) =>
        (config[event] ?? []).some(
          (group) => group.source === "managed" && agentsMatch(group.agents, identity)
        )
      )
    },

    pluginHooks: null,
  })
}

/** The plane the CLI installs. */
export const cliAgentHookPlane: InstalledExternalAgentHookPlane = createCliAgentHookPlane()
