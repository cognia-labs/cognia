/**
 * Applies selected external settings import drafts to Cognia's settings store.
 *
 * Re-validates safety constraints at the write boundary, respects the chosen
 * merge strategy, patches shared Claude hook settings event-by-event, and
 * persists the resulting application settings patch.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import {
  hookEventPatches,
  type ClaudeSettings,
  type ClaudeSettingsFieldPatch,
  type ClaudeSettingsScope,
} from "@/lib/ai/agent/execution/claude-settings"
import {
  sanitizeImportedToolRules,
  settingsImportSafetyWarning,
  type SettingsImportDraft,
  type SettingsImportMergeStrategy,
  type SettingsSnapshot,
} from "./types"

/** Injectable settings store and Claude settings patch dependencies for {@link applySettingsImport}. */
export interface ApplySettingsImportDeps {
  currentSettings: () => SettingsSnapshot
  save: (patch: Partial<Omit<AppSettings, "id">>) => Promise<void>
  readClaudeUserSettings: () => Promise<ClaudeSettings | null>
  patchClaudeSettings: (request: {
    scope: ClaudeSettingsScope
    patches: ClaudeSettingsFieldPatch[]
  }) => Promise<unknown>
}

/** Summary counts and accumulated warnings produced by {@link applySettingsImport}. */
export interface ApplySettingsImportResult {
  applied: number
  skipped: number
  warnings: string[]
}

async function defaultDeps(): Promise<ApplySettingsImportDeps> {
  const [{ useSettingsStore }, claudeSettings] = await Promise.all([
    import("@/stores/settings/settings-store"),
    import("@/lib/ai/agent/execution/claude-settings"),
  ])
  return {
    currentSettings: () => useSettingsStore.getState().settings ?? {},
    save: (patch) => useSettingsStore.getState().save(patch),
    readClaudeUserSettings: claudeSettings.readClaudeUserSettings,
    patchClaudeSettings: claudeSettings.patchClaudeSettings,
  }
}

/** Apply the selected settings import drafts according to `strategy` and return a summary. */
export async function applySettingsImport(
  drafts: SettingsImportDraft[],
  selectedIds: readonly string[],
  strategy: SettingsImportMergeStrategy,
  deps?: ApplySettingsImportDeps
): Promise<ApplySettingsImportResult> {
  const resolved = deps ?? (await defaultDeps())
  const selected = new Set(selectedIds)
  const current = resolved.currentSettings()
  const patch: Partial<Omit<AppSettings, "id">> = {}
  const warnings: string[] = []
  let applied = 0
  let skipped = 0

  for (const draft of drafts) {
    if (!selected.has(draft.id)) continue
    warnings.push(...draft.warnings)
    const safetyWarning = settingsImportSafetyWarning(draft.target, draft.incoming)
    if (safetyWarning) warnings.push(safetyWarning)
    const toolRules =
      draft.target === "agentPermissions.toolRules"
        ? sanitizeImportedToolRules(draft.incoming)
        : undefined
    if (toolRules) warnings.push(...toolRules.warnings)
    if (
      safetyWarning ||
      !draft.supported ||
      draft.shared ||
      draft.target === "unsupported" ||
      (toolRules && Object.keys(toolRules.rules).length === 0)
    ) {
      skipped += 1
      continue
    }
    if (strategy !== "overwrite" && draft.current !== undefined && draft.current !== null) {
      skipped += 1
      continue
    }
    if (draft.target === "claudeHooks") {
      // The imported block replaces the user hooks event by event, each
      // against the groups just read; the rest of the file is never sent.
      const settings = await resolved.readClaudeUserSettings()
      const patches = hookEventPatches(
        (settings?.hooks ?? {}) as Record<string, unknown>,
        draft.incoming as Record<string, unknown>
      )
      if (patches.length > 0) await resolved.patchClaudeSettings({ scope: "user", patches })
      applied += 1
      continue
    }
    if (toolRules) {
      patch.agentPermissions = {
        ...current.agentPermissions,
        ...patch.agentPermissions,
        toolRules: toolRules.rules,
      }
      applied += 1
      continue
    }
    ;(patch as Record<string, unknown>)[draft.target] = draft.incoming
    applied += 1
  }

  if (Object.keys(patch).length > 0) await resolved.save(patch)
  return { applied, skipped, warnings }
}
