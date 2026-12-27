// Switch execution: subscription readiness, settings persistence, sidecar update,
// then independently reported external-agent writes. Pure planning and matching
// live beside this module and are re-exported as the public interop surface.

import { loggers } from "@cognia/logging"

import { setProviderEnv } from "@/lib/ai/providers/sidecar-credentials"
import { restartSidecar } from "@/lib/native/local-runtime"
import { putProvider } from "@/lib/settings/provider-mutations"
import { isTauri } from "@/lib/tauri"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { writeClaudeSettingsEnv, writeOpencodeAuthEnv } from "./client"
import { buildProviderRegistration, canSwitchProvider } from "./provider"
import {
  activateSubscriptionForSwitch,
  type SubscriptionActivationResult,
} from "./subscription-switch"
import type { CcswitchAgentId, SwitchPlan } from "@/types/ccswitch"

export {
  buildProviderRegistration,
  canSwitchProvider,
  ccswitchProviderRefId,
  isOfficialClaudeProvider,
} from "./provider"
export { planSwitch } from "./switch-plan"
export { detectActive } from "./active-provider"
export type { SubscriptionActivationResult } from "./subscription-switch"

export interface ApplyResult {
  /** True iff cognia-next side committed (Dexie + sidecar). */
  cogniaApplied: boolean
  /** Per-agent outcomes. Failures don't abort; the user sees a partial result. */
  agentResults: Array<{
    agentId: CcswitchAgentId
    ok: boolean
    /** Path written, when ok. */
    path?: string
    /** Backup path that was created, when ok. */
    backupPath?: string
    /** Error message when not ok or skipped. */
    error?: string
  }>
  /**
   * Outcome of the subscription-activation step. Present only when the plan
   * targeted an official (OAuth) Claude provider (`useSubscription`).
   */
  subscription?: SubscriptionActivationResult
  /** Configs with `stateIsolation: "isolated"` whose private roots are unaffected by shared host files (F15). */
  isolatedConfigIds?: string[]
  /** Live mounted external agent ids disconnected so they pick up the new provider profile (F15). */
  reconnectedAgentIds?: string[]
}

/**
 * Hand the switched provider to the running sidecar. False when the old child
 * would not go away: it still holds the previous credentials, so Cognia is not
 * on the new provider yet, but the coding agents' own files can still be
 * written.
 */
async function pushSwitchToSidecar(plan: SwitchPlan): Promise<boolean> {
  try {
    // Always pass an explicit headers object so a switch to a provider without
    // headers clears a previous relay's (e.g. drops a stale 1M `anthropic-beta`).
    await setProviderEnv(
      plan.cogniaChanges.apiKeyAfter ?? null,
      plan.cogniaChanges.baseUrlAfter ?? null,
      plan.provider.customHeaders ?? {}
    )
    // Official (OAuth) Claude provider: activate the Anthropic subscription so
    // cognia doesn't end up keyless. `subscription_set_active` pushes the
    // bearer into the in-process env state and kills the sidecar itself, so
    // the restart below re-spawns with the bearer either way.
    if (plan.cogniaChanges.restartSidecar) await restartSidecar()
    return true
  } catch (error) {
    loggers.app.warn("The sidecar did not take the switched provider", { error })
    return false
  }
}

/**
 * Apply a plan. Order is deliberate: cognia-next first (cheap, reversible
 * — just a Dexie write + sidecar respawn), then per-agent writes (each
 * atomic but file-system-touching).
 */
export async function applySwitch(plan: SwitchPlan): Promise<ApplyResult> {
  if (!canSwitchProvider(plan.provider)) {
    throw new Error(
      "This CC Switch provider requires an unsupported protocol or managed authentication flow."
    )
  }
  const result: ApplyResult = {
    cogniaApplied: false,
    agentResults: [],
  }

  if (plan.cogniaChanges.useSubscription && isTauri()) {
    result.subscription = await activateSubscriptionForSwitch()
    if (!result.subscription.activated) return result
  }

  // Cognia-next: persist + push to sidecar, through the settings store: its
  // `settings` is what every provider surface renders from. The row is worked
  // out inside the save, so a provider edited meanwhile keeps its edit.
  await useSettingsStore.getState().save((current) => {
    const registration = buildProviderRegistration(
      plan.provider,
      current.providerSettings?.anthropic
    )
    return {
      ...(registration
        ? {
            ...putProvider(current, "anthropic", registration.anthropic),
            defaultProvider: "anthropic",
            defaultModel: registration.defaultModel,
          }
        : {}),
      apiKey: plan.cogniaChanges.apiKeyAfter,
      apiBaseUrl: plan.cogniaChanges.baseUrlAfter,
      activeProviderId: plan.cogniaChanges.activeProviderIdAfter,
    }
  })
  result.cogniaApplied = !isTauri() || (await pushSwitchToSidecar(plan))

  // Per-agent: write the env patch via the appropriate IPC.
  for (const patch of plan.agentChanges) {
    if (patch.unsupported) {
      result.agentResults.push({
        agentId: patch.agentId,
        ok: false,
        error: patch.unsupportedReason,
      })
      continue
    }
    try {
      const updates: Record<string, string | null> = {}
      for (const u of patch.envUpdates) updates[u.key] = u.value
      switch (patch.agentId) {
        case "claude-code": {
          const out = await writeClaudeSettingsEnv(updates)
          result.agentResults.push({
            agentId: patch.agentId,
            ok: true,
            path: out.path,
            backupPath: out.backupPath,
          })
          break
        }
        case "opencode": {
          // opencode's `auth.json` — the Rust command writes a
          // `{ type: "api", key }` entry for the `__provider` carried in the
          // updates map.
          const out = await writeOpencodeAuthEnv(updates)
          result.agentResults.push({
            agentId: patch.agentId,
            ok: true,
            path: out.path,
            backupPath: out.backupPath,
          })
          break
        }
        default:
          // Should be unreachable — SUPPORTED_AGENTS gating in planSwitch
          // means we never get here with an unsupported id.
          result.agentResults.push({
            agentId: patch.agentId,
            ok: false,
            error: "unsupported agent",
          })
      }
    } catch (err) {
      result.agentResults.push({
        agentId: patch.agentId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // F15: disconnect affected live external agent processes so active stdio
  // sessions pick up the updated provider/auth immediately instead of running
  // with stale env/files, and report isolated-state configs whose private roots
  // are shielded from shared ~/.claude / opencode auth writes.
  const succeededAgents = new Set(
    result.agentResults.filter((entry) => entry.ok).map((entry) => entry.agentId)
  )
  if (succeededAgents.size > 0) {
    try {
      const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
      const manager = getExternalAgentManager()
      const isolatedConfigIds: string[] = []
      const reconnectedAgentIds: string[] = []
      for (const agent of manager.getAllAgents()) {
        const preset =
          typeof agent.config.metadata?.preset === "string"
            ? agent.config.metadata.preset.toLowerCase()
            : ""
        const cmd = agent.config.process?.command?.toLowerCase() ?? ""
        const matchesClaude =
          succeededAgents.has("claude-code") &&
          (agent.config.id === "claude-code" || preset.includes("claude") || cmd.includes("claude"))
        const matchesOpencode =
          succeededAgents.has("opencode") &&
          (agent.config.id === "opencode" ||
            preset.includes("opencode") ||
            cmd.includes("opencode"))
        if (!matchesClaude && !matchesOpencode) continue
        if (agent.config.stateIsolation === "isolated") {
          isolatedConfigIds.push(agent.config.id)
          continue
        }
        if (agent.connectionStatus === "connected") {
          await manager.disconnect(agent.config.id).catch(() => undefined)
          reconnectedAgentIds.push(agent.config.id)
        }
      }
      if (isolatedConfigIds.length > 0) result.isolatedConfigIds = isolatedConfigIds
      if (reconnectedAgentIds.length > 0) result.reconnectedAgentIds = reconnectedAgentIds
    } catch {
      // Non-fatal: external agent manager may not be initialized in web/test mode.
    }
  }

  return result
}
