// Code-graph builtin tools — agent-facing structural code intelligence.
//
// Exposed as the `codeGraph` category of the cognia-tools MCP server. Like the
// LSP tools these are bound to a per-session resolver (the lazy code index from
// `src/services/code-graph/lazy-resolver.ts`), so the agent only ever queries
// its own session cwd. All tools are read-only.
//
// Finding code is `retrieval_search` with the `code` domain (ADR-0115 §12,
// D12): it searches the same index, symbols and Markdown sections, and its
// hit ids are the node ids these tools take. These tools answer the
// structural questions after that: one node's source, its callers, callees
// and what a change to it can reach.
//
// An answer keeps apart what is certain, what is not, and what is missing: a
// relation is listed only when the code itself settles where it leads, anything
// else is counted under `uncertain`, and `notes` names what the index does not
// cover right now. While a repository is indexed for the first time, answers come
// from what is there and say so.

import {
  PARTIAL_LANGUAGES,
  type Answer,
  type CodeSymbol,
  type Lookup,
  type Reached,
  type Traversal,
  type Uncertain,
} from "@cognia/code-index"
import { z } from "zod"

import { tool, type ToolHandlerExtra } from "../../kernel/define.ts"
import { toolError, toolText } from "../../kernel/result.ts"
import type { SessionCodeIndex } from "../../../services/code-graph/lazy-resolver.ts"
import { coverageNotes, gapsNote } from "../../../services/code-graph/notes.ts"

// Output bounds, so that a widely used symbol or a huge function never dumps
// unbounded tokens into the model's context.
export const MAX_ROWS = 100
export const MAX_SOURCE_CHARS = 12_000
/** Uncertain relations described; the others are only counted. */
const MAX_UNCERTAIN = 8

type Direction = "callers" | "callees" | "impact"

const lines = ({ startLine, endLine }: CodeSymbol) =>
  endLine > startLine ? `${startLine}-${endLine}` : `${startLine}`

/** A symbol in a list: its id holds the file and the qualified name. */
const row = (symbol: CodeSymbol) => ({ id: symbol.id, kind: symbol.kind, lines: lines(symbol) })

/**
 * One relation: the symbol it led to, and where in the code it is. The place is
 * in the calling symbol's file: the listed one's when looking for callers, that of
 * the symbol it was reached through when looking for callees.
 */
function relationRow({ symbol, distance, by, through }: Reached, direction: Direction) {
  const inFile = (direction === "callees" ? through : symbol).file
  return {
    ...row(symbol),
    distance,
    relation: by.kind,
    at: `${inFile}:${by.line}`,
    ...(distance > 1 ? { through: through.id } : {}),
  }
}

const WHY: Record<Uncertain["why"], string> = {
  receiver: "the type of what it is called on is not known",
  value: "calls a value it was given",
  import: "the import, or the name in it, was not found",
}

function uncertainPart({ total, atLeast, samples }: Traversal["uncertain"]) {
  if (total === 0) return {}
  return {
    uncertain: {
      count: total,
      ...(atLeast ? { countIsAtLeast: true } : {}),
      note: "Not in the list: code that may relate to the target by name, where nothing in it settles that. Check these before relying on the list being complete.",
      samples: samples.map(({ symbol, site, name, why, candidates }) => ({
        name,
        at: `${symbol.file}:${site.line}`,
        in: symbol.id,
        why: WHY[why],
        ...(candidates.length > 0 ? { candidates: candidates.map((it) => it.id) } : {}),
      })),
    },
  }
}

/** What the reader has to know about the answer besides what it says. */
function notesPart(answer: Answer, extra: (string | null)[] = []) {
  const notes = [...coverageNotes(answer.coverage), ...extra.filter((it) => it !== null)]
  return notes.length > 0 ? { notes } : {}
}

const partialNote = ({ language }: CodeSymbol): string | null =>
  PARTIAL_LANGUAGES.has(language)
    ? `${language === "rust" ? "Rust" : "Python"} is only partly understood: relations between files are listed where an import settles them, and an empty list is no evidence that there are none.`
    : null

/** The answer when `target` does not name one symbol. */
function unresolved(target: string, answer: Answer & Lookup, name: string) {
  if (answer.candidates.length > 0)
    return toolText({
      target,
      ambiguous: `"${target}" names more than one symbol; ask again with one of these ids`,
      candidates: answer.candidates.map(row),
      ...notesPart(answer),
    })
  const notes = coverageNotes(answer.coverage)
  return toolError(
    new Error(
      [
        `no indexed symbol matches "${target}" (find it with retrieval_search first).`,
        ...notes,
      ].join(" ")
    ),
    name
  )
}

async function run(name: string, fn: () => Promise<ReturnType<typeof toolText>>) {
  try {
    return await fn()
  } catch (err) {
    return toolError(err, name)
  }
}

const TARGET = z
  .string()
  .min(1)
  .describe(
    "A node id from retrieval_search or another codegraph tool, or a qualified name. Ids can change when the code does."
  )

/** Build the code-graph tool set bound to a session's index. */
export function createCodeGraphTools(
  index: SessionCodeIndex,
  { waitMs }: { waitMs?: number } = {}
) {
  const query = (extra: ToolHandlerExtra | undefined) => ({
    ...(waitMs !== undefined ? { waitMs } : {}),
    ...(extra?.signal ? { signal: extra.signal } : {}),
  })

  async function relations(
    direction: Direction,
    target: string,
    depth: number,
    extra: ToolHandlerExtra | undefined
  ) {
    const name = `codegraph_${direction}`
    const answer = await index.traverse(target, {
      ...query(extra),
      direction,
      depth,
      samples: MAX_UNCERTAIN,
    })
    const { symbol, traversal } = answer
    if (!symbol || !traversal) return unresolved(target, answer, name)
    const { reached, incomplete, uncertain } = traversal
    const shown = reached.slice(0, MAX_ROWS)
    const isCut = incomplete || shown.length < reached.length
    return toolText({
      target: symbol.id,
      depth,
      count: reached.length,
      ...(incomplete ? { countIsAtLeast: true } : {}),
      ...(isCut
        ? {
            shown: shown.length,
            truncated: `the closest ${shown.length} are listed; ask with a lower depth, or about one of them`,
          }
        : {}),
      [direction === "impact" ? "impacted" : direction]: shown.map((it) =>
        relationRow(it, direction)
      ),
      ...uncertainPart(uncertain),
      ...notesPart(answer, [
        partialNote(symbol),
        ...(reached.length === 0 ? [gapsNote(answer.coverage)] : []),
      ]),
    })
  }

  const depthOf = (fallback: number) =>
    z
      .number()
      .int()
      .min(1)
      .max(8)
      .default(fallback)
      .describe("How many relations away to look; what is farther is not mentioned.")

  return [
    tool(
      "codegraph_status",
      "Report how the code index of this repository stands: files indexed, still to come, left out or only partly readable, and files changed but not indexed yet. Answers at once; the first call on a repository starts building the index, which can take a minute or more on a large one, and the other codegraph tools answer from what is there until then.",
      {
        details: z
          .boolean()
          .default(false)
          .describe("Also count symbols and relations and list the languages."),
      },
      async (args) =>
        run("codegraph_status", async () => {
          const { coverage, root, revision, ...status } = await index.status()
          const counts = args.details ? await index.statistics() : null
          return toolText({
            root,
            state: status.unavailable
              ? "unavailable"
              : coverage.building
                ? "building"
                : coverage.unchecked || coverage.stale.length > 0
                  ? "updating"
                  : "current",
            files: coverage.files,
            ...status,
            ...(counts && {
              symbols: counts.symbols,
              relations: counts.relations,
              languages: counts.languages,
            }),
            ...notesPart({ revision, coverage }, [gapsNote(coverage)]),
          })
        })
    ),
    tool(
      "codegraph_node",
      "Fetch one indexed node (a symbol or a Markdown section) by id or qualified name: its kind, signature, documentation, place and exact source. A name that means several symbols returns all of them to choose from.",
      { target: TARGET },
      async (args, extra) =>
        run("codegraph_node", async () => {
          const answer = await index.inspect(args.target, {
            ...query(extra),
            maxChars: MAX_SOURCE_CHARS,
          })
          const { symbol, source } = answer
          if (!symbol) return unresolved(args.target, answer, "codegraph_node")
          return toolText({
            ...row(symbol),
            name: symbol.name,
            qualified_name: symbol.qualifiedName,
            file: symbol.file,
            signature: symbol.signature,
            docstring: symbol.documentation,
            ...(symbol.visibility ? { visibility: symbol.visibility } : {}),
            is_exported: symbol.isExported,
            is_async: symbol.isAsync,
            ...(source
              ? {
                  source: source.text,
                  ...(source.isCut
                    ? {
                        truncated: `source ends at line ${source.endLine}; read the file from there for the rest`,
                      }
                    : {}),
                }
              : {}),
            ...notesPart(answer),
          })
        })
    ),
    tool(
      "codegraph_callers",
      "What uses a symbol, directly or through others: calls, JSX elements and places where it is passed on as a value. Lists only relations the code settles; possible ones are counted under `uncertain`.",
      { target: TARGET, depth: depthOf(3) },
      async (args, extra) =>
        run("codegraph_callers", () => relations("callers", args.target, args.depth, extra))
    ),
    tool(
      "codegraph_callees",
      "What a symbol uses, directly or through others: calls, JSX elements and functions it passes on as values. Lists only relations the code settles; possible ones are counted under `uncertain`.",
      { target: TARGET, depth: depthOf(3) },
      async (args, extra) =>
        run("codegraph_callees", () => relations("callees", args.target, args.depth, extra))
    ),
    tool(
      "codegraph_impact",
      "What a change to a symbol can reach: everything that uses it, names it as a type, extends or implements it, imports or re-exports it, directly or through others. Use before changing a symbol. Lists only relations the code settles; possible ones are counted under `uncertain`.",
      { target: TARGET, depth: depthOf(4) },
      async (args, extra) =>
        run("codegraph_impact", () => relations("impact", args.target, args.depth, extra))
    ),
    tool(
      "codegraph_files",
      "List the files the index covers (source and Markdown), in path order and a page at a time, with their language and symbol count. With `only_incomplete`, only those it cannot fully answer for, and why.",
      {
        under: z.string().optional().describe("Only this file, or files below this directory."),
        only_incomplete: z
          .boolean()
          .default(false)
          .describe("Only files that were left out or could only be read in part."),
        after: z.string().optional().describe("`next` of the page before."),
        limit: z.number().int().min(1).max(500).default(MAX_ROWS),
      },
      async (args, extra) =>
        run("codegraph_files", async () => {
          const answer = await index.files({
            ...query(extra),
            limit: args.limit,
            troubled: args.only_incomplete,
            ...(args.under ? { under: args.under } : {}),
            ...(args.after ? { after: args.after } : {}),
          })
          return toolText({
            files: answer.files.map((file) => ({
              path: file.path,
              language: file.language,
              ...(file.symbols !== null ? { symbols: file.symbols } : {}),
              ...(file.leftOut ? { left_out: file.leftOut } : {}),
              ...(file.unread.length > 0 ? { not_read: file.unread } : {}),
              ...(file.symbols === null && !file.leftOut ? { not_indexed_yet: true } : {}),
            })),
            ...(answer.next ? { next: answer.next } : {}),
            ...notesPart(answer, [args.only_incomplete ? null : gapsNote(answer.coverage)]),
          })
        })
    ),
  ]
}

export { CODE_GRAPH_TOOL_NAMES } from "./names.ts"
