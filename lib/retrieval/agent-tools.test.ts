jest.mock("./runtime", () => ({ buildRetrievalRuntime: jest.fn() }))
jest.mock("./search", () => ({ searchRetrieval: jest.fn() }))
jest.mock("@/lib/execution/personal-egress", () => {
  class PersonalEgressDeniedError extends Error {}
  return {
    PersonalEgressDeniedError,
    runPersonalEgressOperation: jest.fn((_source: unknown, run: () => unknown) => run()),
  }
})

import {
  PersonalEgressDeniedError,
  runPersonalEgressOperation,
} from "@/lib/execution/personal-egress"
import type { ToolCallContext } from "@/lib/modules/manifest-types"
import type {
  RetrievalDomainReader,
  RetrievalSearchRow,
} from "@/types/modules/ports/retrieval-domain"
import { DEFAULT_RETRIEVAL_SETTINGS } from "@/types/retrieval/settings"
import {
  MAX_SNIPPET_CHARS,
  RETRIEVAL_TOOL_NAMES,
  retrievalToolEntries,
  runRetrievalTool,
  toolFamily,
} from "./agent-tools"
import { createReadingBudget } from "./reading/budget"
import { RetrievalReadingError } from "@cognia/rag/reading-errors"
import { buildRetrievalRuntime } from "./runtime"
import { searchRetrieval, type RetrievalSearchResult } from "./search"
import type { RetrievalToolDomain, RetrievalToolsState } from "./tools-state"

function row(id: string, content: string): RetrievalSearchRow {
  return {
    id,
    sourceId: `src-${id}`,
    keywordText: content,
    content,
    tokenCount: 3,
    citation: { sourceRevision: `rev-${id}`, startOffset: 1, endOffset: 9 },
  }
}

function fakeReader(): jest.Mocked<RetrievalDomainReader> {
  return {
    listSources: jest.fn<Promise<object>, Parameters<RetrievalDomainReader["listSources"]>>(
      async () => ({ sources: [] })
    ),
    readOutline: jest.fn<Promise<object>, Parameters<RetrievalDomainReader["readOutline"]>>(
      async () => ({ nodes: [] })
    ),
    read: jest.fn<Promise<object>, Parameters<RetrievalDomainReader["read"]>>(async () => ({
      text: "body",
    })),
    locate: jest.fn<Promise<object>, Parameters<RetrievalDomainReader["locate"]>>(async () => ({
      charStart: 0,
    })),
  }
}

function domain(over: Partial<RetrievalToolDomain> & Pick<RetrievalToolDomain, "domain">) {
  return {
    scope: { marker: over.domain } as never,
    reader: null,
    tools: {
      scope: () => null,
      describe: jest.fn(async (hits: ReadonlyArray<{ row: RetrievalSearchRow }>) => {
        return new Map(
          hits.map(({ row }) => [
            row.id,
            { source: `${over.domain}-${row.sourceId}`, title: `T ${row.id}`, details: { d: 1 } },
          ])
        )
      }),
      guidance: `${over.domain} guidance`,
    },
    ...over,
  } as RetrievalToolDomain
}

function state(domains: RetrievalToolDomain[], unavailable = {}): RetrievalToolsState {
  return {
    domains,
    unavailable,
    budget: createReadingBudget({
      maxCalls: 5,
      maxReadChars: 100,
      totalReadChars: 100,
      maxOutlineNodes: 10,
    }),
    promptScope: { agentId: "agent-1" },
    lastUsedAt: Date.now(),
  }
}

function call(captured?: RetrievalToolsState): ToolCallContext {
  return {
    sessionId: "s1",
    toolUseId: "t1",
    executionRunId: "run-1",
    outboundAuthorization: { kind: "tool-call", sessionId: "s1", toolUseId: "t1" },
    sessionState: (id) => (id === "reader" ? captured : undefined),
  }
}

function result(fields: Partial<RetrievalSearchResult> = {}): RetrievalSearchResult {
  return {
    hits: [],
    degraded: false,
    reasons: [],
    vectorFailures: [],
    failedDomains: [],
    domainFailures: [],
    budget: { limit: 1, used: 0, truncated: false },
    ...fields,
  }
}

const runtime = { settings: DEFAULT_RETRIEVAL_SETTINGS }

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(buildRetrievalRuntime).mockResolvedValue(runtime)
  jest.mocked(searchRetrieval).mockResolvedValue(result())
})

describe("the retrieval tool surface", () => {
  it("offers search over every domain and reads over the readable ones", () => {
    const captured = state([
      domain({ domain: "code" }),
      domain({ domain: "kb", reader: fakeReader() }),
    ])
    const tools = retrievalToolEntries(captured)
    expect(tools.map((tool) => tool.name)).toEqual([...RETRIEVAL_TOOL_NAMES])
    const search = tools.find((tool) => tool.name === "retrieval_search")!
    expect(
      (search.jsonSchema.properties as { domains: { items: { enum: string[] } } }).domains.items
        .enum
    ).toEqual(["code", "kb"])
    const read = tools.find((tool) => tool.name === "retrieval_read")!
    expect((read.jsonSchema.properties as { domain: { enum: string[] } }).domain.enum).toEqual([
      "kb",
    ])
    expect(search.timeoutMs).toBeGreaterThan(60_000)
  })

  it("offers only search when no domain is readable, and nothing without a capture", () => {
    const searchOnly = retrievalToolEntries(state([domain({ domain: "code" })]))
    expect(searchOnly.map((tool) => tool.name)).toEqual(["retrieval_search"])
    expect(retrievalToolEntries(state([]))).toEqual([])
    expect(toolFamily.surface({ sessionState: () => undefined } as never)).toBeNull()
  })

  it("adds each domain's guidance to the instructions", () => {
    const surface = toolFamily.surface({
      sessionState: () => state([domain({ domain: "code" })]),
    } as never) as { instructions: string }
    expect(surface.instructions).toContain("retrieval_search")
    expect(surface.instructions).toContain("code guidance")
  })

  it("reads an expired capture as absent", () => {
    const stale = { ...state([domain({ domain: "code" })]), lastUsedAt: 0 }
    expect(toolFamily.surface({ sessionState: () => stale } as never)).toBeNull()
  })
})

describe("retrieval_search", () => {
  it("searches the run's domains as one ranking and names and cites each hit", async () => {
    const code = domain({ domain: "code" })
    const kb = domain({ domain: "kb" })
    const long = "x".repeat(MAX_SNIPPET_CHARS + 50)
    jest.mocked(searchRetrieval).mockResolvedValue(
      result({
        hits: [
          { domain: "code", row: row("c1", long), score: 2.123456 },
          { domain: "kb", row: row("k1", "refunds"), score: 1 },
        ],
      })
    )
    const answer = (await runRetrievalTool(
      "retrieval_search",
      { query: "refunds" },
      call(state([code, kb]))
    )) as { ok: boolean; hits: Array<Record<string, unknown>>; degraded: unknown[] }
    expect(answer.ok).toBe(true)
    expect(answer.degraded).toEqual([])
    expect(answer.hits).toEqual([
      {
        id: "c1",
        domain: "code",
        source: "code-src-c1",
        title: "T c1",
        snippet: `${"x".repeat(MAX_SNIPPET_CHARS)}…`,
        score: 2.1235,
        citation: { revision: "rev-c1", startOffset: 1, endOffset: 9, d: 1 },
      },
      expect.objectContaining({ id: "k1", domain: "kb", source: "kb-src-k1" }),
    ])
    expect(searchRetrieval).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "refunds",
        scopes: { code: { marker: "code" }, kb: { marker: "kb" } },
        topK: 8,
        promptScope: { agentId: "agent-1" },
      })
    )
    // A search may embed or expand the query: it runs as a personal egress operation.
    expect(runPersonalEgressOperation).toHaveBeenCalled()
  })

  it("narrows to the asked domains and reports the ones that cannot answer", async () => {
    jest.mocked(searchRetrieval).mockResolvedValue(
      result({
        domainFailures: [{ domain: "kb", reason: "unreadable" }],
        vectorFailures: [{ domain: "kb", collection: "c", reason: "dimension-mismatch" }],
      })
    )
    const captured = state([domain({ domain: "kb" }), domain({ domain: "project" })], {
      code: "the session has no working directory",
    })
    const answer = (await runRetrievalTool(
      "retrieval_search",
      { query: "x", domains: ["kb"], topK: 3 },
      call(captured)
    )) as { degraded: unknown[] }
    expect(jest.mocked(searchRetrieval).mock.calls[0]![0].scopes).toEqual({ kb: { marker: "kb" } })
    expect(jest.mocked(searchRetrieval).mock.calls[0]![0].topK).toBe(3)
    // Code was not asked for, so its absence is not reported.
    expect(answer.degraded).toEqual([
      { domain: "kb", reason: "unreadable" },
      { domain: "kb", reason: "vector collection dimension-mismatch" },
    ])
  })

  it("reports an unavailable domain the run would search, without searching", async () => {
    const answer = await runRetrievalTool(
      "retrieval_search",
      { query: "x" },
      call(state([], { code: "no SQLite binding" }))
    )
    expect(answer).toEqual({
      ok: true,
      hits: [],
      degraded: [{ domain: "code", reason: "no SQLite binding" }],
    })
    expect(searchRetrieval).not.toHaveBeenCalled()
  })

  it("offers to limit the code hits only where code is searched, and limits only them", async () => {
    const offered = (domains: RetrievalToolDomain[]) =>
      Object.keys(
        (retrievalToolEntries(state(domains))[0]!.jsonSchema as { properties: object }).properties
      )
    expect(offered([domain({ domain: "kb" })])).not.toContain("code")
    const both = [domain({ domain: "code" }), domain({ domain: "kb" })]
    expect(offered(both)).toContain("code")

    const code = { paths: ["src"], languages: ["typescript"], kinds: ["function"], tests: false }
    await runRetrievalTool("retrieval_search", { query: "x", code }, call(state(both)))
    expect(jest.mocked(searchRetrieval).mock.calls[0]![0].scopes).toEqual({
      code: { marker: "code", filter: code },
      kb: { marker: "kb" },
    })
  })

  it("reports what a domain's answer may be missing beside its hits", async () => {
    jest
      .mocked(searchRetrieval)
      .mockResolvedValue(result({ domainNotes: [{ domain: "code", note: "still being built" }] }))
    const answer = await runRetrievalTool(
      "retrieval_search",
      { query: "x" },
      call(state([domain({ domain: "code" })]))
    )
    expect(answer).toEqual({
      ok: true,
      hits: [],
      degraded: [{ domain: "code", reason: "still being built" }],
    })
  })

  it("puts a domain's reranker guard on the whole search", async () => {
    const guard = jest.fn((reranker: unknown) => ({ guarded: reranker })) as never
    jest
      .mocked(buildRetrievalRuntime)
      .mockResolvedValue({ ...runtime, reranker: { model: "m" } } as never)
    await runRetrievalTool(
      "retrieval_search",
      { query: "x" },
      call(state([domain({ domain: "twin", rerankerGuard: guard })]))
    )
    expect(jest.mocked(searchRetrieval).mock.calls[0]![0].runtime?.reranker).toEqual({
      guarded: { model: "m" },
    })
  })

  it("leaves out a hit its domain did not describe", async () => {
    const kb = domain({ domain: "kb" })
    jest.mocked(kb.tools.describe).mockResolvedValue(new Map())
    jest
      .mocked(searchRetrieval)
      .mockResolvedValue(result({ hits: [{ domain: "kb", row: row("k1", "x"), score: 1 }] }))
    const answer = (await runRetrievalTool(
      "retrieval_search",
      { query: "x" },
      call(state([kb]))
    )) as {
      hits: unknown[]
    }
    expect(answer.hits).toEqual([])
  })

  it("refuses malformed arguments", async () => {
    const captured = state([domain({ domain: "kb" })])
    for (const args of [
      {},
      { query: "" },
      { query: "x", extra: 1 },
      { query: "x", domains: ["code"] },
      { query: "x", domains: [] },
      { query: "x", topK: 0 },
      { query: "x", topK: 21 },
    ])
      expect(await runRetrievalTool("retrieval_search", args, call(captured))).toEqual({
        ok: false,
        code: "invalid_arguments",
      })
    const withCode = state([domain({ domain: "code" })])
    for (const code of [
      "src",
      ["src"],
      null,
      { path: ["src"] },
      { paths: [] },
      { paths: [""] },
      { paths: ["a", "a"] },
      { paths: Array.from({ length: 21 }, (_, at) => `d${at}`) },
      { languages: ["cobol"] },
      { kinds: ["function", 1] },
      { tests: "no" },
      { constructor: {} },
    ])
      expect(
        await runRetrievalTool("retrieval_search", { query: "x", code }, call(withCode))
      ).toEqual({ ok: false, code: "invalid_arguments" })
    expect(searchRetrieval).not.toHaveBeenCalled()
  })
})

describe("the reading tools", () => {
  it("route to the domain's reader with the rest of the arguments", async () => {
    const reader = fakeReader()
    const captured = state([domain({ domain: "project", reader })])
    expect(
      await runRetrievalTool(
        "retrieval_read",
        { domain: "project", source: "f1", hit: "vd-1", maxChars: 50 },
        call(captured)
      )
    ).toEqual({ ok: true, text: "body" })
    expect(reader.read).toHaveBeenCalledWith({ source: "f1", hit: "vd-1", maxChars: 50 })
    await runRetrievalTool(
      "retrieval_read_outline",
      { domain: "project", source: "f1" },
      call(captured)
    )
    expect(reader.readOutline).toHaveBeenCalledWith({ source: "f1" })
    await runRetrievalTool("retrieval_locate", { domain: "project", source: "f1" }, call(captured))
    expect(reader.locate).toHaveBeenCalledWith({ source: "f1" })
    await runRetrievalTool("retrieval_list_sources", { domain: "project" }, call(captured))
    expect(reader.listSources).toHaveBeenCalledWith({})
    // Only a ranked listing can reach a model; a plain one is local.
    expect(runPersonalEgressOperation).not.toHaveBeenCalled()
    await runRetrievalTool(
      "retrieval_list_sources",
      { domain: "project", query: "login" },
      call(captured)
    )
    expect(runPersonalEgressOperation).toHaveBeenCalledTimes(1)
  })

  it("send code reads to the Code Graph tools", async () => {
    const captured = state([domain({ domain: "code" })])
    expect(
      await runRetrievalTool("retrieval_read", { domain: "code", source: "a.ts" }, call(captured))
    ).toMatchObject({ ok: false, code: "use_codegraph_tools" })
  })

  it("report a reader's refusal by its code", async () => {
    const reader = fakeReader()
    reader.read.mockRejectedValue(new RetrievalReadingError("revision_unavailable"))
    const captured = state([domain({ domain: "kb", reader })])
    expect(
      await runRetrievalTool("retrieval_read", { domain: "kb", source: "s" }, call(captured))
    ).toEqual({ ok: false, code: "revision_unavailable" })
    reader.read.mockRejectedValue(new Error("disk"))
    expect(
      await runRetrievalTool("retrieval_read", { domain: "kb", source: "s" }, call(captured))
    ).toEqual({ ok: false, code: "read_failed" })
  })

  it("refuse a domain the run cannot read and arguments outside the schema", async () => {
    const captured = state([
      domain({ domain: "kb", reader: fakeReader() }),
      domain({ domain: "twin" }),
    ])
    expect(
      await runRetrievalTool("retrieval_read", { domain: "twin", source: "s" }, call(captured))
    ).toEqual({ ok: false, code: "invalid_arguments" })
    expect(
      await runRetrievalTool(
        "retrieval_read",
        { domain: "kb", source: "s", charStart: -1 },
        call(captured)
      )
    ).toEqual({ ok: false, code: "invalid_arguments" })
  })

  it("let a personal egress denial through", async () => {
    jest.mocked(runPersonalEgressOperation).mockRejectedValueOnce(new PersonalEgressDeniedError())
    await expect(
      runRetrievalTool("retrieval_search", { query: "x" }, call(state([domain({ domain: "kb" })])))
    ).rejects.toBeInstanceOf(PersonalEgressDeniedError)
  })
})

describe("without a capture", () => {
  it("fails closed", async () => {
    expect(await runRetrievalTool("retrieval_search", { query: "x" }, call(undefined))).toEqual({
      ok: false,
      code: "retrieval_scope_unavailable",
    })
  })
})

it("limits reading instructions and schemas to the available domains and methods", () => {
  const surface = (domains: RetrievalToolDomain[]) =>
    toolFamily.surface({ sessionState: () => state(domains) } as never) as { instructions: string }
  expect(surface([domain({ domain: "kb" })]).instructions).not.toMatch(/retrieval_read/)
  const mixed = surface([
    domain({ domain: "code" }),
    domain({ domain: "kb", reader: fakeReader() }),
  ])
  expect(mixed.instructions).toContain("retrieval_read_outline")
  expect(mixed.instructions).toContain("readable domains: kb")
  expect(
    surface([
      domain({ domain: "project", reader: fakeReader() }),
      domain({ domain: "kb", reader: fakeReader() }),
    ]).instructions
  ).toContain("readable domains: project, kb")
  const twin = state([domain({ domain: "twin", reader: fakeReader() })])
  expect(retrievalToolEntries(twin).map((t) => t.name)).toEqual([
    "retrieval_search",
    "retrieval_read",
  ])
})
it("passes the abort signal to all reader methods", async () => {
  const reader = fakeReader(),
    signal = new AbortController().signal
  const ctx = { ...call(state([domain({ domain: "kb", reader })])), signal }
  for (const name of [
    "retrieval_read",
    "retrieval_list_sources",
    "retrieval_read_outline",
    "retrieval_locate",
  ]) {
    await runRetrievalTool(
      name,
      { domain: "kb", ...(name === "retrieval_list_sources" ? {} : { source: "s" }) },
      ctx
    )
  }
  for (const fn of Object.values(reader))
    expect(fn).toHaveBeenCalledWith(expect.objectContaining({ signal }))
})
