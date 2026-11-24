jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "acct_a" }))
jest.mock("@/lib/db/knowledge-bases", () => ({
  createKnowledgeBaseSource: jest.fn(),
  getKnowledgeBasesByIds: jest.fn(),
  getKnowledgeBaseSourcesByIds: jest.fn(),
  updateKnowledgeBaseSource: jest.fn(),
}))
jest.mock("@/lib/db/schema", () => ({ getDb: jest.fn() }))
jest.mock("@/lib/knowledge-base/ingest/persist", () => ({ persistKnowledgeBaseChunks: jest.fn() }))
jest.mock("@/lib/knowledge-base/revisions", () => ({
  assertKnowledgeBaseRevisionBindings: jest.fn().mockResolvedValue(undefined),
}))
jest.mock("@/lib/knowledge-base/runtime/retrieve", () => ({
  retrieveAgentKnowledge: jest.fn(),
}))
jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))
jest.mock("@/lib/retrieval/ingest/embed", () => ({
  ...jest.requireActual("@/lib/retrieval/ingest/embed"),
  embedGatedChunks: jest.fn(),
}))
jest.mock("@/lib/retrieval/ingest/deps", () => ({
  ...jest.requireActual("@/lib/retrieval/ingest/deps"),
  buildRetrievalIngestDeps: jest.fn(),
}))
jest.mock("@/lib/workflow/knowledge/artifacts", () => ({
  openWorkflowKnowledgeArtifact: jest.fn(),
  storeWorkflowKnowledgeArtifact: jest.fn(),
}))

import { persistKnowledgeBaseChunks } from "@/lib/knowledge-base/ingest/persist"
import { getKnowledgeBasesByIds, getKnowledgeBaseSourcesByIds } from "@/lib/db/knowledge-bases"
import { getDb } from "@/lib/db/schema"
import { assertKnowledgeBaseRevisionBindings } from "@/lib/knowledge-base/revisions"
import { retrieveAgentKnowledge } from "@/lib/knowledge-base/runtime/retrieve"
import { EmbeddingPiiLeakError, embedGatedChunks } from "@/lib/retrieval/ingest/embed"
import { buildRetrievalIngestDeps } from "@/lib/retrieval/ingest/deps"
import {
  openWorkflowKnowledgeArtifact,
  storeWorkflowKnowledgeArtifact,
} from "@/lib/workflow/knowledge/artifacts"
import { getExecutor } from "@/lib/workflow/nodes/registry"
import {
  runKnowledgeEmbed,
  runKnowledgeTransform,
  runKnowledgeChunk,
  runKnowledgeIndex,
  runKnowledgeParse,
  runKnowledgePublish,
  runKnowledgeRetrieve,
} from "./workflow-nodes"

function context(
  params: Record<string, unknown>
): import("@/types/workflow/visual").StepExecutionContext {
  return {
    runId: "run_a",
    workflowId: "wf_a",
    stepId: "step_a",
    params,
    upstream: {},
    trigger: { workflowId: "wf_a", kind: "trigger.manual", payload: {}, originAt: 1 },
    signal: new AbortController().signal,
    log: jest.fn(),
    resolveSecret: jest.fn(),
  }
}

const chunk = {
  content: "Contact [REDACTED]",
  contentRedacted: "Contact [REDACTED]",
  charStart: 0,
  charEnd: 18,
  strategy: "paragraph",
  tokenCount: 4,
  metadata: {},
}

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(storeWorkflowKnowledgeArtifact)
    .mockResolvedValue({ artifactId: "next", stage: "embedded" } as never)
  jest.mocked(buildRetrievalIngestDeps).mockResolvedValue({
    vectorBackend: "native",
    vector: {
      store: {} as never,
      embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "sk" },
    },
  })
})

it("registers every workflow-native knowledge stage", () => {
  for (const kind of [
    "source",
    "parse",
    "transform",
    "chunk",
    "embed",
    "index",
    "publish",
    "retrieve",
  ]) {
    expect(getExecutor(`knowledge.${kind}` as never, 1)).toBeDefined()
  }
})

it("retrieves only ACL-authorized chunks with stable revisions and answer citations", async () => {
  jest
    .mocked(getKnowledgeBasesByIds)
    .mockResolvedValue([{ id: "kb_1", name: "Docs", createdAt: 1, updatedAt: 1 }])
  jest.mocked(getDb).mockReturnValue({
    workflowRuns: {
      get: jest.fn().mockResolvedValue({
        triggeredBy: {
          source: "api",
          initiator: { authenticated: true, principalId: "member_1", groupIds: ["team_1"] },
        },
      }),
    },
  } as never)
  jest.mocked(retrieveAgentKnowledge).mockImplementation(async (input) => {
    expect(input).toMatchObject({
      knowledgeBaseIds: ["kb_1"],
      userMessage: "question",
      topK: 4,
      tokenBudget: 4000,
      revisionBindings: { kb_1: ["gen_1"] },
    })
    const allowed = input.authorizeSource?.({
      id: "source_1",
      acl: { visibility: "restricted", groupIds: ["team_1"] },
    } as never)
    expect(allowed).toBe(true)
    return {
      systemPromptSection: "Allowed context",
      retrievedChunks: [
        {
          chunk: {
            id: "chunk_1",
            knowledgeBaseId: "kb_1",
            sourceId: "source_1",
            generationId: "gen_1",
            contentHash: "hash_1",
            content: "Approved text",
            charStart: 4,
            charEnd: 17,
          },
          score: 0.9,
        },
      ],
      citations: [
        {
          scope: "agent-knowledge-base",
          knowledgeBaseId: "kb_1",
          knowledgeBaseName: "Docs",
          sourceId: "source_1",
          sourceTitle: "Guide",
          chunkId: "chunk_1",
          charStart: 4,
          charEnd: 17,
          pageNumber: 2,
          score: 0.9,
        },
      ],
      failures: [],
      degraded: false,
      budget: { limit: 100, used: 4, truncated: false },
    } as never
  })

  await expect(
    runKnowledgeRetrieve({
      ...context({
        knowledgeBaseIds: ["kb_1"],
        query: "question",
        revisionBindings: { kb_1: "gen_1" },
      }),
      executionBinding: {
        entrypoint: "portal",
        dependencyLock: { workflows: {}, indexes: {} },
      },
    } as never)
  ).resolves.toMatchObject({
    output: {
      context: "Allowed context",
      results: [
        {
          revisionId: "gen_1",
          documentId: "source_1",
          acl: { allowed: true, reason: "group" },
        },
      ],
      citations: [{ revisionId: "gen_1", location: "page:2" }],
    },
  })
})

it("fails closed when a frozen revision is no longer a valid generation", async () => {
  jest
    .mocked(getKnowledgeBasesByIds)
    .mockResolvedValue([{ id: "kb_1", name: "Docs", createdAt: 1, updatedAt: 1 }])
  jest.mocked(getDb).mockReturnValue({
    workflowRuns: { get: jest.fn().mockResolvedValue({ triggeredBy: { source: "api" } }) },
  } as never)
  jest
    .mocked(assertKnowledgeBaseRevisionBindings)
    .mockRejectedValueOnce(new Error("Frozen Knowledge Base revisions are unavailable: gen_old"))

  await expect(
    runKnowledgeRetrieve(
      context({
        knowledgeBaseIds: ["kb_1"],
        query: "question",
        revisionBindings: { kb_1: "gen_old" },
      })
    )
  ).rejects.toThrow("Frozen Knowledge Base revisions are unavailable")
  expect(retrieveAgentKnowledge).not.toHaveBeenCalled()
})

it("sizes one ranked pool by the per-base count and searches without a vector runtime", async () => {
  jest.mocked(getKnowledgeBasesByIds).mockResolvedValue([
    { id: "kb_1", name: "Docs", createdAt: 1, updatedAt: 1 },
    { id: "kb_2", name: "Notes", createdAt: 1, updatedAt: 1 },
  ])
  jest.mocked(getDb).mockReturnValue({
    workflowRuns: { get: jest.fn().mockResolvedValue({ triggeredBy: { source: "api" } }) },
  } as never)
  jest.mocked(retrieveAgentKnowledge).mockResolvedValue({
    systemPromptSection: null,
    retrievedChunks: [],
    citations: [],
    failures: [],
    degraded: false,
    budget: { limit: 900, used: 0, truncated: false },
  })

  await expect(
    runKnowledgeRetrieve(
      context({ knowledgeBaseIds: ["kb_1", "kb_2"], query: "question", topKPerBase: 3, tokenBudget: 900 })
    )
  ).resolves.toMatchObject({ output: { context: null, results: [], degraded: false } })
  expect(retrieveAgentKnowledge).toHaveBeenCalledWith(
    expect.objectContaining({ topK: 6, tokenBudget: 900, revisionBindings: {} })
  )
})

it("embeds every protected chunk in one gated batch", async () => {
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValue({
    knowledgeBaseId: "kb_1",
    sourceId: "src_1",
    fingerprint: "hash",
    chunks: [chunk, chunk],
  })
  jest.mocked(embedGatedChunks).mockResolvedValue({
    embeddings: [
      [0.1, 0.2],
      [0.3, 0.4],
    ],
  })
  await expect(runKnowledgeEmbed(context({ artifactId: "chunked" }))).resolves.toMatchObject({
    output: { artifactId: "next", vectorCount: 2 },
  })
  expect(embedGatedChunks).toHaveBeenCalledTimes(1)
  expect(embedGatedChunks).toHaveBeenCalledWith(
    ["Contact [REDACTED]", "Contact [REDACTED]"],
    expect.objectContaining({ model: "text-embedding-3-small" }),
    expect.objectContaining({ profileId: "workflow-knowledge:kb_1", vectorBackend: "native" })
  )
  expect(storeWorkflowKnowledgeArtifact).toHaveBeenCalledWith(
    expect.objectContaining({
      value: expect.objectContaining({
        embeddingModel: { provider: "openai", model: "text-embedding-3-small" },
      }),
    })
  )
})

it("passes chunks through unembedded while no embedding is configured", async () => {
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValue({
    knowledgeBaseId: "kb_1",
    sourceId: "src_1",
    fingerprint: "hash",
    chunks: [chunk],
  })
  jest.mocked(buildRetrievalIngestDeps).mockResolvedValue({ vectorBackend: "native" })
  await expect(runKnowledgeEmbed(context({ artifactId: "chunked" }))).resolves.toMatchObject({
    output: { vectorCount: 0 },
  })
  expect(embedGatedChunks).not.toHaveBeenCalled()
  const stored = jest.mocked(storeWorkflowKnowledgeArtifact).mock.calls[0][0].value as {
    embeddings: number[][]
    embeddingModel?: unknown
  }
  expect(stored.embeddings).toEqual([])
  expect(stored.embeddingModel).toBeUndefined()
})

it("does not retry a batch the PII gate refused", async () => {
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValue({
    knowledgeBaseId: "kb_1",
    sourceId: "src_1",
    fingerprint: "hash",
    chunks: [chunk],
  })
  jest.mocked(embedGatedChunks).mockRejectedValue(new EmbeddingPiiLeakError(0))
  await expect(runKnowledgeEmbed(context({ artifactId: "chunked" }))).rejects.toMatchObject({
    message: expect.stringContaining("still contains PII"),
  })
  expect(storeWorkflowKnowledgeArtifact).not.toHaveBeenCalled()
})

it("indexes a keyword-only artifact without vectors", async () => {
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValue({
    knowledgeBaseId: "kb_1",
    sourceId: "src_1",
    fingerprint: "hash",
    chunks: [chunk],
    embeddings: [],
    vectorBackend: "native",
  })
  await expect(runKnowledgeIndex(context({ artifactId: "embedded" }))).resolves.toMatchObject({
    output: { vectorCount: 0 },
  })
})

it("blocks an index artifact with inconsistent vector dimensions", async () => {
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValue({
    knowledgeBaseId: "kb_1",
    sourceId: "src_1",
    fingerprint: "hash",
    chunks: [chunk, chunk],
    embeddings: [[0.1], [0.2, 0.3]],
    vectorBackend: "native",
  })
  await expect(runKnowledgeIndex(context({ artifactId: "embedded" }))).rejects.toThrow(
    "inconsistent dimensions"
  )
  expect(storeWorkflowKnowledgeArtifact).not.toHaveBeenCalled()
})

it("publishes only validated artifacts through the generation swap repository", async () => {
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValue({
    knowledgeBaseId: "kb_1",
    sourceId: "src_1",
    fingerprint: "hash",
    chunks: [chunk],
    embeddings: [[0.1, 0.2]],
    vectorBackend: "native",
    embeddingModel: { provider: "openai", model: "text-embedding-3-small" },
    dimensions: 2,
    validated: true,
    originalText: "# Guide\nOriginal",
    title: "Guide",
    format: "markdown",
  })
  jest.mocked(persistKnowledgeBaseChunks).mockResolvedValue({
    rows: [{ id: "row_1" }],
    vectorDocIds: ["doc_1"],
    generationId: "gen_1",
    cleanupPending: false,
  } as never)
  await expect(runKnowledgePublish(context({ artifactId: "indexed" }))).resolves.toMatchObject({
    output: { generationId: "gen_1", chunkCount: 1 },
  })
  expect(persistKnowledgeBaseChunks).toHaveBeenCalledWith(
    expect.objectContaining({
      sourceId: "src_1",
      contentHash: "hash",
      embeddings: [[0.1, 0.2]],
      profileFingerprint: "native:openai::text-embedding-3-small::2",
      expectedSourceFingerprint: "hash",
      documentSnapshot: {
        originalText: "# Guide\nOriginal",
        title: "Guide",
        format: "markdown",
        structure: undefined,
      },
    })
  )
})

it("publishes a keyword-only artifact as keyword rows, without a store", async () => {
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValue({
    knowledgeBaseId: "kb_1",
    sourceId: "src_1",
    fingerprint: "hash",
    chunks: [chunk],
    embeddings: [],
    vectorBackend: "native",
    validated: true,
    originalText: "# Guide\nOriginal",
    title: "Guide",
    format: "markdown",
  })
  jest.mocked(buildRetrievalIngestDeps).mockResolvedValue({ vectorBackend: "native" })
  jest.mocked(persistKnowledgeBaseChunks).mockResolvedValue({
    rows: [{ id: "row_1" }],
    vectorDocIds: [],
    generationId: "gen_1",
  } as never)
  await expect(runKnowledgePublish(context({ artifactId: "indexed" }))).resolves.toMatchObject({
    output: { chunkCount: 1 },
  })
  expect(persistKnowledgeBaseChunks).toHaveBeenCalledWith(
    expect.objectContaining({ store: undefined, embeddings: [], profileFingerprint: "keyword" })
  )
})

it("refuses to publish vectors once the vector store is gone", async () => {
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValue({
    knowledgeBaseId: "kb_1",
    sourceId: "src_1",
    fingerprint: "hash",
    chunks: [chunk],
    embeddings: [[0.1, 0.2]],
    vectorBackend: "native",
    embeddingModel: { provider: "openai", model: "text-embedding-3-small" },
    dimensions: 2,
    validated: true,
    originalText: "# Guide\nOriginal",
    title: "Guide",
    format: "markdown",
  })
  jest.mocked(buildRetrievalIngestDeps).mockResolvedValue({ vectorBackend: "native" })
  await expect(runKnowledgePublish(context({ artifactId: "indexed" }))).rejects.toThrow(
    "vector store changed"
  )
  expect(persistKnowledgeBaseChunks).not.toHaveBeenCalled()
})

it("carries canonical text and navigation through transform and chunk artifacts", async () => {
  const originalText = "# Contact\nEmail alice@example.com for details."
  const structure = {
    version: 1,
    contentHash: "test",
    textLength: originalText.length,
    nodes: [],
    pages: [],
  }
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValueOnce({
    knowledgeBaseId: "kb_1",
    sourceId: "src_1",
    fingerprint: "hash",
    document: {
      format: "markdown",
      title: "Contact",
      originalText,
      embeddableText: originalText,
      baseMetadata: {},
      structure,
    },
  })
  await runKnowledgeTransform(context({ artifactId: "parsed" }))
  const transformed = jest.mocked(storeWorkflowKnowledgeArtifact).mock.calls.at(-1)![0].value
  expect(transformed).toMatchObject({ originalText, structure, title: "Contact" })
  jest.mocked(openWorkflowKnowledgeArtifact).mockResolvedValueOnce(transformed)
  await runKnowledgeChunk(context({ artifactId: "transformed" }))
  const chunked = jest.mocked(storeWorkflowKnowledgeArtifact).mock.calls.at(-1)![0].value as {
    originalText: string
    structure: unknown
    chunks: Array<{ charStart: number; charEnd: number; content: string }>
  }
  expect(chunked).toMatchObject({ originalText, structure })
  expect(chunked.chunks[0].charEnd).toBe(originalText.length)
  expect(chunked.chunks[0].content).toContain("alice@example.com")
})

describe("the module's workflowNodes contribution", () => {
  it("declares exactly the kinds this file registers", async () => {
    const { workflowNodeKinds } = await import("./workflow-nodes")
    const { listRegisteredKinds } = await import("@/lib/workflow/nodes/registry")
    expect([...listRegisteredKinds()].sort()).toEqual([...workflowNodeKinds].sort())
  })
})

it("stops the parse with the run, before storing a parsed artifact (G5)", async () => {
  jest.mocked(getKnowledgeBaseSourcesByIds).mockResolvedValue([
    {
      id: "src_1",
      knowledgeBaseId: "kb_1",
      title: "guide.md",
      format: "markdown",
      content: "# Guide\nBody",
      contentEncoding: "utf8",
      fingerprint: "hash",
    },
  ] as never)
  const controller = new AbortController()
  const reason = new Error("run cancelled")
  controller.abort(reason)
  await expect(
    runKnowledgeParse({ ...context({ sourceId: "src_1" }), signal: controller.signal })
  ).rejects.toBe(reason)
  expect(storeWorkflowKnowledgeArtifact).not.toHaveBeenCalled()
})
