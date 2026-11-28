import type { LarkAuthedApi } from "@/lib/auth-providers/feishu/authed-api"
import { LarkAccessError } from "@/lib/auth-providers/feishu/authed-api"
import {
  LARK_DOC_SEARCH_PATH,
  LARK_SEARCH_DOCS_TYPES,
  LARK_SEARCH_MAX_PAGE_SIZE,
  LARK_SEARCH_MAX_QUERY_CHARS,
  clampLarkSearchQuery,
  searchLarkDocs,
} from "./search"

interface Call {
  path: string
  body: Record<string, unknown>
}

function fakeApi(data: unknown): { api: LarkAuthedApi; calls: Call[] } {
  const calls: Call[] = []
  const api: LarkAuthedApi = {
    get: async () => {
      throw new Error("search must not GET")
    },
    post: async <T>(path: string, body: unknown) => {
      calls.push({ path, body: body as Record<string, unknown> })
      return data as T
    },
  }
  return { api, calls }
}

describe("searchLarkDocs", () => {
  it("preserves user authorization failures without retrying another search path", async () => {
    const denied = new LarkAccessError("notAuthorized")
    const post = jest.fn().mockRejectedValue(denied)
    const get = jest.fn()
    await expect(searchLarkDocs({ get, post }, "quarterly", 10)).rejects.toBe(denied)
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith(LARK_DOC_SEARCH_PATH, expect.any(Object))
    expect(get).not.toHaveBeenCalled()
  })

  it("posts to Search v2 with clamped page_size, query <= 30 code points, and readable doc_types", async () => {
    const { api, calls } = fakeApi({ res_units: [] })
    const longQuery = "季度研发计划与评论回执验收清单".repeat(3)
    await searchLarkDocs(api, longQuery, 500)

    expect(calls).toHaveLength(1)
    expect(calls[0].path).toBe(LARK_DOC_SEARCH_PATH)
    expect([...String(calls[0].body.query)]).toHaveLength(LARK_SEARCH_MAX_QUERY_CHARS)
    expect(calls[0].body).toEqual({
      query: clampLarkSearchQuery(longQuery),
      page_size: LARK_SEARCH_MAX_PAGE_SIZE,
      doc_filter: { doc_types: [...LARK_SEARCH_DOCS_TYPES] },
      wiki_filter: {},
    })
    expect((calls[0].body.doc_filter as { doc_types: string[] }).doc_types).not.toContain("SLIDES")
  })

  it("clamps a non-positive limit up to one rather than sending it", async () => {
    const { api, calls } = fakeApi({ res_units: [] })
    await searchLarkDocs(api, "q", 0)
    expect(calls[0].body.page_size).toBe(1)
  })

  it("maps res_units with canonical Feishu URLs, cleaned titles, kinds, and update timestamps", async () => {
    const { api } = fakeApi({
      res_units: [
        {
          title_highlighted: "<h>New</h> doc",
          entity_type: "DOC",
          result_meta: {
            doc_types: "DOCX",
            url: "https://acme.feishu.cn/docx/doxcnAbCdEfGh1234567890",
            update_time: 1700000000,
          },
        },
        {
          title_highlighted: "<em>Legacy</em> doc",
          entity_type: "DOC",
          result_meta: {
            doc_types: "DOC",
            url: "https://acme.feishu.cn/docs/doccnAbCdEfGh1234567890",
          },
        },
        {
          title_highlighted: "Sheet",
          entity_type: "DOC",
          result_meta: {
            doc_types: "SHEET",
            url: "https://acme.feishu.cn/sheets/shtcnAbCdEfGh1234567890",
          },
        },
        {
          title_highlighted: "Base",
          entity_type: "DOC",
          result_meta: {
            doc_types: "BITABLE",
            url: "https://acme.feishu.cn/base/bascnAbCdEfGh1234567890",
          },
        },
        {
          title_highlighted: "Team Wiki",
          entity_type: "WIKI",
          result_meta: {
            doc_types: "DOCX",
            url: "https://acme.feishu.cn/wiki/wikcnAbCdEfGh1234567890",
          },
        },
      ],
    })

    expect(await searchLarkDocs(api, "q", 10)).toEqual([
      {
        providerId: "lark",
        kind: "doc",
        sourceType: "docx",
        id: "doxcnAbCdEfGh1234567890",
        title: "New doc",
        url: "https://acme.feishu.cn/docx/doxcnAbCdEfGh1234567890",
        updatedAtMs: 1700000000000,
      },
      {
        providerId: "lark",
        kind: "doc",
        sourceType: "doc",
        id: "doccnAbCdEfGh1234567890",
        title: "Legacy doc",
        url: "https://acme.feishu.cn/docs/doccnAbCdEfGh1234567890",
      },
      {
        providerId: "lark",
        kind: "sheet",
        id: "shtcnAbCdEfGh1234567890",
        title: "Sheet",
        url: "https://acme.feishu.cn/sheets/shtcnAbCdEfGh1234567890",
      },
      {
        providerId: "lark",
        kind: "bitable",
        id: "bascnAbCdEfGh1234567890",
        title: "Base",
        url: "https://acme.feishu.cn/base/bascnAbCdEfGh1234567890",
      },
      {
        providerId: "lark",
        kind: "wiki",
        id: "wikcnAbCdEfGh1234567890",
        title: "Team Wiki",
        url: "https://acme.feishu.cn/wiki/wikcnAbCdEfGh1234567890",
      },
    ])
  })

  it("drops unreadable entities and untrusted URLs, falling back to token when title is blank", async () => {
    const { api } = fakeApi({
      res_units: [
        {
          title_highlighted: "Deck",
          entity_type: "DOC",
          result_meta: { doc_types: "SLIDES", token: "sldcnAbCdEfGh1234567890" },
        },
        {
          title_highlighted: "Untyped",
          entity_type: "DOC",
          result_meta: { token: "doccnAbCdEfGh1234567890" },
        },
        {
          title_highlighted: "Tokenless",
          entity_type: "DOC",
          result_meta: { doc_types: "DOCX" },
        },
        {
          title_highlighted: "   ",
          entity_type: "DOC",
          result_meta: {
            doc_types: "DOCX",
            token: "doxcnAbCdEfGh1234567899",
            url: "https://evil.example/docx/doxcnAbCdEfGh1234567899",
          },
        },
      ],
    })

    expect(await searchLarkDocs(api, "q", 10)).toEqual([
      {
        providerId: "lark",
        kind: "doc",
        sourceType: "docx",
        id: "doxcnAbCdEfGh1234567899",
        title: "doxcnAbCdEfGh1234567899",
      },
    ])
  })

  it("treats a response with no res_units array as no results", async () => {
    const { api } = fakeApi({ has_more: false })
    expect(await searchLarkDocs(api, "q", 10)).toEqual([])
  })
})
