/**
 * Shared execution configuration for the team lead's own LLM calls.
 *
 * The lead is not dispatched through `dispatchTeammate`: it never claims a pool
 * slot and never gets tools. This module is the single place that decides what
 * it runs on, so planning and review can never drift onto different providers.
 */

import type { AgentEffortLevel, AppSettings, Character } from "@cognia/agent-config-types"
import type { ProviderSettingsEntry, RichCustomProviderEntry } from "@/lib/ai/provider-consumption"
import type { AgentTeammate } from "@cognia/plugin-contract/types/agent/agent-team"
import { resolveAppDefaultModel } from "@/lib/ai/app-default-model"
import {
  resolveTeammateModelSelection,
  teammateModelCatalog,
} from "../teammate/teammate-model-selection"

/**
 * The subset of `ExecuteAgentConfig` that selects a provider/model. Declared
 * separately (rather than importing `ExecuteAgentConfig`) so this module stays
 * free of the executor's module graph — it is imported by the runtime deps,
 * which several node-env suites load.
 */
export interface LeadExecutionConfig {
  provider?: string
  model?: string
  providerSettings?: Record<string, ProviderSettingsEntry>
  customProviders?: RichCustomProviderEntry[]
  /** The app default pair, for a lead that names nothing. */
  defaultProvider?: string
  defaultModel?: string
  /** The lead's own reasoning effort; the Team defaults never reach the lead. */
  effort?: AgentEffortLevel
  /** The lead's own sampling temperature, an explicit 0 included. */
  temperature?: number
}

export interface BuildLeadExecutionConfigInput {
  lead: Pick<AgentTeammate, "config">
  settings: AppSettings | null | undefined
  /** The saved agent backing the lead, when its capabilities name one. */
  baseAgent?: Pick<Character, "providerId" | "model">
}

/**
 * Resolve the provider/model inputs for a lead LLM call.
 *
 * Precedence is `lead.config` → `baseAgent`, using the same pair resolver the
 * member editor displays (`resolveTeammateModelSelection`). What the lead names
 * is sent as it is; what an unnamed half means is `executeAgent`'s to say, as
 * it is for every other run, Auto as the app default included.
 */
export function buildLeadExecutionConfig(
  input: BuildLeadExecutionConfigInput
): LeadExecutionConfig {
  const { lead, settings, baseAgent } = input
  const providerSettings = settings?.providerSettings as
    Record<string, ProviderSettingsEntry> | undefined
  const customProviders = settings?.customProviders as RichCustomProviderEntry[] | undefined

  const selection = resolveTeammateModelSelection({
    teammate: { role: "lead", config: lead.config },
    team: { config: {} as never },
    ...(baseAgent ? { baseAgent } : {}),
    catalog: teammateModelCatalog(settings),
  })
  const provider = selection.alias ? undefined : selection.provider
  const { model } = selection
  const appDefault = resolveAppDefaultModel(settings)

  // The lead's turns are text-only planning and review, so its effort and
  // temperature reach the model directly; it runs no tools, so a permission
  // cap has nothing to narrow and is not read here.
  const effort = lead.config?.effort
  const temperature = lead.config?.temperature

  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(providerSettings ? { providerSettings } : {}),
    ...(customProviders ? { customProviders } : {}),
    ...(appDefault.provider
      ? { defaultProvider: appDefault.provider, defaultModel: appDefault.model }
      : {}),
    ...(effort ? { effort } : {}),
    ...(typeof temperature === "number" ? { temperature } : {}),
  }
}

/**
 * Read the live app settings. Dynamically imported so the settings store (and
 * its Dexie / Tauri-IPC module graph) stays out of the team runtime's static
 * imports, which several node-env suites load.
 */
export async function readAppSettings(): Promise<AppSettings | null> {
  const { useSettingsStore } = await import("@/stores/settings")
  const live = useSettingsStore.getState().settings
  if (live) return live
  const persisted = await import("@/lib/db/settings").then((m) => m.getSettings()).catch(() => null)
  return persisted ?? null
}
