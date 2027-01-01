/**
 * The page envelope and the long-running operation document (ADR-0175).
 *
 * A paging command takes `pageSize` and `pageToken` and answers
 * `{items, nextPageToken}`. The token is opaque: it is whatever the Host
 * issued, handed back unchanged. A command the Host's durable ledger is still
 * running answers 202 with an `Operation`, and `GET /api/operations/{id}`
 * answers the same document until `done`.
 */

import type { Problem } from "./companion-problem"

export interface PageRequest {
  pageSize?: number
  /** Whatever the previous page's `nextPageToken` was. */
  pageToken?: string
}

export interface Page<T> {
  items: T[]
  /** Present exactly when another page exists. */
  nextPageToken?: string
}

export interface OperationMetadata {
  /** Unix seconds. */
  createdAt: number
  /** Unix seconds. */
  updatedAt: number
  requestId?: string
}

export interface Operation<T = unknown> {
  id: string
  /** False while the Host's ledger may still change the outcome. */
  done: boolean
  /** The ledger's own state word. Branch on `done`, `error` and `result`. */
  status: string
  error?: Problem
  result?: T
  metadata: OperationMetadata
}

export function isPage(value: unknown): value is Page<unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    Array.isArray((value as { items?: unknown }).items) &&
    ("nextPageToken" in (value as object)
      ? typeof (value as { nextPageToken?: unknown }).nextPageToken === "string"
      : true)
  )
}

export function isOperation(value: unknown): value is Operation {
  if (value === null || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === "string" &&
    typeof candidate.done === "boolean" &&
    typeof candidate.status === "string" &&
    candidate.metadata !== null &&
    typeof candidate.metadata === "object"
  )
}

/** The Host accepted this command earlier and has no outcome for it yet. */
export function isRunningOperation(value: unknown): value is Operation {
  return isOperation(value) && !value.done
}

interface WalkLimits {
  maxItems?: number
  maxPages?: number
}

/** What a walk read, and why it stopped when that was not the end. */
export interface PageWalk<T> {
  items: T[]
  stoppedAt?: "item limit" | "page limit" | "repeated page token"
}

/**
 * Walk a paged command to its end. `fetchPage` receives the token of the page
 * to read (undefined for the first). `maxItems` bounds the walk so a caller
 * that only ever wanted "the first few hundred" cannot drain an unbounded
 * collection by accident; `stoppedAt` then says that there is more.
 */
export async function walkPages<T>(
  fetchPage: (pageToken: string | undefined) => Promise<Page<T>>,
  options: WalkLimits = {}
): Promise<PageWalk<T>> {
  const maxItems = options.maxItems ?? Number.POSITIVE_INFINITY
  const maxPages = options.maxPages ?? 100
  const items: T[] = []
  const seenTokens = new Set<string>()
  let token: string | undefined
  for (let pages = 0; pages < maxPages; pages += 1) {
    const page = await fetchPage(token)
    items.push(...page.items)
    const isLast = page.nextPageToken === undefined
    if (items.length > maxItems || (items.length === maxItems && !isLast)) {
      return { items: items.slice(0, maxItems), stoppedAt: "item limit" }
    }
    if (isLast) return { items }
    if (seenTokens.has(page.nextPageToken!)) return { items, stoppedAt: "repeated page token" }
    seenTokens.add(page.nextPageToken!)
    token = page.nextPageToken
  }
  return { items, stoppedAt: "page limit" }
}

/** {@link walkPages} for a caller that wants the items alone, or all of them or none. */
export async function collectPages<T>(
  fetchPage: (pageToken: string | undefined) => Promise<Page<T>>,
  options: WalkLimits & { requireComplete?: boolean } = {}
): Promise<T[]> {
  const { items, stoppedAt } = await walkPages(fetchPage, options)
  if (options.requireComplete && stoppedAt) {
    throw new Error(
      `Incomplete collection: ${stoppedAt}${stoppedAt.endsWith("limit") ? " reached" : ""}`
    )
  }
  return items
}
