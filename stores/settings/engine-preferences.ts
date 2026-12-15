import type { AiSdkRuntimePreferences } from "@cognia/agent-contracts/engine-mode"
import { saveSettings } from "@/lib/db/settings"
import { useSettingsStore } from "./settings-store"

export function useAiSdkPreferences() {
  return useSettingsStore((state) => state.settings?.aiSdkRuntime)
}

export async function saveAiSdkPreferences(patch: AiSdkRuntimePreferences) {
  // Merge inside the settings transaction so a stale window cannot clear a suspension.
  const settings = await saveSettings((current) => ({
    aiSdkRuntime: { ...current.aiSdkRuntime, ...patch },
  }))
  useSettingsStore.setState({ settings })
}
