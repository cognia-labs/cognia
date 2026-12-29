/**
 * The code domain's search backend (ADR-0115 §12, §4.6): one full-text query
 * over a session's Code Graph index, symbols and Markdown sections together.
 *
 * The index lives where the files are, so the search runs there too:
 *
 * - **Desktop.** The renderer asks the sidecar with the feature call
 *   `code-graph-search`; the sidecar opens (or reuses) the repository's index.
 * - **CLI and headless Host.** The process has the files and the index
 *   itself: its bootstrap installs the in-process search with
 *   {@link setCodeSearchBackend} (`cli/src/runtime/code-search-backend.ts`).
 * - **Web and mobile.** No index; the code domain reports itself unavailable.
 *
 * Either way the answer is the sidecar's `CodeSearchResult`; a failure is an
 * `unavailable` result with its reason, never a throw (an abort still throws).
 */

import type { CodeGraphSearchRequest } from "@cognia/agent-config-types"
import { isTauri } from "@/lib/platform/detect"
import type { RetrievalCodeFilter } from "@/types/modules/ports/retrieval-domain"
import type { CodeSearchResult } from "../../sidecar/src/services/code-graph/index.ts"

export type {
  CodeSearchHit,
  CodeSearchResult,
} from "../../sidecar/src/services/code-graph/index.ts"

/** What a backend is asked: the feature call's request, limited to some of the code. */
export type CodeSearchRequest = CodeGraphSearchRequest & { filter?: RetrievalCodeFilter }

export type CodeSearchBackend = (
  request: CodeSearchRequest,
  signal?: AbortSignal
) => Promise<CodeSearchResult>

/** Reported where the app has no code index (the browser build, the phone). */
export const NO_CODE_INDEX_HERE =
  "this app has no code index here: code search runs on the desktop app, the CLI or a Host"

let installed: CodeSearchBackend | undefined

/** Install the host's in-process code search (CLI, headless Host); `undefined` removes it. */
export function setCodeSearchBackend(backend: CodeSearchBackend | undefined): void {
  installed = backend
}

/** The reason given when the backend itself fails (not an `unavailable` answer). */
export const CODE_SEARCH_FAILED = "the code search failed"

const sidecarBackend: CodeSearchBackend = async (request, signal) => {
  const { defaultClient } = await import("@/lib/ai/agent/execution/sidecar-feature-client")
  return (await defaultClient.requestResult(
    { operation: "code-graph-search", credentials: {}, codeGraphSearch: request },
    signal
  )) as CodeSearchResult
}

function isResult(value: unknown): value is CodeSearchResult {
  if (!value || typeof value !== "object") return false
  const result = value as { status?: unknown; hits?: unknown; notes?: unknown; reason?: unknown }
  return result.status === "ok"
    ? Array.isArray(result.hits) && Array.isArray(result.notes)
    : result.status === "unavailable" && typeof result.reason === "string"
}

/** Search the code index of the session at `request.cwd`. */
export async function searchCodeIndex(
  request: CodeSearchRequest,
  signal?: AbortSignal
): Promise<CodeSearchResult> {
  const backend = installed ?? (isTauri() ? sidecarBackend : undefined)
  if (!backend) return { status: "unavailable", reason: NO_CODE_INDEX_HERE }
  signal?.throwIfAborted()
  try {
    const result = await backend(request, signal)
    if (!isResult(result)) return { status: "unavailable", reason: "malformed code search answer" }
    return result
  } catch (error) {
    if (signal?.aborted) throw error
    // The reason reaches the model; a transport or load fault's own text
    // (paths, stack details) does not.
    return { status: "unavailable", reason: CODE_SEARCH_FAILED }
  }
}
