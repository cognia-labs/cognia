/**
 * Which model a conversation runs on, as the conversation LIST names it: the
 * rail, the phone drawer and the filters.
 *
 * A conversation an external agent runs keeps its model on the agent's side
 * (`externalAgentModels`, its gateway link, or nowhere because the agent runs
 * its own default), so the lane is resolved first, as the composer's model chip
 * does.
 *
 * Pure: the caller hands in this device's runtime refs and agent names.
 */

import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import {
  externalAgentIdFromProviderId,
  externalAgentProviderId,
  resolveExternalAgentModelSelection,
} from "@/lib/ai/agent/external/session/session-models"
import { getProviderDisplayName } from "@/lib/ai/icons"
import { externalLink } from "@/lib/chat/engine-session"
import {
  resolveModelDisplayName,
  resolveModelForBuiltInProvider,
  type DerivedDefault,
} from "@/lib/ai/model-options"
import { resolveEffectiveBuiltInModelSelection, type ModelSource } from "@/lib/ai/app-default-model"
import {
  findProviderOffering,
  type ProviderModelSources,
} from "@cognia/provider-routing/provider-model-catalog"
import type {
  AppSettings,
  Character,
  ChatSession,
  ExternalAgentCogniaModelBinding,
} from "@cognia/agent-config-types"

export interface SessionModelContext extends Partial<ProviderModelSources> {
  character?: Pick<Character, "model" | "providerId">
  /** The model the conversation's agent mode brings (`createModeModelReader`). */
  modeModelOf?: (
    session: Partial<ChatSession>,
    runtimeRef: AgentRuntimeRef | undefined
  ) => ModelSource | undefined
  /** The lane this device recorded for the session (`sessionRuntimeRefs[id]`), if any. */
  sessionRuntimeRef?: AgentRuntimeRef
  /** This device's default lane: what an unrecorded conversation's next turn runs on. */
  defaultRuntimeRef?: AgentRuntimeRef
  /** An external agent's display name, from this device's agent store. */
  agentNameOf?: (agentId: string) => string | undefined
  /** A locally configured external agent's default Cognia binding (`cogniaModel`). */
  agentDefaultOf?: (agentId: string) => ExternalAgentCogniaModelBinding | null | undefined
  defaultModel?: string
  /**
   * Desktop-only in settings sync, so a paired phone never has it. Absent, a
   * model no provider here offers is named without one, rather than as
   * Anthropic's.
   */
  defaultProvider?: string
  autoRouting?: AppSettings["autoRouting"]
  /** The user's aliases. Without them an alias reads as a model of the default provider. */
  modelMappings?: AppSettings["modelMappings"]
  /** What an unset default means on this device (`resolveDerivedDefault`). */
  derivedDefault?: DerivedDefault
}

export type SessionModelIdentity =
  | {
      lane: "builtin"
      /** Absent only when a non-Anthropic/custom provider is pinned without a known default model. */
      modelId?: string
      providerId?: string
    }
  | {
      lane: "agent"
      agentId: string
      agentName?: string
      /** Absent: the agent runs its own default, which only the agent knows. */
      modelId?: string
      /** Set for a Cognia model the agent runs through the gateway. */
      providerId?: string
    }

interface AgentLane {
  agentId: string
  name?: string
}

function laneOfRef(ref: AgentRuntimeRef): AgentLane | null {
  if (ref.kind === "external") return { agentId: ref.agentId }
  if (ref.kind === "host") return { agentId: ref.configId, ...(ref.name ? { name: ref.name } : {}) }
  return null
}

/**
 * The external agent a conversation runs on, or `null` for the built-in lane.
 *
 * Use the same explicit-session > device-default order as chat dispatch.
 * Retained history can belong to a one-off addressed/delegated turn or to an
 * Agent the user removed; it does not select the next turn's runtime.
 */
export function sessionAgentLane(
  session: Partial<Pick<ChatSession, "engineSession" | "providerOverride" | "runtimeRef">>,
  context: Pick<SessionModelContext, "sessionRuntimeRef" | "defaultRuntimeRef">
): AgentLane | null {
  // Precedence mirrors `sessionRuntimeRef()`: in-memory cache (which holds
  // pending writes) > persisted `session.runtimeRef` > device default.
  const runtime = context.sessionRuntimeRef ?? session.runtimeRef ?? context.defaultRuntimeRef
  if (runtime) return laneOfRef(runtime)
  // A history-only caller with no runtime context can still describe an old
  // transcript. Live lists always supply the device's runtime context.
  const linked =
    externalLink(session.engineSession)?.agentId ??
    externalAgentIdFromProviderId(session.providerOverride)
  if (linked) return { agentId: linked }
  return null
}

export function resolveSessionModelIdentity(
  /** Empty for a conversation nobody chose anything for. */
  session: Partial<ChatSession>,
  context: SessionModelContext
): SessionModelIdentity {
  const lane = sessionAgentLane(session, context)
  if (lane) {
    const agentDefault = context.agentDefaultOf?.(lane.agentId)
    const selection = resolveExternalAgentModelSelection({
      agentId: lane.agentId,
      session,
      ...(agentDefault !== undefined ? { agentDefault } : {}),
      appDefaults: { defaultModel: context.defaultModel, defaultProvider: context.defaultProvider },
    })
    const agentName = context.agentNameOf?.(lane.agentId) ?? lane.name
    const base = {
      lane: "agent" as const,
      agentId: lane.agentId,
      ...(agentName ? { agentName } : {}),
    }
    const choice = selection.choice
    if (choice?.kind === "cognia") {
      return { ...base, modelId: choice.binding.modelId, providerId: choice.binding.providerId }
    }
    // A native choice with no model id is "the agent's own default".
    if (choice?.kind === "native" && choice.modelId) return { ...base, modelId: choice.modelId }
    return base
  }

  const modeModel = context.modeModelOf?.(
    session,
    context.sessionRuntimeRef ?? session.runtimeRef ?? context.defaultRuntimeRef
  )
  const resolved = resolveEffectiveBuiltInModelSelection({
    session,
    inherited: [modeModel ?? {}],
    character: context.character,
    appSettings: context,
    ...context.derivedDefault,
  })
  if (resolved.autoRequested) return { lane: "builtin", modelId: "auto" }
  if (resolved.unconfigured) return { lane: "builtin" }
  if (resolved.alias) return { lane: "builtin", modelId: resolved.alias }
  const modelId = resolveModelForBuiltInProvider(
    resolved.provider,
    resolved.model,
    context.providerSettings,
    context.customProviders
  )
  // The resolver always names a provider to run on. Say so only when somebody
  // chose it, it offers the model, or the model is its own default.
  const chosen =
    resolved.sessionProviderOverride ??
    modeModel?.provider ??
    context.character?.providerId ??
    resolved.appDefault.provider ??
    context.derivedDefault?.soleEligibleDefault?.provider
  const providerId =
    chosen || !resolved.model
      ? resolved.provider
      : findProviderOffering(resolved.model, [resolved.provider], context)
  return {
    lane: "builtin",
    ...(modelId ? { modelId } : {}),
    ...(providerId ? { providerId } : {}),
  }
}

/**
 * The model and provider a run estimate compares by (ADR-0232). An agent's run
 * counts under the agent, whichever model it used.
 */
export function estimateKeyOf(identity: SessionModelIdentity): {
  model: string | null
  providerId: string | null
} {
  const model = identity.modelId && identity.modelId !== "auto" ? identity.modelId : null
  return {
    model,
    providerId:
      identity.lane === "agent"
        ? externalAgentProviderId(identity.agentId)
        : (identity.providerId ?? null),
  }
}

/** The row's model and provider labels for an identity. */
export function sessionModelLabels(
  identity: SessionModelIdentity,
  { providerSettings, customProviders }: Partial<ProviderModelSources> = {}
): {
  model?: string
  provider?: string
} {
  const nameOf = (providerId: string | undefined, modelId: string) =>
    resolveModelDisplayName(providerId, modelId, providerSettings, customProviders)
  const provider = identity.providerId
    ? (customProviders?.find(({ id }) => id === identity.providerId)?.name ??
      getProviderDisplayName(identity.providerId))
    : undefined
  if (identity.lane === "builtin") {
    const model = identity.modelId ? nameOf(identity.providerId, identity.modelId) : undefined
    return {
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
    }
  }
  // An agent on its own default model: the agent is the honest answer, and
  // naming a model it may not be running is the bug this module exists for.
  const model = identity.modelId
    ? nameOf(identity.providerId, identity.modelId)
    : identity.agentName
  const providerLabel = provider ?? identity.agentName
  return {
    ...(model ? { model } : {}),
    ...(providerLabel ? { provider: providerLabel } : {}),
  }
}
