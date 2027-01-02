// One file in, its contribution to the index out (`model.ts`).
//
// Each language is read by its own module; this one picks it, parses, and
// tells apart two kinds of failure. Syntax the parser had to recover from
// is the file's: what could be read is kept, and the result says it is
// incomplete. A parser or grammar that does not load is the environment's: it
// throws, so that nothing is recorded for the file and it is tried again.

import { extractGeneric } from "./extract-generic.ts"
import { extractTypeScript, readableTypeScript } from "./extract-typescript.ts"
import { descriptorFor, grammarKeyFor, languageFor, type TreeNode } from "./languages/index.ts"
import { extractMarkdown } from "./markdown.ts"
import type { ExtractedFile } from "./model.ts"
import { getParser } from "./parser.ts"

/** Where the first unreadable part of `root` starts. */
function firstError(root: TreeNode): number {
  let node = root
  descend: for (;;) {
    for (const child of node.children ?? []) {
      if (child.type === "ERROR") return child.startPosition.row + 1
      if (child.hasError) {
        node = child
        continue descend
      }
    }
    return node.startPosition.row + 1
  }
}

/**
 * Extract the source of `filePath`, which is used as-is in ids (the caller
 * makes it relative to the repository).
 */
export async function extractFile(filePath: string, source: string): Promise<ExtractedFile> {
  const language = languageFor(filePath)
  // Markdown has no grammar: it is split by heading instead.
  if (language === "markdown") return extractMarkdown(filePath, source)
  const grammarKey = grammarKeyFor(filePath)
  if (!language || !grammarKey)
    return {
      language: null,
      nodes: [],
      modules: [],
      relations: [],
      links: [],
      errors: ["unsupported language"],
    }
  const parser = await getParser(grammarKey)
  const descriptor = descriptorFor(language)
  let tree = parser.parse(source)
  try {
    if (descriptor)
      return withSyntaxErrors(
        extractGeneric(filePath, source, tree.rootNode, language, descriptor),
        tree.rootNode
      )
    let typeImports: ReadonlyMap<number, string> | undefined
    const readable = tree.rootNode.hasError ? readableTypeScript(source) : null
    if (readable) {
      const written = tree
      tree = parser.parse(readable.text)
      written.delete?.()
      typeImports = readable.typeImports
    }
    return withSyntaxErrors(
      extractTypeScript(filePath, source, tree.rootNode, language, typeImports),
      tree.rootNode
    )
  } finally {
    tree.delete?.()
  }
}

/** Say where the parser had to skip something. */
function withSyntaxErrors(extracted: ExtractedFile, root: TreeNode): ExtractedFile {
  if (root.hasError)
    extracted.errors.push(
      `syntax the parser could not read, first at line ${firstError(root)}; symbols near it may be missing`
    )
  return extracted
}
