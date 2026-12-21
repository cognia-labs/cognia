/**
 * Host-owned `UIMessage.parts[i].type` values that plugins may never override,
 * whether registered imperatively via `messagePart.registerPartRenderer(...)`
 * or declaratively via `manifest.messageRenderers`.
 */

const RESERVED_PREFIXES = ["tool-", "text", "reasoning", "file"] as const

const RESERVED_TYPES: ReadonlySet<string> = new Set([
  // The AI SDK's undeclared-tool shape. Routed through the host's tool
  // renderer just like `tool-*`, so it is host-owned for the same reason.
  "dynamic-tool",
  "a2ui",
  "subagent",
  "agent-team-dispatch",
  "artifact",
  "sources",
  "canvas",
])

export function isReservedMessagePartType(type: string): boolean {
  if (!type) return true
  if (RESERVED_TYPES.has(type)) return true
  for (const prefix of RESERVED_PREFIXES) {
    if (type.startsWith(prefix)) return true
  }
  return false
}
