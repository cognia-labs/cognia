/**
 * Pure, dependency-free projection helpers for settings product telemetry
 * (audit F06, F07, F08, F09, F10).
 *
 * Lives in `lib/telemetry/` (foundation) so desktop settings, compact `/me/*`
 * pages, logging drafts, global search, and app-level initializers can share
 * one canonical vocabulary without violating module direction rules.
 */

export type TelemetryCountBucket = "0" | "1" | "2_5" | "6_plus"

export type SettingsErrorClass =
  "quota_exceeded" | "storage_error" | "network_error" | "auth_error" | "host_error" | "unknown"

export type ProviderSetupTestOutcome =
  "succeeded" | "auth_error" | "network_error" | "config_blocked" | "failed"

/** Coarsen counts into low-cardinality buckets so exact inventory sizes are never exposed. */
export function bucketTelemetryCount(count: number): TelemetryCountBucket {
  if (!Number.isFinite(count) || count <= 0) return "0"
  if (count === 1) return "1"
  if (count <= 5) return "2_5"
  return "6_plus"
}

/** Map an error object into a finite, message-free failure class. */
export function classifySettingsErrorCode(error: unknown): SettingsErrorClass {
  if (!error) return "unknown"
  const name = error instanceof Error ? error.name : ""
  const message = error instanceof Error ? error.message : String(error)
  const combined = `${name} ${message}`.toLowerCase()
  if (combined.includes("quotaexceeded") || combined.includes("quota")) {
    return "quota_exceeded"
  }
  if (
    combined.includes("401") ||
    combined.includes("403") ||
    combined.includes("unauthorized") ||
    combined.includes("forbidden") ||
    combined.includes("invalid api key") ||
    combined.includes("authentication")
  ) {
    return "auth_error"
  }
  if (
    combined.includes("network") ||
    combined.includes("timeout") ||
    combined.includes("timed out") ||
    combined.includes("econnrefused") ||
    combined.includes("enotfound") ||
    combined.includes("fetch failed")
  ) {
    return "network_error"
  }
  if (
    combined.includes("indexeddb") ||
    combined.includes("dexie") ||
    combined.includes("storage") ||
    combined.includes("disk")
  ) {
    return "storage_error"
  }
  if (combined.includes("host") || combined.includes("tauri") || combined.includes("ipc")) {
    return "host_error"
  }
  return "unknown"
}

/** Classify a provider connection test result into a finite funnel outcome without raw error text. */
export function classifyProviderTestOutcome(
  result: { success: boolean; error?: string; message?: string } | null | undefined,
  configBlocked = false
): ProviderSetupTestOutcome {
  if (configBlocked) return "config_blocked"
  if (!result) return "failed"
  if (result.success) return "succeeded"
  const rawReason = result.error ?? result.message
  const errorClass = classifySettingsErrorCode(rawReason ? new Error(rawReason) : null)
  if (errorClass === "auth_error") return "auth_error"
  if (errorClass === "network_error") return "network_error"
  return "failed"
}

/**
 * Map compact `/me/<subpage>` routes to the same canonical `SettingsSectionId`
 * used by desktop `/settings?section=<id>` so cross-shell navigation funnels
 * compare equivalent sections (audit F06).
 */
const COMPACT_ROUTE_TO_SECTION: Readonly<Record<string, string>> = {
  "/me/a2ui": "a2ui",
  "/me/about": "about",
  "/me/agent": "agent-runtime",
  "/me/agent-modes": "agent-modes",
  "/me/agent-teams-settings": "agent-teams",
  "/me/appearance": "appearance",
  "/me/artifacts": "artifacts",
  "/me/backup": "data",
  "/me/canvas": "canvas",
  "/me/chat-templates": "chat-templates",
  "/me/cloud-account": "account",
  "/me/command-history": "command-history",
  "/me/computer-use": "computer-use",
  "/me/connectors": "connections",
  "/me/conversation": "conversation",
  "/me/device-info": "about",
  "/me/diagnostics": "logs",
  "/me/eval": "eval",
  "/me/external-agents": "external-agents",
  "/me/external-agents/detail": "external-agents",
  "/me/external-agents/new": "external-agents",
  "/me/external-agents/new/configure": "external-agents",
  "/me/feedback": "about",
  "/me/help": "about",
  "/me/hooks": "hooks",
  "/me/instructions": "instructions",
  "/me/join": "account",
  "/me/logs": "logs",
  "/me/maintenance": "data",
  "/me/mcp": "mcp",
  "/me/memory-settings": "memory",
  "/me/model-catalog": "ai-connections",
  "/me/network": "network",
  "/me/notifications": "notifications",
  "/me/ocr": "ocr",
  "/me/organization-people": "account",
  "/me/organization-workspaces": "account",
  "/me/pet": "pet",
  "/me/plugins": "plugins",
  "/me/preferences": "appearance",
  "/me/presets": "prompts",
  "/me/profile": "account",
  "/me/providers": "ai-connections",
  "/me/scheduler": "scheduler",
  "/me/skills": "skills",
  "/me/slash-commands": "slash-commands",
  "/me/speech": "speech",
  "/me/storage": "data",
  "/me/subagents": "subagents",
  "/me/subscription": "subscription",
  "/me/sync": "connectivity",
  "/me/teams": "squads",
  "/me/terminal": "terminal",
  "/me/web-search": "web-search",
  "/me/workflows-settings": "workflows",
}

export function canonicalSettingsSectionForCompactRoute(
  pathname: string | null | undefined
): string | null {
  if (!pathname) return null
  const [clean] = pathname.split(/[?#]/)
  const normalized = clean.replace(/\.html$/, "").replace(/\/+$/, "") || "/"
  return COMPACT_ROUTE_TO_SECTION[normalized] ?? null
}

/** Allowlisted control-level finder ids from `control-registry.ts` plus static anchors (audit F07). */
export const KNOWN_SETTING_CONTROL_IDS: ReadonlySet<string> = new Set([
  "account-sync",
  "auto-update",
  "biometric-guard",
  "builtin-tools",
  "conversation-title",
  "custom-css",
  "default-model",
  "default-search-provider",
  "default-working-dir",
  "font-scale",
  "language",
  "network-proxy",
  "notifications",
  "permission-mode",
  "projects-root",
  "reduce-motion",
  "sandbox-enabled",
  "search-cache",
  "search-enabled",
  "search-fallback",
  "search-provider-health",
  "search-safe-search",
  "search-source-verification",
  "squad-description",
  "squad-name",
  "subagent-background-tasks",
  "subagent-nesting",
  "telemetry",
  "theme",
  "tts-enabled",
  "tts-provider",
  "web-reader",
  "web-tools",
])

/** Clamp a URL `?focus=` control id to the registered allowlist before recording telemetry. */
export function normalizeKnownSettingControlId(
  controlId: string | null | undefined,
  allowedIds: ReadonlySet<string> = KNOWN_SETTING_CONTROL_IDS
): string {
  if (!controlId) return "unknown"
  return allowedIds.has(controlId) ? controlId : "unknown"
}
