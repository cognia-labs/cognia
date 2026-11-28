/**
 * Host-owned cloud-document comment model shared across Feishu, Google Workspace,
 * the dock document panel, and built-in agent tools.
 *
 * Kept on the Host side (rather than `packages/plugin-contract/`) so built-in
 * providers can ship structured threads, anchor precision/staleness, and
 * separate body/comment partial-success receipts without breaking plugin ABI pins.
 */

import type { DocsProviderCallOptions } from "./types"

export type RemoteDocCommentStatus = "open" | "resolved"

export type RemoteDocCommentAnchorKind =
  "whole" | "block" | "embedded" | "text-range" | "cell-range"

/**
 * Distinguishes exact structural anchors from parent-level embedded blocks and
 * quote-only inference so the UI never mislabels a weak match as exact.
 */
export type RemoteDocCommentAnchorPrecision = "exact" | "embedded-parent" | "quote-only" | "whole"

export type RemoteDocCommentAnchorState = "active" | "stale" | "deleted"

export interface RemoteDocCommentAnchor {
  kind: RemoteDocCommentAnchorKind
  precision: RemoteDocCommentAnchorPrecision
  state: RemoteDocCommentAnchorState
  quote?: string
  anchorId?: string
  blockId?: string
  parentType?: string
  parentToken?: string
  tabId?: string
  tabTitle?: string
  segmentId?: string
  startIndex?: number
  endIndex?: number
  sheetId?: number
  sheetTitle?: string
  a1Range?: string
  label?: string
}

export interface RemoteDocCommentReply {
  id: string
  authorId?: string
  authorName?: string
  content: string
  createdAtMs?: number
  updatedAtMs?: number
  action?: "resolve" | "reopen"
}

export interface RemoteDocCommentThread {
  id: string
  status: RemoteDocCommentStatus
  isWhole: boolean
  authorId?: string
  authorName?: string
  content: string
  createdAtMs?: number
  updatedAtMs?: number
  anchor: RemoteDocCommentAnchor
  replies: readonly RemoteDocCommentReply[]
  /** False when the remote platform forbids replying (e.g. Feishu whole-doc or solved comments). */
  canReply: boolean
  sourceUrl?: string
}

export interface RemoteDocCommentsCapabilities {
  canRead: boolean
  canCreate: boolean
  canReply: boolean
  canResolve: boolean
  canSuggest: boolean
  /** True when the bound account only holds read scopes and needs re-authorization to write. */
  writeScopeMissing?: boolean
  anchorPrecision: "block" | "text-range" | "cell-range" | "quote-only"
}

export interface RemoteDocCommentsResult {
  documentRevision?: string
  sourceUrl?: string
  fetchedAt: number
  threads: readonly RemoteDocCommentThread[]
  capabilities: RemoteDocCommentsCapabilities
  hasMore?: boolean
  nextPageToken?: string
}

export type RemoteDocCommentUpdateState =
  "NO_UPDATES_REQUESTED" | "ALL_SAVED" | "ALL_FAILED_UNKNOWN_REASON"

/**
 * Dual-status receipt for comment writes and mixed body+comment mutations
 * (such as Google Docs/Sheets `batchUpdate` where body changes may succeed
 * while `commentUpdateState` reports `ALL_FAILED_UNKNOWN_REASON`).
 */
export interface RemoteDocCommentMutationReceipt {
  operation: "create-comment" | "reply" | "resolve" | "reopen" | "suggest-edit"
  commentId?: string
  replyId?: string
  documentRevision?: string
  bodyStatus: "not-requested" | "applied" | "failed"
  commentStatus: "not-requested" | "applied" | "failed"
  commentUpdateState?: RemoteDocCommentUpdateState
  partialSuccess: boolean
  warning?: string
}

export interface DocsProviderListCommentsOptions extends DocsProviderCallOptions {
  status?: "all" | "open" | "resolved"
  pageSize?: number
  pageToken?: string
}

export interface RemoteDocCreateCommentInput {
  content: string
  /** Optional Feishu docx block ID (or sheet/bitable locator). */
  blockId?: string
  /** Optional Google Docs tab/segment UTF-16 anchor range. */
  range?: {
    startIndex: number
    endIndex: number
    tabId?: string
    segmentId?: string
  }
  /** Optional Google Sheets zero-based grid coordinate. */
  cell?: {
    sheetId: number
    rowIndex: number
    columnIndex: number
  }
}

export interface RemoteDocReplyCommentInput {
  commentId: string
  content: string
  assigneeEmail?: string
}

export interface RemoteDocResolveCommentInput {
  commentId: string
  resolved: boolean
  /** Optional closing/reopening note (supported by Google Docs/Sheets). */
  content?: string
}

export interface RemoteDocSuggestEditInput {
  startIndex: number
  endIndex?: number
  insertText?: string
  tabId?: string
  segmentId?: string
  /** Optional accompanying comment anchored to the edited range. */
  commentContent?: string
}

export interface SnapshotAnchorMatch {
  found: boolean
  strategy: "quote" | "cell-sheet" | "none"
  excerpt?: string
  matchText?: string
  lineNumber?: number
}

const VALID_GOOGLE_UPDATE_STATES = new Set<RemoteDocCommentUpdateState>([
  "NO_UPDATES_REQUESTED",
  "ALL_SAVED",
  "ALL_FAILED_UNKNOWN_REASON",
])

export function normalizeGoogleCommentUpdateState(
  raw: unknown
): RemoteDocCommentUpdateState | undefined {
  return typeof raw === "string" &&
    VALID_GOOGLE_UPDATE_STATES.has(raw as RemoteDocCommentUpdateState)
    ? (raw as RemoteDocCommentUpdateState)
    : undefined
}

/**
 * Build a dual-status receipt from a Google `batchUpdate` response so callers
 * and the UI always render body changes and comment saves independently.
 */
export function buildGoogleMutationReceipt(input: {
  operation: RemoteDocCommentMutationReceipt["operation"]
  bodyRequested: boolean
  commentRequested: boolean
  commentUpdateState?: unknown
  commentId?: string
  replyId?: string
  documentRevision?: string
}): RemoteDocCommentMutationReceipt {
  const state = normalizeGoogleCommentUpdateState(input.commentUpdateState)
  const bodyStatus: RemoteDocCommentMutationReceipt["bodyStatus"] = input.bodyRequested
    ? "applied"
    : "not-requested"
  const commentStatus: RemoteDocCommentMutationReceipt["commentStatus"] = !input.commentRequested
    ? "not-requested"
    : state === "ALL_FAILED_UNKNOWN_REASON"
      ? "failed"
      : "applied"
  const partialSuccess = bodyStatus === "applied" && commentStatus === "failed"
  const warning =
    commentStatus === "failed"
      ? partialSuccess
        ? "Document edit was applied, but the accompanying comment update failed (ALL_FAILED_UNKNOWN_REASON)."
        : "Google reported that the comment update did not save (ALL_FAILED_UNKNOWN_REASON)."
      : undefined
  return {
    operation: input.operation,
    ...(input.commentId ? { commentId: input.commentId } : {}),
    ...(input.replyId ? { replyId: input.replyId } : {}),
    ...(input.documentRevision ? { documentRevision: input.documentRevision } : {}),
    bodyStatus,
    commentStatus,
    ...(state ? { commentUpdateState: state } : {}),
    partialSuccess,
    ...(warning ? { warning } : {}),
  }
}

/**
 * Locate a comment's context inside a snapshot body so clicking an anchor in
 * the Comments tab can jump into the Snapshot view with highlighted context.
 */
export function findAnchorMatchInSnapshot(
  anchor: RemoteDocCommentAnchor,
  snapshotText: string,
  format: "markdown" | "text" | "csv"
): SnapshotAnchorMatch {
  if (!snapshotText.trim()) return { found: false, strategy: "none" }
  const quote = anchor.quote?.trim()
  if (quote) {
    const exactIndex = snapshotText.indexOf(quote)
    const index =
      exactIndex >= 0 ? exactIndex : snapshotText.toLowerCase().indexOf(quote.toLowerCase())
    if (index >= 0) {
      const start = Math.max(0, index - 80)
      const end = Math.min(snapshotText.length, index + quote.length + 80)
      const prefix = start > 0 ? "…" : ""
      const suffix = end < snapshotText.length ? "…" : ""
      const lineNumber = snapshotText.slice(0, index).split("\n").length
      return {
        found: true,
        strategy: "quote",
        matchText: snapshotText.slice(index, index + quote.length),
        excerpt: `${prefix}${snapshotText.slice(start, end).trim()}${suffix}`,
        lineNumber,
      }
    }
  }
  if (format === "csv" && anchor.sheetTitle) {
    const heading = `## ${anchor.sheetTitle}`
    const index = snapshotText.indexOf(heading)
    if (index >= 0) {
      const end = Math.min(snapshotText.length, index + 200)
      const suffix = end < snapshotText.length ? "…" : ""
      const lineNumber = snapshotText.slice(0, index).split("\n").length
      return {
        found: true,
        strategy: "cell-sheet",
        matchText: anchor.a1Range ? `${anchor.sheetTitle}!${anchor.a1Range}` : anchor.sheetTitle,
        excerpt: `${snapshotText.slice(index, end).trim()}${suffix}`,
        lineNumber,
      }
    }
  }
  return { found: false, strategy: "none" }
}
