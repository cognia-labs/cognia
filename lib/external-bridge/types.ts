/**
 * External Bridge — public types.
 *
 * The bridge exposes Cognia's runtime entities and tools to external coding
 * agents (Claude Code, Cursor, Cline, Codex) over MCP. This module holds the
 * small set of shared types that the handlers, server skeleton, and Settings
 * UI all import.
 *
 * The `BridgeScope` / `ExternalBridgeSettings` types live in
 * `@cognia/plugin-contract/types/external-bridge` and are re-exported here for
 * ergonomic imports.
 */

export type {
  BridgeScope,
  ExternalBridgeSettings,
} from "@cognia/plugin-contract/types/external-bridge/index"
export {
  ALL_BRIDGE_SCOPES,
  DEFAULT_ENABLED_SCOPES,
  DEFAULT_EXTERNAL_BRIDGE_SETTINGS,
  RETRIEVAL_BRIDGE_DOMAINS,
  RETRIEVAL_SCOPE_BY_DOMAIN,
  WORKFLOW_MCP_LIFECYCLE_TOOL_NAMES,
} from "@cognia/plugin-contract/types/external-bridge/index"
export type { RetrievalBridgeDomain } from "@cognia/plugin-contract/types/external-bridge/index"

import type { BridgeScope } from "@cognia/plugin-contract/types/external-bridge/index"
import { BROWSER_TOOL_NAMES } from "@cognia/plugin-sdk/api/browser"
import { WORKSPACE_TOOL_SCOPES } from "./workspace/tool-names"

/**
 * Result of a permission gate check. When `allowed === false`, `reason` is
 * required and surfaces in the MCP error response and audit log.
 */
export type ScopeCheckResult = { allowed: true } | { allowed: false; reason: string }

/** The most knowledge bases one `retrieval_*` call may name in `knowledgeBaseIds`. */
export const MAX_RETRIEVAL_KNOWLEDGE_BASE_IDS = 100

/**
 * Map from MCP tool name → required scope. Handlers consult this via
 * `requiredScopeForTool` when invoking the permission gate. Unknown tools
 * are denied with reason "unknown tool" so a typo can't accidentally pass.
 */
export const TOOL_TO_SCOPE: Record<string, BridgeScope> = {
  computer_use: "mcp:computer-use",
  // runtime_query takes an entityType arg — handler resolves the scope per call.
  // retrieval_* reach domains, each with its own scope (`checkRetrievalCall`).
  // v49 — Inbox connectors. Read tools group under `:read`; the send tool
  // is split off so an operator can grant observability without enabling
  // automated replies.
  connectors_list_adapters: "inbox:connectors:read",
  connectors_list_conversations: "inbox:connectors:read",
  connectors_get_audit: "inbox:connectors:read",
  connectors_export_audit: "inbox:connectors:read",
  connectors_list_drafts: "inbox:connectors:read",
  connectors_send_message: "inbox:connectors:send",
  // Orchestration tools — let an external agent drive Cognia's own agent
  // runtime / teams / plugin tools (Thread D). Default OFF; outward text is
  // PII-gated and plugin tools keep their own consent gate.
  agent_dispatch: "agent:dispatch",
  spawn_task: "agent:dispatch",
  team_run: "agent:team",
  team_list: "agent:team",
  // ADR-0045 plans. Grouped under `agent:dispatch` (not a new scope): running
  // a plan is dispatching Cognia's own agent runtime, exactly like spawn_task.
  plan_list: "agent:dispatch",
  plan_run: "agent:dispatch",
  plugin_tool_invoke: "plugin:tools",
  schedule_task: "agent:dispatch",
  list_scheduled_tasks: "agent:dispatch",
  cancel_scheduled_task: "agent:dispatch",
  // Inbound write tools (ADR-0008). All three share one scope; each
  // submission lands in the `inboundDrafts` review queue, never live state.
  record_lesson: "inbound:write",
  save_skill_draft: "inbound:write",
  ingest_note: "inbound:write",
  // Long-term memory tools (ADR-0069). Read/write split like the inbox pair;
  // writes carry `external` provenance, are PII-block-gated, never procedural.
  memory_search: "memory:read",
  memory_list: "memory:read",
  memory_store: "memory:write",
  memory_update: "memory:write",
  memory_forget: "memory:write",
  // Issue tracker (spec 2026-09-06 D9). Read/write split like memory; writes
  // go through the board's own gate with an `mcp` actor on the trail.
  issues_list: "issues:read",
  issues_get: "issues:read",
  issues_create: "issues:write",
  issues_update: "issues:write",
  issues_comment: "issues:write",
  workflow_list: "workflow:run",
  workflow_status: "workflow:run",
  workflow_events: "workflow:run",
  workflow_cancel: "workflow:run",
  // ADR-0165 usage tools. Read-only, one scope, default OFF. Grouped rather
  // than split because all three answer the same question at different
  // resolutions and none of them writes anything.
  usage_query: "usage:read",
  session_health: "usage:read",
  optimization_findings: "usage:read",
  // ADR-0201 first-class browser tools — one scope for the whole surface, so
  // a grant is one decision; per-tool approval still applies per call.
  ...Object.fromEntries(BROWSER_TOOL_NAMES.map((name) => [name, "browser:control" as const])),
  // Roadmap 2026-09-29 Phase 2 — workspace files, git reads, shell jobs.
  // Each also needs a root grant (`workspaceGrants`); the scope alone reaches
  // nothing.
  ...WORKSPACE_TOOL_SCOPES,
}

/**
 * Map from runtime entity type (the `runtime_query` arg) → required scope.
 * The handler does the lookup per call instead of declaring a single scope.
 */
export const RUNTIME_ENTITY_TO_SCOPE: Record<string, BridgeScope> = {
  skill: "runtime:skills",
  character: "runtime:characters",
  twin: "runtime:twins",
  plugin: "runtime:plugins",
  "agent-team": "runtime:agent-teams",
}
