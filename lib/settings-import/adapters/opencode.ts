/**
 * Settings import adapter for OpenCode configuration files.
 *
 * Normalizes OpenCode model and permission rulesets into Cognia
 * {@link SettingsImportDraft} entries and marks untranslatable fields as
 * unsupported with explanatory warnings.
 */

import type {
  PermissionVerdict,
  Ruleset,
  ToolRules,
} from "@cognia/plugin-contract/lib/claude/permissions/ruleset"
import { settingsDraft, type SettingsImportDraft, type SettingsSnapshot } from "../types"

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function verdict(value: unknown): PermissionVerdict | undefined {
  return value === "allow" || value === "ask" || value === "deny" ? value : undefined
}

function normalizeRuleset(value: unknown): Ruleset {
  // Keep a global auto-approval policy visible as an unsupported safety draft.
  if (value === "allow") return { "*": "allow" }
  const out: Ruleset = {}
  for (const [tool, rule] of Object.entries(record(value))) {
    const direct = verdict(rule)
    if (direct) {
      out[tool] = direct
      continue
    }
    const nested: ToolRules = {}
    for (const [pattern, effect] of Object.entries(record(rule))) {
      const normalized = verdict(effect)
      if (normalized) nested[pattern] = normalized
    }
    if (Object.keys(nested).length > 0) out[tool] = nested
  }
  return out
}

function normalizeV2PermissionsArray(value: unknown): Ruleset {
  if (!Array.isArray(value)) return {}
  const out: Ruleset = {}
  for (const item of value) {
    const entry = record(item)
    const action = typeof entry.action === "string" ? entry.action.trim() : ""
    const resource = typeof entry.resource === "string" ? entry.resource.trim() : "*"
    const effect = verdict(entry.effect)
    if (!action || !effect) continue
    if (resource === "*" && typeof out[action] !== "object") {
      out[action] = effect
      continue
    }
    const existing = out[action]
    const nested: ToolRules =
      typeof existing === "object" && existing !== null
        ? { ...existing }
        : typeof existing === "string"
          ? { "*": existing }
          : {}
    nested[resource || "*"] = effect
    out[action] = nested
  }
  return out
}

function normalizeModelValue(value: unknown): { model?: string; warning?: string } {
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim()
    const hash = trimmed.indexOf("#")
    if (hash > 0) {
      return {
        model: trimmed.slice(0, hash),
        warning: `OpenCode model variant "${trimmed.slice(hash + 1)}" is not stored on Cognia's defaultModel setting.`,
      }
    }
    return { model: trimmed }
  }
  const obj = record(value)
  const providerID = typeof obj.providerID === "string" ? obj.providerID.trim() : ""
  const model = typeof obj.model === "string" ? obj.model.trim() : ""
  const variant = typeof obj.variant === "string" ? obj.variant.trim() : ""
  if (providerID && model) {
    return {
      model: `${providerID}/${model}`,
      ...(variant
        ? {
            warning: `OpenCode model variant "${variant}" is not stored on Cognia's defaultModel setting.`,
          }
        : {}),
    }
  }
  return {}
}

/** Convert parsed OpenCode settings into previewable Cognia import drafts. */
export function settingsFromOpencode(
  current: SettingsSnapshot,
  input: unknown
): SettingsImportDraft[] {
  const source = record(input)
  const drafts: SettingsImportDraft[] = []
  const normalizedModel = normalizeModelValue(source.model)
  if (normalizedModel.model) {
    drafts.push(
      settingsDraft(
        "opencode",
        "model",
        "model",
        "defaultModel",
        current.defaultModel,
        normalizedModel.model,
        normalizedModel.warning ? { warnings: [normalizedModel.warning] } : undefined
      )
    )
  }
  // Prefer native V2 ordered `permissions` array when present; fall back to V1 `permission`.
  const v2Rules = normalizeV2PermissionsArray(source.permissions)
  const hasV2Rules = Object.keys(v2Rules).length > 0
  const rules = hasV2Rules ? v2Rules : normalizeRuleset(source.permission)
  if (Object.keys(rules).length > 0) {
    drafts.push(
      settingsDraft(
        "opencode",
        "permissions",
        hasV2Rules ? "permissions" : "permission",
        "agentPermissions.toolRules",
        current.agentPermissions?.toolRules,
        rules
      )
    )
  }
  for (const [key, group] of [
    ["theme", "ui"],
    ["instructions", "env"],
    ["share", "ui"],
    ["autoupdate", "ui"],
    ["update", "ui"],
    ["policies", "permissions"],
    ["agents", "model"],
    ["commands", "ui"],
    ["snapshots", "ui"],
    ["shell", "env"],
  ] as const) {
    if (source[key] === undefined) continue
    drafts.push(
      settingsDraft("opencode", group, key, "unsupported", undefined, source[key], {
        supported: false,
        warnings: [`OpenCode ${key} has no lossless Cognia setting equivalent.`],
      })
    )
  }
  return drafts
}
