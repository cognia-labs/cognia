jest.mock("./code-search", () => ({ searchCodeIndex: jest.fn() }))

import { searchCodeIndex, type CodeSearchHit } from "./code-search"
import { NO_WORKING_DIRECTORY, codeHitOf, port } from "./code-domain"
import { RetrievalDomainUnavailableError } from "./domain-errors"

function hit(over: Partial<CodeSearchHit> = {}): CodeSearchHit {
  return {
    id: "src/fmt.ts::formatInput::1",
    kind: "function",
    name: "formatInput",
    qualifiedName: "formatInput",
    file: "src/fmt.ts",
    language: "typescript",
    startLine: 1,
    endLine: 3,
    signature: "function formatInput(s: string)",
    docstring: "Trims the input.",
    snippet: "export function formatInput(s: string) {\n  return s.trim()\n}",
    score: 7.5,
    contentHash: "a".repeat(40),
    startOffset: 0,
    endOffset: 58,
    ...over,
  }
}

const scope = { cwd: "/repo/src", sandbox: null }

afterEach(() => jest.mocked(searchCodeIndex).mockReset())

describe("code retrieval domain", () => {
  it("hands the kernel the index's candidates for the query as rows", async () => {
    const section = hit({
      id: "docs/a.md::docs/a.md#Format::4",
      kind: "section",
      name: "Format",
      qualifiedName: "docs/a.md#Format",
      file: "docs/a.md",
      language: "markdown",
      signature: "## Format",
      docstring: "How input is formatted.",
      snippet: "## Format\n\nHow input is formatted.",
    })
    jest.mocked(searchCodeIndex).mockResolvedValue({
      status: "ok",
      root: "/repo",
      hits: [hit(), section],
      generation: "gen-1",
      pending: 0,
    })
    const result = await port.searchRows(scope, undefined, {
      query: " format ",
      candidates: 32,
      topK: 8,
    })
    expect(searchCodeIndex).toHaveBeenCalledWith(
      { cwd: "/repo/src", sandbox: null, query: "format", limit: 32 },
      undefined
    )
    expect(result.generationKey).toBe("code:gen-1")
    expect(result.rows.map((row) => row.id)).toEqual([hit().id, section.id])
    const [fn] = result.rows
    expect(fn).toMatchObject({
      sourceId: "src/fmt.ts",
      content: hit().snippet,
      citation: { sourceRevision: "a".repeat(40), startOffset: 0, endOffset: 58 },
    })
    expect(fn!.keywordText).toBe(
      "formatInput\nformatInput\nfunction formatInput(s: string)\nTrims the input."
    )
    expect(fn!.tokenCount).toBe(Math.ceil(hit().snippet.length / 4))
    expect(fn!.vectorCollection).toBeUndefined()
    expect(codeHitOf(result.rows[1]!)?.kind).toBe("section")
  })

  it("reports the index's reason when code search is unavailable", async () => {
    jest.mocked(searchCodeIndex).mockResolvedValue({
      status: "unavailable",
      reason: "no SQLite binding",
    })
    const failure = port.searchRows(scope, undefined, { query: "x", candidates: 20, topK: 5 })
    await expect(failure).rejects.toBeInstanceOf(RetrievalDomainUnavailableError)
    await expect(failure).rejects.toThrow("no SQLite binding")
  })

  it("searches nothing without a query, and has no corpora to rebuild", async () => {
    expect(await port.searchRows(scope)).toEqual({ rows: [], generationKey: "code:none" })
    expect(searchCodeIndex).not.toHaveBeenCalled()
    expect(await port.listCorpora()).toEqual([])
    expect(await port.rebuildCorpus("code:x", new AbortController().signal)).toEqual({
      status: "gone",
    })
    expect(port.corpusPrefix).toBe("code:")
  })
})

describe("code retrieval tools", () => {
  const tools = port.tools!
  const turn = (fields: Record<string, unknown>) =>
    ({ host: "desktop", settings: null, hostDeps: {}, ...fields }) as never

  it("search the run's working directory while Code Graph is on, on hosts with an index", () => {
    const sandbox = { launcher: "x", writableRoots: ["/repo"], readableRoots: [], network: false }
    expect(tools.scope(turn({ hostDeps: { codeScope: { cwd: "/repo", sandbox } } }))).toEqual({
      cwd: "/repo",
      sandbox,
    })
    expect(tools.scope(turn({ hostDeps: { codeScope: { cwd: "/repo" } } }))).toEqual({
      cwd: "/repo",
      sandbox: null,
    })
    expect(tools.scope(turn({ hostDeps: { codeScope: {} } }))).toEqual({
      unavailable: NO_WORKING_DIRECTORY,
    })
    const off = { builtinTools: { codeGraph: false } }
    expect(tools.scope(turn({ settings: off, hostDeps: { codeScope: { cwd: "/r" } } }))).toBeNull()
    for (const host of ["web", "mobile"])
      expect(tools.scope(turn({ host, hostDeps: { codeScope: { cwd: "/r" } } }))).toBeNull()
  })

  it("name a hit by its file and lines; code is read through Code Graph", async () => {
    jest.mocked(searchCodeIndex).mockResolvedValue({
      status: "ok",
      root: "/repo",
      hits: [hit()],
      generation: "g",
      pending: 0,
    })
    const { rows } = await port.searchRows(scope, undefined, {
      query: "format",
      candidates: 5,
      topK: 5,
    })
    const described = await tools.describe(
      rows.map((row) => ({ row, score: 1 })),
      scope
    )
    expect(described.get(hit().id)).toEqual({
      source: "src/fmt.ts",
      title: "src/fmt.ts:1",
      details: {
        kind: "function",
        name: "formatInput",
        qualifiedName: "formatInput",
        startLine: 1,
        endLine: 3,
        language: "typescript",
      },
    })
    expect(tools.reader).toBeUndefined()
    expect(tools.guidance).toContain("codegraph_node")
  })
})
