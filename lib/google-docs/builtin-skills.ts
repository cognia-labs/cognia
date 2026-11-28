/**
 * Built-in Google Docs & Sheets comment and suggestion skills (ADR-0026, ADR-0250).
 *
 * Routed exclusively through `googleDocsProvider` so credential admission,
 * connection revision fencing, scope checks, and error normalization remain
 * single-sourced in the provider module.
 *
 *   - google.docs.list_comments    read
 *   - google.docs.add_comment      write (HITL confirm card)
 *   - google.docs.reply_comment    write (HITL confirm card)
 *   - google.docs.resolve_comment  write (HITL confirm card)
 *   - google.docs.suggest_edit     write (HITL confirm card)
 */

import { z } from "zod"
import { getSharedBuiltInSkillRegistry, registerBuiltInSkill } from "@/lib/skills/built-in/registry"
import { buildConfirmSurface } from "@/lib/skills/built-in/_shared/confirm-surface"
import type { BuiltInSkill, BuiltInSkillContext } from "@/lib/skills/built-in/types"
import type { RemoteDocRef } from "@/lib/docs-providers/types"
import { googleDocsProvider } from "./provider"

const FAMILY = "google.docs"

export const builtInSkillFamilies: readonly string[] = [FAMILY]

const docRefParam = z
  .string()
  .trim()
  .min(1)
  .describe("Google Docs or Sheets URL, or bare Google document/spreadsheet ID.")

const kindParam = z
  .enum(["doc", "sheet"])
  .optional()
  .describe("Resource kind when passing a bare ID (defaults to doc). Auto-detected for URLs.")

const accountIdParam = z
  .string()
  .trim()
  .min(1)
  .optional()
  .describe("Google connection ID when multiple Google Workspace accounts are connected.")

function resolveGoogleDocRef(docRef: string, kind?: "doc" | "sheet"): RemoteDocRef {
  const matched = googleDocsProvider.matchRef(docRef)
  if (matched && (matched.kind === "doc" || matched.kind === "sheet")) {
    return {
      providerId: "google",
      kind: matched.kind,
      id: matched.id,
      title: matched.id,
      ...(matched.url ? { url: matched.url } : {}),
    }
  }
  return {
    providerId: "google",
    kind: kind ?? "doc",
    id: docRef,
    title: docRef,
  }
}

async function resolveGoogleAccountOptions(
  accountId: string | undefined,
  ctx: BuiltInSkillContext
) {
  const credentialContext = {
    sessionId: ctx.sessionId,
    ...(ctx.executionRunId ? { executionRunId: ctx.executionRunId } : {}),
  }
  const accounts = await googleDocsProvider.listAccounts({ credentialContext })
  if (accountId) {
    const found = accounts.find((account) => account.id === accountId)
    if (!found) {
      throw new Error(`Google account "${accountId}" is not connected or lacks Docs/Sheets scopes.`)
    }
    return {
      accountId: found.id,
      expectedAuthorizationEpoch: found.authorizationEpoch,
      credentialContext,
      signal: ctx.signal,
    }
  }
  if (accounts.length === 0) {
    throw new Error(
      "No connected Google Workspace account is available. Connect Google in Settings."
    )
  }
  if (accounts.length > 1) {
    throw new Error(
      `Multiple Google Workspace accounts are connected (${accounts.map((a) => `${a.label} (${a.id})`).join(", ")}). Pass accountId explicitly.`
    )
  }
  return {
    accountId: accounts[0].id,
    expectedAuthorizationEpoch: accounts[0].authorizationEpoch,
    credentialContext,
    signal: ctx.signal,
  }
}

function registerIfAbsent<S extends z.ZodTypeAny>(skill: BuiltInSkill<S>): void {
  if (!getSharedBuiltInSkillRegistry().get(skill.id)) {
    registerBuiltInSkill(skill)
  }
}

const listCommentsSkill: BuiltInSkill<
  z.ZodObject<{
    docRef: typeof docRefParam
    kind: typeof kindParam
    status: z.ZodOptional<z.ZodEnum<["all", "open", "resolved"]>>
    accountId: typeof accountIdParam
  }>
> = {
  id: "google.docs.list_comments",
  family: FAMILY,
  mcpToolName: "google_docs_list_comments",
  label: { en: "List Google doc comments", "zh-CN": "列出 Google 文档评论" },
  description: {
    en: "List structured comments, anchors (tab/text ranges for Docs, A1 cell ranges for Sheets), replies, and write capabilities on a Google Doc or Sheet.",
    "zh-CN":
      "列出 Google Docs 或 Sheets 的结构化评论、锚点定位（文档段落区间或表格 A1 范围）、回复线程及写入权限状态。",
  },
  platforms: "any",
  mutation: "read",
  imAccess: "always",
  inputSchema: z.object({
    docRef: docRefParam,
    kind: kindParam,
    status: z
      .enum(["all", "open", "resolved"])
      .optional()
      .describe("Filter comments by state: all (default), open, or resolved."),
    accountId: accountIdParam,
  }),
  execute: async (args, ctx) => {
    const ref = resolveGoogleDocRef(args.docRef, args.kind)
    const callOpts = await resolveGoogleAccountOptions(args.accountId, ctx)
    return googleDocsProvider.listComments!(ref, {
      ...callOpts,
      status: args.status,
    })
  },
}

const addCommentSchema = z.object({
  docRef: docRefParam,
  kind: kindParam,
  content: z.string().trim().min(1).describe("Comment text to post."),
  startIndex: z.number().int().min(1).optional().describe("Docs UTF-16 anchor start index."),
  endIndex: z.number().int().min(1).optional().describe("Docs UTF-16 anchor end index."),
  tabId: z.string().trim().min(1).optional().describe("Optional Google Docs tab ID."),
  segmentId: z.string().trim().min(1).optional().describe("Optional Google Docs segment ID."),
  sheetId: z.number().int().min(0).optional().describe("Google Sheets numeric sheetId."),
  rowIndex: z.number().int().min(0).optional().describe("Zero-based row index for Sheets anchor."),
  columnIndex: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Zero-based column index for Sheets anchor."),
  accountId: accountIdParam,
})

const addCommentSkill: BuiltInSkill<typeof addCommentSchema> = {
  id: "google.docs.add_comment",
  family: FAMILY,
  mcpToolName: "google_docs_add_comment",
  label: { en: "Add Google doc comment", "zh-CN": "添加 Google 文档评论" },
  description: {
    en: "Add a whole-document or anchored comment on a Google Doc (UTF-16 range) or Google Sheet (sheetId + rowIndex + columnIndex). Returns commentUpdateState receipt.",
    "zh-CN":
      "向 Google Docs 或 Sheets 添加全文或带锚点评论，并返回包含 commentUpdateState 的回执。",
  },
  platforms: "any",
  mutation: "write",
  imAccess: "always",
  inputSchema: addCommentSchema,
  hitlSurface: (args) =>
    buildConfirmSurface({
      surfaceId: `sfc_google_docs_add_comment_${Date.now().toString(36)}`,
      title: "Add Google document comment",
      summary: `Post a comment to ${args.docRef}.`,
      details: [{ label: "Content", value: args.content.slice(0, 160) }],
    }),
  execute: async (args, ctx) => {
    const ref = resolveGoogleDocRef(args.docRef, args.kind)
    const callOpts = await resolveGoogleAccountOptions(args.accountId, ctx)
    const range =
      args.startIndex !== undefined && args.endIndex !== undefined
        ? {
            startIndex: args.startIndex,
            endIndex: args.endIndex,
            ...(args.tabId ? { tabId: args.tabId } : {}),
            ...(args.segmentId ? { segmentId: args.segmentId } : {}),
          }
        : undefined
    const cell =
      args.sheetId !== undefined && args.rowIndex !== undefined && args.columnIndex !== undefined
        ? {
            sheetId: args.sheetId,
            rowIndex: args.rowIndex,
            columnIndex: args.columnIndex,
          }
        : undefined
    return googleDocsProvider.createComment!(ref, { content: args.content, range, cell }, callOpts)
  },
}

const replyCommentSchema = z.object({
  docRef: docRefParam,
  kind: kindParam,
  commentId: z.string().trim().min(1).describe("Comment ID from google_docs_list_comments."),
  content: z.string().trim().min(1).describe("Reply text."),
  assigneeEmail: z
    .string()
    .trim()
    .email()
    .optional()
    .describe("Optional email address to assign this comment thread to."),
  accountId: accountIdParam,
})

const replyCommentSkill: BuiltInSkill<typeof replyCommentSchema> = {
  id: "google.docs.reply_comment",
  family: FAMILY,
  mcpToolName: "google_docs_reply_comment",
  label: { en: "Reply to Google doc comment", "zh-CN": "回复 Google 文档评论" },
  description: {
    en: "Add a reply to an existing comment thread on a Google Doc or Sheet.",
    "zh-CN": "回复 Google Docs 或 Sheets 上的已有评论线程。",
  },
  platforms: "any",
  mutation: "write",
  imAccess: "always",
  inputSchema: replyCommentSchema,
  piiArgFields: ["assigneeEmail"],
  hitlSurface: (args) =>
    buildConfirmSurface({
      surfaceId: `sfc_google_docs_reply_comment_${Date.now().toString(36)}`,
      title: "Reply to Google document comment",
      summary: `Reply to comment ${args.commentId} on ${args.docRef}.`,
      details: [{ label: "Reply", value: args.content.slice(0, 160) }],
    }),
  execute: async (args, ctx) => {
    const ref = resolveGoogleDocRef(args.docRef, args.kind)
    const callOpts = await resolveGoogleAccountOptions(args.accountId, ctx)
    return googleDocsProvider.replyToComment!(
      ref,
      { commentId: args.commentId, content: args.content, assigneeEmail: args.assigneeEmail },
      callOpts
    )
  },
}

const resolveCommentSchema = z.object({
  docRef: docRefParam,
  kind: kindParam,
  commentId: z.string().trim().min(1).describe("Comment ID to resolve or reopen."),
  resolved: z
    .boolean()
    .describe("True to resolve the comment (RESOLVE), false to reopen it (REOPEN)."),
  content: z.string().trim().min(1).optional().describe("Optional closing or reopening note."),
  accountId: accountIdParam,
})

const resolveCommentSkill: BuiltInSkill<typeof resolveCommentSchema> = {
  id: "google.docs.resolve_comment",
  family: FAMILY,
  mcpToolName: "google_docs_resolve_comment",
  label: { en: "Resolve or reopen Google comment", "zh-CN": "解决或重开 Google 文档评论" },
  description: {
    en: "Resolve or reopen a comment thread on a Google Doc or Sheet, with an optional accompanying message.",
    "zh-CN": "将 Google Docs 或 Sheets 上的评论标记为已解决或重新打开，可选附带说明。",
  },
  platforms: "any",
  mutation: "write",
  imAccess: "always",
  inputSchema: resolveCommentSchema,
  hitlSurface: (args) =>
    buildConfirmSurface({
      surfaceId: `sfc_google_docs_resolve_comment_${Date.now().toString(36)}`,
      title: args.resolved ? "Resolve Google comment" : "Reopen Google comment",
      summary: `${args.resolved ? "Resolve" : "Reopen"} comment ${args.commentId} on ${args.docRef}.`,
      details: args.content ? [{ label: "Note", value: args.content.slice(0, 160) }] : undefined,
    }),
  execute: async (args, ctx) => {
    const ref = resolveGoogleDocRef(args.docRef, args.kind)
    const callOpts = await resolveGoogleAccountOptions(args.accountId, ctx)
    return googleDocsProvider.setCommentResolved!(
      ref,
      { commentId: args.commentId, resolved: args.resolved, content: args.content },
      callOpts
    )
  },
}

const suggestEditSchema = z
  .object({
    docRef: docRefParam,
    startIndex: z.number().int().min(1).describe("UTF-16 start index in the Google Doc."),
    endIndex: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Optional UTF-16 end index (> startIndex) to suggest deleting/replacing."),
    insertText: z.string().optional().describe("Optional replacement or inserted text."),
    tabId: z.string().trim().min(1).optional().describe("Optional Google Docs tab ID."),
    segmentId: z.string().trim().min(1).optional().describe("Optional Google Docs segment ID."),
    commentContent: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Optional accompanying comment anchored to the suggested edit."),
    accountId: accountIdParam,
  })
  .superRefine((args, ctx) => {
    const hasDelete = args.endIndex !== undefined && args.endIndex > args.startIndex
    const hasInsert = typeof args.insertText === "string" && args.insertText.length > 0
    if (!hasDelete && !hasInsert) {
      ctx.addIssue({
        code: "custom",
        path: ["insertText"],
        message: "Provide insertText or an endIndex greater than startIndex.",
      })
    }
  })

const suggestEditSkill: BuiltInSkill<typeof suggestEditSchema> = {
  id: "google.docs.suggest_edit",
  family: FAMILY,
  mcpToolName: "google_docs_suggest_edit",
  label: { en: "Suggest Google Doc edit", "zh-CN": "提交 Google 文档修改建议" },
  description: {
    en: "Submit a suggested edit to a Google Doc using writeControl.writeMode=SUGGEST (optionally with an anchored comment). Returns separate bodyStatus and commentStatus so partial success is explicit.",
    "zh-CN":
      "以建议模式（writeMode=SUGGEST）向 Google Docs 提交正文修改建议，可附带评论，并分别返回正文和评论的执行状态。",
  },
  platforms: "any",
  mutation: "write",
  imAccess: "always",
  inputSchema: suggestEditSchema,
  hitlSurface: (args) =>
    buildConfirmSurface({
      surfaceId: `sfc_google_docs_suggest_edit_${Date.now().toString(36)}`,
      title: "Submit Google Doc suggestion",
      summary: `Submit a SUGGEST-mode edit on ${args.docRef} at index ${args.startIndex}${args.endIndex ? `..${args.endIndex}` : ""}.`,
      details: [
        ...(args.insertText ? [{ label: "Insert", value: args.insertText.slice(0, 160) }] : []),
        ...(args.commentContent
          ? [{ label: "Comment", value: args.commentContent.slice(0, 160) }]
          : []),
      ],
    }),
  execute: async (args, ctx) => {
    const ref = resolveGoogleDocRef(args.docRef, "doc")
    const callOpts = await resolveGoogleAccountOptions(args.accountId, ctx)
    return googleDocsProvider.suggestEdit!(
      ref,
      {
        startIndex: args.startIndex,
        endIndex: args.endIndex,
        insertText: args.insertText,
        tabId: args.tabId,
        segmentId: args.segmentId,
        commentContent: args.commentContent,
      },
      callOpts
    )
  },
}

export async function register(): Promise<void> {
  registerIfAbsent(listCommentsSkill)
  registerIfAbsent(addCommentSkill)
  registerIfAbsent(replyCommentSkill)
  registerIfAbsent(resolveCommentSkill)
  registerIfAbsent(suggestEditSkill)
}
