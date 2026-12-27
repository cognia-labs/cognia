/**
 * Which model a conversation's next turn runs on, for a caller outside React
 * (`/cost`, `/context`, a goal's estimate). The store reads behind
 * `resolveSessionModelIdentity`, which the conversation lists make in a hook.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { findEnabledMapping } from "@cognia/provider-routing/alias-resolver"
import { resolveDerivedDefault } from "@/lib/ai/model-options"
import { aliasStartModel } from "@/lib/ai/routing/auto-model-resolution"
import { providerAvailabilityContext } from "@/lib/ai/provider-availability"
import { createModeModelReader } from "@/lib/chat/conversation-mode-model"
import {
  resolveSessionModelIdentity,
  type SessionModelIdentity,
} from "@/lib/chat/session-model-identity"
import { resolveCharacterById } from "@/lib/db/characters"
import { getSession } from "@/lib/db/sessions"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useSettingsStore } from "@/stores/settings"

/** A conversation that cannot be read is answered for as one with no choices of its own. */
export async function sessionModelNow(sessionId: string | null): Promise<SessionModelIdentity> {
  const session = sessionId ? await getSession(sessionId).catch(() => undefined) : undefined
  const character = session?.characterId
    ? await resolveCharacterById(session.characterId).catch(() => undefined)
    : undefined
  const settings = useSettingsStore.getState().settings
  const { sessionRuntimeRefs, runtimeRef } = useAgentRuntimeStore.getState()
  const { agents } = useExternalAgentStore.getState()
  const identity = resolveSessionModelIdentity(session ?? {}, {
    character,
    modeModelOf: createModeModelReader(settings ?? null),
    sessionRuntimeRef:
      sessionId && Object.hasOwn(sessionRuntimeRefs, sessionId)
        ? sessionRuntimeRefs[sessionId]
        : undefined,
    defaultRuntimeRef: runtimeRef,
    agentDefaultOf: (id) =>
      Object.hasOwn(agents, id) ? (agents[id].cogniaModel ?? null) : undefined,
    defaultModel: settings?.defaultModel,
    defaultProvider: settings?.defaultProvider,
    autoRouting: settings?.autoRouting,
    providerSettings: settings?.providerSettings,
    customProviders: settings?.customProviders,
    modelMappings: settings?.modelMappings,
    derivedDefault: resolveDerivedDefault(providerAvailabilityContext(settings)),
  })
  return startingIdentity(identity, settings)
}

/**
 * An alias as the model a turn on it starts with, which is what has a price and
 * a window. One that nothing can run now starts on none.
 */
export function startingIdentity(
  identity: SessionModelIdentity,
  settings: AppSettings | null | undefined
): SessionModelIdentity {
  if (identity.lane !== "builtin" || identity.providerId || !identity.modelId) return identity
  if (!findEnabledMapping(identity.modelId, settings?.modelMappings)) return identity
  const start = aliasStartModel(identity.modelId, settings)
  return { lane: "builtin", ...start }
}
