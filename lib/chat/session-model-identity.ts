/**
 * Which model a conversation runs on, as the conversation LIST names it.
 *
 * The desktop rail, the phone drawer and the conversation filters each
 * resolved this as `session.model → character.model → defaultModel →
 * claude-sonnet-5`, which only describes Cognia's built-in lane. A
 * conversation an external agent runs (Claude Code, Codex, Kimi, a
 * configuration the paired Host owns) keeps its model somewhere else entirely
 * — `externalAgentModels`, its gateway link, or nowhere because the agent runs
 * its own default — so every such row fell through to the hardcoded default
 * and the whole list read "Claude Sonnet 5". The composer's model chip already
 * resolved the lane first (`components/chat/composer/model-picker.tsx`); this
 * is the same answer, pure, for a list of rows.
 *
 * Pure: the caller hands in this device's runtime refs and agent names.
 */

import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import {
  externalAgentIdFromProviderId,
  isExternalAgentProviderId,
  resolveExternalAgentModelSelection,
} from "@/lib/ai/agent/external/session/session-models"
import { getProviderDisplayName } from "@/lib/ai/icons"
import { externalLink } from "@/lib/chat/engine-session"
import { resolveDefaultModelForProvider, resolveModelDisplayName } from "@/lib/ai/model-options"
import { ANTHROPIC_DEFAULT_MODEL } from "@/lib/ai/provider-default-model"
import {
  resolveAppDefaultModel,
  resolveEffectiveBuiltInModelSelection,
} from "@/lib/ai/app-default-model"
import type {
  AppSettings,
  Character,
  ChatSession,
  ExternalAgentCogniaModelBinding,
} from "@cognia/agent-config-types"

export interface SessionModelContext {
  character?: Pick<Character, "model" | "providerId">
  /** The lane this device recorded for the session (`sessionRuntimeRefs[id]`), if any. */
  sessionRuntimeRef?: AgentRuntimeRef
  /** This device's default lane: what an unrecorded conversation's next turn runs on. */
  defaultRuntimeRef?: AgentRuntimeRef
  defaultModel?: string
  /**
   * Desktop-only in settings sync, so a paired phone never has it. Absent, a
   * built-in model is named without a provider rather than as Anthropic's.
   */
  defaultProvider?: string
  /** An external agent's display name, from this device's agent store. */
  agentNameOf?: (agentId: string) => string | undefined
  /** A locally configured external agent's default Cognia binding (`cogniaModel`). */
  agentDefaultOf?: (agentId: string) => ExternalAgentCogniaModelBinding | null | undefined
  /** Auto-routing settings so disabled `"auto"` and global default Auto match send resolution. */
  autoRouting?: AppSettings["autoRouting"]
  /** Per-provider settings for resolving configured default models when `model` is unset. */
  providerSettings?: AppSettings["providerSettings"]
  /** Custom provider definitions for resolving custom-provider default models when `model` is unset. */
  customProviders?: AppSettings["customProviders"]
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
  session: Pick<ChatSession, "engineSession" | "providerOverride"> &
    Partial<Pick<ChatSession, "runtimeRef">>,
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
  session: ChatSession,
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

  // The built-in lane. Share precedence with ModelPicker and resolveSendOptions
  // when `autoRouting` is supplied, while keeping phone-safe absent `providerId`
  // when `defaultProvider` is omitted.
  const resolveBuiltInModel = (
    configured: string | undefined,
    providerId: string | undefined
  ): string | undefined =>
    configured ??
    (providerId
      ? resolveDefaultModelForProvider(
          providerId,
          undefined,
          context.providerSettings,
          context.customProviders
        )
      : undefined) ??
    (!providerId || providerId === "anthropic" ? ANTHROPIC_DEFAULT_MODEL : undefined)

  const marked = isExternalAgentProviderId(session.providerOverride)
  if (context.autoRouting !== undefined) {
    const resolved = resolveEffectiveBuiltInModelSelection({
      session,
      character: context.character,
      appSettings: {
        defaultModel: context.defaultModel,
        defaultProvider: context.defaultProvider,
        autoRouting: context.autoRouting,
      },
    })
    if (resolved.autoRequested) {
      return { lane: "builtin", modelId: "auto" }
    }
    const configured = resolved.model
    const providerId =
      resolved.sessionProviderOverride ??
      context.character?.providerId ??
      resolved.appDefault.provider ??
      (configured ? undefined : "anthropic")
    const modelId = resolveBuiltInModel(configured, providerId)
    return {
      lane: "builtin",
      ...(modelId ? { modelId } : {}),
      ...(providerId ? { providerId } : {}),
    }
  }
  const appDefault = resolveAppDefaultModel(context)
  const explicitProvider =
    (marked ? undefined : session.providerOverride) ?? context.character?.providerId
  const inheritsAppDefaultProvider =
    !explicitProvider || explicitProvider === (appDefault.provider ?? "anthropic")
  const configured =
    (marked ? undefined : session.model) ??
    context.character?.model ??
    (inheritsAppDefaultProvider ? appDefault.model : undefined)
  const providerId =
    explicitProvider ??
    appDefault.provider ??
    // The last resort names a model, so it names that model's provider too.
    (configured ? undefined : "anthropic")
  const modelId = resolveBuiltInModel(configured, providerId)
  return {
    lane: "builtin",
    ...(modelId ? { modelId } : {}),
    ...(providerId ? { providerId } : {}),
  }
}

/** The row's model and provider labels for an identity. */
export function sessionModelLabels(identity: SessionModelIdentity): {
  model?: string
  provider?: string
} {
  const provider = identity.providerId ? getProviderDisplayName(identity.providerId) : undefined
  if (identity.lane === "builtin") {
    const model = identity.modelId
      ? resolveModelDisplayName(identity.providerId, identity.modelId)
      : undefined
    return {
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
    }
  }
  // An agent on its own default model: the agent is the honest answer, and
  // naming a model it may not be running is the bug this module exists for.
  const model = identity.modelId
    ? resolveModelDisplayName(identity.providerId, identity.modelId)
    : identity.agentName
  const providerLabel = provider ?? identity.agentName
  return {
    ...(model ? { model } : {}),
    ...(providerLabel ? { provider: providerLabel } : {}),
  }
}
