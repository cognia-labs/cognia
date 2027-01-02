// tree-sitter parsers, loaded when a file first needs them.
//
// `web-tree-sitter` runs grammars compiled to WebAssembly, so nothing is built for
// a platform. A runtime or a grammar that does not load is the environment's
// failure, not the file's, and can be tried again.

import fs from "node:fs"
import path from "node:path"
import v8 from "node:v8"

import type { Language, Parser } from "web-tree-sitter"

import { GRAMMAR_KEYS, grammarFile, type TreeNode } from "./languages/index.ts"
import { grammarsDirectory, type ResourceLocations } from "./resources.ts"

type WebTreeSitter = typeof import("web-tree-sitter")

/** A parsed file: its root node plus the wasm tree's release hook. */
export interface ParsedTree {
  rootNode: TreeNode
  delete?(): void
}

/** A parser bound to one grammar; `parse` is synchronous once it is loaded. */
export interface CodeParser {
  grammarKey: string
  parse(source: unknown): ParsedTree
}

/**
 * The parser or a grammar does not load, or gives no tree. That says nothing about
 * the file being parsed, so nothing may be recorded about the file.
 */
export class ParserUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ParserUnavailableError"
  }
}

/** Where this process's grammars are; the same for every index in it. */
let locations: ResourceLocations = {}

/** Take the grammars from where the host put them. */
export function setResources(resources: ResourceLocations = {}): void {
  locations = resources
}

let initPromise: Promise<WebTreeSitter> | null = null
/** grammar key → Language load promise */
const grammarCache = new Map<string, Promise<Language>>()
/** grammar key → Parser instance */
const parserCache = new Map<string, Parser>()

/** Initialise the web-tree-sitter runtime exactly once. */
async function ensureInit(): Promise<WebTreeSitter> {
  if (!initPromise) {
    initPromise = (async () => {
      const mod = await import("web-tree-sitter")
      const { treeSitter } = locations
      // The typings name the option bag `EmscriptenModule` without declaring
      // it; `locateFile` is the one field web-tree-sitter documents for it.
      const options = treeSitter ? { locateFile: () => treeSitter } : undefined
      await mod.Parser.init(options as Parameters<typeof mod.Parser.init>[0])
      return mod
    })().catch((err: unknown) => {
      initPromise = null // allow a later retry
      throw new ParserUnavailableError(
        `web-tree-sitter runtime unavailable: ${(err as Error | null)?.message ?? err}`
      )
    })
  }
  return initPromise
}

const TIERING = ["wasm-tier-up", "wasm-dynamic-tiering", "wasm-lazy-compilation"]
let compiling: Promise<unknown> = Promise.resolve()

/**
 * Compile a grammar once, and never again to make it faster. A grammar's lexer is a
 * single function of up to 190 kB, and V8 optimising it in the background takes 2.4 GB
 * on Node 24 and 0.3 GB on Node 26, for a tenth off the time to parse.
 *
 * V8 has only flags for this, and they are the whole process's. It follows the ones
 * that hold while it compiles a module, so they are set for those milliseconds, one
 * grammar at a time. What the host compiled before or compiles after is optimised as
 * ever; what it compiles in between works, unoptimised. Another index's thread that
 * finishes at that moment can set the flags back too early: then V8 optimises the
 * grammar after all.
 */
export function compileOnce<T>(compile: () => Promise<T>): Promise<T> {
  // Bun does not run on V8.
  if (process.versions.bun) return compile()
  const compiled = compiling.then(async () => {
    // V8 compiling does not keep a process alive that waits for nothing else.
    const alive = setInterval(() => {}, 1_000)
    for (const flag of TIERING) v8.setFlagsFromString(`--no-${flag}`)
    try {
      return await compile()
    } finally {
      for (const flag of TIERING) v8.setFlagsFromString(`--${flag}`)
      clearInterval(alive)
    }
  })
  compiling = compiled.catch(() => undefined)
  return compiled
}

/** Load (and cache) the Language object for a grammar key. */
async function loadLanguage(key: string): Promise<Language> {
  let pending = grammarCache.get(key)
  if (!pending) {
    pending = (async () => {
      const mod = await ensureInit()
      const file = path.join(grammarsDirectory(locations), grammarFile(key))
      const grammar = await fs.promises.readFile(file)
      return compileOnce(() => mod.Language.load(grammar))
    })().catch((err: unknown) => {
      grammarCache.delete(key)
      throw new ParserUnavailableError(
        `failed to load grammar "${key}": ${(err as Error | null)?.message ?? err}`
      )
    })
    grammarCache.set(key, pending)
  }
  return pending
}

/**
 * Get a parser bound to the given grammar key, parsing into a fresh tree.
 * Parsers are cached per grammar key (re-used across files); `parse` is
 * synchronous once the grammar is loaded.
 */
export async function getParser(grammarKey: string): Promise<CodeParser> {
  if (!GRAMMAR_KEYS.includes(grammarKey)) {
    throw new Error(`unknown grammar key: ${grammarKey}`)
  }
  let cached = parserCache.get(grammarKey)
  if (!cached) {
    const mod = await ensureInit()
    const language = await loadLanguage(grammarKey)
    cached = new mod.Parser()
    cached.setLanguage(language)
    parserCache.set(grammarKey, cached)
  }
  const parser = cached
  return {
    grammarKey,
    parse(source) {
      const tree = parser.parse(typeof source === "string" ? source : String(source ?? ""))
      if (!tree)
        throw new ParserUnavailableError(`parse produced no tree for grammar "${grammarKey}"`)
      // web-tree-sitter types its child lists `(Node | null)[]`, but a parsed
      // tree's `children` / `namedChildren` never hold null, so its nodes
      // satisfy the narrower `TreeNode` surface the extractor reads.
      return tree as unknown as ParsedTree
    },
  }
}

/** Drop all cached parsers/grammars (used at session teardown + in tests). */
export function resetParsers() {
  for (const p of parserCache.values()) {
    try {
      p.delete?.()
    } catch {
      /* ignore */
    }
  }
  parserCache.clear()
  grammarCache.clear()
}
