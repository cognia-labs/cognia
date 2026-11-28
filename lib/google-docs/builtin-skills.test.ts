import { getSharedBuiltInSkillRegistry } from "@/lib/skills/built-in/registry"
import { googleDocsProvider } from "./provider"
import { builtInSkillFamilies, register } from "./builtin-skills"

jest.mock("./provider", () => ({
  googleDocsProvider: {
    id: "google",
    matchRef: jest.fn((input: string) => {
      if (input.includes("/spreadsheets/d/")) {
        return { kind: "sheet", id: "sheet_1", url: input }
      }
      if (input.includes("/document/d/")) {
        return { kind: "doc", id: "doc_1", url: input }
      }
      return null
    }),
    listAccounts: jest.fn(),
    listComments: jest.fn(),
    createComment: jest.fn(),
    replyToComment: jest.fn(),
    setCommentResolved: jest.fn(),
    suggestEdit: jest.fn(),
  },
}))

const DOC_URL = "https://docs.google.com/document/d/doc_1/edit"
const SHEET_URL = "https://docs.google.com/spreadsheets/d/sheet_1/edit"

beforeAll(async () => {
  await register()
})

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(googleDocsProvider.listAccounts)
    .mockResolvedValue([{ id: "g_1", label: "ada@example.com", authorizationEpoch: "3" }])
})

describe("google.docs built-in skills", () => {
  it("registers all five skills under google.docs idempotently with HITL on all writes", async () => {
    await register()
    expect(builtInSkillFamilies).toEqual(["google.docs"])
    const skills = getSharedBuiltInSkillRegistry().listByFamily("google.docs")
    expect(skills.map((s) => s.id).sort()).toEqual([
      "google.docs.add_comment",
      "google.docs.list_comments",
      "google.docs.reply_comment",
      "google.docs.resolve_comment",
      "google.docs.suggest_edit",
    ])
    for (const skill of skills) {
      if (skill.mutation === "read") expect(skill.hitlSurface).toBeUndefined()
      else expect(skill.hitlSurface).toBeDefined()
    }
  })

  it("lists comments and threads session admission through googleDocsProvider", async () => {
    jest.mocked(googleDocsProvider.listComments!).mockResolvedValue({
      fetchedAt: 1,
      threads: [],
      capabilities: {
        canRead: true,
        canCreate: true,
        canReply: true,
        canResolve: true,
        canSuggest: true,
        anchorPrecision: "text-range",
      },
    })
    const skill = getSharedBuiltInSkillRegistry().get("google.docs.list_comments")!
    await skill.execute(skill.inputSchema.parse({ docRef: DOC_URL, status: "open" }), {
      sessionId: "sess-1",
      executionRunId: "run-1",
    })
    expect(googleDocsProvider.listComments).toHaveBeenCalledWith(
      { providerId: "google", kind: "doc", id: "doc_1", title: "doc_1", url: DOC_URL },
      expect.objectContaining({
        accountId: "g_1",
        expectedAuthorizationEpoch: "3",
        status: "open",
        credentialContext: { sessionId: "sess-1", executionRunId: "run-1" },
      })
    )
  })

  it("requires explicit accountId when multiple Google accounts are connected", async () => {
    jest.mocked(googleDocsProvider.listAccounts).mockResolvedValue([
      { id: "g_1", label: "ada@example.com", authorizationEpoch: "1" },
      { id: "g_2", label: "grace@example.com", authorizationEpoch: "2" },
    ])
    const skill = getSharedBuiltInSkillRegistry().get("google.docs.list_comments")!
    await expect(
      skill.execute(skill.inputSchema.parse({ docRef: DOC_URL }), { sessionId: "sess-1" })
    ).rejects.toThrow(/Multiple Google Workspace accounts/)
  })

  it("routes add_comment, reply_comment, resolve_comment, and suggest_edit through googleDocsProvider", async () => {
    const receipt = {
      operation: "suggest-edit" as const,
      bodyStatus: "applied" as const,
      commentStatus: "failed" as const,
      commentUpdateState: "ALL_FAILED_UNKNOWN_REASON" as const,
      partialSuccess: true,
    }
    jest.mocked(googleDocsProvider.createComment!).mockResolvedValue({
      operation: "create-comment",
      bodyStatus: "not-requested",
      commentStatus: "applied",
      partialSuccess: false,
    })
    jest.mocked(googleDocsProvider.replyToComment!).mockResolvedValue({
      operation: "reply",
      bodyStatus: "not-requested",
      commentStatus: "applied",
      partialSuccess: false,
    })
    jest.mocked(googleDocsProvider.setCommentResolved!).mockResolvedValue({
      operation: "resolve",
      bodyStatus: "not-requested",
      commentStatus: "applied",
      partialSuccess: false,
    })
    jest.mocked(googleDocsProvider.suggestEdit!).mockResolvedValue(receipt)

    const add = getSharedBuiltInSkillRegistry().get("google.docs.add_comment")!
    await add.execute(
      add.inputSchema.parse({
        docRef: SHEET_URL,
        content: "Check formula",
        sheetId: 7,
        rowIndex: 2,
        columnIndex: 1,
      }),
      { sessionId: "s" }
    )
    expect(googleDocsProvider.createComment).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "sheet", id: "sheet_1" }),
      {
        content: "Check formula",
        range: undefined,
        cell: { sheetId: 7, rowIndex: 2, columnIndex: 1 },
      },
      expect.objectContaining({ accountId: "g_1" })
    )

    const reply = getSharedBuiltInSkillRegistry().get("google.docs.reply_comment")!
    await reply.execute(
      reply.inputSchema.parse({
        docRef: DOC_URL,
        commentId: "c1",
        content: "Updated",
        assigneeEmail: "ada@example.com",
      }),
      { sessionId: "s" }
    )
    expect(googleDocsProvider.replyToComment).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "doc", id: "doc_1" }),
      { commentId: "c1", content: "Updated", assigneeEmail: "ada@example.com" },
      expect.anything()
    )

    const resolve = getSharedBuiltInSkillRegistry().get("google.docs.resolve_comment")!
    await resolve.execute(
      resolve.inputSchema.parse({ docRef: DOC_URL, commentId: "c1", resolved: true }),
      { sessionId: "s" }
    )
    expect(googleDocsProvider.setCommentResolved).toHaveBeenCalledWith(
      expect.objectContaining({ id: "doc_1" }),
      { commentId: "c1", resolved: true, content: undefined },
      expect.anything()
    )

    const suggest = getSharedBuiltInSkillRegistry().get("google.docs.suggest_edit")!
    expect(suggest.inputSchema.safeParse({ docRef: DOC_URL, startIndex: 5 }).success).toBe(false)
    const out = await suggest.execute(
      suggest.inputSchema.parse({
        docRef: DOC_URL,
        startIndex: 5,
        endIndex: 10,
        insertText: "Revised",
        commentContent: "Tightened wording",
      }),
      { sessionId: "s" }
    )
    expect(out).toEqual(receipt)
  })
})
