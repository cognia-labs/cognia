// Code-graph builtin tools — agent-facing structural code intelligence.
//
// Exposed as the `codeGraph` category of the cognia-tools MCP server. Like the
// LSP tools these are bound to a per-session resolver (the lazy code-graph
// index service from `src/services/code-graph/lazy-resolver.ts`), so the agent
// only ever queries its own session cwd. All tools are read-only.
//
// Finding code is `retrieval_search` with the `code` domain (ADR-0115 §12,
// D12): it searches the same index, symbols and Markdown sections, and its
// hit ids are the node ids these tools take. These tools answer the
// structural questions after that: one node's source, its callers, callees
// and blast radius.
//
// Each handler first `syncStale()`s the index (lazily building it on the first
// call) and prepends the ⚠️ staleness banner when files changed on disk are
// pending re-index — mirroring codegraph's connect-time reconciliation. A
// first build takes minutes on a large repository, so a handler waits for it
// at most `INDEX_WAIT_MS` and then answers that the index is still being
// built, while the build carries on.

import { tool } from "../../kernel/define.ts"
import { z } from "zod"

import { toolError, toolText } from "../../kernel/result.ts"
import { GRAPH_TRAVERSAL_MAX } from "../../../services/code-graph/graph.ts"
import {
  INDEX_WAIT_MS,
  stillBuildingReason,
  syncWithin,
} from "../../../services/code-graph/index-service.ts"
import type { CodeGraphIndex } from "../../../services/code-graph/index-service.ts"
import type { GraphNode } from "../../../services/code-graph/store.ts"

// Output bounds — mirror the file-ops/process tools' `{total, truncated, note}`
// contract so a large graph traversal or source body never dumps unbounded
// tokens into the model's context. Traversal arrays are row-capped; verbatim
// source bodies are byte-capped.
export const MAX_ROWS = 100
export const MAX_SOURCE_CHARS = 12_000

/** Compact node row (token-frugal). */
function row(node: GraphNode | null | undefined) {
  if (!node) return null
  return {
    id: node.id,
    kind: node.kind,
    name: node.name,
    qualified_name: node.qualified_name,
    file: node.file_path,
    line: node.start_line,
  }
}

/**
 * Cap a result array to {@link MAX_ROWS}. Returns the (possibly sliced) rows
 * alongside the true `total` and a `truncated` flag so the model is never
 * misled into thinking a capped list was complete.
 */
function capRows<T>(rows: T[], limit: number = MAX_ROWS) {
  if (rows.length <= limit) return { rows, total: rows.length, truncated: false }
  return { rows: rows.slice(0, limit), total: rows.length, truncated: true }
}

/**
 * Attach a capped row array to `payload` under `key`, plus `total`/`truncated`/
 * `note` fields when the list was clipped. Wraps the result with the staleness
 * banner so callers stay one-liners.
 */
function withCappedRows(
  resolver: CodeGraphIndex,
  payload: Record<string, unknown>,
  key: string,
  rows: unknown[],
  {
    limit = MAX_ROWS,
    hint,
    incomplete,
  }: { limit?: number; hint?: string; incomplete?: boolean | undefined } = {}
) {
  const { rows: shown, total, truncated } = capRows(rows, limit)
  const out: Record<string, unknown> = { ...payload, [key]: shown }
  if (truncated) {
    out.truncated = true
    out.totalExact = !incomplete
    out.total = total
    out.shown = shown.length
    out.note = incomplete
      ? "Traversal limited. Showing " +
        shown.length +
        " of at least " +
        total +
        " results. " +
        (hint ?? "")
      : `… showing first ${shown.length} of ${total}; ${total - shown.length} more not shown${
          hint ? ` (${hint})` : ""
        }.`
  }
  return withBanner(resolver, out)
}

/** Byte-cap a verbatim source body so a huge symbol can't flood the context. */
function capSource(text: unknown) {
  if (typeof text !== "string" || text.length <= MAX_SOURCE_CHARS) return text
  return `${text.slice(0, MAX_SOURCE_CHARS)}\n… (source truncated at ${MAX_SOURCE_CHARS} chars — use the read tool for the full body)`
}

/** Attach the staleness banner to a payload as a leading `warning` field. */
function withBanner<P extends object>(resolver: CodeGraphIndex, payload: P) {
  const banner = resolver.stalenessBanner()
  return banner ? { warning: banner, ...payload } : payload
}

/** Resolve `target` (a node id or qualified name) to a node, or throw. */
function resolveTarget(resolver: CodeGraphIndex, target: string): GraphNode {
  const node = resolver.getNode(target)
  if (!node)
    throw new Error(`no indexed symbol matches "${target}" (find it with retrieval_search first)`)
  return node
}

async function run(
  resolver: CodeGraphIndex,
  name: string,
  waitMs: number,
  fn: () => Promise<unknown>
) {
  try {
    if (!(await syncWithin(resolver, waitMs))) {
      let files = 0
      try {
        files = resolver.progress().files
      } catch {
        /* the count is only a progress hint */
      }
      return toolError(new Error(stillBuildingReason(files)), name)
    }
    return toolText(await fn())
  } catch (err) {
    return toolError(err, name)
  }
}

/** Build the code-graph tool set bound to a session resolver. */
export function createCodeGraphTools(
  resolver: CodeGraphIndex,
  { waitMs = INDEX_WAIT_MS }: { waitMs?: number } = {}
) {
  return [
    tool(
      "codegraph_status",
      "Report code-graph index health: indexed file/node/edge counts, language histogram, storage backend, and pending (changed-on-disk) files. Call first to confirm the graph is ready. The first call on a cold repository starts building the index; until it is built (minutes on a large repository), this and every codegraph tool answers that it is still being built, and later calls are fast.",
      {},
      async () =>
        run(resolver, "codegraph_status", waitMs, async () =>
          withBanner(resolver, resolver.status())
        )
    ),
    tool(
      "codegraph_node",
      "Fetch one indexed node (a symbol or a Markdown section) by id or qualified name: its kind, signature, docstring, location, and verbatim source. Ids come from retrieval_search code hits.",
      {
        target: z.string().min(1).describe("A node id (from search) or a qualified name."),
      },
      async (args) =>
        run(resolver, "codegraph_node", waitMs, async () => {
          const node = resolveTarget(resolver, args.target)
          return withBanner(resolver, {
            ...row(node),
            signature: node.signature,
            docstring: node.docstring,
            visibility: node.visibility,
            is_exported: !!node.is_exported,
            is_async: !!node.is_async,
            end_line: node.end_line,
            source: capSource(resolver.snippetFor(node)),
          })
        })
    ),
    tool(
      "codegraph_callers",
      "Who calls/references a symbol (transitive). Pass a node id or qualified name.",
      {
        target: z.string().min(1).describe("Node id or qualified name."),
        depth: z.number().int().min(1).max(8).default(3).describe("Traversal depth."),
      },
      async (args) =>
        run(resolver, "codegraph_callers", waitMs, async () => {
          const node = resolveTarget(resolver, args.target)
          const reached = resolver.callers(node.id, args.depth)
          const callers = reached.map((r) => ({ ...row(r.node), distance: r.distance }))
          return withCappedRows(resolver, { target: node.qualified_name }, "callers", callers, {
            incomplete: reached.incomplete,
            hint: "lower depth or inspect specific callers",
          })
        })
    ),
    tool(
      "codegraph_callees",
      "What a symbol calls/references (transitive). Pass a node id or qualified name.",
      {
        target: z.string().min(1).describe("Node id or qualified name."),
        depth: z.number().int().min(1).max(8).default(3).describe("Traversal depth."),
      },
      async (args) =>
        run(resolver, "codegraph_callees", waitMs, async () => {
          const node = resolveTarget(resolver, args.target)
          const reached = resolver.callees(node.id, args.depth)
          const callees = reached.map((r) => ({ ...row(r.node), distance: r.distance }))
          return withCappedRows(resolver, { target: node.qualified_name }, "callees", callees, {
            incomplete: reached.incomplete,
            hint: "lower depth or inspect specific callees",
          })
        })
    ),
    tool(
      "codegraph_impact",
      "Blast radius: everything that transitively depends on a symbol (callers + importers + subclasses). Use before changing a symbol.",
      {
        target: z.string().min(1).describe("Node id or qualified name."),
        depth: z.number().int().min(1).max(8).default(4).describe("Traversal depth."),
      },
      async (args) =>
        run(resolver, "codegraph_impact", waitMs, async () => {
          const node = resolveTarget(resolver, args.target)
          const reached = resolver.impact(node.id, args.depth)
          const impacted = reached.map((r) => ({ ...row(r.node), distance: r.distance }))
          const traversalSaturated = reached.incomplete === true
          return withCappedRows(
            resolver,
            {
              target: node.qualified_name,
              impactCount: reached.length,
              impactCountExact: !traversalSaturated,
              ...(traversalSaturated
                ? {
                    impactCountNote: `traversal stopped at the ${GRAPH_TRAVERSAL_MAX}-node cap — the true blast radius is at least this large and probably larger; lower depth to narrow it, or treat this change as wide-reaching`,
                  }
                : {}),
            },
            "impacted",
            impacted,
            { incomplete: traversalSaturated, hint: "lower depth to focus the blast radius" }
          )
        })
    ),
    tool(
      "codegraph_files",
      "List the indexed files (source and Markdown) with their per-file node counts, language, and any extraction errors.",
      {},
      async () =>
        run(resolver, "codegraph_files", waitMs, async () => {
          const files = resolver.files().map((f) => ({
            path: f.path,
            language: f.language,
            symbols: f.node_count,
            errors: f.errors ? JSON.parse(f.errors) : undefined,
          }))
          return withCappedRows(resolver, {}, "files", files, {
            hint: "use retrieval_search to find symbols and sections instead of listing all files",
          })
        })
    ),
  ]
}

export { CODE_GRAPH_TOOL_NAMES } from "./names.ts"
