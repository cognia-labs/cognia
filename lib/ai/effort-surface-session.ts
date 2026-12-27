/**
 * The store-reading half of the effort surface: the four inputs
 * `resolveEffortSurface` decides from, gathered from where they actually live,
 * and a subscription that says when any of them would change the answer.
 *
 * Separate from `./effort-surface` because that one is what the plugin SDK's
 * root barrel publishes, and importing the stores there would drag both into
 * every plugin's module graph. See that file's header for the decision.
 */

import { useSettingsStore } from "@/stores/settings"
import { runtimeRefForSession, useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { resolveEffortSurface, type EffortSurface } from "@/lib/ai/effort-surface"
import {
  resolveAppDefaultModel,
  resolveEffectiveBuiltInModelSelection,
} from "@/lib/ai/app-default-model"
import {
  resolveDerivedDefault,
  resolveModelForBuiltInProvider,
  resolveModelMeta,
} from "@/lib/ai/model-options"
import { aliasStartModel } from "@/lib/ai/routing/auto-model-resolution"
import { createModeModelReader } from "@/lib/chat/conversation-mode-model"
import {
  providerAvailabilityContext,
  subscribeProviderSignIns,
} from "@/lib/ai/provider-availability"
import {
  cachedConversationSurface,
  subscribeAgentModelSurface,
} from "@/lib/ai/agent/external/capability/model-surface-cache"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { activeAgentModelFor } from "@/lib/ai/agent/external/session/active-agent-model"
import { useCustomModeStore } from "@/stores/agent/custom-mode-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import type { EffortSessionColumns } from "@cognia/plugin-contract/lib/ai/effort-surface-session"
export type { EffortSessionColumns } from "@cognia/plugin-contract/lib/ai/effort-surface-session"

/** The agent a lane dispatches to: its id, or the host configuration's. */
function laneAgentId(ref: AgentRuntimeRef): string | null {
  if (ref.kind === "external") return ref.agentId
  if (ref.kind === "host") return ref.configId
  return null
}

/**
 * The agent's OWN thinking vocabulary for this conversation, from the cache
 * `useExternalAgentModels` fills. The composer's hook passes the same list, so
 * without it this path offered Pi's generic `low | medium | high` while the
 * host chip on the same row offered `xhigh` and `max`.
 */
function externalLevelsFor(
  sessionId: string | undefined,
  ref: AgentRuntimeRef
): readonly string[] | undefined {
  const agentId = laneAgentId(ref)
  if (!agentId) return undefined
  return cachedConversationSurface(agentId, sessionId)?.thinking.levels
}

/**
 * Whether the catalog says the model the agent runs for this conversation
 * reasons. Read from the same cache, through the same selection the model
 * picker shows, so this path hides the dial exactly when the host chip does.
 */
function externalModelReasoningFor(
  session: EffortSessionColumns | null | undefined,
  ref: AgentRuntimeRef
): { reasoning: boolean | undefined; isCognia: boolean } {
  const agentId = laneAgentId(ref)
  if (!agentId) return { reasoning: undefined, isCognia: false }
  const cached = cachedConversationSurface(agentId, session?.id)
  const surface = cached?.status === "ready" ? cached.surface : null
  const active = activeAgentModelFor(agentId, session, surface)
  if (active.cognia) {
    const settings = useSettingsStore.getState().settings
    const meta = resolveModelMeta(
      active.cognia.providerId,
      active.cognia.modelId,
      settings?.providerSettings,
      settings?.customProviders
    )
    return { reasoning: meta.supportsReasoning, isCognia: true }
  }
  return { reasoning: active.model?.capabilities?.reasoning, isCognia: false }
}

function reasoningSignature(sessionId: string | undefined, ref: AgentRuntimeRef): string {
  const agentId = laneAgentId(ref)
  if (!agentId) return ""
  const cached = cachedConversationSurface(agentId, sessionId)
  const surface = cached?.status === "ready" ? cached.surface : null
  const agent = useExternalAgentStore.getState().agents[agentId]
  return JSON.stringify([
    agent?.cogniaModel ?? null,
    surface?.currentModelId ?? null,
    surface?.choices.map((choice) => [choice.modelId, choice.capabilities?.reasoning ?? null]),
  ])
}

/**
 * The same answer, for a caller that has a session row but no React.
 *
 * NOT the pure half: it performs the four store reads the composer's
 * `useEffortSurface` subscribes to. It exists because the ladder is not
 * derivable from a session row alone. The lane, the app-level model/provider
 * defaults and the hidden-tier preference all live in stores a plugin cannot
 * subscribe to, and a caller that guesses at them ends up offering a different
 * ladder from the composer's own chip on the same toolbar.
 *
 * Reads `providerOverride`, which is the field the composer's model picker
 * actually writes. `Session.provider` is a plugin-compat shim nothing populates.
 *
 * An agent's own model is read from the database, which this cannot wait for: a
 * conversation that chose no model answers for its mode's or the app's default.
 */
export function effortSurfaceForSession(
  session: EffortSessionColumns | null | undefined
): EffortSurface {
  const settings = useSettingsStore.getState().settings
  // The lane belongs to THIS session, so a runtime chosen in another
  // conversation must not decide whether this one shows a thinking dial.
  const runtimeRef = runtimeRefForSession(session?.id)
  const builtIn = resolveEffectiveBuiltInModelSelection({
    session,
    appSettings: settings,
    inherited: [createModeModelReader(settings)(session ?? {}, runtimeRef) ?? {}],
    ...resolveDerivedDefault(providerAvailabilityContext(settings)),
  })
  if (runtimeRef.kind === "builtin" && builtIn.unconfigured) {
    return { offered: [], levels: [], external: false }
  }
  const start = builtIn.alias
    ? aliasStartModel(builtIn.alias, settings)
    : { providerId: builtIn.provider, modelId: builtIn.model }
  const extReasoning = externalModelReasoningFor(session, runtimeRef)
  return resolveEffortSurface({
    external: runtimeRef.kind !== "builtin",
    sessionModel: start
      ? resolveModelForBuiltInProvider(
          start.providerId,
          start.modelId,
          settings?.providerSettings,
          settings?.customProviders
        )
      : undefined,
    sessionProvider: start?.providerId ?? builtIn.provider,
    hiddenTiers: settings?.composerBehavior?.hiddenEffortTiers,
    externalLevels: extReasoning.isCognia ? [] : externalLevelsFor(session?.id, runtimeRef),
    externalModelReasoning: extReasoning.reasoning,
  })
}

/**
 * Tell me when {@link effortSurfaceForSession} would answer differently.
 *
 * The snapshot alone is a trap for a non-React caller. Four of the five inputs
 * live in stores, not on the session row: the runtime lane, the app-level
 * model/provider defaults behind an unpinned session, the hidden-tier
 * preference, and the external agent's own published ladder. A caller that reads once and memoises on the row goes on offering
 * `max` and `ultracode` after the conversation moved to an external agent whose
 * real ladder is `low | medium | high`, which is the divergence from the
 * composer's chip this module exists to close. The composer's hook subscribes
 * with scalar selectors, and this is that same subscription for a caller with
 * no hooks, notably a plugin rendering its own dial.
 *
 * Compares a signature rather than forwarding every store write: both stores
 * carry far more than these four fields, and a listener woken by an unrelated
 * settings write would re-render a dial whose ladder cannot have changed.
 */
export function subscribeEffortSurface(
  sessionId: string | undefined,
  listener: () => void
): () => void {
  const signature = (): string => {
    const settings = useSettingsStore.getState().settings
    // Signed on the RESOLVED pair, the same one the snapshot reads: an
    // agent-owned default that this lane ignores must not wake a listener.
    const appDefault = resolveAppDefaultModel(settings)
    const runtimeRef = runtimeRefForSession(sessionId)
    return JSON.stringify([
      appDefault.model,
      appDefault.provider,
      resolveDerivedDefault(providerAvailabilityContext(settings)),
      createModeModelReader(settings)(sessionId ? { id: sessionId } : {}, runtimeRef),
      settings?.composerBehavior?.hiddenEffortTiers,
      // An alias shows the levels of the model it starts on, which a provider
      // switched on or off moves without a change to the alias.
      settings?.modelMappings?.map(({ alias }) => [alias, aliasStartModel(alias, settings)]),
      runtimeRef.kind,
      laneAgentId(runtimeRef),
      // The agent's ladder arrives in a `config_options` reply long after the
      // lane was chosen, so the cache is a fifth input, not a detail of the
      // fourth. Signed on the levels rather than the cache revision, because
      // the cache also moves for the model list, which cannot change a ladder.
      externalLevelsFor(sessionId, runtimeRef),
      // Whether the model the agent runs reasons. The session row is not in
      // reach here, so this signs what can move that answer from outside it:
      // which model the agent reports running, and the reasoning flag the
      // catalog gives each model.
      reasoningSignature(sessionId, runtimeRef),
    ])
  }
  let last = signature()
  const notify = () => {
    const next = signature()
    if (next === last) return
    last = next
    listener()
  }
  const stops = [
    useSettingsStore.subscribe(notify),
    useAgentRuntimeStore.subscribe(notify),
    useCustomModeStore.subscribe(notify),
    // The agent's own Cognia binding decides whether its catalog applies.
    useExternalAgentStore.subscribe(notify),
    subscribeAgentModelSurface(notify),
    // An unset default follows the only provider this device can use.
    subscribeProviderSignIns(notify),
  ]
  return () => {
    for (const stop of stops) stop()
  }
}
