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
 * Canonical desktop `SettingsSectionId` allowlist (built-in sections from
 * `@cognia/plugin-contract` + module-contributed sections) so telemetry never
 * records raw untrusted `?section=` query strings (audit F06/F07).
 */
export const KNOWN_SETTINGS_SECTION_IDS: ReadonlySet<string> = new Set([
  "a2ui",
  "about",
  "account",
  "agent-modes",
  "agent-runtime",
  "agents",
  "ai-connections",
  "api-key",
  "appearance",
  "artifact-apps",
  "artifacts",
  "automation",
  "canvas",
  "ccswitch",
  "characters",
  "chatTemplates",
  "connections",
  "connectivity",
  "conversation",
  "data",
  "desktop",
  "diagnostics",
  "discover",
  "eval",
  "external-bridge",
  "fleet",
  "gateway",
  "general",
  "goals",
  "harness-evolution",
  "hooks",
  "image-catalog",
  "logs",
  "lsp",
  "mcp",
  "media-generation",
  "memory",
  "model-catalog",
  "network",
  "notifications",
  "ocr",
  "organization-people",
  "organization-workspaces",
  "pet",
  "plugins",
  "presets",
  "pro-ide",
  "profile",
  "prompts",
  "providers",
  "remote-sandboxes",
  "retrieval",
  "sandbox",
  "scheduled-tasks",
  "search",
  "security",
  "services",
  "shortcuts",
  "sidebar",
  "skills",
  "slash-commands",
  "source-control",
  "speech",
  "squads",
  "subagents",
  "subscription",
  "team-files",
  "teams",
  "terminal",
  "tools",
  "updates",
  "usage-cost",
  "webhooks",
  "workflows",
  "workspace-trust",
])

/** Clamp a `?section=` param to a canonical allowlisted SettingsSectionId before recording telemetry. */
export function normalizeKnownSettingsSectionId(sectionId: string | null | undefined): string {
  if (!sectionId) return "unknown"
  return KNOWN_SETTINGS_SECTION_IDS.has(sectionId) ? sectionId : "unknown"
}

/**
 * Map compact `/me/<subpage>` routes to the exact canonical `SettingsSectionId`
 * used by desktop `/settings?section=<id>` so cross-shell navigation funnels
 * compare equivalent sections (audit F06). Every value MUST belong to
 * `KNOWN_SETTINGS_SECTION_IDS`.
 */
export const COMPACT_ROUTE_TO_SECTION: Readonly<Record<string, string>> = {
  "/me/a2ui": "a2ui",
  "/me/about": "about",
  "/me/agent": "agent-runtime",
  "/me/agent-modes": "agent-modes",
  "/me/agent-teams-settings": "teams",
  "/me/appearance": "appearance",
  "/me/artifacts": "artifacts",
  "/me/backup": "data",
  "/me/canvas": "canvas",
  "/me/chat-templates": "chatTemplates",
  "/me/cloud-account": "account",
  "/me/command-history": "terminal",
  "/me/computer-use": "automation",
  "/me/connectors": "connections",
  "/me/conversation": "conversation",
  "/me/device-info": "about",
  "/me/diagnostics": "diagnostics",
  "/me/eval": "eval",
  "/me/external-agents": "agents",
  "/me/external-agents/detail": "agents",
  "/me/external-agents/new": "agents",
  "/me/external-agents/new/configure": "agents",
  "/me/feedback": "about",
  "/me/help": "about",
  "/me/hooks": "hooks",
  "/me/instructions": "agent-runtime",
  "/me/join": "account",
  "/me/logs": "logs",
  "/me/maintenance": "data",
  "/me/mcp": "mcp",
  "/me/memory-settings": "memory",
  "/me/model-catalog": "model-catalog",
  "/me/network": "network",
  "/me/notifications": "notifications",
  "/me/ocr": "ocr",
  "/me/organization-people": "organization-people",
  "/me/organization-workspaces": "organization-workspaces",
  "/me/pet": "pet",
  "/me/plugins": "plugins",
  "/me/preferences": "appearance",
  "/me/presets": "presets",
  "/me/profile": "profile",
  "/me/providers": "ai-connections",
  "/me/scheduler": "scheduled-tasks",
  "/me/skills": "skills",
  "/me/slash-commands": "slash-commands",
  "/me/speech": "speech",
  "/me/storage": "data",
  "/me/subagents": "subagents",
  "/me/subscription": "subscription",
  "/me/sync": "connectivity",
  "/me/teams": "teams",
  "/me/terminal": "terminal",
  "/me/updates": "updates",
  "/me/web-search": "search",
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
  "automation-access-admit",
  "automation-access-restrict",
  "automation-behavior",
  "automation-chat-copilot",
  "automation-default-tier",
  "automation-input",
  "automation-per-surface",
  "automation-screen-off",
  "automation-session-engine",
  "biometric-guard",
  "builtin-tools",
  "companion-browser-access",
  "companion-browser-companion",
  "companion-channels",
  "companion-cloud-deployment",
  "companion-collaboration",
  "companion-mdns",
  "companion-pair",
  "companion-push",
  "companion-push-test",
  "companion-remote-browser",
  "companion-server",
  "companion-sync",
  "companion-tunnel",
  "companion-webrtc",
  "companion-workspace-roots",
  "connectivity-mesh",
  "connectivity-relay-check",
  "connectivity-remote-access",
  "connectivity-status-page",
  "conversation-title",
  "custom-css",
  "default-model",
  "default-search-provider",
  "default-working-dir",
  "desktop-browser",
  "font-scale",
  "harness-evolution-enabled",
  "language",
  "network-proxy",
  "notifications",
  "permission-mode",
  "plan-mode",
  "projects-root",
  "reduce-motion",
  "region-picker",
  "sandbox-enabled",
  "search-cache",
  "search-enabled",
  "search-fallback",
  "search-provider-health",
  "search-safe-search",
  "search-source-verification",
  "squad-description",
  "squad-name",
  "squad-provenance",
  "squad-roster",
  "subagent-background-tasks",
  "subagent-nesting",
  "telemetry",
  "theme",
  "tray-panel-actions",
  "tray-panel-behavior",
  "tray-panel-layout",
  "tray-panel-modules",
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
