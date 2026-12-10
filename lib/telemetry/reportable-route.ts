// Shared by early performance collection and app-session telemetry. Keep this
// leaf free of logging/database imports so diagnostics do not delay app boot.
import { KNOWN_SETTINGS_SECTION_IDS } from "./settings-metrics"

const ROUTE_SEGMENT = /^[a-z][a-z0-9-]{0,31}$/

/**
 * The static export serves every page under its `.html` file name as well
 * (`/status` and `/status.html`, `/` and `/index.html`). They are one route;
 * counting them apart splits its measurements.
 */
const STATIC_DOCUMENT_SUFFIX = /\.html$/

/**
 * Static pages deeper than two path segments (audit UI05). Keeping an explicit
 * finite allowlist preserves page-level attribution without opening cardinality
 * to arbitrary deep/user paths.
 */
const DEEP_STATIC_ROUTES: ReadonlySet<string> = new Set([
  "/me/external-agents/detail",
  "/me/external-agents/new",
  "/me/external-agents/new/configure",
])

/**
 * Known static top-level route roots from `app/(app)` and `app/(public)` (audit A08).
 * Validating the first segment against real application routes prevents unknown
 * lowercase paths (e.g. typos, arbitrary slugs, or unexpected deep links) from
 * polluting route cardinality metrics while preserving known static sub-routes.
 */
const KNOWN_TOP_LEVEL_ROUTES: ReadonlySet<string> = new Set([
  "a2ui",
  "agent-runs",
  "agent-teams",
  "agents",
  "bots",
  "browser",
  "canvas",
  "chat",
  "chat-copilot",
  "conversations",
  "creator",
  "deep-link",
  "devices",
  "discover",
  "e2e",
  "eval",
  "files",
  "fleet",
  "goals",
  "inbox",
  "integrations",
  "invite",
  "island",
  "issues",
  "lark",
  "logs",
  "logto",
  "me",
  "memory",
  "onboarding",
  "pair",
  "performance",
  "pet-overlay",
  "pet-popup",
  "plugin-auth",
  "plugins",
  "portal",
  "projects",
  "recorder-controller",
  "remote-sessions",
  "scheduler",
  "search",
  "selection-toolbar",
  "servers",
  "settings",
  "share",
  "share-target",
  "sites",
  "skills",
  "source-control",
  "squads",
  "status",
  "templates",
  "tray-panel",
  "twin",
  "usage-dock",
  "workflows",
  "workspace",
])

/** Known second segments under top-level routes that own nested static subpages. */
const KNOWN_SECOND_SEGMENTS: Readonly<Record<string, ReadonlySet<string>>> = {
  "agent-teams": new Set(["workspace"]),
  agents: new Set(["evolution"]),
  canvas: new Set(["join"]),
  devices: new Set(["granted-workspaces", "remote-desktop"]),
  e2e: new Set(["plugin-ui-surfaces"]),
  inbox: new Set(["adapter", "all", "c", "drafts", "needs-me", "platform"]),
  lark: new Set(["entry", "shortcut", "workbench"]),
  logto: new Set(["callback"]),
  me: new Set([
    "a2ui",
    "about",
    "agent",
    "agent-modes",
    "agent-teams-settings",
    "appearance",
    "artifacts",
    "backup",
    "canvas",
    "chat-templates",
    "cloud-account",
    "command-history",
    "computer-use",
    "connectors",
    "conversation",
    "device-info",
    "diagnostics",
    "eval",
    "external-agents",
    "feedback",
    "help",
    "hooks",
    "instructions",
    "join",
    "logs",
    "maintenance",
    "mcp",
    "memory-settings",
    "model-catalog",
    "network",
    "notifications",
    "ocr",
    "organization-people",
    "organization-workspaces",
    "pet",
    "plugins",
    "preferences",
    "presets",
    "profile",
    "providers",
    "scheduler",
    "skills",
    "slash-commands",
    "speech",
    "storage",
    "subagents",
    "subscription",
    "sync",
    "teams",
    "terminal",
    "web-search",
    "workflows-settings",
  ]),
  "plugin-auth": new Set(["callback"]),
  "selection-toolbar": new Set(["region-picker"]),
  servers: new Set(["detail"]),
  share: new Set(["import", "view"]),
  workflows: new Set(["approvals", "editor", "run", "runs"]),
  workspace: new Set(["shared"]),
}

export function toReportableRoute(pathname: string | null | undefined): string {
  if (!pathname) return "other"
  const [path] = pathname.split(/[?#]/)
  const segments = path.split("/").filter(Boolean)
  const last = segments.length - 1
  if (last >= 0 && STATIC_DOCUMENT_SUFFIX.test(segments[last])) {
    const page = segments[last].replace(STATIC_DOCUMENT_SUFFIX, "")
    if (page === "index") segments.pop()
    else segments[last] = page
  }
  if (segments.length === 0) return "/"
  const root = segments[0]
  if (!ROUTE_SEGMENT.test(root) || !KNOWN_TOP_LEVEL_ROUTES.has(root)) return "other"
  for (let depth = Math.min(4, segments.length); depth >= 3; depth -= 1) {
    const candidate = segments.slice(0, depth)
    if (!candidate.every((segment) => ROUTE_SEGMENT.test(segment))) continue
    const joined = `/${candidate.join("/")}`
    if (DEEP_STATIC_ROUTES.has(joined)) return joined
  }
  if (segments.length === 1) return `/${root}`
  const second = segments[1]
  if (!ROUTE_SEGMENT.test(second)) return "other"
  // Restrict `/settings/<section>` spellings to allowlisted canonical sections
  // (plus the legacy `"observability"` test alias) so unknown lowercase slugs
  // collapse to `"other"` instead of inflating route cardinality (audit A08).
  if (root === "settings") {
    return KNOWN_SETTINGS_SECTION_IDS.has(second) || second === "observability"
      ? `/settings/${second}`
      : "other"
  }
  const allowedChildren = KNOWN_SECOND_SEGMENTS[root]
  if (allowedChildren?.has(second)) return `/${root}/${second}`
  return "other"
}
