/**
 * References between steps written in params: `{{ $node['id'].path }}`,
 * `{{ $nodes['id'].path }}`, the same without braces in a per-item param, and
 * `upstream['id']` in a script. Whatever gives a step a new id (a copy, a
 * paste, a node group) or moves it to another graph rewrites them here,
 * because a reference to the old id reads the original step or nothing.
 */

import { tokenize } from "@/lib/workflow/runtime/expression"

/** The head of an expression and what follows it. `id` is set for a step reference. */
export interface ExpressionHead {
  name: string
  id?: string
}

const SEGMENT = /\{\{([\s\S]*?)\}\}/g
const STEP_HEAD = /^(\s*\$nodes?\s*\[\s*)(['"])[\s\S]*?\2/
const SCRIPT_READ = /(\bupstream\s*(?:\?\.\s*)?\[\s*)(['"`])([^'"`]*)\2/g

export function expressionHead(expression: string): ExpressionHead | undefined {
  const [head] = tokenize(expression.trim())
  if (head?.kind === "ident") return { name: head.name }
  if (head?.kind === "node" || head?.kind === "nodes") {
    return { name: head.kind === "node" ? "$node" : "$nodes", id: head.id }
  }
  return undefined
}

/**
 * `text` with each `{{ … }}` segment that `replace` answers for rewritten.
 * `replace` gets the expression as written, without the braces.
 */
export function mapExpressions(
  text: string,
  replace: (expression: string, head: ExpressionHead) => string | undefined
): string {
  if (!text.includes("{{")) return text
  return text.replace(SEGMENT, (segment, expression: string) => {
    const head = expressionHead(expression)
    const next = head && replace(expression, head)
    return next === undefined ? segment : `{{${next}}}`
  })
}

/** Apply `change` to every string inside `value`; `path` leads to the string. */
export function mapStrings<T>(
  value: T,
  change: (text: string, path: readonly (string | number)[]) => string,
  path: readonly (string | number)[] = []
): T {
  if (typeof value === "string") return change(value, path) as T
  if (Array.isArray(value)) {
    return value.map((item, index) => mapStrings(item, change, [...path, index])) as T
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, change, [...path, key])])
    ) as T
  }
  return value
}

/** The same step reference under another id, with the path as written. */
export function withStepId(expression: string, id: string): string {
  return expression.replace(STEP_HEAD, (_head, open: string, quote: string) => {
    return `${open}${quote}${id}${quote}`
  })
}

/** The ids of the steps `value` refers to. */
export function referencedSteps(value: unknown): Set<string> {
  const ids = new Set<string>()
  const note = (head: ExpressionHead | undefined): undefined => {
    if (head?.id !== undefined) ids.add(head.id)
  }
  mapStrings(value, (text) => {
    if (text.includes("{{")) mapExpressions(text, (_expression, head) => note(head))
    else note(expressionHead(text))
    for (const read of text.matchAll(SCRIPT_READ)) ids.add(read[3])
    return text
  })
  return ids
}

/** `value` with references to the steps in `ids` pointing at their new ids. */
export function remapNodeReferences<T>(value: T, ids: ReadonlyMap<string, string>): T {
  if (ids.size === 0) return value
  const rewrite = (expression: string, head: ExpressionHead | undefined): string | undefined => {
    const next = head?.id === undefined ? undefined : ids.get(head.id)
    return next === undefined ? undefined : withStepId(expression, next)
  }
  return mapStrings(value, (text) => {
    const expressions = text.includes("{{")
      ? mapExpressions(text, rewrite)
      : (rewrite(text, expressionHead(text)) ?? text)
    return expressions.replace(SCRIPT_READ, (read, open: string, quote: string, id: string) =>
      ids.has(id) ? `${open}${quote}${ids.get(id)}${quote}` : read
    )
  })
}
