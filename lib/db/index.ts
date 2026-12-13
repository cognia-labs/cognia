/**
 * lib/db barrel — re-exports the schema surface, a few common CRUD modules as
 * namespaces, and a couple of migrated-code stub types for compatibility with
 * upstream-style imports.
 *
 * Most call sites import directly from the per-table module (e.g.
 * `@/lib/db/workflows`); this barrel mainly exists for the schema re-export.
 * The plugin-API-shaped `db` / `messageRepository` surface lives with the
 * plugin API in `lib/plugin/api/message-repository.ts`. See
 * `lib/db/CONVENTIONS.md`. Keep the namespace exports alphabetized.
 */

export * from "./schema"
export * as characters from "./characters"
export * as mcpServers from "./mcp-servers"
export * as messages from "./messages"
export * as promptPresets from "./prompt-presets"
export * as sessions from "./sessions"
export * as sessionState from "./session-state"
export * as settings from "./settings"
export * as skillResources from "./skill-resources"
export * as skills from "./skills"
export * as teams from "./teams"

// Stub for `DBAgentTrace` referenced by `lib/agent/utils.ts`.
// Cognia stores the raw record as a JSON string (the parser then
// `JSON.parse`s it into an `AgentTraceRecord`); we mirror that shape so
// `parseReplayEvent` typechecks unchanged.
export interface DBAgentTrace {
  id: string
  sessionId: string
  type: string
  timestamp: number
  data?: unknown
  /** Serialized AgentTraceRecord; `JSON.parse` to recover the typed form. */
  record: string
}
