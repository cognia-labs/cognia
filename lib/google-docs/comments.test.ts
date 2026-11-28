import type { GoogleApiContext } from "./api"
import { GOOGLE_DOCS_READ_SCOPES, GOOGLE_DOCS_SCOPES } from "./config"
import {
  createGoogleDocComment,
  createGoogleSheetComment,
  gridRangeToA1,
  readGoogleDocComments,
  readGoogleSheetComments,
  replyGoogleDocComment,
  replyGoogleSheetComment,
  resolveGoogleDocComment,
  resolveGoogleSheetComment,
  suggestGoogleDocEdit,
} from "./comments"
import type { GoogleHttpRequest } from "./http"

const DOC_ID = "1AbC_dEfGhIjKlMnOpQrStUvWxYz012345"

function makeCtx(handler: (req: GoogleHttpRequest) => { status?: number; body: string }): {
  ctx: GoogleApiContext
  calls: GoogleHttpRequest[]
} {
  const calls: GoogleHttpRequest[] = []
  return {
    calls,
    ctx: {
      accessToken: "tok",
      http: async (req) => {
        calls.push(req)
        const res = handler(req)
        return { status: res.status ?? 200, headers: {}, body: res.body }
      },
    },
  }
}

describe("readGoogleDocComments", () => {
  it("requests includeTabsContent, SUGGESTIONS_INLINE, and COMMENTS_VIEW_MODE_INCLUDED and resolves tab anchors + stale anchors", async () => {
    const { ctx, calls } = makeCtx(() => ({
      body: JSON.stringify({
        documentId: DOC_ID,
        revisionId: "rev-42",
        tabs: [
          {
            tabProperties: { tabId: "t.0", title: "Overview" },
            documentTab: {
              commentAnchors: {
                a1: { ranges: [{ startIndex: 10, endIndex: 25, segmentId: "" }] },
              },
            },
            childTabs: [
              {
                tabProperties: { tabId: "t.1", title: "Appendix" },
                documentTab: {
                  commentAnchors: [{ anchorId: "a2", range: { startIndex: 3, endIndex: 9 } }],
                },
              },
            ],
          },
        ],
        comments: [
          {
            commentId: "c1",
            anchorId: "a1",
            status: "OPEN",
            plainTextQuote: "Launch checklist",
            headPost: {
              postId: "p1",
              content: "Add rollback criteria",
              author: { displayName: "Ada", emailAddress: "ada@example.com" },
              createTime: "2026-10-01T10:00:00Z",
            },
            replies: [
              {
                replyId: "r1",
                content: "Added to section 2",
                author: { displayName: "Grace" },
                createTime: "2026-10-01T11:00:00Z",
              },
            ],
          },
          {
            commentId: "c2",
            anchorId: "missing-anchor",
            status: "RESOLVED",
            plainTextQuote: "Deleted paragraph",
            headPost: { content: "Already removed" },
            replies: [{ replyId: "r2", commentAction: "RESOLVE", content: "Done" }],
          },
          {
            commentId: "c3",
            status: "OPEN",
            headPost: { content: "General doc feedback" },
          },
        ],
      }),
    }))

    const result = await readGoogleDocComments(ctx, DOC_ID, {
      sourceUrl: `https://docs.google.com/document/d/${DOC_ID}/edit`,
      scopes: GOOGLE_DOCS_READ_SCOPES,
    })

    expect(calls[0].url).toContain("includeTabsContent=true")
    expect(calls[0].url).toContain("suggestionsViewMode=SUGGESTIONS_INLINE")
    expect(calls[0].url).toContain("commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED")
    expect(result.documentRevision).toBe("rev-42")
    expect(result.capabilities).toEqual({
      canRead: true,
      canCreate: false,
      canReply: false,
      canResolve: false,
      canSuggest: false,
      writeScopeMissing: true,
      anchorPrecision: "text-range",
    })
    expect(result.threads).toHaveLength(3)
    expect(result.threads[0]).toMatchObject({
      id: "c1",
      status: "open",
      content: "Add rollback criteria",
      authorName: "Ada",
      anchor: {
        kind: "text-range",
        precision: "exact",
        state: "active",
        anchorId: "a1",
        tabId: "t.0",
        tabTitle: "Overview",
        startIndex: 10,
        endIndex: 25,
        quote: "Launch checklist",
        label: "Overview [10..25]",
      },
      replies: [{ id: "r1", authorName: "Grace", content: "Added to section 2" }],
    })
    expect(result.threads[1]).toMatchObject({
      id: "c2",
      status: "resolved",
      anchor: {
        kind: "text-range",
        precision: "quote-only",
        state: "stale",
        anchorId: "missing-anchor",
        quote: "Deleted paragraph",
      },
      replies: [{ id: "r2", action: "resolve", content: "Done" }],
    })
    expect(result.threads[2].anchor).toEqual({
      kind: "whole",
      precision: "whole",
      state: "active",
    })
  })

  it("filters by status when requested", async () => {
    const { ctx } = makeCtx(() => ({
      body: JSON.stringify({
        comments: [
          { commentId: "c1", status: "OPEN", headPost: { content: "Open" } },
          { commentId: "c2", status: "RESOLVED", headPost: { content: "Closed" } },
        ],
      }),
    }))
    const open = await readGoogleDocComments(ctx, DOC_ID, {
      status: "open",
      scopes: GOOGLE_DOCS_SCOPES,
    })
    expect(open.threads.map((t) => t.id)).toEqual(["c1"])
    expect(open.capabilities.canSuggest).toBe(true)
    expect(open.capabilities.writeScopeMissing).toBe(false)
  })
})

describe("readGoogleSheetComments", () => {
  it("converts grid ranges to A1 notation and marks unresolved anchors as stale", async () => {
    expect(
      gridRangeToA1({ startRowIndex: 1, endRowIndex: 2, startColumnIndex: 1, endColumnIndex: 2 })
    ).toBe("B2")
    expect(
      gridRangeToA1({ startRowIndex: 0, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: 4 })
    ).toBe("A1:D3")

    const { ctx, calls } = makeCtx(() => ({
      body: JSON.stringify({
        spreadsheetId: DOC_ID,
        sheets: [
          {
            properties: { sheetId: 7, title: "Q4 Budget" },
            commentAnchors: {
              sa1: {
                range: {
                  sheetId: 7,
                  startRowIndex: 2,
                  endRowIndex: 4,
                  startColumnIndex: 1,
                  endColumnIndex: 3,
                },
              },
            },
          },
        ],
        comments: [
          {
            commentId: "sc1",
            anchorId: "sa1",
            status: "OPEN",
            headPost: { content: "Verify formula" },
          },
          {
            commentId: "sc2",
            anchorId: "orphan",
            status: "OPEN",
            headPost: { content: "Row deleted" },
          },
        ],
      }),
    }))

    const result = await readGoogleSheetComments(ctx, DOC_ID, { scopes: GOOGLE_DOCS_SCOPES })
    expect(calls[0].url).toContain("commentsViewMode=COMMENTS_VIEW_MODE_INCLUDED")
    expect(result.capabilities).toMatchObject({
      canCreate: true,
      canSuggest: false,
      anchorPrecision: "cell-range",
    })
    expect(result.threads[0].anchor).toMatchObject({
      kind: "cell-range",
      precision: "exact",
      state: "active",
      sheetId: 7,
      sheetTitle: "Q4 Budget",
      a1Range: "B3:C4",
      label: "Q4 Budget!B3:C4",
    })
    expect(result.threads[1].anchor).toMatchObject({
      kind: "cell-range",
      state: "stale",
      anchorId: "orphan",
    })
  })
})

describe("Google Docs & Sheets mutations and partial-success receipts", () => {
  it("submits Docs SUGGEST edits with accompanying comment and surfaces partial success on ALL_FAILED_UNKNOWN_REASON", async () => {
    const { ctx, calls } = makeCtx(() => ({
      body: JSON.stringify({
        writeControl: { requiredRevisionId: "rev-43" },
        commentUpdateState: "ALL_FAILED_UNKNOWN_REASON",
        replies: [{}, {}, {}],
      }),
    }))

    const receipt = await suggestGoogleDocEdit(ctx, DOC_ID, {
      startIndex: 10,
      endIndex: 15,
      insertText: "Revised",
      tabId: "t.0",
      commentContent: "Tightened phrasing",
    })

    expect(calls[0].method).toBe("POST")
    expect(calls[0].url).toContain(`/${DOC_ID}:batchUpdate`)
    expect(JSON.parse(calls[0].body!)).toEqual({
      writeControl: { writeMode: "SUGGEST" },
      requests: [
        { deleteContentRange: { range: { startIndex: 10, endIndex: 15, tabId: "t.0" } } },
        { insertText: { location: { index: 10, tabId: "t.0" }, text: "Revised" } },
        {
          insertComment: {
            content: "Tightened phrasing",
            range: { startIndex: 10, endIndex: 17, tabId: "t.0" },
          },
        },
      ],
    })
    expect(receipt).toEqual({
      operation: "suggest-edit",
      documentRevision: "rev-43",
      bodyStatus: "applied",
      commentStatus: "failed",
      commentUpdateState: "ALL_FAILED_UNKNOWN_REASON",
      partialSuccess: true,
      warning: expect.stringContaining("ALL_FAILED_UNKNOWN_REASON"),
    })
  })

  it("creates, replies to, and resolves Docs comments with commentUpdateState preserved", async () => {
    const { ctx, calls } = makeCtx((req) => {
      const payload = JSON.parse(req.body!)
      if (payload.requests[0].insertComment) {
        return {
          body: JSON.stringify({
            commentUpdateState: "ALL_SAVED",
            writeControl: { requiredRevisionId: "rev-50" },
            replies: [{ insertComment: { commentId: "c_new" } }],
          }),
        }
      }
      return {
        body: JSON.stringify({
          commentUpdateState: "ALL_SAVED",
          replies: [{ addCommentReply: { replyId: "r_new" } }],
        }),
      }
    })

    const created = await createGoogleDocComment(ctx, DOC_ID, {
      content: "Check figures",
      range: { startIndex: 1, endIndex: 8, tabId: "t.0" },
    })
    expect(created).toMatchObject({
      operation: "create-comment",
      commentId: "c_new",
      documentRevision: "rev-50",
      commentStatus: "applied",
      commentUpdateState: "ALL_SAVED",
      partialSuccess: false,
    })

    const replied = await replyGoogleDocComment(ctx, DOC_ID, {
      commentId: "c_new",
      content: "Verified",
      assigneeEmail: "ada@example.com",
    })
    expect(replied).toMatchObject({ operation: "reply", commentId: "c_new", replyId: "r_new" })

    const resolved = await resolveGoogleDocComment(ctx, DOC_ID, {
      commentId: "c_new",
      resolved: true,
      content: "Closing",
    })
    expect(resolved).toMatchObject({ operation: "resolve", commentId: "c_new", replyId: "r_new" })
    expect(JSON.parse(calls[2].body!)).toEqual({
      requests: [
        {
          addCommentReply: {
            commentId: "c_new",
            post: { commentAction: "RESOLVE", content: "Closing" },
          },
        },
      ],
    })
  })

  it("creates, replies to, and reopens Sheets comments", async () => {
    const { ctx, calls } = makeCtx(() => ({
      body: JSON.stringify({
        commentUpdateState: "ALL_SAVED",
        replies: [{ insertComment: { commentId: "sc_new" }, addCommentReply: { replyId: "sr_1" } }],
      }),
    }))

    const created = await createGoogleSheetComment(ctx, DOC_ID, {
      content: "Confirm total",
      cell: { sheetId: 7, rowIndex: 2, columnIndex: 1 },
    })
    expect(JSON.parse(calls[0].body!)).toEqual({
      requests: [
        {
          insertComment: {
            comment: { content: "Confirm total" },
            location: { sheetId: 7, rowIndex: 2, columnIndex: 1 },
          },
        },
      ],
    })
    expect(created).toMatchObject({ operation: "create-comment", commentId: "sc_new" })

    await replyGoogleSheetComment(ctx, DOC_ID, { commentId: "sc_new", content: "Confirmed" })
    const reopened = await resolveGoogleSheetComment(ctx, DOC_ID, {
      commentId: "sc_new",
      resolved: false,
    })
    expect(reopened.operation).toBe("reopen")
  })
})
