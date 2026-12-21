/**
 * Strict JSON object block parser backed by `jsonc-parser` AST.
 *
 * Rejects comments, trailing commas, empty content, non-object roots, and
 * duplicate keys anywhere within the selected top-level block (which
 * `JSON.parse` would silently resolve using last-key-wins semantics).
 */

import {
  getNodeValue,
  parseTree,
  printParseErrorCode,
  type Node,
  type ParseError,
} from "jsonc-parser"

export interface StrictJsonProblem<Code extends string = string> {
  code: Code
  pointer: string
  message: string
}

export function jsonPointer(base: string, segment: string | number): string {
  const escaped = String(segment).replace(/~/g, "~0").replace(/\//g, "~1")
  return `${base}/${escaped}`
}

export function collectDuplicateJsonKeyProblems<Code extends string>(
  node: Node,
  pointer: string,
  duplicateKeyCode: Code,
  problems: StrictJsonProblem<Code>[]
): void {
  if (node.type === "object") {
    const seen = new Set<string>()
    for (const property of node.children ?? []) {
      const [keyNode, valueNode] = property.children ?? []
      if (!keyNode) continue
      const key = String(keyNode.value)
      const at = jsonPointer(pointer, key)
      if (seen.has(key)) {
        problems.push({
          code: duplicateKeyCode,
          pointer: at,
          message: `duplicate key "${key}": JSON readers disagree on which one wins`,
        })
      }
      seen.add(key)
      if (valueNode) collectDuplicateJsonKeyProblems(valueNode, at, duplicateKeyCode, problems)
    }
  } else if (node.type === "array") {
    ;(node.children ?? []).forEach((child, index) =>
      collectDuplicateJsonKeyProblems(
        child,
        jsonPointer(pointer, index),
        duplicateKeyCode,
        problems
      )
    )
  }
}

export type StrictJsonBlockParseResult<Code extends string> =
  | { ok: true; present: false; pointer: string }
  | { ok: true; present: true; pointer: string; value: unknown }
  | { ok: false; problems: StrictJsonProblem<Code>[] }

export function parseStrictJsonObjectBlock<Code extends string>(options: {
  source: string
  blockKey: string
  documentName: string
  invalidDocumentCode: Code
  duplicateKeyCode: Code
}): StrictJsonBlockParseResult<Code> {
  const errors: ParseError[] = []
  const root = parseTree(options.source, errors, {
    disallowComments: true,
    allowTrailingComma: false,
    allowEmptyContent: false,
  })
  if (errors.length > 0 || !root || root.type !== "object") {
    const [first] = errors
    return {
      ok: false,
      problems: [
        {
          code: options.invalidDocumentCode,
          pointer: "",
          message: first
            ? `${options.documentName} is not valid JSON: ${printParseErrorCode(first.error)} at offset ${first.offset}`
            : `${options.documentName} must be an object`,
        },
      ],
    }
  }
  const pointer = jsonPointer("", options.blockKey)
  const blocks = (root.children ?? []).filter(
    (property) => property.children?.[0]?.value === options.blockKey
  )
  if (blocks.length === 0) return { ok: true, present: false, pointer }
  if (blocks.length > 1) {
    return {
      ok: false,
      problems: [
        {
          code: options.duplicateKeyCode,
          pointer,
          message: `duplicate key "${options.blockKey}": JSON readers disagree on which one wins`,
        },
      ],
    }
  }
  const valueNode = blocks[0]!.children?.[1]
  const duplicates: StrictJsonProblem<Code>[] = []
  if (valueNode) {
    collectDuplicateJsonKeyProblems(valueNode, pointer, options.duplicateKeyCode, duplicates)
  }
  if (duplicates.length > 0) return { ok: false, problems: duplicates }
  return {
    ok: true,
    present: true,
    pointer,
    value: valueNode ? getNodeValue(valueNode) : null,
  }
}
