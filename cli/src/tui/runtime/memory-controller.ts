/**
 * `/memory` and `/remember` for the TUI.
 *
 * The writes used to call `createMemory` and `hardDeleteMemory` straight from
 * `lib/db/memories`, which meant the CLI was the one surface with no PII gate,
 * no agent policy, no consolidator (so no dedupe or supersede), no evidence, no
 * audit row and no vector upsert. They now go through the same canonical funnel
 * the desktop uses.
 *
 * `/remember` pins `scope: "global"` on purpose. The shared resolver's fallback
 * ladder would otherwise land a CLI capture in the active workspace, which is a
 * silent relocation of where CLI memories have always lived.
 *
 * Recall is still listing rather than similarity search here, but the reason is
 * now read from the runtime instead of asserted: on a non-Tauri host the native
 * vector provider is gated, so the honest answer is keyword-only.
 */
import { BM25Index } from "@cognia/rag/hybrid-search"
import { getMemory, listMemories } from "@/lib/db/memories"
import { getSettings } from "@/lib/db/settings"
import { manageMemory } from "@/lib/memory/control-plane/manage"
import {
  describeMemoryRetrievalMode,
  type MemoryRetrievalMode,
} from "@/lib/memory/runtime/build-deps"
import { rememberFact, type RememberFactResult } from "@/lib/memory/write/remember-fact"
import { resolveMemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"

import { ensureDbOf, openStoreForSaving, truncate } from "./shared"
import type { CliLocale } from "../i18n"
import type { TuiAction } from "../state/types"

export interface MemoryDeps {
  /** Suppress late results and new work after the runtime request is cancelled. */
  signal?: AbortSignal
  dispatch: (action: TuiAction) => void
  locale?: CliLocale
  ensureDb?: () => Promise<unknown>
  list?: () => Promise<Memory[]>
  get?: (id: string) => Promise<Memory | undefined>
  /** Persist a new memory. Defaults to the canonical explicit-capture funnel. */
  add?: (text: string) => Promise<RememberFactResult>
  /** Delete a memory by id. Defaults to the audited control-plane delete. */
  remove?: (id: string) => Promise<{ ok: boolean; reason?: string }>
  /** What recall would actually do on this host. */
  describeMode?: () => Promise<MemoryRetrievalMode>
}

async function defaultDescribeMode(): Promise<MemoryRetrievalMode> {
  const settings = await getSettings().catch(() => undefined)
  return describeMemoryRetrievalMode(resolveMemoryConfig(settings?.memory))
}

/** One sentence naming the recall mode, and why, without inventing a reason. */
function describeRecall(mode: MemoryRetrievalMode): string {
  if (mode.kind === "off") {
    return mode.reason === "temporary"
      ? "Memory is paused by temporary mode. Showing what is already stored."
      : "Long-term memory is turned off. Showing what is already stored."
  }
  if (mode.kind === "hybrid") {
    return `Hybrid recall is available via ${mode.provider}. Showing stored memories.`
  }
  const why: Record<typeof mode.reason, string> = {
    hybrid_disabled: "hybrid recall is turned off",
    no_backend: "no embedding or vector backend is reachable from the CLI",
    store_unsupported: "the configured vector store cannot search by embedding",
    cloud_blocked: "cloud embedding is not permitted",
  }
  return `Recall is keyword-only because ${why[mode.reason]}. Showing stored memories.`
}

export async function memoryList(deps: MemoryDeps): Promise<void> {
  await ensureDbOf(deps)()
  if (deps.signal?.aborted) return
  const rows = await (deps.list ?? (() => listMemories()))()
  if (deps.signal?.aborted) return
  if (rows.length === 0) {
    deps.dispatch({ type: "NOTICE", message: "No memories stored." })
    return
  }
  const mode = await (deps.describeMode ?? defaultDescribeMode)().catch(() => null)
  if (deps.signal?.aborted) return
  deps.dispatch({
    type: "NOTICE",
    message: mode
      ? describeRecall(mode)
      : "Could not determine recall mode. Showing stored memories.",
  })
  deps.dispatch({
    type: "OVERLAY_OPEN",
    overlay: {
      kind: "select",
      title: "Stored memories",
      items: rows.map((m) => ({ id: m.id, label: truncate(m.text), hint: m.type })),
      index: 0,
      onSelectCommand: "memory show",
    },
  })
}

export async function memoryShow(id: string, deps: MemoryDeps): Promise<void> {
  await ensureDbOf(deps)()
  if (deps.signal?.aborted) return
  const memory = await (deps.get ?? getMemory)(id)
  if (deps.signal?.aborted) return
  if (!memory) {
    deps.dispatch({ type: "NOTICE", message: `Memory ${id} not found.` })
    return
  }
  deps.dispatch({ type: "NOTICE", message: `[${memory.type}] ${memory.text}` })
}

/** Copy for each way the canonical funnel can refuse a deliberate capture. */
const ADD_REFUSAL: Record<string, string> = {
  disabled: "Long-term memory is turned off, so nothing was saved.",
  temporary: "Temporary mode is on, so nothing was saved.",
  pii: "That looks like it contains sensitive data, so it was not saved.",
  denied: "This agent is not allowed to write memory in that scope.",
  unavailable: "The memory store is unavailable right now.",
  failed: "Something went wrong saving that to memory.",
}

/**
 * Save a user-captured fact to long-term memory (`/remember`, `/memory add`).
 * Provenance is `explicit`, the same trust class the desktop capture uses, so
 * the fact may become a procedural rule.
 */
/**
 * Offline BM25 token search over stored memories — zero network calls, backed
 * by `@cognia/rag`'s `BM25Index` and multilingual CJK bigram tokenizer.
 */
export function searchMemoriesOffline(
  query: string,
  rows: readonly Memory[],
  limit = 10
): Memory[] {
  if (rows.length === 0 || limit <= 0) return []
  const index = new BM25Index()
  rows.forEach((row, i) => {
    index.addDocument(String(i), `${row.text} ${row.type ?? ""}`)
  })
  return index
    .search(query, limit)
    .map((hit) => rows[Number(hit.id)])
    .filter((row): row is Memory => row !== undefined)
}

/** `/memory search <query>` — offline keyword/BM25 recall over stored memories. */
export async function memorySearch(query: string, deps: MemoryDeps): Promise<void> {
  const q = query.trim()
  if (!q) {
    deps.dispatch({ type: "NOTICE", message: "Usage: /memory search <query>" })
    return
  }
  await ensureDbOf(deps)()
  if (deps.signal?.aborted) return
  const rows = await (deps.list ?? (() => listMemories()))()
  if (deps.signal?.aborted) return
  const hits = searchMemoriesOffline(q, rows)
  if (hits.length === 0) {
    deps.dispatch({ type: "NOTICE", message: `No memories matching "${q}".` })
    return
  }
  deps.dispatch({
    type: "OVERLAY_OPEN",
    overlay: {
      kind: "select",
      title: `Memories matching "${truncate(q, 32)}" (${hits.length})`,
      items: hits.map((m) => ({ id: m.id, label: truncate(m.text), hint: m.type })),
      index: 0,
      onSelectCommand: "memory show",
    },
  })
}

export async function memoryAdd(text: string, deps: MemoryDeps): Promise<void> {
  if (deps.signal?.aborted) return
  let body = text.trim()
  // Support `--scope project|global` prefix.
  let scope: "global" | "project" = "global"
  const scopeMatch = body.match(/^--scope(?:=|\s+)(project|global)\s+([\s\S]+)$/i)
  if (scopeMatch) {
    scope = scopeMatch[1].toLowerCase() === "project" ? "project" : "global"
    body = scopeMatch[2].trim()
  }
  if (!body) {
    deps.dispatch({ type: "NOTICE", message: "Usage: /remember [--scope project|global] <text>" })
    return
  }
  if (!(await openStoreForSaving(deps))) return
  if (deps.signal?.aborted) return
  const add =
    deps.add ??
    ((t: string) =>
      rememberFact({
        text: t,
        scope: scope === "project" ? "workspace" : "global",
      }))
  const result = await add(body)
  if (!result.ok) {
    deps.dispatch({
      type: "NOTICE",
      message: ADD_REFUSAL[result.reason] ?? "Something went wrong saving that to memory.",
    })
    return
  }
  deps.dispatch({
    type: "NOTICE",
    message:
      scope === "project"
        ? `Remembered (project): ${truncate(body)}`
        : `Remembered: ${truncate(body)}`,
  })
}

/** Delete a stored memory by id (`/memory delete <id>`). */
export async function memoryDelete(id: string, deps: MemoryDeps): Promise<void> {
  if (deps.signal?.aborted) return
  const key = id.trim()
  if (!key) {
    deps.dispatch({ type: "NOTICE", message: "Usage: /memory delete <id>" })
    return
  }
  if (!(await openStoreForSaving(deps))) return
  if (deps.signal?.aborted) return
  const get = deps.get ?? getMemory
  const existing = await get(key)
  if (deps.signal?.aborted) return
  if (!existing) {
    deps.dispatch({ type: "NOTICE", message: `Memory ${key} not found.` })
    return
  }
  const remove = deps.remove ?? ((target: string) => manageMemory({ kind: "delete", id: target }))
  const result = await remove(key)
  if (!result.ok) {
    deps.dispatch({
      type: "NOTICE",
      message: `Could not delete memory ${key} (${result.reason ?? "failed"}).`,
    })
    return
  }
  deps.dispatch({ type: "NOTICE", message: `Deleted memory ${key}.` })
}
