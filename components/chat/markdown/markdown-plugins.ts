/**
 * Small remark/rehype steps of chat Markdown: the nesting limit for untrusted
 * text and `@mentions`. Pure tree transforms only; `chat-markdown-config.ts`
 * and `MarkdownRenderer` put them into plugin lists.
 */

interface MarkdownAstNode {
  type?: string
  tagName?: string
  value?: string
  lang?: string
  properties?: Record<string, unknown>
  children?: MarkdownAstNode[]
}

/** Flatten external nesting before recursive Markdown-to-HTML conversion and React commit. */
export function limitUntrustedMarkdownDepth(tree: unknown, source: string): void {
  if (!tree || typeof tree !== "object") return
  const root = tree as MarkdownAstNode
  const pending = [{ node: root, depth: 0 }]
  while (pending.length) {
    const { node, depth } = pending.pop()!
    if (depth > 64) {
      // Preserve the complete source as literal text, rather than truncating
      // a quote or leaving a deeply nested DOM that cannot be safely unmounted.
      root.children = [{ type: "code", lang: "text", value: source }]
      return
    }
    for (const child of node.children ?? []) pending.push({ node: child, depth: depth + 1 })
  }
}

export function remarkLimitUntrustedDepth() {
  return (tree: unknown, file: { toString(): string }) =>
    limitUntrustedMarkdownDepth(tree, file.toString())
}

/** A name `@Name` may refer to, with the colour its mention is drawn in. */
export interface MarkdownMention {
  name: string
  color?: string
}

export interface MentionOptions {
  mentions: readonly MarkdownMention[]
}

/** Elements whose text is literal: a mention inside stays text. */
const MENTION_OPAQUE = new Set(["a", "code", "pre", "kbd", "script", "style"])

const mentionMatchers = new WeakMap<
  readonly MarkdownMention[],
  { pattern: RegExp; byName: Map<string, MarkdownMention> } | null
>()

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function mentionMatcher(mentions: readonly MarkdownMention[]) {
  if (mentionMatchers.has(mentions)) return mentionMatchers.get(mentions)!
  const names = mentions
    .map((mention) => mention.name)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  const matcher = names.length
    ? {
        // Longest name first, so `@Alice Smith` wins over `@Alice`. A name
        // ends at a non-letter, which `\b` cannot tell for a CJK name.
        pattern: new RegExp(`@(${names.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}_])`, "giu"),
        byName: new Map(mentions.map((mention) => [mention.name.toLowerCase(), mention])),
      }
    : null
  mentionMatchers.set(mentions, matcher)
  return matcher
}

/**
 * Draw `@Name` for each known name as a mention chip inside the Markdown
 * instead of replacing the Markdown with plain text. Runs after sanitization
 * (it adds its own `span`s); text inside links, code and keyboard keys stays
 * literal.
 */
export function rehypeMarkdownMentions(options?: MentionOptions) {
  return (tree: unknown) => {
    const matcher = options && mentionMatcher(options.mentions)
    if (!matcher || !tree || typeof tree !== "object") return
    const visit = (node: MarkdownAstNode) => {
      if (!node.children) return
      const next: MarkdownAstNode[] = []
      for (const child of node.children) {
        if (child.type === "element") {
          if (!MENTION_OPAQUE.has(child.tagName ?? "")) visit(child)
          next.push(child)
          continue
        }
        if (child.type !== "text" || !child.value) {
          next.push(child)
          continue
        }
        const text = child.value
        let last = 0
        for (const match of text.matchAll(matcher.pattern)) {
          const index = match.index ?? 0
          if (index > last) next.push({ type: "text", value: text.slice(last, index) })
          const mention = matcher.byName.get(match[1].toLowerCase())
          next.push({
            type: "element",
            tagName: "span",
            properties: {
              className: ["chat-mention", "rounded", "bg-muted", "px-1", "font-medium"],
              dataMention: mention?.name ?? match[1],
              ...(mention?.color ? { style: `color: ${mention.color}` } : {}),
            },
            children: [{ type: "text", value: match[0] }],
          })
          last = index + match[0].length
        }
        if (last === 0) next.push(child)
        else if (last < text.length) next.push({ type: "text", value: text.slice(last) })
      }
      node.children = next
    }
    visit(tree as MarkdownAstNode)
  }
}
