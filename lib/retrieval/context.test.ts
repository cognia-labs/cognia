jest.mock("@/lib/modules/ports", () => ({ loadPortCollection: jest.fn() }))
jest.mock("./runtime", () => ({ buildRetrievalRuntime: jest.fn() }))
jest.mock("./search", () => ({ searchRetrieval: jest.fn() }))

import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import { loadPortCollection } from "@/lib/modules/ports"
import type { RetrievalSearchRow } from "@/types/modules/ports/retrieval-domain"
import { DEFAULT_RETRIEVAL_SETTINGS } from "@/types/retrieval/settings"
import { contributions } from "./context"
import { buildRetrievalRuntime } from "./runtime"
import { searchRetrieval, type RetrievalSearchResult } from "./search"

const search = contributions.find((contribution) => contribution.id === "search")!

function row(id: string, content: string): RetrievalSearchRow {
  return {
    id,
    sourceId: `src-${id}`,
    keywordText: content,
    content,
    tokenCount: 3,
    citation: { sourceRevision: "g", startOffset: 0, endOffset: content.length },
  }
}

function turn(fields: Partial<ContextTurnContext> = {}): ContextTurnContext {
  return {
    session: { id: "s1" } as ContextTurnContext["session"],
    agent: { id: "agent-1" } as ContextTurnContext["agent"],
    settings: null,
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    host: "desktop",
    activeProject: { id: "ws-1" } as ContextTurnContext["activeProject"],
    query: { text: "how do refunds work?", embedding: [0.1, 0.2] },
    hostDeps: {},
    grant: null,
    kernelRetrieval: { identityTexts: [] },
    ...fields,
  }
}

const projectScope = { projectId: "ws-1", fileIds: ["f1"], fileNames: { f1: "guide.md" } }
const kbScope = { knowledgeBaseIds: ["kb-1"] }

const projectPort = {
  domain: "project",
  turnScope: jest.fn(() => projectScope as unknown),
  present: jest.fn(),
}
const kbPort = { domain: "kb", turnScope: jest.fn(() => kbScope as unknown), present: jest.fn() }
const twinPort = { domain: "twin", searchRows: jest.fn() }

function result(fields: Partial<RetrievalSearchResult> = {}): RetrievalSearchResult {
  return {
    hits: [],
    degraded: false,
    reasons: [],
    vectorFailures: [],
    failedDomains: [],
    domainFailures: [],
    budget: { limit: 4000, used: 0, truncated: false },
    ...fields,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  projectPort.turnScope.mockReturnValue(projectScope)
  kbPort.turnScope.mockReturnValue(kbScope)
  jest.mocked(loadPortCollection).mockResolvedValue({
    members: [
      { module: "project-knowledge", port: projectPort },
      { module: "knowledge-base", port: kbPort },
      { module: "twin", port: twinPort },
    ],
    failures: [],
  } as never)
  jest.mocked(buildRetrievalRuntime).mockResolvedValue({
    settings: { ...DEFAULT_RETRIEVAL_SETTINGS, budget: { topK: 6, tokenBudget: 900 } },
  })
  projectPort.present.mockImplementation(async (hits: Array<{ row: RetrievalSearchRow }>) => ({
    labels: new Map(hits.map(({ row }) => [row.id, `guide.md, ${row.id}`])),
    sources: { retrievedChunks: [{ chunkId: "pc" }], degraded: false },
  }))
  kbPort.present.mockImplementation(async (hits: Array<{ row: RetrievalSearchRow }>) => ({
    labels: new Map(hits.map(({ row }) => [row.id, `Product / ${row.id}`])),
    sources: { retrievedChunks: [], citations: [], failures: [], degraded: false },
  }))
})

describe("the retrieval module's reader", () => {
  const reader = contributions.find((contribution) => contribution.id === "reader")!

  it("adds no text and leaves the tools' reach as session state", async () => {
    const codeTools = {
      scope: jest.fn(() => ({ cwd: "/repo", sandbox: null })),
      describe: jest.fn(),
    }
    jest.mocked(loadPortCollection).mockResolvedValue({
      members: [
        { module: "project-knowledge", port: projectPort },
        { module: "retrieval", port: { domain: "code", tools: codeTools } },
      ],
      failures: [],
    } as never)
    expect(reader.cache).toBe("turn")
    const section = (await reader.produce(turn())) as { text: string; sessionState: unknown }
    expect(section.text).toBe("")
    expect(section.sessionState).toMatchObject({
      domains: [{ domain: "code", scope: { cwd: "/repo", sandbox: null }, reader: null }],
      unavailable: {},
      promptScope: { workspaceId: "ws-1", agentId: "agent-1" },
    })
    expect(codeTools.scope).toHaveBeenCalled()
  })
})

describe("the retrieval module's turn search", () => {
  it("is a turn section in the retrieval slot with a longer deadline", () => {
    expect(contributions.map((contribution) => contribution.id)).toEqual(["reader", "search"])
    expect(search).toMatchObject({ cache: "turn", slot: "retrieval", deadlineMs: 15_000 })
  })

  it("searches every injected domain's scope in one pass, under the shared budget", async () => {
    jest.mocked(searchRetrieval).mockResolvedValue(result())
    await search.produce(turn())
    expect(searchRetrieval).toHaveBeenCalledTimes(1)
    expect(searchRetrieval).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "how do refunds work?",
        scopes: { project: projectScope, kb: kbScope },
        topK: 6,
        tokenBudget: 900,
        precomputedEmbedding: [0.1, 0.2],
        corrective: { minKeep: 1 },
        promptScope: { workspaceId: "ws-1", agentId: "agent-1" },
      })
    )
    // The twin is searched by its identity section, never injected here.
    expect(twinPort.searchRows).not.toHaveBeenCalled()
  })

  it("keeps out a row whose text leaks PII", async () => {
    jest.mocked(searchRetrieval).mockResolvedValue(result())
    await search.produce(turn())
    const { keepRow } = jest.mocked(searchRetrieval).mock.calls[0]![0]
    expect(keepRow!("project", row("a", "Use pnpm."))).toBe(true)
    expect(keepRow!("kb", row("b", "Mail jane.doe@example.com"))).toBe(false)
  })

  it("writes the hits in rank order under each domain's label, and reports each domain's sources", async () => {
    jest.mocked(searchRetrieval).mockResolvedValue(
      result({
        hits: [
          { domain: "kb", row: row("k1", "Refunds take five days."), score: 0.05 },
          { domain: "project", row: row("p1", "Refund policy lives in guide.md."), score: 0.04 },
        ],
        budget: { limit: 900, used: 6, truncated: false },
      })
    )
    const section = await search.produce(turn())
    expect(section!.text).toBe(
      "## Retrieved knowledge\n" +
        "The following excerpts are retrieved from this workspace's knowledge files and the " +
        "agent's knowledge bases. Use them when they are relevant to the user's request, and " +
        "cite each one by the source named in its brackets.\n\n" +
        "[Product / k1]\nRefunds take five days.\n\n" +
        "[guide.md, p1]\nRefund policy lives in guide.md."
    )
    expect(section!.sources).toEqual({
      budget: { limit: 900, used: 6, truncated: false },
      degraded: false,
      reasons: [],
      project: { retrievedChunks: [{ chunkId: "pc" }], degraded: false },
      kb: { retrievedChunks: [], citations: [], failures: [], degraded: false },
    })
    expect(projectPort.present).toHaveBeenCalledWith(
      [{ row: expect.objectContaining({ id: "p1" }), score: 0.04 }],
      projectScope,
      { failures: [], degraded: false, budget: { limit: 900, used: 6, truncated: false } }
    )
  })

  it("hands each domain only its own vector failures, and leaves out a hit with no label", async () => {
    jest.mocked(searchRetrieval).mockResolvedValue(
      result({
        hits: [{ domain: "project", row: row("p1", "kept"), score: 0.1 }],
        degraded: true,
        vectorFailures: [{ domain: "kb", collection: "c_kb", reason: "dimension-mismatch" }],
      })
    )
    projectPort.present.mockResolvedValueOnce({
      labels: new Map(),
      sources: { retrievedChunks: [], degraded: true },
    })
    const section = await search.produce(turn())
    expect(kbPort.present).toHaveBeenCalledWith(
      [],
      kbScope,
      expect.objectContaining({
        failures: [{ domain: "kb", collection: "c_kb", reason: "dimension-mismatch" }],
      })
    )
    // Nothing to inject, but the degradation is reported for the UI.
    expect(section!.text).toBe("")
    expect(section!.sources).toMatchObject({ degraded: true })
  })

  it("reports nothing beside a section with no hits and no degradation", async () => {
    jest.mocked(searchRetrieval).mockResolvedValue(result())
    const section = await search.produce(turn())
    expect(section).toEqual({ text: "" })
    expect(projectPort.present).not.toHaveBeenCalled()
    expect(kbPort.present).not.toHaveBeenCalled()
  })

  it("skips without a query, or when no domain reads anything this turn", async () => {
    expect(await search.produce(turn({ query: { text: "  ", embedding: null } }))).toBeNull()
    projectPort.turnScope.mockReturnValue(null)
    kbPort.turnScope.mockReturnValue(null)
    expect(await search.produce(turn())).toBeNull()
    expect(buildRetrievalRuntime).not.toHaveBeenCalled()
    expect(searchRetrieval).not.toHaveBeenCalled()
  })

  it("searches only the domains that read something", async () => {
    kbPort.turnScope.mockReturnValue(null)
    jest.mocked(searchRetrieval).mockResolvedValue(result())
    await search.produce(turn({ activeProject: null, agent: null }))
    expect(jest.mocked(searchRetrieval).mock.calls[0]![0]).toMatchObject({
      scopes: { project: projectScope },
      promptScope: {},
    })
  })
})
