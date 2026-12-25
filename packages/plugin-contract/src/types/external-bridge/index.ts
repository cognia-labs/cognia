/**
 * External Bridge — the MCP server external coding agents (Claude Code,
 * Cursor, Cline, Codex) reach Cognia through (ADR-0008). Its permission
 * scopes, its persisted settings on `AppSettings.externalBridge`, and the
 * content-free audit row shared by the outbound MCP runtime and the bridge.
 */

/**
 * Permission scope for the MCP bridge — one knob per (capability × content)
 * combination. All default OFF except `retrieval:code` and
 * `retrieval:project` (`DEFAULT_ENABLED_SCOPES`), which reach nothing until a
 * workspace root is granted to the client. The Settings UI renders one toggle
 * per value here.
 */
export type BridgeScope =
  | "runtime:skills"
  | "runtime:characters"
  | "runtime:twins"
  | "runtime:plugins"
  | "runtime:agent-teams"
  /**
   * `computer_use` MCP tool — drives the local desktop (screenshot, click,
   * type, scroll, drag, etc.) for external coding agents. Default OFF; goes
   * through the same automation `PerCall` consent path as native chat
   * Computer Use calls.
   */
  | "mcp:computer-use"
  /**
   * Read-only inbox introspection — list adapters, conversations, drafts,
   * audit. Default OFF; mirrors the `rag:twin` sensitivity-split precedent
   * because inbox metadata may include conversation handles, channel ids,
   * and recent message snippets.
   */
  | "inbox:connectors:read"
  /**
   * Write-side inbox — `connectors_send_message` enqueues an AI reply via
   * the same `runConnectorDigestTurn` pipeline used by the in-app chat (PII
   * gate, policy eval, idempotency, outbound runner all stay in path).
   * Split from `read` so an operator can grant introspection without
   * accidentally enabling automated replies.
   */
  | "inbox:connectors:send"
  /**
   * Run a built-in / plugin subagent or character headlessly via
   * `agent_dispatch`. Default OFF — this executes Cognia's own agent runtime
   * (tool loop, model calls) on behalf of an external agent, and the returned
   * text is PII-gated on the way out.
   */
  | "agent:dispatch"
  /**
   * Start an Agent Team headlessly via `team_run`. Default OFF — drives a
   * multi-agent orchestration the external caller cannot otherwise reach.
   */
  | "agent:team"
  /**
   * Invoke a plugin-registered tool via `plugin_tool_invoke`. Default OFF —
   * the plugin's own consent gate + ownership check still apply per call.
   */
  | "plugin:tools"
  /**
   * Inbound write — `record_lesson` / `save_skill_draft` / `ingest_note` let
   * an external agent contribute back to Cognia. Default OFF. Nothing mutates
   * live state: submissions land in the `inboundDrafts` review queue as
   * pending, untrusted-wrapped drafts for the operator to accept/discard
   * (ADR-0008 Phase 4).
   */
  | "inbound:write"
  /**
   * Read the user's long-term memory (`memory_search` / `memory_list`).
   * Default OFF — mirrors the `rag:twin` sensitivity split: memories are
   * distilled personal facts about the user.
   */
  | "memory:read"
  /**
   * Write the user's long-term memory (`memory_store` / `memory_update` /
   * `memory_forget`). Default OFF. Writes carry `external` provenance, pass
   * the PII block gate, and can never create `procedural` rules (an external
   * agent may not rewrite the assistant's working instructions — ADR-0069).
   */
  | "memory:write"
  /**
   * Search and read code through the `retrieval_*` tools (ADR-0115 §12, D13):
   * the Code Graph index of a workspace root granted to the client
   * (`workspaceGrants`), symbols and Markdown sections. Default ON; without a
   * granted root it reaches nothing.
   */
  | "retrieval:code"
  /**
   * Search and read the knowledge files of the project a granted workspace
   * root belongs to, through the `retrieval_*` tools. Default ON; without a
   * granted root it reaches nothing.
   */
  | "retrieval:project"
  /**
   * Search and read knowledge bases through the `retrieval_*` tools. Default
   * OFF. Every source passes the knowledge base's `mcp` entrypoint rule: only
   * sources whose ACL makes them public are readable.
   */
  | "retrieval:kb"
  /**
   * Search a twin the client names through the `retrieval_*` tools. Default
   * OFF; hits are always the redacted text (ADR-0115 §12, D20).
   */
  | "retrieval:twin"
  /**
   * Read the issue tracker (`issues_list` / `issues_get`): issues, their
   * activity trail, projects and cycles of the active workspace. Default OFF.
   */
  | "issues:read"
  /**
   * Write the issue tracker (`issues_create` / `issues_update` /
   * `issues_comment`). Default OFF. Every write goes through the board's own
   * gate (a running issue cannot be moved) and lands in the trail with an
   * `mcp` actor.
   */
  | "issues:write"
  /**
   * Discover and execute immutable workflow deployments through External
   * Bridge MCP lifecycle and dynamically typed tools. Default OFF.
   */
  | "workflow:run"
  /**
   * Read the user's own spend and efficiency findings (`usage_query` /
   * `session_health` / `optimization_findings`). Read-only and default OFF.
   *
   * Its own scope rather than a corner of `runtime:*` because what it exposes
   * is different in kind: how much someone spent, on which models, and where
   * an analyzer thinks they are wasting money. Project and session ids are
   * pseudonymized on the way out, so an external agent sees the shape of the
   * spend without learning what the user is working on.
   */
  | "usage:read"
  /**
   * Drive Cognia's browser through the first-class `browser_*` tools
   * (ADR-0201): navigate, act on snapshot refs, tabs, downloads, PDF,
   * emulation, cookie/storage inspection, vault sign-in. Default OFF and
   * independent of any character's tool settings. Every tool that needs
   * approval in-app (`browser_evaluate`, `browser_set_files`,
   * `browser_download`, `browser_fill_credential`) asks the user here too;
   * `plugin_tool_invoke` refuses the browser plugin and points at these tools.
   */
  | "browser:control"
  /**
   * List, read and search files under the workspace roots granted to the
   * calling client (`workspace_roots` / `workspace_list` / `workspace_read` /
   * `workspace_search`). Default OFF. Credential files and `.git` internals are
   * always refused; content is PII-redacted on the way out. A scope without a
   * root grant (`workspaceGrants`) reaches nothing.
   */
  | "workspace:read"
  /**
   * Write, edit, move and delete files under granted roots (`workspace_write`
   * / `workspace_edit` / `workspace_move` / `workspace_delete`). Default OFF.
   * Credential paths are refused; every delete asks the user in-app.
   */
  | "workspace:write"
  /**
   * Read git state of granted roots (`git_status` / `git_diff` / `git_log` /
   * `git_show`). Read-only and default OFF; credential paths are left out of
   * statuses and diffs.
   */
  | "git:read"
  /**
   * Run shell commands in a granted root as supervised background jobs
   * (`shell_run` / `job_output` / `job_list` / `job_kill`). Default OFF. The
   * command-safety classifier refuses dangerous commands and asks the user
   * in-app for risky ones or ones naming a credential path; a command still
   * runs with the user's own permissions.
   */
  | "shell:run"

export const ALL_BRIDGE_SCOPES: readonly BridgeScope[] = [
  "runtime:skills",
  "runtime:characters",
  "runtime:twins",
  "runtime:plugins",
  "runtime:agent-teams",
  "mcp:computer-use",
  "inbox:connectors:read",
  "inbox:connectors:send",
  "agent:dispatch",
  "agent:team",
  "plugin:tools",
  "inbound:write",
  "memory:read",
  "memory:write",
  "retrieval:code",
  "retrieval:project",
  "retrieval:kb",
  "retrieval:twin",
  "issues:read",
  "issues:write",
  "workflow:run",
  "usage:read",
  "browser:control",
  "workspace:read",
  "workspace:write",
  "git:read",
  "shell:run",
] as const

export const WORKFLOW_MCP_LIFECYCLE_TOOL_NAMES = [
  "workflow_list",
  "workflow_status",
  "workflow_events",
  "workflow_cancel",
] as const

/**
 * Scopes enabled by default for a fresh install (ADR-0115 §12, D13): code and
 * project retrieval. Both reach only the workspace roots the user grants a
 * client, so a fresh install still exposes nothing; the master switch is off
 * too.
 */
export const DEFAULT_ENABLED_SCOPES: readonly BridgeScope[] = [
  "retrieval:code",
  "retrieval:project",
] as const

/** The retrieval domain each `retrieval:*` scope opens. */
export const RETRIEVAL_SCOPE_BY_DOMAIN = {
  code: "retrieval:code",
  project: "retrieval:project",
  kb: "retrieval:kb",
  twin: "retrieval:twin",
} as const satisfies Record<string, BridgeScope>

/** A retrieval domain the bridge's `retrieval_*` tools can reach. */
export type RetrievalBridgeDomain = keyof typeof RETRIEVAL_SCOPE_BY_DOMAIN

/** Every retrieval domain, in the order the tools list them. */
export const RETRIEVAL_BRIDGE_DOMAINS = Object.keys(
  RETRIEVAL_SCOPE_BY_DOMAIN
) as readonly RetrievalBridgeDomain[]

// ─────────────────────────────────────────────────────────────────────────────
// External Bridge settings — persisted on AppSettings.externalBridge.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Persisted configuration for the External Bridge MCP server. Lives on
 * `AppSettings.externalBridge`. When the parent field is `undefined`, the
 * server is treated as OFF — there is no implicit "enable on first use".
 */
export interface ExternalBridgeSettings {
  /** Master switch — when false, neither stdio nor HTTP transports are spawned. */
  enabled: boolean
  /**
   * Bearer token for the HTTP transport. 64-char hex (32 random bytes).
   * Always overwritten in full on rotation; old token never lingers.
   * Stored as plaintext because IndexedDB is already user-local and we don't
   * have a key-management story for v1; revisit when the bridge supports
   * remote network access.
   */
  bearerToken?: string
  /**
   * Whitelisted scopes — every MCP call's tool/handler maps to exactly one
   * scope, and the call is denied if the scope is not present here.
   */
  enabledScopes: BridgeScope[]
  /** Last-assigned localhost port for the HTTP transport. */
  httpPort?: number
  /** ISO timestamp of the most recent token rotation, for audit. */
  tokenRotatedAt?: number
  /**
   * Workspace roots each bridge caller may address with the `workspace:*`,
   * `git:read` and `shell:run` tools, keyed by caller id (`mcp:stdio`, or
   * `mcp:<clientId>` for an HTTP client credential) and naming roots by their
   * stable `WorkspaceRoot.id`. Absent or empty means no roots: a scope alone
   * reaches nothing (roadmap 2026-09-29, Phase 2).
   */
  workspaceGrants?: Record<string, string[]>
}

export const DEFAULT_EXTERNAL_BRIDGE_SETTINGS: ExternalBridgeSettings = {
  enabled: false,
  enabledScopes: [...DEFAULT_ENABLED_SCOPES],
}

/**
 * The settings with every scope this build no longer serves dropped. The
 * `wiki:` and `rag:` scopes went with Code Wiki (ADR-0115 §12); a stored grant
 * of one would grant nothing, but sent back unchanged it fails the Host's
 * scope validation on the next config update.
 */
export function withKnownBridgeScopes(settings: ExternalBridgeSettings): ExternalBridgeSettings {
  const known = new Set<string>(ALL_BRIDGE_SCOPES)
  const enabledScopes = settings.enabledScopes.filter((scope) => known.has(scope))
  return enabledScopes.length === settings.enabledScopes.length
    ? settings
    : { ...settings, enabledScopes }
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP audit log — content-free record shared by outbound runtime + inbound bridge.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One row per MCP request the bridge processes. The Settings UI renders the
 * newest 50 in a table; the `mcpAuditLog.ts` CRUD module enforces the 5000-row
 * cap by trimming the oldest when a write would exceed it.
 */
export interface McpAuditLogRow {
  id: string
  /** Epoch ms when the request was received. */
  ts: number
  /** Tool or method name, e.g. "memory_search" / "tools/list" / "resources/read". */
  tool: string
  /** Permission scope checked for this call (or "n/a" for protocol-level methods). */
  scope: BridgeScope | "n/a"
  /** Whether the permission gate allowed the call. */
  allowed: boolean
  /** Wall-clock latency in milliseconds (handler dispatch → response written). */
  latencyMs: number
  /** Optional human-readable reason for `allowed=false` (e.g. "scope OFF"). */
  reason?: string
  /** Optional error message (when allowed=true but handler threw). */
  errorMessage?: string
  direction?: "outbound" | "inbound"
  phase?: "connect" | "discover" | "call" | "close"
  serverId?: string
  executionSurface?:
    "chat" | "workflow" | "plan" | "cli" | "settings" | "agent-sync" | "bridge" | "plugin"
  decision?: "allow" | "deny" | "ask"
  durationMs?: number
  errorCode?: string
  /**
   * What the call touched, as the tool's own audit projection declared it
   * (e.g. `{ root, path }`) — bounded scalars only, never raw arguments.
   * Absent for tools that declare no projection.
   */
  projection?: Record<string, string | number | boolean>
}
