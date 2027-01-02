import type { BrowserSnapshot } from "@/lib/browser/protocol"

export interface PageText {
  text: string
  nodeCount: number
  /** Part of the page is missing: the snapshot or this text was cut. */
  truncated: boolean
}

/**
 * What a page says, from a snapshot taken with `includeText`.
 *
 * A snapshot node has no `text` field. `includeText` surfaces salient
 * non-interactive content as extra nodes, whose readable content is their
 * accessible `name` plus a form control's `value`.
 */
export function readPageText(
  { nodes, truncated }: Pick<BrowserSnapshot, "nodes" | "truncated">,
  maxNodes: number
): PageText {
  const kept = nodes.slice(0, maxNodes)
  return {
    text: kept
      .map((node) => [node.name, node.value].filter(Boolean).join(": "))
      .filter((line) => line.trim().length > 0)
      .join("\n"),
    nodeCount: kept.length,
    truncated: truncated === true || nodes.length > kept.length,
  }
}
