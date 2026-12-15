/**
 * Pure presenters for the informational slash commands (`/tools`, `/cwd`,
 * `/about`). Kept out of the Ink component so the App router can produce notice
 * text deterministically and the logic is unit-tested without rendering.
 */
import { DEFAULT_BUILTIN_TOOLS, type BuiltinToolsConfig } from "@cognia/agent-config-types"
import { BUILTIN_TOOL_CATEGORIES, namespaced } from "@/lib/settings/builtin-tools"
import { createMessageResolver } from "@/lib/headless/i18n"
import enToolSettings from "@/i18n/messages/en/toolSettings.json"
import zhToolSettings from "@/i18n/messages/zh-CN/toolSettings.json"
import { createCliTranslator, type CliLocale } from "../i18n"

import { backendIdentity } from "../runtime/backend-identity"
import { cliEngineSelection, type ResolvedConfig } from "../../config/schema"

/** Human-readable label for each built-in tool category. */
const TOOL_LABELS: Record<string, string> = {
  coreFiles: "core file tools",
  coreFilesOnAnthropic: "core file tools on Anthropic",
  fileExtras: "file extras",
  git: "git",
  process: "process",
  environment: "environment",
  shellAdvanced: "advanced shell",
  terminalRepl: "terminal REPL",
  lsp: "LSP",
  codeGraph: "code graph",
  astGrep: "AST search & rewrite",
  dependencyResearch: "dependency source",
  webclone: "web page snapshot",
}

/**
 * Summarize which built-in tool categories are enabled. Returns a single line
 * suitable for a notice cell — "Enabled tools: …" or a hint when none are on.
 */
export function describeBuiltinTools(builtin: BuiltinToolsConfig): string {
  const enabled = Object.entries(builtin)
    .filter(([, on]) => on === true)
    .map(([key]) => TOOL_LABELS[key] ?? key)
  if (enabled.length === 0) return "No built-in tools are enabled."
  return `Enabled tools: ${enabled.join(", ")}`
}

/** One category in the built-in tool catalog (for the `/tools` document). */
export interface BuiltinToolCategory {
  key: keyof BuiltinToolsConfig
  label: string
  description: string
  /** The concrete tools the category registers (grounded in the sidecar). */
  tools: string[]
}

const toolDescription = createMessageResolver(enToolSettings)

/** The CLI and settings browser share canonical names and descriptions. */
export const BUILTIN_TOOL_CATALOG: BuiltinToolCategory[] = [
  ...BUILTIN_TOOL_CATEGORIES.map((category) => ({
    key: category.id,
    label: TOOL_LABELS[category.id],
    description: toolDescription(category.descriptionKey),
    tools: category.tools.map((tool) => tool.name),
  })),
  {
    key: "coreFilesOnAnthropic",
    label: TOOL_LABELS.coreFilesOnAnthropic,
    description: "Also register the core tools when the engine supplies native equivalents.",
    tools: BUILTIN_TOOL_CATEGORIES.find((category) => category.id === "coreFiles")!.tools.map(
      (tool) => tool.name
    ),
  },
]

/** Static catalog row: enabled describes configuration, not runtime availability. */
export interface ToolCatalogEntry {
  id: string
  name: string
  description: string
  detail: string
  source: "builtin"
  enabled: boolean
}

/**
 * Reuse the same metadata and localized descriptions as tool settings. Runtime
 * schemas live inside sidecar tool factories, so the static browser must not
 * invent parameter lists or instantiate tool runtimes just to render a menu.
 */
export function buildToolCatalogEntries(
  builtin: BuiltinToolsConfig,
  locale?: CliLocale
): ToolCatalogEntry[] {
  const t = createCliTranslator(locale, "cliUiCommon")
  const metadata = createMessageResolver(locale === "zh-CN" ? zhToolSettings : enToolSettings)
  const state = (enabled: boolean) => t(`toolsBrowser.data.${enabled ? "enabled" : "disabled"}`)
  return BUILTIN_TOOL_CATEGORIES.flatMap((category) => {
    const enabled = builtin[category.id] ?? DEFAULT_BUILTIN_TOOLS[category.id] ?? false
    return category.tools.map((tool) => {
      const description = metadata(tool.descriptionKey)
      const risk = metadata(
        `risk${tool.riskLevel.charAt(0).toUpperCase()}${tool.riskLevel.slice(1)}`
      )
      const details = [
        t("toolsBrowser.data.category", { category: metadata(category.nameKey) }),
        t("toolsBrowser.data.risk", { risk }),
        t("toolsBrowser.data.approval", {
          approval: t(
            `toolsBrowser.data.${tool.requiresApproval ? "approvalRequired" : "approvalNotRequired"}`
          ),
        }),
        ...(category.id === "coreFiles"
          ? [
              t("toolsBrowser.data.coreAnthropic", {
                state: state(
                  builtin.coreFilesOnAnthropic ??
                    DEFAULT_BUILTIN_TOOLS.coreFilesOnAnthropic ??
                    false
                ),
              }),
            ]
          : []),
        "",
        t("toolsBrowser.data.schemaUnavailable"),
        "",
        t("toolsBrowser.data.runtimeCaveat"),
      ]
      return {
        id: namespaced(tool.name),
        name: tool.name,
        description,
        detail: details.join("\n"),
        source: "builtin" as const,
        enabled,
      }
    })
  })
}

/**
 * One-line summary of the active config for `/about`: provider, model, auth
 * mode, and permission mode.
 */
export function aboutLine(config: ResolvedConfig, version: string, presetId?: string): string {
  const identity = backendIdentity(config, presetId)
  const selection = cliEngineSelection(config)
  return [
    `cognia-agent v${version}`,
    identity.provider,
    ...(!identity.external && selection ? [selection.engine, selection.mode] : []),
    ...(identity.model ? [identity.model] : identity.external ? [] : ["default"]),
    ...(!identity.external ? [authMode(config)] : []),
    `${config.permissionMode} mode`,
  ].join(" · ")
}

/** Which credential the active provider will authenticate with. */
export function authMode(config: ResolvedConfig): string {
  return providerAuthMode(config, config.provider)
}

/** Which credential a specific provider id will authenticate with. */
export function providerAuthMode(config: ResolvedConfig, providerId: string): string {
  const p = config.providers[providerId]
  if (p?.authToken) return "subscription"
  if (p?.apiKey) return "api key"
  return "no credential"
}
