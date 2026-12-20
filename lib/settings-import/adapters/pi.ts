// Pi settings adapter (ADR-0119).
//
// Source file: `<pi agent dir>/settings.json`, i.e. `$PI_CODING_AGENT_DIR` or
// `~/.pi/agent`. Project overrides live in `<repo>/.pi/settings.json`.
//
// Two deliberate omissions:
//
//   - **`packages` is never imported here.** It is Pi's installed-extension
//     list, owned by the Pi package manager, not a preference. Surfacing 18
//     npm specs as "settings to import" would be actively misleading, and
//     applying them would install nothing (Pi resolves that array itself).
//   - **Only the keys below are read.** Pi keeps credentials in a separate
//     mode-600 `auth.json` / `models-store.json`, so `settings.json` is not a
//     credential file today — but a custom-provider block could carry one, so
//     this adapter reads an explicit allowlist rather than iterating whatever
//     it finds.

import { settingsDraft, type SettingsImportDraft, type SettingsSnapshot } from "../types"

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Pi 1.0.2 shares the five effort levels Cognia can persist. Keep the legacy
 * `none` alias, but do not turn Pi's `off` into an enabled reasoning effort.
 */
const THINKING_TO_EFFORT: Record<string, NonNullable<SettingsSnapshot["defaultEffort"]>> = {
  none: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
}

/**
 * Keys Cognia knowingly cannot represent. Listing them (rather than ignoring
 * them) is what makes the preview honest: the user sees that Pi had an opinion
 * here and that Cognia is not going to carry it over.
 */
const UNSUPPORTED: Array<[key: string, group: "model" | "sandbox" | "env" | "ui", why: string]> = [
  ["compaction", "env", "Pi's compaction budget is managed by Pi's own context loop."],
  ["retry", "env", "Pi's provider retry policy has no Cognia equivalent."],
  ["steeringMode", "env", "Steering queue behaviour is owned by the Pi runtime."],
  ["followUpMode", "env", "Follow-up queue behaviour is owned by the Pi runtime."],
  [
    "defaultProjectTrust",
    "sandbox",
    "Pi project trust is not a Cognia sandbox setting and was not imported. Configure workspace confinement manually in Cognia's sandbox settings.",
  ],
  ["externalEditor", "ui", "Pi's external editor command is Pi-only."],
  ["theme", "ui", "Pi themes are not Cognia themes."],
  ["markdown", "ui", "Pi's markdown rendering options are Pi-only."],
  ["images", "ui", "Pi's image auto-resize is applied before Pi sends the request."],
  ["enableAnalytics", "ui", "Telemetry is configured separately in Cognia."],
  ["enableInstallTelemetry", "ui", "Telemetry is configured separately in Cognia."],
  ["showCacheMissNotices", "ui", "Pi prompt-cache notices are a Pi TUI affordance."],
  ["notices", "ui", "Pi transcript notice settings are a Pi TUI affordance."],
  ["collapseChangelog", "ui", "Pi changelog display is a Pi TUI affordance."],
  ["cacheWarming", "model", "Pi prompt-cache warming is managed by the Pi runtime."],
  ["defaultTools", "env", "Pi's default built-in tool selection is owned by the Pi runtime."],
  ["sessionDir", "env", "Pi's custom session storage directory is owned by the Pi runtime."],
  ["shellPath", "env", "Pi's shell executable override is owned by the Pi runtime."],
  ["selfUpdateCommand", "env", "Pi's self-update wrapper command is Pi-only."],
  ["codemode", "env", "Pi's built-in codemode sandbox settings are Pi-only."],
  ["mcp", "env", "Pi's native MCP runtime preferences are owned by the Pi runtime."],
  ["subagents", "model", "Pi's subagent package overrides are owned by Pi's subagent runtime."],
  ["enabledModels", "model", "Pi's model shortlist is scoped to Pi's own provider catalog."],
  [
    "modelThinkingLevels",
    "model",
    "Per-model Pi startup thinking levels are owned by the Pi runtime.",
  ],
  ["thinkingBudgets", "model", "Pi's token thinking budgets are owned by the Pi runtime."],
  ["branchSummary", "env", "Pi's branch-summary budget is managed by Pi's session loop."],
  ["transport", "env", "Pi's preferred provider transport (SSE/WebSocket) is Pi-only."],
  [
    "httpProxy",
    "env",
    "Pi's HTTP proxy setting is configured separately in Cognia's network settings.",
  ],
  ["httpIdleTimeoutMs", "env", "Pi's HTTP idle timeout is owned by the Pi runtime."],
  ["websocketConnectTimeoutMs", "env", "Pi's WebSocket timeout is owned by the Pi runtime."],
  ["shellCommandPrefix", "env", "Pi's shell command prefix is owned by the Pi runtime."],
  ["npmCommand", "env", "Pi's package manager command override is Pi-only."],
  ["sessionShareDestination", "ui", "Pi's /share upload destination is Pi-only."],
  ["warnings", "ui", "Pi warning preferences are a Pi TUI affordance."],
  ["enableSkillCommands", "env", "Pi's /skill: slash-command registration is owned by Pi."],
  ["tuiMode", "ui", "Pi's terminal UI mode is Pi-only."],
  ["quietStartup", "ui", "Pi's startup display preference is Pi-only."],
  ["terminal", "ui", "Pi's terminal capability overrides are Pi-only."],
  ["doubleEscapeAction", "ui", "Pi's Escape keybinding action is Pi-only."],
  ["treeFilterMode", "ui", "Pi's /tree filter preference is Pi-only."],
  ["hideThinkingBlock", "ui", "Pi's transcript thinking visibility is Pi-only."],
]

export function settingsFromPi(current: SettingsSnapshot, input: unknown): SettingsImportDraft[] {
  const source = record(input)
  const drafts: SettingsImportDraft[] = []

  // Pi stores provider and model separately; Cognia's defaultModel is one
  // string, so recombine them the same way `parsePiModel` splits them.
  const provider = typeof source.defaultProvider === "string" ? source.defaultProvider : undefined
  const model = typeof source.defaultModel === "string" ? source.defaultModel : undefined
  if (model) {
    drafts.push(
      settingsDraft(
        "pi",
        "model",
        "defaultModel",
        "defaultModel",
        current.defaultModel,
        provider ? `${provider}/${model}` : model,
        {
          warnings: provider
            ? []
            : ["No defaultProvider in Pi's settings — the model id is imported unqualified."],
        }
      )
    )
  }

  const thinking =
    typeof source.defaultThinkingLevel === "string"
      ? source.defaultThinkingLevel.toLowerCase()
      : undefined
  if (thinking) {
    const effort = THINKING_TO_EFFORT[thinking]
    drafts.push(
      settingsDraft(
        "pi",
        "model",
        "defaultThinkingLevel",
        effort ? "defaultEffort" : "unsupported",
        current.defaultEffort,
        effort ?? source.defaultThinkingLevel,
        effort
          ? {}
          : {
              supported: false,
              warnings: [
                thinking === "off" || thinking === "minimal"
                  ? `Pi's "${thinking}" thinking level has no equivalent in Cognia's default reasoning effort.`
                  : `Unknown Pi thinking level "${source.defaultThinkingLevel}".`,
              ],
            }
      )
    )
  }

  for (const [key, group, why] of UNSUPPORTED) {
    if (source[key] === undefined) continue
    drafts.push(
      settingsDraft("pi", group, key, "unsupported", undefined, source[key], {
        supported: false,
        warnings: [why],
      })
    )
  }

  return drafts
}
