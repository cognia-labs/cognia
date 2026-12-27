/**
 * Browser/desktop wiring for the matrix runner. Assembles the real
 * {@link RunConfiguredDeps}: Dexie loaders + savers (incl. version snapshot and
 * per-case results), the three target dep sets, and the scorer set. When a
 * renderer-side judge client resolves it adds the L3 judge + RAG scorers
 * (cross-model — the judge client is built independently of the target model);
 * otherwise it falls back to the deterministic tier only and flags
 * `deterministicOnly` so the UI can say so.
 */

import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import { buildRendererLlmClient } from "@/lib/ai/renderer-llm-client"
import { getDataset, listCases } from "@/lib/db/eval-datasets"
import { saveRun } from "@/lib/db/eval-runs"
import { freezeDataset, snapshotVersion } from "@/lib/db/eval-dataset-versions"
import { saveCaseResult } from "@/lib/db/eval-run-cases"
import { resolveModelPricingUsd } from "@cognia/provider-core/providers/model-pricing"
import { deterministicScorers, llmScorers } from "@cognia/eval-core"
import type { UsageDelta } from "@/lib/ai/llm-client-contract"
import { resolveEvalSettings } from "./settings"
import { defaultChatTargetDeps } from "./targets/chat"
import { defaultTeamTargetDeps } from "./targets/team-default-deps"
import { defaultWorkflowTargetDeps } from "./targets/workflow-default-deps"
import { createTargetFromSpec } from "./targets/create-from-spec"
import { promptSlotTargetDeps } from "./targets/prompt-slot"
import type { RunConfiguredDeps } from "./run-config"

export interface BrowserRunDepsArgs {
  appSettings: AppSettings | null
  session?: ChatSession | null
  /** Override the judge model (cross-model). Defaults to the resolver's choice. */
  judgeModel?: string
  /** The provider `judgeModel` runs on. Without it, one that offers the model. */
  judgeProvider?: string
  /**
   * Skip the LLM judge entirely — run the deterministic tier only, even if a
   * judge client would otherwise resolve. Surfaces the settings "deterministic
   * only" toggle down to the scorer wiring.
   */
  forceDeterministic?: boolean
}

function newEvalRunId(): string {
  return "evrun_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

export interface ConfiguredRunDepsResult {
  deps: RunConfiguredDeps
  /** True when no judge client resolved — only deterministic scorers run. */
  deterministicOnly: boolean
}

/**
 * Wire the {@link RunConfiguredDeps} for the matrix runner: real Dexie
 * loaders / savers (incl. version snapshot + per-case results), the three
 * target dep sets behind {@link createTargetFromSpec}, and the deterministic
 * (+ optional cross-model judge) scorer set.
 */
export function buildConfiguredRunDeps(args: BrowserRunDepsArgs): ConfiguredRunDepsResult {
  const settings = resolveEvalSettings(args.appSettings)
  const judgeModel = args.judgeModel ?? settings.judgeModel
  const judgeProvider = args.judgeModel ? args.judgeProvider : settings.judgeProvider
  const client =
    args.forceDeterministic || settings.deterministicOnly
      ? null
      : buildRendererLlmClient({
          session: args.session ?? null,
          appSettings: args.appSettings,
          featureId: "eval-judge",
          ...(judgeModel ? { modelOverride: judgeModel } : {}),
          ...(judgeProvider ? { providerOverride: judgeProvider } : {}),
        })
  const pricing =
    client?.provider && client.model
      ? resolveModelPricingUsd(client.provider, client.model, {
          settings: args.appSettings ?? undefined,
        })
      : null
  function priceUsage(usage: UsageDelta) {
    if (
      usage.incomplete ||
      pricing?.promptPer1M === undefined ||
      pricing.completionPer1M === undefined ||
      (usage.cacheReadTokens && pricing.cachedInputPer1M === undefined) ||
      (usage.cacheCreationTokens && pricing.cacheCreationPer1M === undefined)
    )
      return undefined
    return (
      ((usage.noCacheTokens ?? usage.inputTokens) * pricing.promptPer1M +
        usage.outputTokens * pricing.completionPer1M +
        usage.cacheReadTokens * (pricing.cachedInputPer1M ?? 0) +
        usage.cacheCreationTokens * (pricing.cacheCreationPer1M ?? 0)) /
      1_000_000
    )
  }
  const allScorers = client
    ? [
        ...deterministicScorers(),
        ...llmScorers({ client: { complete: client.complete.bind(client), priceUsage } }),
      ]
    : deterministicScorers()

  const targetDeps = {
    chat: defaultChatTargetDeps(),
    team: defaultTeamTargetDeps(),
    workflow: defaultWorkflowTargetDeps(),
    promptSlot: promptSlotTargetDeps(args.appSettings),
  }

  return {
    deterministicOnly: !client,
    deps: {
      loadDataset: getDataset,
      loadCases: listCases,
      snapshot: snapshotVersion,
      freezeDataset,
      ...(client && (client.model || judgeModel) ? { judgeModel: client.model ?? judgeModel } : {}),
      ...(client?.provider ? { judgeProvider: client.provider } : {}),
      buildTarget: (spec) => createTargetFromSpec(spec, targetDeps),
      allScorers,
      saveRun,
      saveCaseResult,
      now: () => Date.now(),
      newRunId: newEvalRunId,
      maxStoredOutputChars: settings.maxStoredOutputChars,
    },
  }
}
