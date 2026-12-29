jest.mock("./code-search", () => ({ searchCodeIndex: jest.fn() }))

import { searchCodeIndex, type CodeSearchHit, type CodeSearchResult } from "./code-search"
import { NO_WORKING_DIRECTORY, codeHitOf, port } from "./code-domain"
import { RetrievalDomainUnavailableError } from "./domain-errors"

function hit(over: Partial<CodeSearchHit> = {}): CodeSearchHit {
  return {
    id: "src/fmt.ts::formatInput",
    kind: "function",
    name: "formatInput",
    qualifiedName: "formatInput",
    file: "src/fmt.ts",
    language: "typescript",
    startLine: 1,
    endLine: 3,
    signature: "function formatInput(s: string)",
    docstring: "Trims the input.",
    match: "name",
    snippet: "export function formatInput(s: string) {\n  return s.trim()\n}",
    snippetStartLine: 1,
    snippetEndLine: 3,
    startOffset: 0,
    endOffset: 58,
    isCut: false,
    contentHash: "a".repeat(40),
    ...over,
  }
}

function found(hits: CodeSearchHit[], notes: string[] = []): CodeSearchResult {
  return {
    status: "ok",
    root: "/repo",
    hits,
    generation: "gen-1",
    coverage: {
      building: false,
      unchecked: false,
      stale: [],
      files: { indexed: 2, pending: 0, skipped: 0, incomplete: 0 },
      failure: null,
    },
    notes,
  }
}

const scope = { cwd: "/repo/src", sandbox: null }

afterEach(() => jest.mocked(searchCodeIndex).mockReset())

describe("code retrieval domain", () => {
  it("hands over the index's hits in the index's order, as ranked rows", async () => {
    const section = hit({
      id: "docs/a.md::docs/a.md#Format",
      kind: "section",
      name: "Format",
      qualifiedName: "docs/a.md#Format",
      file: "docs/a.md",
      language: "markdown",
      signature: "## Format",
      docstring: "How input is formatted.",
      snippet: "## Format\n\nHow input is formatted.",
    })
    jest.mocked(searchCodeIndex).mockResolvedValue(found([section, hit()]))
    const result = await port.searchRows(scope, undefined, {
      query: " format ",
      candidates: 32,
      topK: 8,
    })
    expect(searchCodeIndex).toHaveBeenCalledWith(
      { cwd: "/repo/src", sandbox: null, query: "format", limit: 8 },
      undefined
    )
    expect(result.generationKey).toBe("code:gen-1")
    expect(result.ranked).toBe(true)
    expect(result.rows.map((row) => [row.id, row.score])).toEqual([
      [section.id, 1],
      [hit().id, 0.5],
    ])
    const [, fn] = result.rows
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
    expect(codeHitOf(result.rows[0]!)?.kind).toBe("section")
  })

  it("passes on the filter, the signal and what the answer may be missing", async () => {
    jest.mocked(searchCodeIndex).mockResolvedValue(found([], ["The index is still being built."]))
    const { signal } = new AbortController()
    const filter = { paths: ["src"], tests: false }
    const result = await port.searchRows({ ...scope, filter }, signal, {
      query: "x",
      candidates: 20,
      topK: 5,
    })
    expect(searchCodeIndex).toHaveBeenCalledWith(
      { cwd: "/repo/src", sandbox: null, query: "x", limit: 5, filter },
      signal
    )
    expect(result.rows).toEqual([])
    expect(result.notes).toEqual(["The index is still being built."])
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
    expect(await port.searchRows(scope)).toEqual({
      rows: [],
      generationKey: "code:none",
      ranked: true,
    })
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

  const on = { builtinTools: { codeGraph: true } }
  const cwd = { codeScope: { cwd: "/repo" } }

  it("search the run's working directory, in its sandbox, while Code Graph is on", () => {
    const sandbox = { launcher: "x", writableRoots: ["/repo"], readableRoots: [], network: false }
    for (const host of ["desktop", "cli", "brain"]) {
      expect(
        tools.scope(
          turn({ host, settings: on, hostDeps: { codeScope: { cwd: "/repo", sandbox } } })
        )
      ).toEqual({ cwd: "/repo", sandbox })
      expect(tools.scope(turn({ host, settings: on, hostDeps: cwd }))).toEqual({
        cwd: "/repo",
        sandbox: null,
      })
    }
    for (const hostDeps of [{}, { codeScope: {} }, { codeScope: { cwd: " " } }])
      expect(tools.scope(turn({ settings: on, hostDeps }))).toEqual({
        unavailable: NO_WORKING_DIRECTORY,
      })
  })

  it("sit out by default, when switched off, and where there is no index", () => {
    expect(tools.scope(turn({ hostDeps: cwd }))).toBeNull()
    expect(tools.scope(turn({ settings: { builtinTools: {} }, hostDeps: cwd }))).toBeNull()
    const off = { builtinTools: { codeGraph: false } }
    expect(tools.scope(turn({ settings: off, hostDeps: cwd }))).toBeNull()
    for (const host of ["web", "mobile"])
      expect(tools.scope(turn({ host, settings: on, hostDeps: cwd }))).toBeNull()
  })

  it("name a hit by its file and lines; code is read through Code Graph", async () => {
    const cut = hit({
      id: "src/big.ts::big",
      file: "src/big.ts",
      isCut: true,
      endLine: 90,
      snippetStartLine: 40,
      snippetEndLine: 52,
    })
    jest.mocked(searchCodeIndex).mockResolvedValue(found([hit(), cut]))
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
        match: "name",
      },
    })
    expect(described.get(cut.id)!.details).toMatchObject({ endLine: 90, snippetLines: [40, 52] })
    expect(tools.reader).toBeUndefined()
    expect(tools.guidance).toContain("codegraph_node")
  })
})
