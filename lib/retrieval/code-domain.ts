/**
 * A session's repository as a `retrieval-domain` member (ADR-0115 §12, D6,
 * D16, D18), provided by the retrieval module itself:
 *
 * - **Search.** The repository's Code Graph index finds and ranks the hits
 *   for the query (symbols and Markdown sections, `./code-search.ts`), and
 *   the kernel keeps that order (ADR-0282): the index knows names, their
 *   parts and their weights, which a second keyword pass over snippets would
 *   undo. A whole index is never handed over: a repository holds far more
 *   nodes than a turn could tokenize.
 * - **What may be missing.** A first build still running, files changed a
 *   moment ago and files the parser could not read come as notes beside the
 *   hits, so an empty answer is not read as "there is no such code".
 * - **No rebuild.** Code Graph re-indexes from the files as they change; a
 *   retrieval profile change does not touch it (the code domain has no
 *   vectors), so it lists no corpora.
 * - **No turn injection.** Code is searched only when an agent calls a tool:
 *   the `retrieval_*` tools search the run's working directory while Code
 *   Graph is on (Settings → Tools, off by default), on the desktop, the CLI
 *   and a Host.
 *
 * A hit's details (the whole node, its callers, its blast radius) are the
 * `codegraph_*` tools' to read, by the node id the row carries.
 */

import { DEFAULT_BUILTIN_TOOLS, type CodeGraphSearchRequest } from "@cognia/agent-config-types"
import type {
  RetrievalDomainPortBase,
  RetrievalDomainTools,
  RetrievalSearchRow,
  RetrievalToolHitSource,
} from "@/types/modules/ports/retrieval-domain"
import { searchCodeIndex, type CodeSearchHit } from "./code-search"
import { RetrievalDomainUnavailableError } from "./domain-errors"

// The send resolver hands the code domain what the run resolved: its working
// directory and its process sandbox (the CLI's OS launcher scope).
declare module "@/lib/modules/manifest-types" {
  interface ContextHostDepsMap {
    codeScope: { cwd?: string; sandbox?: CodeGraphSearchRequest["sandbox"] }
  }
}

/** Reported when a run that would search code has no working directory. */
export const NO_WORKING_DIRECTORY = "the session has no working directory"

export const CODE_CORPUS_PREFIX = "code:"

/** The code hit behind each row this member handed out. */
const hitOfRow = new WeakMap<RetrievalSearchRow, CodeSearchHit>()

/** The code hit a row came from: its node, file and lines. */
export function codeHitOf(row: RetrievalSearchRow): CodeSearchHit | undefined {
  return hitOfRow.get(row)
}

function rowFor(hit: CodeSearchHit, rank: number): RetrievalSearchRow {
  const row: RetrievalSearchRow = {
    id: hit.id,
    sourceId: hit.file,
    // What the index matched: the name, the qualified name (a section's
    // heading path), the signature and the doc text or section body.
    keywordText: [hit.name, hit.qualifiedName, hit.signature, hit.docstring]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join("\n"),
    content: hit.snippet,
    tokenCount: Math.max(1, Math.ceil(hit.snippet.length / 4)),
    citation: {
      sourceRevision: hit.contentHash,
      startOffset: hit.startOffset,
      endOffset: hit.endOffset,
    },
    // The index gives an order, no scale: the reciprocal rank says just that.
    score: 1 / (rank + 1),
  }
  hitOfRow.set(row, hit)
  return row
}

const codeTools: RetrievalDomainTools<"code"> = {
  scope(ctx) {
    // The browser build and the phone have no code index to search.
    if (ctx.host === "web" || ctx.host === "mobile") return null
    const enabled = ctx.settings?.builtinTools?.codeGraph ?? DEFAULT_BUILTIN_TOOLS.codeGraph
    if (!enabled) return null
    const cwd = ctx.hostDeps.codeScope?.cwd?.trim()
    if (!cwd) return { unavailable: NO_WORKING_DIRECTORY }
    return { cwd, sandbox: ctx.hostDeps.codeScope?.sandbox ?? null }
  },
  async describe(hits) {
    const described = new Map<string, RetrievalToolHitSource>()
    for (const { row } of hits) {
      const hit = codeHitOf(row)
      if (!hit) continue
      described.set(row.id, {
        source: hit.file,
        title: `${hit.file}:${hit.startLine}`,
        details: {
          kind: hit.kind,
          name: hit.name,
          qualifiedName: hit.qualifiedName,
          startLine: hit.startLine,
          endLine: hit.endLine,
          // The offsets cite the snippet; so do these lines when it is a part.
          ...(hit.isCut ? { snippetLines: [hit.snippetStartLine, hit.snippetEndLine] } : {}),
          language: hit.language,
          match: hit.match,
        },
      })
    }
    return described
  },
  guidance:
    "Code hits are symbols and Markdown sections of the session's repository, best first; match says whether the name, all words or only some of them were found. It is not a text search of whole files: for a string literal or an error message, search the files. A hit's id is a Code Graph node id: codegraph_node reads its whole source, codegraph_callers / codegraph_callees / codegraph_impact follow its relations. Reasons under degraded say what the answer may be missing.",
}

export const port: RetrievalDomainPortBase<"code"> = {
  domain: "code",
  corpusPrefix: CODE_CORPUS_PREFIX,
  listCorpora: async () => [],
  rebuildCorpus: async () => ({ status: "gone" }),
  async searchRows(scope, signal, request) {
    const query = request?.query.trim() ?? ""
    if (!query) return { rows: [], generationKey: "code:none", ranked: true }
    const result = await searchCodeIndex(
      {
        cwd: scope.cwd,
        sandbox: scope.sandbox,
        query,
        limit: Math.max(1, request!.topK),
        ...(scope.filter ? { filter: scope.filter } : {}),
      },
      signal
    )
    if (result.status === "unavailable") throw new RetrievalDomainUnavailableError(result.reason)
    return {
      rows: result.hits.map(rowFor),
      generationKey: `code:${result.generation}`,
      ranked: true,
      notes: result.notes,
    }
  },
  tools: codeTools,
}
