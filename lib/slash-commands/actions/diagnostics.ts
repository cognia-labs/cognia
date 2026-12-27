// Action handlers for diagnostics slash commands (/status, /cost, /doctor,
// /context). The handler signature matches `SlashCommand.handler` from
// `../builtin.ts`.

import type { SlashContext } from "../builtin"
import { sidecarNativeId } from "@/lib/chat/engine-session"
import { compactSession } from "@/lib/ai/agent/execution/sidecar-client"
import { hasApiKey, hasOauthBearer } from "@/lib/ai/providers/sidecar-credentials"
import { getSidecarStatus } from "@/lib/native/local-runtime"
import { getSession } from "@/lib/db/sessions"
import { listEnabledMcpServers } from "@/lib/db/mcp-servers"
import { resolveSendOptions } from "@/lib/claude/build-options"
import { getCrashLoggingDiagnostics } from "@/lib/native/crash-reports"
import { getNativeLoggingReadiness } from "@/lib/native/native-logging"
import { composerReadSlice, selectVisibleMessages, useChatStore } from "@/stores/chat"
import { useSessionContextStore } from "@/stores/chat/session-context-store"
import { useSettingsStore } from "@/stores/settings"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import {
  AUTO_COMPACT_FRACTION,
  getLatestRunModelId,
  getLatestWindowUsage,
  resolveContextWindowUsage,
} from "@/lib/usage/context-usage"
import { resolveModelContextLength } from "@/lib/ai/model-options"
import { sessionModelNow } from "@/lib/chat/session-model-now"
import { estimateCostFromTotals } from "@/lib/usage/session-analytics"
import type { UIMessage } from "ai"
import { isTauri } from "@/lib/tauri"

/**
 * The model and provider `/context` sizes the window by and `/cost` prices
 * tokens with. Auto and an agent on its own default name no model.
 */
async function resolveActiveModelInfo(
  activeSessionId: string | null
): Promise<{ model: string | undefined; providerId: string | undefined }> {
  const { modelId, providerId } = await sessionModelNow(activeSessionId)
  return { model: modelId === "auto" ? undefined : modelId, providerId }
}

/**
 * Per-model context window for `/cost` + `/context`: a model's declared length
 * from the custom, discovered, or built-in catalog overrides the curated
 * pattern table, which otherwise forces unrecognised models to
 * `DEFAULT_CONTEXT_WINDOW`. Mirrors the composer's `ContextUsageIndicator` and the model picker.
 */
function resolveWindowOverride(
  model: string | undefined,
  providerId: string | undefined
): number | undefined {
  const settings = useSettingsStore.getState().settings
  return resolveModelContextLength(
    model,
    providerId,
    settings?.providerSettings,
    settings?.customProviders
  )
}

/**
 * Render the active session's effective config + sidecar / API key health as
 * a markdown system message. Falls back gracefully when nothing is selected.
 */
export async function handleStatus(ctx: SlashContext): Promise<void> {
  const sessionId = ctx.activeSessionId
  const lines: string[] = ["**Status**", ""]

  // Sidecar + API key + workspace MCP count run in parallel.
  const [sidecarStatus, apiKeySet, mcpServers] = await Promise.all([
    getSidecarStatus().catch(() => null),
    hasApiKey().catch(() => false),
    listEnabledMcpServers().catch(() => []),
  ])

  if (!sessionId) {
    lines.push("- No active session.")
  } else {
    try {
      const session = (await getSession(sessionId)) ?? null
      const appSettings = useSettingsStore.getState().settings ?? null
      const referencedPaths = useChatStore
        .getState()
        .referencedPaths.map((r) => ({ absolute: r.absolute, isDir: r.isDir }))
      const opts = await resolveSendOptions({
        session,
        appSettings,
        referencedPaths,
      })
      lines.push(`- **Session**: ${session?.title ?? "(unknown)"} (\`${sessionId}\`)`)
      lines.push(`- **Model**: ${opts.model ?? "(SDK default)"}`)
      lines.push(
        `- **Permission mode**: ${opts.permissionMode ?? "default"}` +
          (ctx.currentPermissionMode ? " (overridden by composer)" : "")
      )
      lines.push(`- **Working dir**: ${opts.cwd ?? "(default)"}`)
      const dirCount = opts.additionalDirectories?.length ?? 0
      if (dirCount > 0) {
        lines.push(`- **Additional dirs**: ${dirCount}`)
      }
      const allowed = opts.allowedTools?.length ?? 0
      if (allowed > 0) {
        lines.push(`- **Allowed tools**: ${allowed}`)
      }
      const nativeId = sidecarNativeId(session?.engineSession)
      if (nativeId) {
        lines.push(`- **SDK conversation**: \`${nativeId.slice(0, 12)}…\` (resume on next send)`)
      }
    } catch (err) {
      lines.push(
        `- Could not resolve session config: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  lines.push("")
  lines.push("**Runtime**")
  lines.push(`- Sidecar: ${sidecarStatus?.ready ? "ready" : "not ready"}`)
  lines.push(`- API key: ${apiKeySet ? "set" : "not set"}`)
  lines.push(
    `- MCP servers enabled: ${mcpServers.length}` +
      (mcpServers.length > 0 ? ` (${mcpServers.map((s) => s.name).join(", ")})` : "")
  )

  ctx.pushSystemMessage(lines.join("\n"))
}

/**
 * Aggregate usage + cost numbers from the active session's assistant messages.
 * Reads straight from the chat store so the totals match what the user sees.
 */
export async function handleCost(ctx: SlashContext): Promise<void> {
  const sessionId = ctx.activeSessionId
  if (!sessionId) {
    ctx.pushSystemMessage("No active session.")
    return
  }
  const state = useChatStore.getState()
  const slice = composerReadSlice(state, sessionId)
  const messages = selectVisibleMessages(
    slice.messages as UIMessage[],
    slice.activeBranchByGroup ?? {}
  )
  let inputTokens = 0
  let outputTokens = 0
  let cacheCreationTokens = 0
  let cacheReadTokens = 0
  let totalCostUsd = 0
  let durationMs = 0
  let assistantTurnCount = 0
  let usageHits = 0

  for (const msg of messages) {
    if (msg.role !== "assistant") continue
    assistantTurnCount += 1
    const meta = msg.metadata as { usage?: UsageInfo } | undefined
    const usage = meta?.usage
    if (!usage) continue
    usageHits += 1
    inputTokens += usage.inputTokens ?? 0
    outputTokens += usage.outputTokens ?? 0
    cacheCreationTokens += usage.cacheCreationInputTokens ?? 0
    cacheReadTokens += usage.cacheReadInputTokens ?? 0
    totalCostUsd += usage.totalCostUsd ?? 0
    durationMs += usage.durationMs ?? 0
  }

  const lines: string[] = ["**Cost & usage**", ""]
  if (assistantTurnCount === 0) {
    lines.push("- No assistant turns yet in this session.")
    ctx.pushSystemMessage(lines.join("\n"))
    return
  }
  if (usageHits === 0) {
    lines.push("- No usage metrics recorded yet (turn still streaming?).")
    ctx.pushSystemMessage(lines.join("\n"))
    return
  }
  const { model, providerId } = await resolveActiveModelInfo(ctx.activeSessionId)
  // Cost: prefer the SDK's own figure (it bakes in cache tiers); when the
  // ai-sdk / non-Anthropic path reports nothing, estimate from the pricing
  // tables so `/cost` isn't blank for those providers.
  const sessionCostUsd =
    totalCostUsd > 0
      ? totalCostUsd
      : estimateCostFromTotals(
          {
            inputTokens,
            outputTokens,
            cacheReadInputTokens: cacheReadTokens,
            cacheCreationInputTokens: cacheCreationTokens,
          },
          model,
          providerId
        )

  // Context-window occupancy of the latest turn (not the cumulative sum).
  const stored = useSessionContextStore.getState().snapshots[sessionId]
  const latest = getLatestWindowUsage(messages) ?? stored?.windowUsage ?? null
  const effectiveModel = model || getLatestRunModelId(messages) || stored?.modelId
  const win = resolveContextWindowUsage(
    stored?.sdkUsage,
    latest,
    effectiveModel,
    resolveWindowOverride(effectiveModel, providerId)
  )
  const effectiveAutoCompactFraction =
    win.compactThresholdTokens > 0 && win.max > 0
      ? win.compactThresholdTokens / win.max
      : AUTO_COMPACT_FRACTION

  ctx.pushSystemMessage({
    kind: "cost",
    assistantTurns: assistantTurnCount,
    metricTurns: usageHits,
    inputTokens,
    outputTokens,
    cacheCreateTokens: cacheCreationTokens,
    cacheReadTokens,
    costUsd: sessionCostUsd > 0 ? sessionCostUsd : null,
    costEstimated: sessionCostUsd > 0 && totalCostUsd <= 0,
    durationMs,
    window: {
      used: win.used,
      max: win.max,
      fraction: win.fraction,
      remaining: win.remaining,
      level: win.level,
      compactThresholdTokens: win.compactThresholdTokens,
      autoCompactFraction: effectiveAutoCompactFraction,
    },
  })
}

/**
 * `/compact [focus]` — manually compact the active session's context. Routes a
 * `agent_compact` control message to the sidecar (mirrors {@link handleContext}
 * reading the active session). Works on BOTH paths: the generic (AI-SDK) path
 * runs a summary round-trip now, the Anthropic path pushes a `/compact` turn the
 * Agent SDK intercepts. The resulting `compact_boundary` renders in-transcript,
 * so we only surface a message on the no-session edge.
 */
export async function handleCompact(ctx: SlashContext): Promise<void> {
  const sessionId = ctx.activeSessionId
  if (!sessionId) {
    ctx.pushSystemMessage("No active session to compact.")
    return
  }
  const focus = ctx.args.trim() || undefined
  await compactSession(sessionId, focus)
}

/**
 * Comprehensive runtime check — sidecar / auth / MCP / desktop vs. web. This
 * is the cognia-next equivalent of Claude Code's `/doctor`: a single command
 * a user can run when something feels wrong. Every probe is best-effort so
 * a single failing read doesn't hide the rest of the report.
 */
export async function handleDoctor(ctx: SlashContext): Promise<void> {
  const lines: string[] = ["**Doctor**", ""]

  const [sidecarStatus, apiKeySet, oauthSet, mcpServers, crashDiag, nativeLogging] =
    await Promise.all([
      getSidecarStatus().catch(() => null),
      hasApiKey().catch(() => false),
      hasOauthBearer().catch(() => false),
      listEnabledMcpServers().catch(() => []),
      getCrashLoggingDiagnostics().catch(() => null),
      getNativeLoggingReadiness().catch(() => null),
    ])

  lines.push("**Runtime**")
  lines.push(`- Mode: ${isTauri() ? "Tauri desktop" : "Web (browser)"}`)
  lines.push(`- Sidecar: ${sidecarStatus?.ready ? "ready" : "not ready"}`)
  lines.push("")

  lines.push("**Authentication**")
  if (oauthSet) {
    lines.push("- Claude OAuth bearer: present (Pro/Max subscription path)")
  } else if (apiKeySet) {
    lines.push("- Anthropic API key: present (legacy path)")
  } else {
    lines.push("- ⚠ No credentials. Add an API key or sign in to a subscription.")
  }
  lines.push("")

  const settings = useSettingsStore.getState().settings
  lines.push("**Defaults**")
  lines.push(`- Default model: ${settings?.defaultModel ?? "(SDK default)"}`)
  lines.push(`- Permission mode: ${settings?.permissionMode ?? "default"}`)
  lines.push(`- Working dir: ${settings?.defaultWorkingDir ?? "(none)"}`)
  if (settings?.defaultMaxThinkingTokens) {
    lines.push(`- Thinking budget: ${settings.defaultMaxThinkingTokens} tokens`)
  } else {
    lines.push("- Thinking budget: disabled")
  }
  lines.push("")

  lines.push("**MCP**")
  if (mcpServers.length === 0) {
    lines.push("- No enabled MCP servers.")
  } else {
    for (const s of mcpServers) {
      lines.push(`- \`${s.name}\` (${s.transport})`)
    }
  }
  lines.push("")

  lines.push("**Crash & Logs**")
  lines.push("- Global error capture: ready (uncaught errors + promise rejections)")
  if (crashDiag) {
    lines.push(`- Crash reports: ${crashDiag.crashReportCount}`)
    if (crashDiag.latestCrashAt) {
      lines.push(`- Last crash: ${crashDiag.latestCrashAt}`)
    }
    lines.push(
      `- Retention: ${crashDiag.retentionMaxAgeDays}d / ${crashDiag.retentionMaxReports} reports, keep ${crashDiag.rotatedLogKeep} logs`
    )
  } else {
    lines.push("- Crash reports: (desktop only)")
  }
  if (nativeLogging) {
    lines.push(`- Native logging: ${nativeLogging.startupMode} / ${nativeLogging.startupHealth}`)
  }
  lines.push("")

  if (!isTauri()) {
    lines.push("ℹ Several runtime probes (keyring, file-system reads) require the desktop build.")
  } else {
    lines.push("ℹ Open Settings → Agent runtime → Sidecar to restart the SDK process.")
  }

  ctx.pushSystemMessage(lines.join("\n"))
}

/**
 * Local-context summary — counts the in-memory message buffer + accumulated
 * token usage. cognia-next runs the SDK headless, so the SDK's own
 * `/context` panel isn't available; this hands the user the same data we
 * have client-side.
 */
export async function handleContext(ctx: SlashContext): Promise<void> {
  const sessionId = ctx.activeSessionId
  const state = useChatStore.getState()
  const slice = sessionId ? composerReadSlice(state, sessionId) : null
  const messages = selectVisibleMessages(
    (slice ? slice.messages : state.messages) as UIMessage[],
    slice?.activeBranchByGroup ?? {}
  )
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheCreationTokens = 0
  let userTurns = 0
  let assistantTurns = 0
  for (const msg of messages) {
    if (msg.role === "user") userTurns += 1
    if (msg.role === "assistant") {
      assistantTurns += 1
      const meta = msg.metadata as { usage?: UsageInfo } | undefined
      const usage = meta?.usage
      if (!usage) continue
      inputTokens += usage.inputTokens ?? 0
      outputTokens += usage.outputTokens ?? 0
      cacheReadTokens += usage.cacheReadInputTokens ?? 0
      cacheCreationTokens += usage.cacheCreationInputTokens ?? 0
    }
  }

  // Before any assistant turn the window is fresh — emit a card with just the
  // message counts (no tokens / window section).
  if (assistantTurns === 0) {
    ctx.pushSystemMessage({ kind: "context", userTurns, assistantTurns })
    return
  }

  // Window occupancy is the *latest* turn against the model's context window
  // (matches the composer indicator) — distinct from the cumulative totals above.
  const stored = sessionId ? useSessionContextStore.getState().snapshots[sessionId] : undefined
  const latest = getLatestWindowUsage(messages) ?? stored?.windowUsage ?? null
  const { model, providerId } = await resolveActiveModelInfo(ctx.activeSessionId)
  const effectiveModel = model || getLatestRunModelId(messages) || stored?.modelId
  const win = resolveContextWindowUsage(
    stored?.sdkUsage,
    latest,
    effectiveModel,
    resolveWindowOverride(effectiveModel, providerId)
  )
  const effectiveAutoCompactFraction =
    win.compactThresholdTokens > 0 && win.max > 0
      ? win.compactThresholdTokens / win.max
      : AUTO_COMPACT_FRACTION
  ctx.pushSystemMessage({
    kind: "context",
    userTurns,
    assistantTurns,
    tokens: {
      input: inputTokens,
      output: outputTokens,
      cacheRead: cacheReadTokens,
      cacheCreate: cacheCreationTokens,
    },
    window: {
      used: win.used,
      max: win.max,
      fraction: win.fraction,
      remaining: win.remaining,
      level: win.level,
      compactThresholdTokens: win.compactThresholdTokens,
      autoCompactFraction: effectiveAutoCompactFraction,
    },
  })
}
