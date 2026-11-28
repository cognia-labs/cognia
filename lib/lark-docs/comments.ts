/**
 * Feishu/Lark Drive v1 cloud-document comments REST reader and writer.
 *
 * Uses the verified Drive v1 comment endpoints (matching `lark-cli 1.0.98`):
 *   - List:    GET   /open-apis/drive/v1/files/{token}/comments
 *   - Create:  POST  /open-apis/drive/v1/files/{token}/new_comments
 *   - Reply:   POST  /open-apis/drive/v1/files/{token}/comments/{comment_id}/replies
 *   - Resolve: PATCH /open-apis/drive/v1/files/{token}/comments/{comment_id}
 *
 * For `docx` targets, `need_relation=true` returns an embedded JSON string in
 * `relation.relation` that provides `positionInfo.blockID` and `objVersion`,
 * plus `relation.content_deleted` when the anchored excerpt was deleted.
 */

import {
  hasLarkCommentCreateScope,
  hasLarkCommentReadScope,
  hasLarkCommentReplyScope,
  hasLarkCommentResolveScope,
} from "@cognia/feishu-protocol"
import type { LarkAuthedApi } from "@/lib/auth-providers/feishu/authed-api"
import {
  DocsProviderError,
  type DocsProviderListCommentsOptions,
  type RemoteDocCommentAnchor,
  type RemoteDocCommentMutationReceipt,
  type RemoteDocCommentReply,
  type RemoteDocCommentsCapabilities,
  type RemoteDocCommentsResult,
  type RemoteDocCommentThread,
  type RemoteDocCreateCommentInput,
  type RemoteDocRef,
  type RemoteDocReplyCommentInput,
  type RemoteDocResolveCommentInput,
} from "@/lib/docs-providers/types"

export type LarkCommentFileType = "docx" | "doc" | "sheet" | "bitable"

export interface LarkCommentTarget {
  token: string
  fileType: LarkCommentFileType
  sourceUrl?: string
  scopes?: readonly string[]
}

interface LarkReplyElement {
  type?: string
  text?: string
  text_run?: { text?: string }
  docs_link?: { url?: string }
  person?: { user_id?: string }
}

interface LarkRawReply {
  reply_id?: string
  user_id?: string
  create_time?: number | string
  update_time?: number | string
  content?: {
    elements?: LarkReplyElement[]
  }
}

interface LarkRawRelation {
  relation?: string
  content_deleted?: boolean
  parent_type?: string
  parent_token?: string
}

interface LarkRawCommentItem {
  comment_id?: string
  user_id?: string
  create_time?: number | string
  update_time?: number | string
  is_solved?: boolean
  is_whole?: boolean
  quote?: string
  parent_type?: string
  parent_token?: string
  relation?: LarkRawRelation
  reply_list?: {
    replies?: LarkRawReply[]
  }
}

interface LarkListCommentsResponse {
  items?: LarkRawCommentItem[]
  has_more?: boolean
  page_token?: string
}

interface LarkCreateCommentResponse {
  comment_id?: string
  reply_id?: string
}

interface LarkReplyCommentResponse {
  reply_id?: string
}

interface ParsedRelationData {
  blockId?: string
  objVersion?: string
  parentType?: string
  parentToken?: string
}

export function resolveLarkCommentFileType(ref: RemoteDocRef): LarkCommentFileType {
  if (ref.kind === "sheet") return "sheet"
  if (ref.kind === "bitable") return "bitable"
  if (ref.kind === "doc") {
    if (ref.sourceType === "doc") return "doc"
    if (ref.sourceType === "docx") return "docx"
    if (ref.url && /\/docs\//i.test(ref.url)) return "doc"
    return "docx"
  }
  throw new DocsProviderError("unsupportedType", { type: ref.kind })
}

export function larkCommentsCapabilities(
  fileType: LarkCommentFileType,
  scopes?: readonly string[]
): RemoteDocCommentsCapabilities {
  const scopeList = scopes ?? []
  const hasExplicitScopes = scopeList.length > 0
  const canRead = hasExplicitScopes ? hasLarkCommentReadScope(scopeList) : true
  const canCreate = hasExplicitScopes ? hasLarkCommentCreateScope(scopeList) : false
  const canReply = hasExplicitScopes ? hasLarkCommentReplyScope(scopeList) : false
  const canResolve = hasExplicitScopes ? hasLarkCommentResolveScope(scopeList) : false

  return {
    canRead,
    canCreate,
    canReply,
    canResolve,
    canSuggest: false,
    writeScopeMissing: !canCreate || !canReply || !canResolve,
    anchorPrecision: fileType === "docx" ? "block" : "quote-only",
  }
}

function parseTimestampMs(raw: number | string | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined
  const num = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(num) || num <= 0) return undefined
  return num >= 1e12 ? num : num * 1000
}

function extractReplyText(reply: LarkRawReply | undefined): string {
  const elements = reply?.content?.elements ?? []
  const parts: string[] = []
  for (const el of elements) {
    if (el.type === "text_run" && typeof el.text_run?.text === "string") {
      parts.push(el.text_run.text)
    } else if (el.type === "docs_link" && typeof el.docs_link?.url === "string") {
      parts.push(el.docs_link.url)
    } else if (el.type === "person" && typeof el.person?.user_id === "string") {
      parts.push(`@${el.person.user_id}`)
    } else if (typeof el.text === "string") {
      parts.push(el.text)
    }
  }
  return parts.join("").trim()
}

function parseRelationPayload(item: LarkRawCommentItem): ParsedRelationData {
  let blockId: string | undefined
  let objVersion: string | undefined
  let parentType = item.parent_type?.trim() || item.relation?.parent_type?.trim() || undefined
  let parentToken = item.parent_token?.trim() || item.relation?.parent_token?.trim() || undefined

  const rawRelation = item.relation?.relation
  if (typeof rawRelation === "string" && rawRelation.trim()) {
    try {
      const parsed = JSON.parse(rawRelation) as Record<string, unknown>
      const positionInfo =
        parsed.positionInfo && typeof parsed.positionInfo === "object"
          ? (parsed.positionInfo as Record<string, unknown>)
          : undefined
      const rawBlockId =
        positionInfo?.blockID ?? positionInfo?.block_id ?? parsed.blockID ?? parsed.block_id
      if (typeof rawBlockId === "string" && rawBlockId.trim()) {
        blockId = rawBlockId.trim()
      }
      const rawVersion = parsed.objVersion ?? parsed.obj_version
      if (typeof rawVersion === "number" || typeof rawVersion === "string") {
        const versionStr = String(rawVersion).trim()
        if (versionStr) objVersion = versionStr
      }
      const relParentType = parsed.parent_type ?? parsed.parentType
      if (!parentType && typeof relParentType === "string" && relParentType.trim()) {
        parentType = relParentType.trim()
      }
      const relParentToken = parsed.parent_token ?? parsed.parentToken
      if (!parentToken && typeof relParentToken === "string" && relParentToken.trim()) {
        parentToken = relParentToken.trim()
      }
    } catch {
      // Malformed relation JSON degrades gracefully to quote-only anchor metadata.
    }
  }

  return { blockId, objVersion, parentType, parentToken }
}

function buildAnchor(
  item: LarkRawCommentItem,
  fileType: LarkCommentFileType,
  parsed: ParsedRelationData
): RemoteDocCommentAnchor {
  const quote = item.quote?.trim() || undefined
  const state = item.relation?.content_deleted === true ? "deleted" : "active"

  if (item.is_whole) {
    return {
      kind: "whole",
      precision: "whole",
      state: "active",
      ...(quote ? { quote } : {}),
    }
  }

  if (parsed.parentType || parsed.parentToken) {
    return {
      kind: "embedded",
      precision: "embedded-parent",
      state,
      ...(parsed.blockId ? { blockId: parsed.blockId } : {}),
      ...(parsed.parentType ? { parentType: parsed.parentType } : {}),
      ...(parsed.parentToken ? { parentToken: parsed.parentToken } : {}),
      ...(quote ? { quote } : {}),
      label: parsed.parentType
        ? `${parsed.parentType}${parsed.parentToken ? ` (${parsed.parentToken})` : ""}`
        : parsed.parentToken,
    }
  }

  if (parsed.blockId) {
    return {
      kind: "block",
      precision: "exact",
      state,
      blockId: parsed.blockId,
      ...(quote ? { quote } : {}),
      label: parsed.blockId,
    }
  }

  return {
    kind: fileType === "sheet" || fileType === "bitable" ? "cell-range" : "block",
    precision: "quote-only",
    state,
    ...(quote ? { quote } : {}),
  }
}

export async function listLarkComments(
  api: LarkAuthedApi,
  target: LarkCommentTarget,
  opts?: DocsProviderListCommentsOptions
): Promise<RemoteDocCommentsResult> {
  const params = new URLSearchParams({
    file_type: target.fileType,
    page_size: String(Math.min(100, Math.max(1, opts?.pageSize ?? 50))),
  })
  if (target.fileType === "docx") {
    params.set("need_relation", "true")
  }
  if (opts?.status === "open") {
    params.set("is_solved", "false")
  } else if (opts?.status === "resolved") {
    params.set("is_solved", "true")
  }
  if (opts?.pageToken?.trim()) {
    params.set("page_token", opts.pageToken.trim())
  }

  const response = await api.get<LarkListCommentsResponse>(
    `/open-apis/drive/v1/files/${encodeURIComponent(target.token)}/comments?${params.toString()}`
  )

  let documentRevision: string | undefined
  const threads: RemoteDocCommentThread[] = []

  for (const item of response.items ?? []) {
    const id = item.comment_id?.trim()
    if (!id) continue
    const parsedRelation = parseRelationPayload(item)
    if (parsedRelation.objVersion) {
      if (!documentRevision || Number(parsedRelation.objVersion) > Number(documentRevision)) {
        documentRevision = parsedRelation.objVersion
      }
    }

    const rawReplies = item.reply_list?.replies ?? []
    const [headReply, ...restReplies] = rawReplies
    const replies: RemoteDocCommentReply[] = []
    for (const rawReply of restReplies) {
      const replyId = rawReply.reply_id?.trim()
      if (!replyId) continue
      const createdAtMs = parseTimestampMs(rawReply.create_time)
      const updatedAtMs = parseTimestampMs(rawReply.update_time)
      replies.push({
        id: replyId,
        ...(rawReply.user_id ? { authorId: rawReply.user_id } : {}),
        content: extractReplyText(rawReply),
        ...(createdAtMs !== undefined ? { createdAtMs } : {}),
        ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      })
    }

    const isWhole = item.is_whole === true
    const isSolved = item.is_solved === true
    const createdAtMs =
      parseTimestampMs(item.create_time) ?? parseTimestampMs(headReply?.create_time)
    const updatedAtMs =
      parseTimestampMs(item.update_time) ?? parseTimestampMs(headReply?.update_time)
    const authorId = item.user_id || headReply?.user_id

    threads.push({
      id,
      status: isSolved ? "resolved" : "open",
      isWhole,
      ...(authorId ? { authorId } : {}),
      content: extractReplyText(headReply),
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      anchor: buildAnchor(item, target.fileType, parsedRelation),
      replies,
      // Feishu Drive v1 forbids replying to whole-doc comments and solved comments.
      canReply: !isWhole && !isSolved,
      ...(target.sourceUrl ? { sourceUrl: target.sourceUrl } : {}),
    })
  }

  return {
    ...(documentRevision ? { documentRevision } : {}),
    ...(target.sourceUrl ? { sourceUrl: target.sourceUrl } : {}),
    fetchedAt: Date.now(),
    threads,
    capabilities: larkCommentsCapabilities(target.fileType, target.scopes),
    ...(response.has_more ? { hasMore: true } : {}),
    ...(response.page_token ? { nextPageToken: response.page_token } : {}),
  }
}

export async function createLarkComment(
  api: LarkAuthedApi,
  target: Pick<LarkCommentTarget, "token" | "fileType">,
  input: RemoteDocCreateCommentInput
): Promise<RemoteDocCommentMutationReceipt> {
  const content = input.content.trim()
  if (!content) {
    throw new DocsProviderError("invalidRef", { reason: "Comment content cannot be empty" })
  }

  let anchor: Record<string, unknown> | undefined
  if (input.blockId?.trim()) {
    anchor = { block_id: input.blockId.trim() }
  } else if (target.fileType === "sheet" && input.cell) {
    anchor = {
      block_id: String(input.cell.sheetId),
      sheet_row: input.cell.rowIndex,
      sheet_col: input.cell.columnIndex,
    }
  }

  const response = await api.post<LarkCreateCommentResponse>(
    `/open-apis/drive/v1/files/${encodeURIComponent(target.token)}/new_comments`,
    {
      file_type: target.fileType,
      ...(anchor ? { anchor } : {}),
      reply_elements: [{ type: "text", text: content }],
    }
  )

  return {
    operation: "create-comment",
    ...(response?.comment_id ? { commentId: response.comment_id } : {}),
    ...(response?.reply_id ? { replyId: response.reply_id } : {}),
    bodyStatus: "not-requested",
    commentStatus: "applied",
    partialSuccess: false,
  }
}

export async function replyLarkComment(
  api: LarkAuthedApi,
  target: Pick<LarkCommentTarget, "token" | "fileType">,
  input: RemoteDocReplyCommentInput
): Promise<RemoteDocCommentMutationReceipt> {
  const commentId = input.commentId.trim()
  const content = input.content.trim()
  if (!commentId || !content) {
    throw new DocsProviderError("invalidRef", {
      reason: "Comment id and reply content are required",
    })
  }

  const params = new URLSearchParams({ file_type: target.fileType })
  const response = await api.post<LarkReplyCommentResponse>(
    `/open-apis/drive/v1/files/${encodeURIComponent(target.token)}/comments/${encodeURIComponent(commentId)}/replies?${params.toString()}`,
    {
      content: {
        elements: [{ type: "text_run", text_run: { text: content } }],
      },
    }
  )

  return {
    operation: "reply",
    commentId,
    ...(response?.reply_id ? { replyId: response.reply_id } : {}),
    bodyStatus: "not-requested",
    commentStatus: "applied",
    partialSuccess: false,
  }
}

export async function setLarkCommentResolved(
  api: LarkAuthedApi,
  target: Pick<LarkCommentTarget, "token" | "fileType">,
  input: RemoteDocResolveCommentInput
): Promise<RemoteDocCommentMutationReceipt> {
  const commentId = input.commentId.trim()
  if (!commentId) {
    throw new DocsProviderError("invalidRef", { reason: "Comment id is required" })
  }
  if (!api.patch) {
    throw new DocsProviderError("network", { reason: "Lark PATCH transport is unavailable" })
  }

  const params = new URLSearchParams({ file_type: target.fileType })
  await api.patch(
    `/open-apis/drive/v1/files/${encodeURIComponent(target.token)}/comments/${encodeURIComponent(commentId)}?${params.toString()}`,
    { is_solved: input.resolved }
  )

  return {
    operation: input.resolved ? "resolve" : "reopen",
    commentId,
    bodyStatus: "not-requested",
    commentStatus: "applied",
    partialSuccess: false,
  }
}
