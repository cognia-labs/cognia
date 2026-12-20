/**
 * The `prompt-slot` evaluation target (ADR-0236): one version of a Prompt
 * Center slot, frozen, run over a dataset beside the slot's other versions.
 *
 * Each case renders the frozen template with the case's `inputVars` through
 * the kernel's one template renderer (`renderPromptTemplate`, the same
 * substitution and `maxChars` clipping the owning builder applies) and sends
 * the result as the system prompt of a direct model call whose user turn is
 * the case input. Everything but the slot text is held fixed, so the versions'
 * scores differ by the wording alone. A case without a value for a required
 * variable fails before anything is sent: rendering it empty would score a
 * prompt the consumer never builds.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { PromptSlotTargetSpec } from "@cognia/eval-core/domain/run-config"
import type { EvalTarget } from "@cognia/eval-core"
import type { ProviderSettingsEntry, RichCustomProviderEntry } from "@/lib/ai/provider-consumption"
import { renderPromptSlotCase } from "../prompt-slot-params"
import { resolveEvalProviderLocality } from "../project-inputs"
import {
  createPureModelEvalTarget,
  type PureModelEvalTargetConfig,
  type PureModelEvalTargetDeps,
} from "./model"

export * from "../prompt-slot-params"

export interface PromptSlotTargetDeps {
  /** Provider configuration the direct model call resolves against. */
  settings: PureModelEvalTargetConfig["settings"]
  /** Whether the provider is a confirmed local endpoint (original text stays unredacted). */
  isLocal(providerId: string): boolean
  /** Test seam for the underlying direct model call. */
  model?: Partial<PureModelEvalTargetDeps>
}

/** The real dependencies, from the app settings the run was configured with. */
export function promptSlotTargetDeps(appSettings: AppSettings | null): PromptSlotTargetDeps {
  return {
    settings: {
      defaultProvider: appSettings?.defaultProvider,
      providerSettings: appSettings?.providerSettings as
        Record<string, ProviderSettingsEntry> | undefined,
      customProviders: appSettings?.customProviders as RichCustomProviderEntry[] | undefined,
    },
    isLocal: (providerId) => resolveEvalProviderLocality(providerId, appSettings),
    model: {
      resolveAsset: async (assetId) => {
        const { resolveCurrentEvalAsset } = await import("../assets")
        return resolveCurrentEvalAsset(assetId)
      },
    },
  }
}

export function createPromptSlotTarget(
  spec: PromptSlotTargetSpec,
  deps: PromptSlotTargetDeps
): EvalTarget {
  return createPureModelEvalTarget(
    {
      label: spec.label,
      providerId: spec.providerId,
      modelId: spec.model,
      isLocal: deps.isLocal(spec.providerId),
      settings: deps.settings,
      systemPrompt: (evalCase) => renderPromptSlotCase(spec, evalCase),
    },
    deps.model
  )
}
