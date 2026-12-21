import { spawn as nodeSpawn } from "node:child_process"
import os from "node:os"

import { agentsMatch } from "@cognia/hooks-kernel"
import type { AgentHookContext, AgentHookDecision } from "@/lib/ai/agent/external/agent-hooks"
import type { InstalledExternalAgentHookPlane } from "@/lib/ai/agent/external/host/installed-host"

import { resolveHome } from "../../config/load"
import { isTrusted } from "../../config/trusted-folders"
import { createPluginHookLayerResolver } from "../../hooks/plugin-hooks"
import { resolveCliHooksConfig } from "../../hooks/resolve-hooks-config"
import { runHooks, type Spawn } from "../../hooks/run-hooks"
import { HOOK_EVENTS, type HookEvent, type HookGroup, type HooksConfig } from "../../hooks/types"

/**
 * The CLI's external-agent hook plane (ADR-0040, 2026-11-24 amendment, D12):
 * the settings hooks the desktop runs through `run_agent_hook`, run here
 * through the shared kernel over the same scopes (`resolveCliHooksConfig`:
 * managed, user, a trusted folder's project and local files, plugins and
 * built-ins, each tagged with its source). The shared bridge
 * (`@/lib/ai/agent/external/agent-hooks`) decides what each event may do.
 *
 * The scopes are read for each event, so a trust revocation or a settings edit
 * reaches the agent's next event, as the Host's loader does on the
 * desktop. Plugin event hooks (System A) stay with the CLI's external session,
 * which dispatches them itself.
 */
export interface CliAgentHookPlaneDeps {
  /** The hooks for a session's folder; defaults to the CLI resolver over the CLI home. */
  resolve?: (cwd: string | undefined) => HooksConfig
  spawn?: Spawn
}

const KNOWN_EVENTS: ReadonlySet<string> = new Set(HOOK_EVENTS)

function isClaudeSettingsOrigin(origin: string | undefined): boolean {
  if (!origin) return false
  const normalized = origin.replace(/\\/g, "/").toLowerCase()
  return (
    normalized.endsWith("/.claude/settings.json") ||
    normalized.endsWith("/.claude/settings.local.json") ||
    (normalized.endsWith("/settings.json") && !normalized.endsWith("/.cognia/config.json"))
  )
}

function groupUsesCogniaOnlyFeatures(group: HookGroup): boolean {
  if (typeof group.agents === "string" && group.agents.trim()) return true
  if (typeof group.toolKinds === "string" && group.toolKinds.trim()) return true
  return (group.hooks ?? []).some((h) => {
    if (!h || typeof h !== "object") return false
    const record = h as Record<string, unknown>
    if (record.failClosed === true) return true
    return (
      record.type === "plugin" ||
      record.type === "mcp_tool" ||
      record.type === "managed-failure" ||
      record.type === "builtin-unavailable"
    )
  })
}

function filterNativeClaudeSettings(
  groups: readonly HookGroup[],
  mode: "shared" | "isolated" | undefined
): HookGroup[] {
  if (!mode) return [...groups]
  return groups.filter((group) => {
    if (group.origin === "managed-failure" || groupUsesCogniaOnlyFeatures(group)) return true
    if (group.source === "managed") return false
    if (
      mode === "shared" &&
      (group.source === "user" || group.source === "project" || group.source === "local") &&
      isClaudeSettingsOrigin(group.origin)
    ) {
      return false
    }
    return true
  })
}

function identityOf(ctx: AgentHookContext) {
  return { agent_kind: ctx.agentKind, agent_ref: ctx.agentRef ?? ctx.agentId }
}

export function createCliAgentHookPlane(
  deps: CliAgentHookPlaneDeps = {}
): InstalledExternalAgentHookPlane {
  const resolvePluginLayers = createPluginHookLayerResolver()
  const resolve = (cwd: string | undefined, home: string) =>
    deps.resolve
      ? { hooks: deps.resolve(cwd), allowedHttpHookUrls: undefined }
      : resolveCliHooksConfig({ home, cwd, resolvePluginLayers })
  const spawn = deps.spawn ?? (nodeSpawn as unknown as Spawn)

  return Object.freeze({
    async run(
      event: string,
      ctx: AgentHookContext,
      opts?: { toolName?: string; payload?: Record<string, unknown> }
    ): Promise<AgentHookDecision | null> {
      if (!KNOWN_EVENTS.has(event)) return null
      const home = resolveHome(process.env, os.homedir())
      const { hooks: config, allowedHttpHookUrls } = resolve(ctx.cwd, home)
      const groups = filterNativeClaudeSettings(
        config[event as HookEvent] ?? [],
        ctx.nativeClaudeSettings
      )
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
        allowedHttpHookUrls,
        isTrustedFolder: (folder) => isTrusted(home, folder),
        identity: { agentKind: identity.agent_kind, agentRef: identity.agent_ref },
        ...(ctx.credentialContext ? { credentialContext: ctx.credentialContext } : {}),
      })
      // The decision as the desktop's runtime returns it: the bridge decides
      // where a block takes effect, and lands each entry's record.
      return {
        block: res.decision.block ?? null,
        additionalContext: res.decision.additionalContext ?? null,
        warnings: res.decision.warnings,
        audit: res.audit,
      }
    },

    async managedEvents(ctx: AgentHookContext): Promise<string[]> {
      const { hooks: config } = resolve(ctx.cwd, resolveHome(process.env, os.homedir()))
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
