/**
 * Keep the active cogset in step with manual changes (ADR-0209).
 *
 * While a cogset is applied, the user can still toggle plugins and edit their
 * settings anywhere in the app. Each such change is written into the applied
 * cogset, so switching away and back restores what the user last had rather
 * than an older snapshot:
 *
 * - enabling a plugin makes it a member (unless it is always-on);
 * - disabling a member removes it; disabling an always-on plugin takes it out
 *   of the always-on set, since the user just said it should not run;
 * - editing a member's settings stores its non-secret config on the member.
 *
 * Only what the user changes is recorded. An activation's own toggles carry the
 * `"cogset"` reason, and its config writes are known by their content
 * (`config-writes.ts`). What the user changes while an activation runs is
 * recorded too, on the cogset it belongs to by then
 * (`cogsetForChangeDuringSwitch`).
 */

import { loggers } from "@cognia/logging"

import { stripSecretConfig } from "@/lib/plugin/core/config-secrets"
import type { PluginIntentChange } from "@/lib/plugin/core/plugin-intent-events"
import type {
  CogsetMember,
  CogsetRow,
  CogsetStateRow,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import { isUnrecordedConfigWrite } from "./config-writes"
import { cogsetForChangeDuringSwitch, COGSET_TOGGLE_REASON } from "./reconcile"

export interface CogsetWriteThroughDeps {
  subscribeIntent: (listener: (change: PluginIntentChange) => void) => () => void
  subscribeConfig: (
    listener: (pluginId: string, config: Record<string, unknown>) => void
  ) => () => void
  getState: () => Promise<CogsetStateRow>
  updateState: (patch: { alwaysOn: string[] }) => Promise<unknown>
  getCogset: (id: string) => Promise<CogsetRow | undefined>
  updateCogset: (id: string, patch: { members: CogsetMember[] }) => Promise<unknown>
  getPluginManifest: (pluginId: string) => Promise<Record<string, unknown> | undefined>
  /** The cogset a change made during an activation belongs to; null for the applied one. */
  cogsetDuringSwitch: (pluginId: string, change: "toggle" | "config") => string | null
  /** True for a config write that is not the user's edit. */
  isUnrecordedConfigWrite: (pluginId: string, config: Record<string, unknown>) => boolean
  /** Runs `work` as one database change, so a cogset written elsewhere is not overwritten. */
  transaction: (work: () => Promise<void>) => Promise<void>
}

export interface CogsetWriteThrough {
  stop: () => Promise<void>
  /** Resolves once every change observed so far has been written. */
  settled: () => Promise<void>
}

export function startCogsetWriteThrough(deps: CogsetWriteThroughDeps): CogsetWriteThrough {
  let chain: Promise<void> = Promise.resolve()
  const enqueue = (work: () => Promise<void>) => {
    chain = chain
      .then(() => deps.transaction(work))
      .catch((error) => {
        loggers.plugin.warn("cogset write-through failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      })
  }

  async function onIntent(change: PluginIntentChange, switchingTo: string | null): Promise<void> {
    const state = await deps.getState()
    const cogsetId = switchingTo ?? state.appliedCogsetId
    if (!cogsetId) return
    const cogset = await deps.getCogset(cogsetId)
    if (!cogset) return
    const isMember = cogset.members.some((member) => member.pluginId === change.pluginId)

    if (change.intent === "enabled") {
      if (isMember || state.alwaysOn.includes(change.pluginId)) return
      await deps.updateCogset(cogset.id, {
        members: [...cogset.members, { pluginId: change.pluginId }],
      })
      return
    }
    if (isMember) {
      await deps.updateCogset(cogset.id, {
        members: cogset.members.filter((member) => member.pluginId !== change.pluginId),
      })
    }
    if (state.alwaysOn.includes(change.pluginId)) {
      await deps.updateState({ alwaysOn: state.alwaysOn.filter((id) => id !== change.pluginId) })
    }
  }

  async function memberCogset(id: string | null | undefined, pluginId: string) {
    const cogset = id ? await deps.getCogset(id) : undefined
    return cogset?.members.some((member) => member.pluginId === pluginId) ? cogset : undefined
  }

  async function onConfig(
    pluginId: string,
    config: Record<string, unknown>,
    switchingTo: string | null
  ): Promise<void> {
    // A plugin only the outgoing cogset has keeps its edit there.
    const cogset =
      (await memberCogset(switchingTo, pluginId)) ??
      (await memberCogset((await deps.getState()).appliedCogsetId, pluginId))
    if (!cogset) return
    const plain = stripSecretConfig(config, await deps.getPluginManifest(pluginId))
    await deps.updateCogset(cogset.id, {
      members: cogset.members.map((member) => {
        if (member.pluginId !== pluginId) return member
        const { config: _previous, ...rest } = member
        return Object.keys(plain).length > 0 ? { ...rest, config: plain } : rest
      }),
    })
  }

  // Both read where the change belongs now: by the time the queued work runs the
  // activation may have moved on.
  const offIntent = deps.subscribeIntent((change) => {
    if (change.reason === COGSET_TOGGLE_REASON || change.intent === "auto") return
    const switchingTo = deps.cogsetDuringSwitch(change.pluginId, "toggle")
    enqueue(() => onIntent(change, switchingTo))
  })
  let offConfig: () => void
  try {
    offConfig = deps.subscribeConfig((pluginId, config) => {
      if (deps.isUnrecordedConfigWrite(pluginId, config)) return
      const switchingTo = deps.cogsetDuringSwitch(pluginId, "config")
      enqueue(() => onConfig(pluginId, config, switchingTo))
    })
  } catch (error) {
    offIntent()
    throw error
  }

  return {
    stop: () => {
      offIntent()
      offConfig()
      return chain
    },
    settled: () => chain,
  }
}

/** The production wiring. */
export async function startDefaultCogsetWriteThrough(
  assertCurrent?: () => void
): Promise<CogsetWriteThrough> {
  const [intentEvents, configApi, cogsets, plugins, { setActiveCogsetWriteThrough }] =
    await Promise.all([
      import("@/lib/plugin/core/plugin-intent-events"),
      import("@/lib/plugin/api/config-api"),
      import("@/lib/db/plugin-cogsets"),
      import("@/lib/db/plugins"),
      import("./follower-registry"),
    ])
  assertCurrent?.()
  const writeThrough = startCogsetWriteThrough({
    subscribeIntent: intentEvents.subscribePluginIntentChanges,
    subscribeConfig: configApi.subscribeAnyPluginConfigChange,
    getState: cogsets.getCogsetState,
    updateState: (patch) => cogsets.updateCogsetState(patch),
    getCogset: cogsets.getCogset,
    updateCogset: (id, patch) => cogsets.updateCogset(id, patch),
    getPluginManifest: async (pluginId) => (await plugins.getPlugin(pluginId))?.manifest,
    cogsetDuringSwitch: cogsetForChangeDuringSwitch,
    isUnrecordedConfigWrite,
    transaction: cogsets.cogsetTransaction,
  })
  const unregister = setActiveCogsetWriteThrough(writeThrough)
  return {
    settled: writeThrough.settled,
    stop: () => writeThrough.stop().finally(unregister),
  }
}
