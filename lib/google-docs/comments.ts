/**
 * Google Docs & Sheets structured comments, anchors, and Docs suggestion-mode
 * REST client (GA 2026-09-30).
 *
 * Docs API:
 *   - Read:  GET  https://docs.googleapis.com/v1/documents/{id}
 *                 ?includeTabsContent=true&suggestionsViewMode=SUGGESTIONS_INLINE
 *                 &commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED
 *   - Write: POST https://docs.googleapis.com/v1/documents/{id}:batchUpdate
 *                 (`insertComment`, `addCommentReply`, and `writeControl.writeMode = "SUGGEST"`)
 *
 * Sheets API:
 *   - Read:  GET  https://sheets.googleapis.com/v4/spreadsheets/{id}
 *                 ?commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED&fields=...
 *   - Write: POST https://sheets.googleapis.com/v4/spreadsheets/{id}:batchUpdate
 *                 (`insertComment`, `addCommentReply`)
 *
 * Every write returns a `RemoteDocCommentMutationReceipt` via
 * `buildGoogleMutationReceipt`, preserving `commentUpdateState` so mixed
 * body+comment updates that partially succeed (`ALL_FAILED_UNKNOWN_REASON`)
 * report both statuses independently.
 */

import { columnLetters } from "@/lib/docs-providers/a1"
import {
  buildGoogleMutationReceipt,
  DocsProviderError,
  type RemoteDocCommentAnchor,
  type RemoteDocCommentMutationReceipt,
  type RemoteDocCommentReply,
  type RemoteDocCommentsCapabilities,
  type RemoteDocCommentsResult,
  type RemoteDocCommentThread,
  type RemoteDocCreateCommentInput,
  type RemoteDocReplyCommentInput,
  type RemoteDocResolveCommentInput,
  type RemoteDocSuggestEditInput,
} from "@/lib/docs-providers/types"
import { callGoogleJson, DOCS_API, postGoogleJson, SHEETS_API, type GoogleApiContext } from "./api"
import { hasGoogleDocsWriteScope } from "./config"

export interface GoogleCommentsReadOptions {
  sourceUrl?: string
  status?: "all" | "open" | "resolved"
  scopes?: readonly string[]
}

interface GoogleAuthor {
  displayName?: string
  emailAddress?: string
  personId?: string
}

interface GoogleCommentPost {
  postId?: string
  replyId?: string
  id?: string
  content?: string
  plainTextContent?: string
  author?: GoogleAuthor
  createTime?: string
  updateTime?: string
  commentAction?: string
}

interface GoogleRawComment {
  commentId?: string
  id?: string
  anchorId?: string
  status?: string
  resolved?: boolean
  plainTextQuote?: string
  quotedFileContent?: { value?: string }
  headPost?: GoogleCommentPost
  posts?: GoogleCommentPost[]
  replies?: GoogleCommentPost[]
  content?: string
  author?: GoogleAuthor
  createTime?: string
  updateTime?: string
}

interface GoogleDocTextRange {
  startIndex?: number
  endIndex?: number
  segmentId?: string
  tabId?: string
}

interface GoogleDocCommentAnchorEntry {
  anchorId?: string
  ranges?: GoogleDocTextRange[]
  range?: GoogleDocTextRange
}

interface GoogleDocTab {
  tabProperties?: {
    tabId?: string
    title?: string
  }
  documentTab?: {
    commentAnchors?: Record<string, GoogleDocCommentAnchorEntry> | GoogleDocCommentAnchorEntry[]
  }
  childTabs?: GoogleDocTab[]
}

interface GoogleDocWithCommentsResponse {
  documentId?: string
  revisionId?: string
  tabs?: GoogleDocTab[]
  comments?: GoogleRawComment[]
}

interface GoogleGridRange {
  sheetId?: number
  startRowIndex?: number
  endRowIndex?: number
  startColumnIndex?: number
  endColumnIndex?: number
}

interface GoogleSheetCommentAnchorEntry {
  anchorId?: string
  range?: GoogleGridRange
  ranges?: GoogleGridRange[]
  location?: {
    sheetId?: number
    rowIndex?: number
    columnIndex?: number
  }
}

interface GoogleSheetWithCommentsResponse {
  spreadsheetId?: string
  properties?: { title?: string }
  comments?: GoogleRawComment[]
  sheets?: Array<{
    properties?: {
      sheetId?: number
      title?: string
    }
    commentAnchors?: Record<string, GoogleSheetCommentAnchorEntry> | GoogleSheetCommentAnchorEntry[]
  }>
}

interface GoogleBatchUpdateResponse {
  documentId?: string
  spreadsheetId?: string
  writeControl?: { requiredRevisionId?: string }
  commentUpdateState?: string
  replies?: Array<{
    insertComment?: { commentId?: string; id?: string }
    addCommentReply?: { replyId?: string; postId?: string; id?: string }
  }>
}

function parseIsoMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : undefined
}

function postText(post: GoogleCommentPost | undefined): string {
  return (post?.plainTextContent ?? post?.content ?? "").trim()
}

function normalizeAction(raw: string | undefined): "resolve" | "reopen" | undefined {
  if (!raw) return undefined
  const upper = raw.toUpperCase()
  if (upper === "RESOLVE") return "resolve"
  if (upper === "REOPEN") return "reopen"
  return undefined
}

function normalizeReplies(comment: GoogleRawComment): {
  head?: GoogleCommentPost
  replies: RemoteDocCommentReply[]
} {
  const head = comment.headPost ?? comment.posts?.[0]
  const rawReplies =
    comment.replies ?? (comment.headPost ? comment.posts : comment.posts?.slice(1)) ?? []
  const replies: RemoteDocCommentReply[] = []
  rawReplies.forEach((entry, index) => {
    const id = entry.replyId ?? entry.postId ?? entry.id ?? `reply-${index + 1}`
    const createdAtMs = parseIsoMs(entry.createTime)
    const updatedAtMs = parseIsoMs(entry.updateTime)
    const action = normalizeAction(entry.commentAction)
    const authorId = entry.author?.personId ?? entry.author?.emailAddress
    const authorName = entry.author?.displayName ?? entry.author?.emailAddress
    replies.push({
      id,
      ...(authorId ? { authorId } : {}),
      ...(authorName ? { authorName } : {}),
      content: postText(entry),
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      ...(action ? { action } : {}),
    })
  })
  return { head, replies }
}

function collectDocAnchors(
  tabs: readonly GoogleDocTab[] | undefined,
  out: Map<string, { tabId?: string; tabTitle?: string; range?: GoogleDocTextRange }>
): void {
  for (const tab of tabs ?? []) {
    const tabId = tab.tabProperties?.tabId
    const tabTitle = tab.tabProperties?.title
    const anchors = tab.documentTab?.commentAnchors
    if (Array.isArray(anchors)) {
      for (const entry of anchors) {
        const anchorId = entry.anchorId?.trim()
        if (!anchorId) continue
        out.set(anchorId, { tabId, tabTitle, range: entry.ranges?.[0] ?? entry.range })
      }
    } else if (anchors && typeof anchors === "object") {
      for (const [key, entry] of Object.entries(anchors)) {
        const anchorId = entry?.anchorId?.trim() || key.trim()
        if (!anchorId) continue
        out.set(anchorId, { tabId, tabTitle, range: entry?.ranges?.[0] ?? entry?.range })
      }
    }
    if (tab.childTabs?.length) {
      collectDocAnchors(tab.childTabs, out)
    }
  }
}

export function gridRangeToA1(range: GoogleGridRange): string | undefined {
  const startRow = range.startRowIndex
  const startCol = range.startColumnIndex
  if (typeof startRow !== "number" || typeof startCol !== "number") return undefined
  const endRow =
    typeof range.endRowIndex === "number" && range.endRowIndex > startRow
      ? range.endRowIndex - 1
      : startRow
  const endCol =
    typeof range.endColumnIndex === "number" && range.endColumnIndex > startCol
      ? range.endColumnIndex - 1
      : startCol
  const startCell = `${columnLetters(startCol + 1)}${startRow + 1}`
  const endCell = `${columnLetters(endCol + 1)}${endRow + 1}`
  return startCell === endCell ? startCell : `${startCell}:${endCell}`
}

function googleCommentsCapabilities(
  kind: "doc" | "sheet",
  scopes?: readonly string[]
): RemoteDocCommentsCapabilities {
  const canWrite = scopes ? hasGoogleDocsWriteScope(scopes, kind) : false
  return {
    canRead: true,
    canCreate: canWrite,
    canReply: canWrite,
    canResolve: canWrite,
    canSuggest: kind === "doc" && canWrite,
    writeScopeMissing: !canWrite,
    anchorPrecision: kind === "doc" ? "text-range" : "cell-range",
  }
}

function buildThreadFromGoogleComment(
  comment: GoogleRawComment,
  anchor: RemoteDocCommentAnchor,
  sourceUrl?: string
): RemoteDocCommentThread | null {
  const id = (comment.commentId ?? comment.id)?.trim()
  if (!id) return null
  const isResolved = comment.resolved === true || comment.status?.toUpperCase() === "RESOLVED"
  const { head, replies } = normalizeReplies(comment)
  const content = postText(head) || (comment.content ?? "").trim()
  const author = head?.author ?? comment.author
  const authorId = author?.personId ?? author?.emailAddress
  const authorName = author?.displayName ?? author?.emailAddress
  const createdAtMs = parseIsoMs(head?.createTime ?? comment.createTime)
  const updatedAtMs = parseIsoMs(head?.updateTime ?? comment.updateTime)

  return {
    id,
    status: isResolved ? "resolved" : "open",
    isWhole: anchor.kind === "whole",
    ...(authorId ? { authorId } : {}),
    ...(authorName ? { authorName } : {}),
    content,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    anchor,
    replies,
    canReply: true,
    ...(sourceUrl ? { sourceUrl } : {}),
  }
}

function filterThreadsByStatus(
  threads: RemoteDocCommentThread[],
  status?: "all" | "open" | "resolved"
): RemoteDocCommentThread[] {
  if (!status || status === "all") return threads
  return threads.filter((thread) => thread.status === status)
}

export async function readGoogleDocComments(
  ctx: GoogleApiContext,
  id: string,
  options?: GoogleCommentsReadOptions
): Promise<RemoteDocCommentsResult> {
  const params = new URLSearchParams({
    includeTabsContent: "true",
    suggestionsViewMode: "SUGGESTIONS_INLINE",
    commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
  })
  const data = await callGoogleJson<GoogleDocWithCommentsResponse>(
    ctx,
    `${DOCS_API}/${encodeURIComponent(id)}?${params.toString()}`
  )

  const anchorMap = new Map<
    string,
    { tabId?: string; tabTitle?: string; range?: GoogleDocTextRange }
  >()
  collectDocAnchors(data.tabs, anchorMap)

  const threads: RemoteDocCommentThread[] = []
  for (const raw of data.comments ?? []) {
    const quote = (raw.plainTextQuote ?? raw.quotedFileContent?.value)?.trim() || undefined
    const anchorId = raw.anchorId?.trim() || undefined
    let anchor: RemoteDocCommentAnchor
    if (!anchorId) {
      anchor = {
        kind: "whole",
        precision: "whole",
        state: "active",
        ...(quote ? { quote } : {}),
      }
    } else {
      const located = anchorMap.get(anchorId)
      const range = located?.range
      if (located && typeof range?.startIndex === "number") {
        const tabId = range.tabId ?? located.tabId
        const endIndex = typeof range.endIndex === "number" ? range.endIndex : range.startIndex
        anchor = {
          kind: "text-range",
          precision: "exact",
          state: "active",
          anchorId,
          ...(tabId ? { tabId } : {}),
          ...(located.tabTitle ? { tabTitle: located.tabTitle } : {}),
          ...(range.segmentId ? { segmentId: range.segmentId } : {}),
          startIndex: range.startIndex,
          endIndex,
          ...(quote ? { quote } : {}),
          label: located.tabTitle
            ? `${located.tabTitle} [${range.startIndex}..${endIndex}]`
            : `[${range.startIndex}..${endIndex}]`,
        }
      } else {
        anchor = {
          kind: "text-range",
          precision: quote ? "quote-only" : "exact",
          state: "stale",
          anchorId,
          ...(quote ? { quote } : {}),
        }
      }
    }
    const thread = buildThreadFromGoogleComment(raw, anchor, options?.sourceUrl)
    if (thread) threads.push(thread)
  }

  return {
    ...(data.revisionId ? { documentRevision: data.revisionId } : {}),
    ...(options?.sourceUrl ? { sourceUrl: options.sourceUrl } : {}),
    fetchedAt: Date.now(),
    threads: filterThreadsByStatus(threads, options?.status),
    capabilities: googleCommentsCapabilities("doc", options?.scopes),
  }
}

export async function readGoogleSheetComments(
  ctx: GoogleApiContext,
  id: string,
  options?: GoogleCommentsReadOptions
): Promise<RemoteDocCommentsResult> {
  const params = new URLSearchParams({
    commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
    fields:
      "spreadsheetId,properties.title,comments,sheets(properties(sheetId,title),commentAnchors)",
  })
  const data = await callGoogleJson<GoogleSheetWithCommentsResponse>(
    ctx,
    `${SHEETS_API}/${encodeURIComponent(id)}?${params.toString()}`
  )

  const anchorMap = new Map<string, { sheetId?: number; sheetTitle?: string; a1Range?: string }>()
  for (const sheet of data.sheets ?? []) {
    const sheetId = sheet.properties?.sheetId
    const sheetTitle = sheet.properties?.title
    const anchors = sheet.commentAnchors
    const entries: Array<[string, GoogleSheetCommentAnchorEntry]> = Array.isArray(anchors)
      ? anchors
          .filter((entry) => Boolean(entry.anchorId?.trim()))
          .map((entry) => [entry.anchorId!.trim(), entry])
      : anchors && typeof anchors === "object"
        ? Object.entries(anchors)
        : []
    for (const [key, entry] of entries) {
      const anchorId = entry.anchorId?.trim() || key.trim()
      if (!anchorId) continue
      const gridRange: GoogleGridRange | undefined =
        entry.ranges?.[0] ??
        entry.range ??
        (entry.location &&
        typeof entry.location.rowIndex === "number" &&
        typeof entry.location.columnIndex === "number"
          ? {
              sheetId: entry.location.sheetId ?? sheetId,
              startRowIndex: entry.location.rowIndex,
              endRowIndex: entry.location.rowIndex + 1,
              startColumnIndex: entry.location.columnIndex,
              endColumnIndex: entry.location.columnIndex + 1,
            }
          : undefined)
      const a1Range = gridRange ? gridRangeToA1(gridRange) : undefined
      anchorMap.set(anchorId, {
        sheetId: gridRange?.sheetId ?? sheetId,
        sheetTitle,
        a1Range,
      })
    }
  }

  const threads: RemoteDocCommentThread[] = []
  for (const raw of data.comments ?? []) {
    const quote = (raw.plainTextQuote ?? raw.quotedFileContent?.value)?.trim() || undefined
    const anchorId = raw.anchorId?.trim() || undefined
    let anchor: RemoteDocCommentAnchor
    if (!anchorId) {
      anchor = {
        kind: "whole",
        precision: "whole",
        state: "active",
        ...(quote ? { quote } : {}),
      }
    } else {
      const located = anchorMap.get(anchorId)
      if (located && (located.a1Range || located.sheetTitle)) {
        anchor = {
          kind: "cell-range",
          precision: "exact",
          state: "active",
          anchorId,
          ...(located.sheetId !== undefined ? { sheetId: located.sheetId } : {}),
          ...(located.sheetTitle ? { sheetTitle: located.sheetTitle } : {}),
          ...(located.a1Range ? { a1Range: located.a1Range } : {}),
          ...(quote ? { quote } : {}),
          label:
            located.sheetTitle && located.a1Range
              ? `${located.sheetTitle}!${located.a1Range}`
              : (located.a1Range ?? located.sheetTitle),
        }
      } else {
        anchor = {
          kind: "cell-range",
          precision: quote ? "quote-only" : "exact",
          state: "stale",
          anchorId,
          ...(quote ? { quote } : {}),
        }
      }
    }
    const thread = buildThreadFromGoogleComment(raw, anchor, options?.sourceUrl)
    if (thread) threads.push(thread)
  }

  return {
    ...(options?.sourceUrl ? { sourceUrl: options.sourceUrl } : {}),
    fetchedAt: Date.now(),
    threads: filterThreadsByStatus(threads, options?.status),
    capabilities: googleCommentsCapabilities("sheet", options?.scopes),
  }
}

export async function createGoogleDocComment(
  ctx: GoogleApiContext,
  id: string,
  input: RemoteDocCreateCommentInput
): Promise<RemoteDocCommentMutationReceipt> {
  const content = input.content.trim()
  if (!content) {
    throw new DocsProviderError("invalidRef", { reason: "Comment content cannot be empty" })
  }
  const response = await postGoogleJson<GoogleBatchUpdateResponse>(
    ctx,
    `${DOCS_API}/${encodeURIComponent(id)}:batchUpdate`,
    {
      requests: [
        {
          insertComment: {
            content,
            ...(input.range
              ? {
                  range: {
                    startIndex: input.range.startIndex,
                    endIndex: input.range.endIndex,
                    ...(input.range.tabId ? { tabId: input.range.tabId } : {}),
                    ...(input.range.segmentId ? { segmentId: input.range.segmentId } : {}),
                  },
                }
              : {}),
          },
        },
      ],
    }
  )
  const inserted = response.replies?.find((reply) => reply.insertComment)?.insertComment
  return buildGoogleMutationReceipt({
    operation: "create-comment",
    bodyRequested: false,
    commentRequested: true,
    commentUpdateState: response.commentUpdateState,
    commentId: inserted?.commentId ?? inserted?.id,
    documentRevision: response.writeControl?.requiredRevisionId,
  })
}

export async function replyGoogleDocComment(
  ctx: GoogleApiContext,
  id: string,
  input: RemoteDocReplyCommentInput
): Promise<RemoteDocCommentMutationReceipt> {
  const commentId = input.commentId.trim()
  const content = input.content.trim()
  if (!commentId || !content) {
    throw new DocsProviderError("invalidRef", {
      reason: "Comment id and reply content are required",
    })
  }
  const response = await postGoogleJson<GoogleBatchUpdateResponse>(
    ctx,
    `${DOCS_API}/${encodeURIComponent(id)}:batchUpdate`,
    {
      requests: [
        {
          addCommentReply: {
            commentId,
            post: {
              content,
              ...(input.assigneeEmail?.trim() ? { assigneeEmail: input.assigneeEmail.trim() } : {}),
            },
          },
        },
      ],
    }
  )
  const replied = response.replies?.find((reply) => reply.addCommentReply)?.addCommentReply
  return buildGoogleMutationReceipt({
    operation: "reply",
    bodyRequested: false,
    commentRequested: true,
    commentUpdateState: response.commentUpdateState,
    commentId,
    replyId: replied?.replyId ?? replied?.postId ?? replied?.id,
    documentRevision: response.writeControl?.requiredRevisionId,
  })
}

export async function resolveGoogleDocComment(
  ctx: GoogleApiContext,
  id: string,
  input: RemoteDocResolveCommentInput
): Promise<RemoteDocCommentMutationReceipt> {
  const commentId = input.commentId.trim()
  if (!commentId) {
    throw new DocsProviderError("invalidRef", { reason: "Comment id is required" })
  }
  const response = await postGoogleJson<GoogleBatchUpdateResponse>(
    ctx,
    `${DOCS_API}/${encodeURIComponent(id)}:batchUpdate`,
    {
      requests: [
        {
          addCommentReply: {
            commentId,
            post: {
              commentAction: input.resolved ? "RESOLVE" : "REOPEN",
              ...(input.content?.trim() ? { content: input.content.trim() } : {}),
            },
          },
        },
      ],
    }
  )
  const replied = response.replies?.find((reply) => reply.addCommentReply)?.addCommentReply
  return buildGoogleMutationReceipt({
    operation: input.resolved ? "resolve" : "reopen",
    bodyRequested: false,
    commentRequested: true,
    commentUpdateState: response.commentUpdateState,
    commentId,
    replyId: replied?.replyId ?? replied?.postId ?? replied?.id,
    documentRevision: response.writeControl?.requiredRevisionId,
  })
}

export async function suggestGoogleDocEdit(
  ctx: GoogleApiContext,
  id: string,
  input: RemoteDocSuggestEditInput
): Promise<RemoteDocCommentMutationReceipt> {
  const hasDelete = typeof input.endIndex === "number" && input.endIndex > input.startIndex
  const hasInsert = typeof input.insertText === "string" && input.insertText.length > 0
  if (!hasDelete && !hasInsert) {
    throw new DocsProviderError("invalidRef", {
      reason:
        "A suggested edit requires either a deletion range (endIndex > startIndex) or insertText",
    })
  }
  const scope = {
    ...(input.tabId ? { tabId: input.tabId } : {}),
    ...(input.segmentId ? { segmentId: input.segmentId } : {}),
  }
  const requests: Record<string, unknown>[] = []
  if (hasDelete) {
    requests.push({
      deleteContentRange: {
        range: {
          startIndex: input.startIndex,
          endIndex: input.endIndex,
          ...scope,
        },
      },
    })
  }
  if (hasInsert) {
    requests.push({
      insertText: {
        location: {
          index: input.startIndex,
          ...scope,
        },
        text: input.insertText,
      },
    })
  }
  const commentText = input.commentContent?.trim()
  if (commentText) {
    const commentEnd = hasInsert
      ? input.startIndex + input.insertText!.length
      : Math.max(input.startIndex + 1, input.endIndex ?? input.startIndex + 1)
    requests.push({
      insertComment: {
        content: commentText,
        range: {
          startIndex: input.startIndex,
          endIndex: commentEnd,
          ...scope,
        },
      },
    })
  }

  const response = await postGoogleJson<GoogleBatchUpdateResponse>(
    ctx,
    `${DOCS_API}/${encodeURIComponent(id)}:batchUpdate`,
    {
      writeControl: { writeMode: "SUGGEST" },
      requests,
    }
  )
  const inserted = response.replies?.find((reply) => reply.insertComment)?.insertComment
  return buildGoogleMutationReceipt({
    operation: "suggest-edit",
    bodyRequested: true,
    commentRequested: Boolean(commentText),
    commentUpdateState: response.commentUpdateState,
    commentId: inserted?.commentId ?? inserted?.id,
    documentRevision: response.writeControl?.requiredRevisionId,
  })
}

export async function createGoogleSheetComment(
  ctx: GoogleApiContext,
  id: string,
  input: RemoteDocCreateCommentInput
): Promise<RemoteDocCommentMutationReceipt> {
  const content = input.content.trim()
  if (!content) {
    throw new DocsProviderError("invalidRef", { reason: "Comment content cannot be empty" })
  }
  const response = await postGoogleJson<GoogleBatchUpdateResponse>(
    ctx,
    `${SHEETS_API}/${encodeURIComponent(id)}:batchUpdate`,
    {
      requests: [
        {
          insertComment: {
            comment: { content },
            ...(input.cell
              ? {
                  location: {
                    sheetId: input.cell.sheetId,
                    rowIndex: input.cell.rowIndex,
                    columnIndex: input.cell.columnIndex,
                  },
                }
              : {}),
          },
        },
      ],
    }
  )
  const inserted = response.replies?.find((reply) => reply.insertComment)?.insertComment
  return buildGoogleMutationReceipt({
    operation: "create-comment",
    bodyRequested: false,
    commentRequested: true,
    commentUpdateState: response.commentUpdateState,
    commentId: inserted?.commentId ?? inserted?.id,
  })
}

export async function replyGoogleSheetComment(
  ctx: GoogleApiContext,
  id: string,
  input: RemoteDocReplyCommentInput
): Promise<RemoteDocCommentMutationReceipt> {
  const commentId = input.commentId.trim()
  const content = input.content.trim()
  if (!commentId || !content) {
    throw new DocsProviderError("invalidRef", {
      reason: "Comment id and reply content are required",
    })
  }
  const response = await postGoogleJson<GoogleBatchUpdateResponse>(
    ctx,
    `${SHEETS_API}/${encodeURIComponent(id)}:batchUpdate`,
    {
      requests: [
        {
          addCommentReply: {
            commentId,
            post: {
              content,
              ...(input.assigneeEmail?.trim() ? { assigneeEmail: input.assigneeEmail.trim() } : {}),
            },
          },
        },
      ],
    }
  )
  const replied = response.replies?.find((reply) => reply.addCommentReply)?.addCommentReply
  return buildGoogleMutationReceipt({
    operation: "reply",
    bodyRequested: false,
    commentRequested: true,
    commentUpdateState: response.commentUpdateState,
    commentId,
    replyId: replied?.replyId ?? replied?.postId ?? replied?.id,
  })
}

export async function resolveGoogleSheetComment(
  ctx: GoogleApiContext,
  id: string,
  input: RemoteDocResolveCommentInput
): Promise<RemoteDocCommentMutationReceipt> {
  const commentId = input.commentId.trim()
  if (!commentId) {
    throw new DocsProviderError("invalidRef", { reason: "Comment id is required" })
  }
  const response = await postGoogleJson<GoogleBatchUpdateResponse>(
    ctx,
    `${SHEETS_API}/${encodeURIComponent(id)}:batchUpdate`,
    {
      requests: [
        {
          addCommentReply: {
            commentId,
            post: {
              commentAction: input.resolved ? "RESOLVE" : "REOPEN",
              ...(input.content?.trim() ? { content: input.content.trim() } : {}),
            },
          },
        },
      ],
    }
  )
  const replied = response.replies?.find((reply) => reply.addCommentReply)?.addCommentReply
  return buildGoogleMutationReceipt({
    operation: input.resolved ? "resolve" : "reopen",
    bodyRequested: false,
    commentRequested: true,
    commentUpdateState: response.commentUpdateState,
    commentId,
    replyId: replied?.replyId ?? replied?.postId ?? replied?.id,
  })
}
