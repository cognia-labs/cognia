jest.mock("@/lib/retrieval/external", () => ({ searchSelectedRetrieval: jest.fn() }))
jest.mock("@/lib/db/projects", () => ({ getAllProjects: jest.fn() }))
jest.mock("@/lib/db/knowledge-bases", () => ({ getKnowledgeBasesByIds: jest.fn() }))
jest.mock("@/lib/db/twins", () => ({ getTwin: jest.fn() }))
jest.mock("@/lib/db/schema", () => ({ getDb: jest.fn() }))
jest.mock("@/lib/ai/agent/execution/contributions/tool-contributions", () => ({
  toolSurfaceHost: () => "brain",
}))

import { getKnowledgeBasesByIds } from "@/lib/db/knowledge-bases"
import { getAllProjects } from "@/lib/db/projects"
import { getDb } from "@/lib/db/schema"
import { getTwin } from "@/lib/db/twins"
import { searchSelectedRetrieval } from "@/lib/retrieval/external"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { getExecutor } from "../registry"
import { runRetrievalSearch } from "."

const runs = { get: jest.fn() }

function step(params: Record<string, unknown>, over: Partial<StepExecutionContext> = {}) {
  return {
    runId: "run-1",
    projectId: "p1",
    params,
    signal: new AbortController().signal,
    ...over,
  } as unknown as StepExecutionContext
}

function lastCall() {
  return jest.mocked(searchSelectedRetrieval).mock.calls.at(-1)!
}

const hit = {
  id: "h1",
  domain: "kb" as const,
  source: "s1",
  title: "Handbook",
  content: "Refunds take five days.",
  score: 0.9,
  citation: { revision: "r1", startOffset: 0, endOffset: 23 },
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getDb).mockReturnValue({ workflowRuns: runs } as never)
  runs.get.mockResolvedValue({ triggeredBy: { source: "schedule" } })
  jest.mocked(getAllProjects).mockResolvedValue([
    { id: "p1", roots: [{ id: "r1", path: "/repo/one" }] },
    {
      id: "p2",
      roots: [
        { id: "a", path: "/a" },
        { id: "b", path: "/b" },
      ],
    },
  ] as never)
  jest
    .mocked(getKnowledgeBasesByIds)
    .mockImplementation(
      async (ids) => ids.filter((id) => id.startsWith("kb-")).map((id) => ({ id })) as never
    )
  jest
    .mocked(getTwin)
    .mockImplementation(async (id) =>
      id === "t1"
        ? ({ id, archived: false } as never)
        : id === "old"
          ? ({ id, archived: true } as never)
          : undefined
    )
  jest.mocked(searchSelectedRetrieval).mockResolvedValue({
    hits: [hit],
    degraded: [],
    failedDomains: [],
    budget: { limit: 4000, used: 9, truncated: false },
  })
})

it("registers retrieval.search", () => {
  expect(getExecutor("retrieval.search", 1)).toBeDefined()
})

describe("what each domain reaches (D30)", () => {
  it("project and code are the run's workspace and its one folder", async () => {
    await runRetrievalSearch(step({ query: " refunds ", domains: ["project", "code"] }))
    const [capture, input] = lastCall()
    expect(capture.selection.project).toEqual({ project: expect.objectContaining({ id: "p1" }) })
    expect(capture.selection.code).toEqual({ cwd: "/repo/one" })
    expect(capture.host).toBe("brain")
    expect(capture.workspaceId).toBe("p1")
    expect(input).toMatchObject({
      query: "refunds",
      domains: ["project", "code"],
      topK: 8,
      tokenBudget: 4000,
    })
  })

  it("code needs rootId when the workspace has several folders, and refuses an unknown one", async () => {
    await runRetrievalSearch(step({ query: "q", domains: ["code"] }, { projectId: "p2" }))
    expect(lastCall()[0].selection.code).toEqual({
      unavailable: expect.stringMatching(/set rootId, one of: a, b/),
    })
    await runRetrievalSearch(
      step({ query: "q", domains: ["code"], rootId: "b" }, { projectId: "p2" })
    )
    expect(lastCall()[0].selection.code).toEqual({ cwd: "/b" })
    await expect(
      runRetrievalSearch(step({ query: "q", domains: ["code"], rootId: "zz" }, { projectId: "p2" }))
    ).rejects.toThrow(/rootId 'zz' is not a folder/)
  })

  it("a run without a workspace reaches neither project nor code, and says why", async () => {
    await runRetrievalSearch(
      step({ query: "q", domains: ["project", "code"] }, { projectId: undefined })
    )
    expect(lastCall()[0].selection).toEqual({
      project: { unavailable: "the run belongs to no workspace" },
      code: { unavailable: "the run belongs to no workspace" },
    })
  })

  it("the twin is the one named, live; never searched without one", async () => {
    await runRetrievalSearch(step({ query: "q", domains: ["twin"], twinId: "t1" }))
    expect(lastCall()[0].selection).toEqual({ twin: { twinId: "t1" } })
    for (const twinId of ["old", "missing"])
      await expect(
        runRetrievalSearch(step({ query: "q", domains: ["twin"], twinId }))
      ).rejects.toThrow(/was not found/)
    await expect(runRetrievalSearch(step({ query: "q", domains: ["twin"] }))).rejects.toThrow(
      /needs 'twinId'/
    )
  })
})

describe("knowledge bases keep knowledge.retrieve's guarantees", () => {
  it("checks sources by the run's entrypoint and trigger", async () => {
    await runRetrievalSearch(
      step(
        { query: "q", domains: ["kb"], knowledgeBaseIds: ["kb-1", "kb-1", " kb-2 "] },
        { executionBinding: { entrypoint: "http" } as never }
      )
    )
    expect(lastCall()[0].selection.kb).toEqual({
      knowledgeBaseIds: ["kb-1", "kb-2"],
      entrypoint: "http",
      triggeredBy: { source: "schedule" },
    })
  })

  it("fails on a base that does not exist", async () => {
    await expect(
      runRetrievalSearch(step({ query: "q", domains: ["kb"], knowledgeBaseIds: ["kb-1", "gone"] }))
    ).rejects.toThrow(/Knowledge Bases were not found: gone/)
    expect(searchSelectedRetrieval).not.toHaveBeenCalled()
  })

  it("reads the revisions the node pins, else the ones the run's lock froze", async () => {
    await runRetrievalSearch(
      step(
        {
          query: "q",
          domains: ["kb"],
          knowledgeBaseIds: ["kb-1", "kb-2"],
          revisionBindings: { "kb-1": "gen-a" },
        },
        {
          executionBinding: {
            dependencyLock: { indexes: { "knowledge:kb-1": "gen-x", "knowledge:kb-2:s": "gen-b" } },
          } as never,
        }
      )
    )
    expect(lastCall()[0].selection.kb).toMatchObject({
      revisionBindings: { "kb-1": ["gen-a"], "kb-2": ["gen-b"] },
    })
  })

  it("fails the step when a pinned search fails, and only reports an unpinned one", async () => {
    jest.mocked(searchSelectedRetrieval).mockResolvedValue({
      hits: [],
      degraded: [
        { domain: "kb", reason: "Frozen Knowledge Base revisions are unavailable: gen-a" },
      ],
      failedDomains: ["kb"],
    })
    await expect(
      runRetrievalSearch(
        step({
          query: "q",
          domains: ["kb"],
          knowledgeBaseIds: ["kb-1"],
          revisionBindings: { "kb-1": "gen-a" },
        })
      )
    ).rejects.toThrow(/pinned Knowledge Base search failed: Frozen/)
    const unpinned = await runRetrievalSearch(
      step({ query: "q", domains: ["kb"], knowledgeBaseIds: ["kb-1"] })
    )
    expect(unpinned.output).toMatchObject({ count: 0, degraded: [{ domain: "kb" }] })
  })

  it("needs at least one knowledge base id", async () => {
    await expect(runRetrievalSearch(step({ query: "q", domains: ["kb"] }))).rejects.toThrow(
      /needs at least one Knowledge Base ID/
    )
  })
})

describe("memory (D35)", () => {
  it("reads as the run, governed by its trigger binding, narrowed by the node", async () => {
    await runRetrievalSearch(
      step(
        {
          query: "q",
          domains: ["memory"],
          memoryCharacterId: " c-1 ",
          memoryTypes: ["semantic", "semantic", "bogus"],
        },
        { trigger: { binding: { sessionId: "s-1", characterId: "c-policy" } } as never }
      )
    )
    expect(lastCall()[0].selection).toEqual({
      memory: {
        workflowRunId: "run-1",
        executionRunId: "execution:workflow:run-1",
        sessionId: "s-1",
        policyCharacterId: "c-policy",
        characterId: "c-1",
        projectId: "p1",
        types: ["semantic"],
      },
    })
    expect(lastCall()[1]).toMatchObject({ domains: ["memory"] })
  })

  it("reads every type and the run's own reader when the node narrows nothing", async () => {
    await runRetrievalSearch(
      step({ query: "q", domains: ["memory"] }, { projectId: undefined, trigger: {} as never })
    )
    expect(lastCall()[0].selection).toEqual({
      memory: { workflowRunId: "run-1", executionRunId: "execution:workflow:run-1" },
    })
  })

  it("still answers when memory cannot be read, and says why", async () => {
    jest.mocked(searchSelectedRetrieval).mockResolvedValue({
      hits: [hit],
      degraded: [{ domain: "memory", reason: "long-term memory is off" }],
      failedDomains: ["memory"],
    })
    const result = await runRetrievalSearch(
      step(
        { query: "q", domains: ["kb", "memory"], knowledgeBaseIds: ["kb-1"] },
        { trigger: {} as never }
      )
    )
    expect(result.output).toMatchObject({
      count: 1,
      degraded: [{ domain: "memory", reason: "long-term memory is off" }],
    })
  })
})

describe("the step's output (D31)", () => {
  it("keeps each hit's whole text and a prompt-ready context block", async () => {
    const result = await runRetrievalSearch(
      step({ query: "q", domains: ["kb"], knowledgeBaseIds: ["kb-1"], topK: 99, tokenBudget: 500 })
    )
    expect(result.output).toEqual({
      context: "[1] Handbook\nRefunds take five days.",
      hits: [hit],
      count: 1,
      degraded: [],
      budget: { limit: 4000, used: 9, truncated: false },
    })
    expect(lastCall()[1]).toMatchObject({ topK: 50, tokenBudget: 500 })
  })

  it("refuses an empty query or no domain before searching", async () => {
    await expect(runRetrievalSearch(step({ query: "  ", domains: ["project"] }))).rejects.toThrow(
      /non-empty 'query'/
    )
    await expect(runRetrievalSearch(step({ query: "q", domains: ["web"] }))).rejects.toThrow(
      /at least one domain/
    )
    expect(searchSelectedRetrieval).not.toHaveBeenCalled()
  })
})
