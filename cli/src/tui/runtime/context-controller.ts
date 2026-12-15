/** Open a detailed snapshot, with a bounded optional live SDK breakdown. */
import os from "node:os"
import { getSessionContextUsage } from "@/lib/ai/agent/execution/sidecar-client"
import { DEFAULT_BUILTIN_TOOLS, type SdkContextUsage } from "@cognia/agent-config-types"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import { BUILTIN_TOOL_CATEGORIES } from "@/lib/settings/builtin-tools"

import { buildContextReport, formatSdkContextBreakdown } from "../commands/context-report"
import { contextTokens, formatTokens } from "../format/usage"
import { loadAgentMode, type AgentModeConfig } from "../../config/agent-mode"
import { resolveHome } from "../../config/load"
import type { ResolvedConfig } from "../../config/schema"
import { loadMcpServers } from "../../mcp/load-mcp-config"
import { createCliTranslator } from "../i18n"
import { backendContextWindow, backendIdentity } from "./backend-identity"
import type { TuiAction } from "../state/types"

export interface ContextReportDeps {
  /** Suppress late results and new work after the runtime request is cancelled. */
  signal?: AbortSignal
  dispatch: (action: TuiAction) => void
  config: ResolvedConfig
  sessionId: string
  usage?: UsageInfo
  contextWindow?: number
  /** The launched executable preset — what the per-backend model memory is keyed
   * by, so the report names the model this backend actually runs. */
  presetId?: string
  activeMode?: AgentModeConfig | null
  home?: string
  /** SDK live-context fetch seam (tests); defaults to the IPC control round-trip. */
  /** Bound the optional live read so a missing backend cannot hold the report open. */
  timeoutMs?: number
  fetchSdkContext?: (sessionId: string) => Promise<SdkContextUsage>
}

/**
 * Vendor-neutral local context breakdown for non-Anthropic providers (OpenAI,
 * Gemini, DeepSeek, OpenRouter, Ollama) and external backends where live Claude
 * SDK breakdown telemetry is unavailable (P57).
 */
export function buildLocalContextBreakdown(deps: ContextReportDeps): string {
  const cfg = deps.config
  const window =
    deps.usage?.contextWindow && deps.usage.contextWindow > 0
      ? deps.usage.contextWindow
      : (backendContextWindow(cfg, deps.contextWindow, deps.presetId) ?? 200_000)
  const totalUsed = contextTokens(deps.usage) ?? 0
  const configuredCategories = BUILTIN_TOOL_CATEGORIES.filter(
    (c) => cfg.builtinTools[c.id] ?? DEFAULT_BUILTIN_TOOLS[c.id]
  )
  const builtinToolCount = configuredCategories.reduce((n, c) => n + c.tools.length, 0)
  const home = deps.home ?? resolveHome(process.env, os.homedir())
  let mcpServers: { name: string; enabled: boolean }[] = []
  try {
    mcpServers = loadMcpServers([home, cfg.cwd]).filter((s) => s.enabled)
  } catch {
    mcpServers = []
  }
  const systemEst = 2_400 + (cfg.additionalRoots?.length ?? 0) * 180
  const builtinToolsEst = builtinToolCount * 220
  const mcpPerServerEst = 1_800
  const mcpTotalEst = mcpServers.length * mcpPerServerEst
  const threshold = Math.min(0.98, Math.max(0.5, cfg.autoCompactThreshold ?? 0.85))
  const reserveEst = Math.round(window * (1 - threshold))
  const staticOverhead = systemEst + builtinToolsEst + mcpTotalEst
  const conversationEst = Math.max(0, totalUsed - Math.min(totalUsed, staticOverhead))
  const freeEst = Math.max(0, window - Math.max(totalUsed, staticOverhead) - reserveEst)

  const row = (label: string, tokens: number) => {
    const pct = window > 0 ? Math.min(100, Math.round((tokens / window) * 1000) / 10) : 0
    return `| ${label} | ~${formatTokens(tokens)} | ${pct.toFixed(1)}% |`
  }

  const lines = [
    "### Estimated context breakdown (vendor-neutral)",
    "",
    "| Category | Est. Tokens | Share |",
    "| --- | ---: | ---: |",
    row("System prompt & instructions", systemEst),
    row(`Built-in tools (${builtinToolCount})`, builtinToolsEst),
    row(`MCP servers (${mcpServers.length} enabled)`, mcpTotalEst),
    row("Conversation & attachments", conversationEst),
    row("Compaction buffer", reserveEst),
    row("Available space", freeEst),
  ]
  if (mcpServers.length > 0) {
    lines.push(
      "",
      `Enabled MCP servers: ${mcpServers.map((s) => `\`${s.name}\` (~${formatTokens(mcpPerServerEst)})`).join(", ")}`
    )
  }
  return lines.join("\n")
}

export async function runContextReport(deps: ContextReportDeps): Promise<void> {
  if (deps.signal?.aborted) return
  const t = createCliTranslator(deps.config.locale, "cliUiContext")
  let resolvedMode = deps.activeMode
  if (resolvedMode === undefined && deps.config.agentMode) {
    try {
      const { mode, diagnostics } = await loadAgentMode(deps.config.agentMode, {
        cwd: deps.config.cwd,
        home: deps.home ?? resolveHome(process.env, os.homedir()),
      })
      if (deps.signal?.aborted) return
      resolvedMode = mode
      for (const row of diagnostics) deps.dispatch({ type: "NOTICE", message: row.message })
    } catch (error) {
      if (deps.signal?.aborted) return
      deps.dispatch({
        type: "NOTICE",
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const base = buildContextReport(
    deps.usage,
    deps.config,
    deps.contextWindow,
    deps.presetId,
    resolvedMode
  )
  const identity = backendIdentity(deps.config, deps.presetId)
  let sdk: SdkContextUsage | null = null
  let status = !deps.sessionId ? "noSession" : "unsupported"
  if (deps.sessionId && !identity.external && deps.config.provider === "anthropic") {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    status = "unavailable"
    try {
      const fallback = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          status = "timeout"
          resolve(null)
        }, deps.timeoutMs ?? 2000)
        onAbort = () => resolve(null)
        deps.signal?.addEventListener("abort", onAbort, { once: true })
      })
      sdk = await Promise.race([
        Promise.resolve().then(() =>
          deps.signal?.aborted
            ? null
            : (deps.fetchSdkContext ?? getSessionContextUsage)(deps.sessionId)
        ),
        fallback,
      ])
    } catch {
      // Keep the local snapshot usable even when the live SDK read fails.
      sdk = null
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort) deps.signal?.removeEventListener("abort", onAbort)
    }
  }
  if (deps.signal?.aborted) return
  const localBreakdown = buildLocalContextBreakdown(deps)
  const body = [
    t("controller.snapshot", { time: new Date().toISOString() }),
    ...(sdk
      ? [formatSdkContextBreakdown(sdk, deps.config.locale)]
      : [t(`controller.${status}`), localBreakdown]),
    base,
    t("controller.help"),
  ].join("\n\n")
  deps.dispatch({
    type: "OVERLAY_OPEN",
    overlay: { kind: "document", title: t("controller.title"), body, format: "markdown" },
  })
}
