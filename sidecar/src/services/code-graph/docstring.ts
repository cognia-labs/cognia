// The comment a declaration is documented by.

import type { TreeNode } from "./languages/index.ts"

const DOCSTRING_CHARS = 500

const COMMENT_TYPES = new Set(["comment", "line_comment", "block_comment"])

export const collapse = (text: string): string => text.replace(/\s+/g, " ").trim()

/** A comment's or string's prose, without its delimiters. */
export function cleanDocstring(text: string): string | null {
  const prose = collapse(
    text
      .replace(/^\s*\/\*+!?|\*+\/\s*$/g, "")
      .replace(/^\s*\/\/[/!]*/gm, "")
      .replace(/^\s*\*\s?/gm, "")
      .replace(/^['"]{1,3}|['"]{1,3}$/g, "")
  )
  return prose ? prose.slice(0, DOCSTRING_CHARS) : null
}

/** The comment directly above `node` in `source`; consecutive `//` lines are one comment. */
export function commentAbove(node: TreeNode, source: string): string | null {
  const parts: string[] = []
  let below = node
  let above = node.previousNamedSibling
  while (above && COMMENT_TYPES.has(above.type)) {
    if (below.startPosition.row - above.endPosition.row > 1) break
    const before = above.previousNamedSibling
    // A comment after code on the same line belongs to that code.
    if (
      before &&
      !COMMENT_TYPES.has(before.type) &&
      before.endPosition.row === above.startPosition.row
    )
      break
    const text = source.slice(above.startIndex, above.endIndex)
    parts.unshift(text)
    if (text.startsWith("/*")) break
    below = above
    above = before
  }
  return parts.length > 0 ? cleanDocstring(parts.join("\n")) : null
}
