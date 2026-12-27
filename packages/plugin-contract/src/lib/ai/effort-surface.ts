import { modelSupportsEffort } from "@cognia/provider-types/reasoning-capability"
import {
  type EffortTier,
  availableThinkingLevels,
  externalAgentThinkingLevels,
  visibleThinkingLevels,
} from "./thinking-level"
import { getBuiltInProviderDefaultModel } from "@cognia/provider-types/built-in-provider-catalog"

export interface EffortSurfaceInput {
  /**
   * True when an external agent (a local one or a Host configuration) runs the
   * next turn rather than a builtin engine. That agent brings its own model, so
   * the session's provider and model describe nothing that will run.
   */
  external?: boolean
  /** Per-session model override, if the user picked one. */
  sessionModel?: string
  /** Per-session provider override, if the user picked one. */
  sessionProvider?: string
  /** App-level default model. */
  defaultModel?: string
  /** App-level default provider. */
  defaultProvider?: string
  /** `composerBehavior.hiddenEffortTiers`. */
  hiddenTiers?: readonly EffortTier[]
  /**
   * The external agent's OWN published level vocabulary, when one has been
   * read (`resolveExternalAgentThinking` over its `thought_level` config
   * option). Only consulted on the external rail, and only when the agent
   * actually answered: an empty or absent list keeps the generic fallback.
   *
   * Threaded rather than fetched here because this half is pure and the answer
   * is a round trip to an agent process.
   */
  externalLevels?: readonly string[]
  /**
   * Whether the external agent's catalog says the model this conversation
   * runs reasons (`ExternalAgentModelCapabilities.reasoning`). `false` with no
   * published ladder means there is no depth to choose, so no dial; a ladder
   * the agent published wins either way, because it is the more specific
   * answer. Only consulted on the external rail.
   */
  externalModelReasoning?: boolean
}

export interface EffortSurface {
  /**
   * The tiers to offer, ascending. EMPTY means this surface has no depth
   * control at all, so callers render nothing rather than a dead widget. That
   * is the control's only self-gate.
   */
  levels: EffortTier[]
  /**
   * The ladder before the hidden-tier preference was applied. Settings UI needs
   * it to show what is available to hide. The control itself never uses it.
   */
  offered: EffortTier[]
  /** True when {@link levels} describes an external CLI agent, not the session model. */
  external: boolean
  /** The model the ladder was derived from. `undefined` on the external rail. */
  modelId?: string
  /** The provider the ladder was derived from. `undefined` on the external rail. */
  providerId?: string
}

/**
 * Fallback model id when neither the session nor the app settings name one.
 *
 * Read from the catalog, so the chip's label, the effort ladder and the request
 * are for the same model.
 */
export const FALLBACK_MODEL = getBuiltInProviderDefaultModel("anthropic") ?? "claude-sonnet-5"
/** Fallback provider id, the native Anthropic dispatcher. */
export const FALLBACK_PROVIDER = "anthropic"

/**
 * Resolve the offered ladder. Pure, because every input is a value, so a test
 * can walk the whole matrix (rail x provider x model x preference) without a
 * store.
 */
export function resolveEffortSurface(input: EffortSurfaceInput): EffortSurface {
  // The external rail dispatches to an agent that brings its own model, so the
  // session's provider/model pair describes a runtime that is not going to run.
  // `externalAgentThinkingLevels` answers from the agent's own published levels
  // when it has declared them (Pi reports `max` for the models that honour it),
  // and from the generic surface until then.
  if (input.external) {
    const agentPublished = (input.externalLevels?.length ?? 0) > 0
    const offered =
      !agentPublished && input.externalModelReasoning === false
        ? []
        : externalAgentThinkingLevels(input.externalLevels)
    return {
      offered,
      levels: visibleThinkingLevels(offered, input.hiddenTiers),
      external: true,
    }
  }

  // Mirrors the model resolution in `bottom-toolbar.tsx` and, through it,
  // `lib/claude/build-options.ts`: per-session override beats the app default.
  // Character / member overrides are not loaded here. This is the
  // most-likely-active pair, which is what the user is choosing against.
  const isMarker = (provider: string | undefined) =>
    provider === "cognia:external-agent" || provider?.startsWith("cognia:external-agent:") === true
  const sessionMarked = isMarker(input.sessionProvider)
  const defaultMarked = isMarker(input.defaultProvider)
  const modelId =
    (sessionMarked ? undefined : input.sessionModel) ??
    (defaultMarked ? undefined : input.defaultModel) ??
    FALLBACK_MODEL
  const providerId =
    (sessionMarked ? undefined : input.sessionProvider) ??
    (defaultMarked ? undefined : input.defaultProvider) ??
    FALLBACK_PROVIDER

  // Auto routing honors `requestedEffort` to pick reasoning-capable candidates
  // (`lib/claude/build-options.ts`), so `"auto"` offers the provider-agnostic
  // reasoning ladder rather than collapsing to an empty surface.
  const offered =
    modelId === "auto"
      ? externalAgentThinkingLevels(undefined)
      : availableThinkingLevels({
          providerId,
          modelId,
          reasoning: modelSupportsEffort(providerId, modelId),
        })
  return {
    offered,
    levels: visibleThinkingLevels(offered, input.hiddenTiers),
    external: false,
    modelId,
    providerId,
  }
}
