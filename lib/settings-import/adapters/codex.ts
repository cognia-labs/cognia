/**
 * Settings import adapter for OpenAI Codex configuration files.
 *
 * Maps Codex model, reasoning effort, approval policy, and sandbox mode
 * settings into normalized {@link SettingsImportDraft} entries and flags
 * unsupported fields with warnings.
 */

import { settingsDraft, type SettingsImportDraft, type SettingsSnapshot } from "../types"

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function approvalMode(value: unknown): string | undefined {
  if (value === "never") return "bypassPermissions"
  if (value === "on-failure") return "acceptEdits"
  if (value === "on-request" || value === "untrusted") return "default"
  return undefined
}

/** Convert parsed Codex settings into previewable Cognia import drafts. */
export function settingsFromCodex(
  current: SettingsSnapshot,
  input: unknown
): SettingsImportDraft[] {
  const source = record(input)
  const drafts: SettingsImportDraft[] = []
  if (typeof source.model === "string") {
    drafts.push(
      settingsDraft("codex", "model", "model", "defaultModel", current.defaultModel, source.model)
    )
  }
  if (typeof source.model_reasoning_effort === "string") {
    drafts.push(
      settingsDraft(
        "codex",
        "model",
        "effort",
        "defaultEffort",
        current.defaultEffort,
        source.model_reasoning_effort
      )
    )
  }
  const mode = approvalMode(source.approval_policy)
  if (mode) {
    drafts.push(
      settingsDraft(
        "codex",
        "permissions",
        "approvalPolicy",
        "permissionMode",
        current.permissionMode,
        mode,
        source.approval_policy === "untrusted"
          ? {
              warnings: [
                'Codex retired approval_policy = "untrusted"; remove it from config.toml and use "on-request" or "never".',
              ],
            }
          : undefined
      )
    )
  }
  if (typeof source.approvals_reviewer === "string") {
    drafts.push(
      settingsDraft(
        "codex",
        "permissions",
        "approvalsReviewer",
        "unsupported",
        undefined,
        source.approvals_reviewer,
        {
          supported: false,
          warnings: [
            `Codex approvals_reviewer = "${source.approvals_reviewer}" can be configured per Codex external agent in Settings → Agents.`,
          ],
        }
      )
    )
  }
  if (typeof source.web_search === "string") {
    drafts.push(
      settingsDraft("codex", "tools", "webSearch", "unsupported", undefined, source.web_search, {
        supported: false,
        warnings: [
          `Codex web_search = "${source.web_search}" stays managed in ~/.codex/config.toml.`,
        ],
      })
    )
  }
  const agents = record(source.agents)
  if (Object.keys(agents).length > 0) {
    drafts.push(
      settingsDraft("codex", "subagents", "agents", "unsupported", undefined, agents, {
        supported: false,
        warnings: [
          "Codex [agents] subagent defaults stay in ~/.codex/config.toml (custom agents live in .codex/agents/*.toml).",
        ],
      })
    )
  }
  const profiles = record(source.profiles)
  if (Object.keys(profiles).length > 0) {
    drafts.push(
      settingsDraft("codex", "profiles", "profiles", "unsupported", undefined, profiles, {
        supported: false,
        warnings: [
          "Legacy [profiles.<name>] tables were retired in Codex; migrate each profile to ~/.codex/<name>.config.toml and pass --profile <name>.",
        ],
      })
    )
  }
  const modelProviders = record(source.model_providers)
  const chatWireProviders = Object.entries(modelProviders)
    .filter(([, entry]) => record(entry).wire_api === "chat")
    .map(([name]) => name)
  if (chatWireProviders.length > 0) {
    drafts.push(
      settingsDraft("codex", "model", "wireApiChat", "unsupported", undefined, chatWireProviders, {
        supported: false,
        warnings: [
          `Codex retired wire_api = "chat" (found in model_providers: ${chatWireProviders.join(", ")}); switch to wire_api = "responses".`,
        ],
      })
    )
  }
  const features = record(source.features)
  if (features.network_proxy !== undefined) {
    drafts.push(
      settingsDraft(
        "codex",
        "sandbox",
        "networkProxy",
        "unsupported",
        undefined,
        features.network_proxy,
        {
          supported: false,
          warnings: [
            "Codex features.network_proxy domain rules stay enforced by Codex; configure Cognia outer sandbox allowlists separately if needed.",
          ],
        }
      )
    )
  }
  if (typeof source.sandbox_mode === "string") {
    const enabled = source.sandbox_mode !== "danger-full-access"
    drafts.push(
      settingsDraft(
        "codex",
        "sandbox",
        "sandboxMode",
        "sandboxDefaultEnabled",
        current.sandboxDefaultEnabled,
        enabled
      )
    )
    drafts.push(
      settingsDraft(
        "codex",
        "sandbox",
        "workspaceConfinement",
        "workspaceConfinementEnabled",
        current.workspaceConfinementEnabled,
        enabled
      )
    )
  }
  if (source.shell_environment_policy !== undefined) {
    drafts.push(
      settingsDraft(
        "codex",
        "env",
        "shellEnvironmentPolicy",
        "unsupported",
        undefined,
        source.shell_environment_policy,
        {
          supported: false,
          warnings: ["Cognia has no equivalent shell environment allowlist setting."],
        }
      )
    )
  }
  if (source.notify !== undefined) {
    drafts.push(
      settingsDraft("codex", "hooks", "notify", "unsupported", undefined, source.notify, {
        supported: false,
        warnings: ["Codex notify commands cannot be translated losslessly into Claude hooks."],
      })
    )
  }
  return drafts
}
