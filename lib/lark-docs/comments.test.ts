import type { LarkAuthedApi } from "@/lib/auth-providers/feishu/authed-api"
import {
  createLarkComment,
  larkCommentsCapabilities,
  listLarkComments,
  replyLarkComment,
  resolveLarkCommentFileType,
  setLarkCommentResolved,
} from "./comments"

interface StubLarkApi {
  get?: (path: string) => Promise<unknown>
  post?: (path: string, body: unknown) => Promise<unknown>
  patch?: (path: string, body: unknown) => Promise<unknown>
}

function stubApi(overrides: StubLarkApi = {}): LarkAuthedApi {
  return {
    get: jest.fn(async () => ({ items: [] })),
    post: jest.fn(async () => ({})),
    patch: jest.fn(async () => ({})),
    ...overrides,
  } as unknown as LarkAuthedApi
}

describe("resolveLarkCommentFileType", () => {
  it("maps docx, legacy doc, sheet, and bitable refs", () => {
    expect(
      resolveLarkCommentFileType({ providerId: "lark", kind: "doc", id: "d1", title: "D" })
    ).toBe("docx")
    expect(
      resolveLarkCommentFileType({
        providerId: "lark",
        kind: "doc",
        sourceType: "doc",
        id: "d2",
        title: "Legacy",
      })
    ).toBe("doc")
    expect(
      resolveLarkCommentFileType({
        providerId: "lark",
        kind: "doc",
        id: "d3",
        title: "Legacy URL",
        url: "https://acme.feishu.cn/docs/doccn123",
      })
    ).toBe("doc")
    expect(
      resolveLarkCommentFileType({ providerId: "lark", kind: "sheet", id: "s1", title: "S" })
    ).toBe("sheet")
    expect(
      resolveLarkCommentFileType({ providerId: "lark", kind: "bitable", id: "b1", title: "B" })
    ).toBe("bitable")
  })

  it("rejects unresolved wiki refs", () => {
    expect(() =>
      resolveLarkCommentFileType({ providerId: "lark", kind: "wiki", id: "w1", title: "W" })
    ).toThrow(/unsupportedType/)
  })
})

describe("listLarkComments", () => {
  it("requests need_relation=true for docx and parses block anchor, version, deletion, embedded parent, and replies", async () => {
    const get = jest.fn(async () => ({
      has_more: true,
      page_token: "next_tok",
      items: [
        {
          comment_id: "c_block",
          user_id: "ou_1",
          create_time: 1730000000,
          is_solved: false,
          is_whole: false,
          quote: "Original paragraph",
          relation: {
            relation: JSON.stringify({
              objVersion: 14,
              positionInfo: { blockID: "blk_42" },
            }),
            content_deleted: false,
          },
          reply_list: {
            replies: [
              {
                reply_id: "r_head",
                user_id: "ou_1",
                create_time: 1730000000,
                content: {
                  elements: [{ type: "text_run", text_run: { text: "Please clarify this" } }],
                },
              },
              {
                reply_id: "r_2",
                user_id: "ou_2",
                create_time: 1730000060,
                content: {
                  elements: [
                    { type: "text_run", text_run: { text: "Updated " } },
                    { type: "docs_link", docs_link: { url: "https://acme.feishu.cn/docx/x" } },
                  ],
                },
              },
            ],
          },
        },
        {
          comment_id: "c_embedded",
          is_solved: false,
          is_whole: false,
          quote: "Cell A1",
          parent_type: "SHEET_BLOCK",
          parent_token: "shtcnEmbed",
          relation: {
            relation: JSON.stringify({ objVersion: 18 }),
            content_deleted: true,
          },
          reply_list: {
            replies: [
              {
                reply_id: "r_e1",
                content: { elements: [{ type: "text", text: "Check embedded sheet" }] },
              },
            ],
          },
        },
        {
          comment_id: "c_whole",
          is_solved: false,
          is_whole: true,
          reply_list: {
            replies: [
              {
                reply_id: "r_w1",
                content: { elements: [{ type: "text_run", text_run: { text: "General note" } }] },
              },
            ],
          },
        },
        {
          comment_id: "c_solved",
          is_solved: true,
          is_whole: false,
          reply_list: {
            replies: [
              {
                reply_id: "r_s1",
                content: { elements: [{ type: "text_run", text_run: { text: "Done" } }] },
              },
            ],
          },
        },
      ],
    }))

    const result = await listLarkComments(
      stubApi({ get }),
      {
        token: "doxcn123",
        fileType: "docx",
        sourceUrl: "https://acme.feishu.cn/docx/doxcn123",
        scopes: ["drive:drive:readonly"],
      },
      { accountId: "acc", status: "open", pageSize: 20 }
    )

    expect(get).toHaveBeenCalledWith(
      "/open-apis/drive/v1/files/doxcn123/comments?file_type=docx&page_size=20&need_relation=true&is_solved=false"
    )
    expect(result.documentRevision).toBe("18")
    expect(result.hasMore).toBe(true)
    expect(result.nextPageToken).toBe("next_tok")
    expect(result.capabilities).toEqual({
      canRead: true,
      canCreate: false,
      canReply: true,
      canResolve: true,
      canSuggest: false,
      writeScopeMissing: true,
      anchorPrecision: "block",
    })
    expect(result.threads).toHaveLength(4)
    expect(result.threads[0]).toMatchObject({
      id: "c_block",
      status: "open",
      isWhole: false,
      content: "Please clarify this",
      canReply: true,
      sourceUrl: "https://acme.feishu.cn/docx/doxcn123",
      anchor: {
        kind: "block",
        precision: "exact",
        state: "active",
        blockId: "blk_42",
        quote: "Original paragraph",
      },
      replies: [
        {
          id: "r_2",
          authorId: "ou_2",
          content: "Updated https://acme.feishu.cn/docx/x",
        },
      ],
    })
    expect(result.threads[1].anchor).toMatchObject({
      kind: "embedded",
      precision: "embedded-parent",
      state: "deleted",
      parentType: "SHEET_BLOCK",
      parentToken: "shtcnEmbed",
    })
    expect(result.threads[2]).toMatchObject({
      id: "c_whole",
      isWhole: true,
      canReply: false,
      anchor: { kind: "whole", precision: "whole", state: "active" },
    })
    expect(result.threads[3]).toMatchObject({
      id: "c_solved",
      status: "resolved",
      canReply: false,
    })
  })

  it("omits need_relation for non-docx files and degrades malformed relation JSON safely", async () => {
    const get = jest.fn(async () => ({
      items: [
        {
          comment_id: "c_sheet",
          quote: "B2",
          relation: { relation: "{invalid-json" },
          reply_list: {
            replies: [{ reply_id: "r1", content: { elements: [{ type: "text", text: "Fix" }] } }],
          },
        },
      ],
    }))
    const result = await listLarkComments(
      stubApi({ get }),
      {
        token: "shtcn1",
        fileType: "sheet",
        scopes: [
          "docs:document.comment:create",
          "docs:document.comment:update",
          "docs:document.comment:read",
        ],
      },
      { accountId: "acc", status: "resolved" }
    )
    expect(get).toHaveBeenCalledWith(
      "/open-apis/drive/v1/files/shtcn1/comments?file_type=sheet&page_size=50&is_solved=true"
    )
    expect(result.threads[0].anchor).toEqual({
      kind: "cell-range",
      precision: "quote-only",
      state: "active",
      quote: "B2",
    })
    expect(result.capabilities.writeScopeMissing).toBe(false)
  })
})

describe("Feishu comment write operations", () => {
  it("creates anchored docx comments and whole-doc comments via /new_comments", async () => {
    const post = jest.fn(async () => ({ comment_id: "c_new", reply_id: "r_new" }))
    const api = stubApi({ post })

    const anchored = await createLarkComment(
      api,
      { token: "doxcn1", fileType: "docx" },
      { content: "Anchored note", blockId: "blk_9" }
    )
    expect(post).toHaveBeenCalledWith("/open-apis/drive/v1/files/doxcn1/new_comments", {
      file_type: "docx",
      anchor: { block_id: "blk_9" },
      reply_elements: [{ type: "text", text: "Anchored note" }],
    })
    expect(anchored).toEqual({
      operation: "create-comment",
      commentId: "c_new",
      replyId: "r_new",
      bodyStatus: "not-requested",
      commentStatus: "applied",
      partialSuccess: false,
    })

    await createLarkComment(
      api,
      { token: "shtcn1", fileType: "sheet" },
      { content: "Cell comment", cell: { sheetId: 2, rowIndex: 1, columnIndex: 3 } }
    )
    expect(post).toHaveBeenLastCalledWith("/open-apis/drive/v1/files/shtcn1/new_comments", {
      file_type: "sheet",
      anchor: { block_id: "2", sheet_row: 1, sheet_col: 3 },
      reply_elements: [{ type: "text", text: "Cell comment" }],
    })
  })

  it("posts replies with text_run elements", async () => {
    const post = jest.fn(async () => ({ reply_id: "r_reply" }))
    const receipt = await replyLarkComment(
      stubApi({ post }),
      { token: "doxcn1", fileType: "docx" },
      { commentId: "c_1", content: "Sounds good" }
    )
    expect(post).toHaveBeenCalledWith(
      "/open-apis/drive/v1/files/doxcn1/comments/c_1/replies?file_type=docx",
      {
        content: {
          elements: [{ type: "text_run", text_run: { text: "Sounds good" } }],
        },
      }
    )
    expect(receipt).toMatchObject({
      operation: "reply",
      commentId: "c_1",
      replyId: "r_reply",
      commentStatus: "applied",
      partialSuccess: false,
    })
  })

  it("resolves and reopens comments via PATCH and rejects missing PATCH support", async () => {
    const patch = jest.fn(async () => ({}))
    const resolved = await setLarkCommentResolved(
      stubApi({ patch }),
      { token: "doxcn1", fileType: "docx" },
      { commentId: "c_1", resolved: true }
    )
    expect(patch).toHaveBeenCalledWith(
      "/open-apis/drive/v1/files/doxcn1/comments/c_1?file_type=docx",
      { is_solved: true }
    )
    expect(resolved.operation).toBe("resolve")

    const reopened = await setLarkCommentResolved(
      stubApi({ patch }),
      { token: "doxcn1", fileType: "docx" },
      { commentId: "c_1", resolved: false }
    )
    expect(patch).toHaveBeenLastCalledWith(
      "/open-apis/drive/v1/files/doxcn1/comments/c_1?file_type=docx",
      { is_solved: false }
    )
    expect(reopened.operation).toBe("reopen")

    await expect(
      setLarkCommentResolved(
        stubApi({ patch: undefined }),
        { token: "doxcn1", fileType: "docx" },
        { commentId: "c_1", resolved: true }
      )
    ).rejects.toMatchObject({ code: "network" })
  })

  it("computes conservative write capabilities when scopes are empty", () => {
    expect(larkCommentsCapabilities("docx", [])).toMatchObject({
      canRead: true,
      canCreate: false,
      canReply: false,
      canResolve: false,
      writeScopeMissing: true,
    })
  })
})
