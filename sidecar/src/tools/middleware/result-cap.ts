// Shared per-tool RESULT cap for built-in tools (Anthropic dispatch path).
//
// The ai-sdk path caps oversized tool outputs during compaction (`src/context/
// tool-result-cap.ts`, driven by `CompressionSettings.maxToolResultTokens`).
// The Anthropic path has no equivalent: the Claude Agent SDK calls each tool's
// handler itself and forwards the result verbatim, so a single huge bash/grep/
// read output can bloat the context window uncontrolled. This wraps every
// built-in tool's handler at registration time (parallel to
// `wrapDefsWithReadOnlyTimeout`) and head-truncates the TEXT content blocks to
// one `maxToolResultTokens` budget between them (`shared/text/result-budget.ts`).
// Image / resource blocks are left untouched — truncating a base64 image would
// corrupt it and the TUI's image extractor needs it whole.
//
// Coverage note: this caps only the in-process `cognia-tools` outputs (and any
// tool routed through them). The Anthropic path's NATIVE SDK Bash/Grep/Read are
// the SDK's own tools and are not shaped here — the SDK bounds those itself.

import { capResultBlocks, resultByteLimit } from "../../shared/text/result-budget.ts"
import type { ToolDefinition, ToolHandlerExtra, WrappedToolDefinition } from "../kernel/define.ts"

interface ContentBlock {
  type?: unknown
  text?: unknown
  [field: string]: unknown
}

/**
 * Cap the TEXT content blocks of one MCP `CallToolResult` to `maxBytes` in all,
 * leaving image / non-text blocks and the `isError` flag intact. Returns the
 * same ref when nothing was over budget (no needless allocation on the common
 * path).
 */
export function capToolCallResult(result: unknown, maxBytes: number): unknown {
  if (!result || typeof result !== "object") return result
  const blocks = (result as { content?: unknown }).content
  if (!Array.isArray(blocks)) return result
  const content = capResultBlocks(blocks as (ContentBlock | null | undefined)[], maxBytes)
  return content === blocks ? result : { ...result, content }
}

/**
 * Wrap ONE tool def's handler so its returned `CallToolResult` text blocks are
 * capped. Returns a NEW def (never mutates). A non-positive / non-finite cap
 * disables it (returns the def untouched).
 */
export function wrapHandlerWithResultCap<D extends ToolDefinition>(
  def: D,
  maxBytes: number
): WrappedToolDefinition<D> {
  if (!def || typeof def.handler !== "function") return def
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return def
  const handler = def.handler
  const wrapped = async (args: unknown, extra?: ToolHandlerExtra): Promise<unknown> => {
    const result = await handler(args, extra)
    return capToolCallResult(result, maxBytes)
  }
  return { ...def, handler: wrapped }
}

/**
 * Map a list of tool defs through {@link wrapHandlerWithResultCap}, with the
 * cap given in tokens. Returns the same array reference when the cap is
 * disabled so the common "no cap" path allocates nothing.
 */
export function wrapDefsWithResultCap<D extends ToolDefinition>(
  defs: readonly D[],
  maxToolResultTokens: number | undefined
): readonly WrappedToolDefinition<D>[] {
  if (!Array.isArray(defs)) return defs
  const maxBytes = resultByteLimit(maxToolResultTokens)
  if (maxBytes === null) return defs
  return defs.map((def) => wrapHandlerWithResultCap(def, maxBytes))
}
