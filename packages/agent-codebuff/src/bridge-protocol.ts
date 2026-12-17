/**
 * Private line-delimited JSON (JSONL) wire protocol for Cognia's Codebuff SDK bridge.
 * Enforces frame size limits, validates message types, and rejects native MCP configurations.
 */

/** Maximum allowed byte length of a single line-delimited bridge frame. */
export const CODEBUFF_BRIDGE_FRAME_LIMIT = 1024 * 1024
const TYPES = new Set([
  "init",
  "ready",
  "run",
  "cancel",
  "host-request",
  "host-result",
  "event",
  "chunk",
  "result",
  "error",
  "network-head",
  "network-chunk",
  "network-end",
  "network-error",
  "network-ack",
  "network-cancel",
])
/** Wire frame exchanged over stdio between the host adapter and the Codebuff bridge process. */
export interface BridgeFrame {
  type: string
  [key: string]: unknown
}
/** Parses and validates a single JSONL bridge frame against size and type constraints. */
export function parseBridgeFrame(line: string): BridgeFrame {
  if (line.length > CODEBUFF_BRIDGE_FRAME_LIMIT)
    throw new Error("Codebuff bridge frame exceeded the 1 MiB limit")
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    throw new Error("Malformed Codebuff bridge JSON")
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !TYPES.has(String((value as BridgeFrame).type))
  )
    throw new Error("Unsupported Codebuff bridge frame")
  return value as BridgeFrame
}
/** Serializes and validates a `BridgeFrame` into a JSONL line without a trailing newline. */
export function encodeBridgeFrame(value: BridgeFrame): string {
  const line = JSON.stringify(value)
  parseBridgeFrame(line)
  return line
}

/**
 * Recursively verifies that a Codebuff state or agent template carries no native MCP declarations.
 * The upstream SDK executes native MCP before tool overrides, which bypasses host enforcement.
 */
export function assertCodebuffNoNativeMcp(value: unknown): void {
  const pending: unknown[] = [value]
  let inspected = 0
  while (pending.length) {
    const item = pending.pop()
    if (!item || typeof item !== "object") continue
    if (++inspected > 20_000) throw new Error("Codebuff state exceeded the inspection limit")
    for (const [key, child] of Object.entries(item)) {
      if (
        ["mcpServers", "mcpConfig", "mcpConfigs"].includes(key) &&
        child &&
        typeof child === "object" &&
        Object.keys(child).length
      )
        throw new Error("Codebuff SDK native MCP cannot be enforced by this host")
      if (child && typeof child === "object") pending.push(child)
    }
  }
}
