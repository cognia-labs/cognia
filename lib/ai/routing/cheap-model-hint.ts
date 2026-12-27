import { resolveAliasModel } from "@/lib/ai/routing/auto-model-resolution"
import { useSettingsStore } from "@/stores/settings"

/**
 * What a run moves to when its budget runs low: the `fast` alias, while one of
 * its models can run, else nothing and the run keeps its model. It is read when
 * the budget runs low, because the settings a long run started with may be old.
 */
export function cheapModelHintFromSettings(): string | undefined {
  return resolveAliasModel("fast", useSettingsStore.getState().settings) && "fast"
}
