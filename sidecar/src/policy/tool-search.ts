// Runtime tool-search (deferred-loading) policy — pure helpers.
//
// claude-agent-sdk `alwaysLoad` semantics: when tool search is enabled the
// bundled CLI defers MCP-server tools behind tool search, keeping only the
// servers/tools marked `alwaysLoad` resident in the prompt. cognia's
// `resolveSendOptions` decides the policy (from AppSettings / Character) and
// ships it on `SendOptions` as the sidecar-protocol fields `toolSearchEnabled`
// / `alwaysLoadServers` / `alwaysLoadTools`. These helpers translate that
// policy into per-server / per-tool `alwaysLoad` decisions.
//
// Kept apart from the Agent SDK dispatcher so the decision logic is
// unit-testable without spawning a real `query()` (which needs the bundled CLI
// binary).

export type ToolSearchMode = "auto" | "on" | "off"

/**
 * Essential Host tools that stay resident under deferred loading on BOTH
 * Claude Agent SDK and AI SDK rails so interactive clarification, progressive
 * skill loading, web access, subagent dispatch, and working-set state remain
 * immediately callable on Turn 1.
 */
export const CORE_ALWAYS_LOAD_HOST_TOOLS: ReadonlySet<string> = new Set([
  "ask_user",
  "load_skill",
  "load_skill_resource",
  "web_search",
  "web_fetch",
  "dispatch_agent",
  "working_set",
])

/** The `SendOptions` fields that carry the tool-search policy. */
export interface ToolSearchOptions {
  toolSearchMode?: unknown
  toolSearchEnabled?: unknown
  alwaysLoadServers?: unknown
  alwaysLoadTools?: unknown
  [field: string]: unknown
}

/** Resolve the effective 3-state tool-search mode (backward-compatible with `toolSearchEnabled`). */
export function resolveToolSearchMode(
  sendOptions: ToolSearchOptions | null | undefined,
  defaultMode: ToolSearchMode = "off"
): ToolSearchMode {
  if (
    sendOptions?.toolSearchMode === "auto" ||
    sendOptions?.toolSearchMode === "on" ||
    sendOptions?.toolSearchMode === "off"
  ) {
    return sendOptions.toolSearchMode
  }
  if (sendOptions?.toolSearchEnabled === true) return "on"
  if (sendOptions?.toolSearchEnabled === false) return "off"
  return defaultMode
}

/**
 * Build a `serverAlwaysLoad(name)` predicate from a SendOptions blob.
 *
 * - `"off"` (or legacy unspecified): EVERY server stays resident (`true`) so all
 *   tools are loaded up-front — reproduces the legacy behaviour even if the
 *   bundled CLI would otherwise auto-defer past its context threshold.
 * - `"auto"` or `"on"`: only servers named in `alwaysLoadServers` are stamped
 *   `alwaysLoad: true`; the rest leave deferral up to the runtime (Claude CLI's
 *   native auto-deferral in `"auto"`, explicit deferral in `"on"`).
 */
export function makeServerAlwaysLoad(
  sendOptions: ToolSearchOptions | null | undefined
): (serverName: string) => boolean {
  const mode = resolveToolSearchMode(sendOptions, "off")
  const names = new Set<unknown>(
    Array.isArray(sendOptions?.alwaysLoadServers)
      ? (sendOptions.alwaysLoadServers as unknown[])
      : []
  )
  return (serverName) => mode === "off" || names.has(serverName)
}

/**
 * The set of bare tool names to pin resident at per-tool granularity. Only
 * meaningful when tool search is enabled; when off, server-level always-load
 * already keeps everything resident.
 */
export function alwaysLoadToolSet(sendOptions: ToolSearchOptions | null | undefined): Set<unknown> {
  return new Set<unknown>(
    Array.isArray(sendOptions?.alwaysLoadTools) ? (sendOptions.alwaysLoadTools as unknown[]) : []
  )
}

/**
 * Re-key a user `mcpServers` map, stamping `alwaysLoad: true` onto each server
 * config the policy says should stay resident. Non-object configs pass through
 * untouched. Returns a NEW map (does not mutate the input).
 */
export function stampUserServersAlwaysLoad(
  servers: Readonly<Record<string, unknown>> | null | undefined,
  serverAlwaysLoad: (serverName: string) => boolean
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, cfg] of Object.entries(servers ?? {})) {
    out[name] =
      cfg && typeof cfg === "object"
        ? { ...cfg, ...(serverAlwaysLoad(name) ? { alwaysLoad: true } : {}) }
        : cfg
  }
  return out
}
