/** @jest-environment jsdom */
/**
 * Integration coverage for `applyTwinContext`. Uses fake-indexeddb, an
 * in-memory IVectorStore and a mocked `generateEmbedding`, so the test runs
 * the whole path — Dexie, the twin's retrieval-domain member, the shared
 * retrieval kernel — without touching the network.
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

// Mock the embedding module before any imports that reach into it.
// `applyTwinContext` calls `generateEmbedding` for the user message; the
// helper below lets each test pin the resolved value or trigger a reject.
let mockEmbeddingResult: { embedding: number[] } | Error | string = { embedding: [0.1, 0.2, 0.3] }
jest.mock("@cognia/vector/embedding", () => ({
  generateEmbedding: jest.fn(async () => {
    if (mockEmbeddingResult instanceof Error) throw mockEmbeddingResult
    if (typeof mockEmbeddingResult === "string") throw mockEmbeddingResult
    return { ...mockEmbeddingResult, usage: undefined }
  }),
  generateEmbeddings: jest.fn(async () => ({ embeddings: [], usage: undefined })),
  // The twin-embedding resolver reads provider credentials through these; keep
  // them real so a cross-provider override resolves like production.
  embeddingProviderSettingsKey: jest.requireActual("@cognia/vector/embedding")
    .embeddingProviderSettingsKey,
  resolveEmbeddingApiKey: jest.requireActual("@cognia/vector/embedding").resolveEmbeddingApiKey,
}))

// The kernel embeds expansion queries through the provider-embedding module.
jest.mock("@cognia/provider-embedding/embedding", () => ({
  ...jest.requireActual("@cognia/provider-embedding/embedding"),
  generateEmbedding: jest.fn(async () => {
    if (mockEmbeddingResult instanceof Error) throw mockEmbeddingResult
    if (typeof mockEmbeddingResult === "string") throw mockEmbeddingResult
    return { ...mockEmbeddingResult, usage: undefined }
  }),
}))

// Wrap getTwinProfile as a jest.fn that calls through to the real
// implementation by default. Module exports are non-configurable getters under
// the ts-jest transform, so spyOn can't redefine them — a mock factory is the
// only way to override it per-test (T2.3 degradation tests).
jest.mock("@/lib/db/twin-profile", () => {
  const actual = jest.requireActual("@/lib/db/twin-profile")
  return { ...actual, getTwinProfile: jest.fn(actual.getTwinProfile) }
})
// Stub only the LLM query-expansion legs; `expandWithSynonyms` (used by the
// heuristic keyword expansion) stays real via `...actual`.
jest.mock("@cognia/rag/query-expansion", () => {
  const actual = jest.requireActual("@cognia/rag/query-expansion")
  return {
    ...actual,
    generateHypotheticalAnswer: jest.fn(async () => "a hypothetical answer passage"),
    generateStepBackQuery: jest.fn(async () => "a broader step-back query"),
  }
})

import { applyTwinContext, __flushStyleBackfills } from "./apply-twin-context"
import type { ApplyTwinContextDeps } from "./apply-twin-context"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { getDb } from "@/lib/db/schema"
import { createTwinSource } from "@/lib/db/twin-sources"
import { bulkCreateTwinChunks } from "@/lib/db/twin-chunks"
import {
  ensureTwinProfile,
  appendStyleSamples,
  appendPlaybooks,
  getTwinProfile,
} from "@/lib/db/twin-profile"
import { createTwin, setTwinEmbeddingIndex } from "@/lib/db/twins"
import { generateHypotheticalAnswer } from "@cognia/rag/query-expansion"
import type { RetrievalRuntime } from "@/lib/retrieval/runtime"
import { __resetRetrievalSearchCache } from "@/lib/retrieval/search"
import { DEFAULT_RETRIEVAL_SETTINGS } from "@/types/retrieval/settings"
import type { Character } from "@cognia/agent-config-types"
import type { IVectorStore, VectorSearchResult, SearchOptions } from "@cognia/vector/store"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import { TWIN_SYSTEM_TEMPLATE_PROMPTS } from "./system-prompt-template"

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  // Settle any fire-and-forget style backfill from the previous case against
  // the old DB before we tear it down, so it can't write into the next test.
  await __flushStyleBackfills()
  await restoreDb()
  const db = getDb()
  await Promise.all([db.twinSources.clear(), db.twinChunks.clear(), db.twinProfile.clear()])
  __resetRetrievalSearchCache()
})

function makeCharacter(overrides: Partial<Character> = {}): Character {
  return {
    id: "char_1",
    name: "Twin Alice",
    avatarColor: "#000",
    systemPrompt: "BASE_SYSTEM_PROMPT",
    twinId: "twin_alice",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

interface FakeStoreOptions {
  onSearch?: (
    collection: string,
    embedding: number[],
    options?: SearchOptions
  ) => VectorSearchResult[]
  shouldThrow?: boolean
}

function makeFakeStore(opts: FakeStoreOptions = {}): IVectorStore {
  return {
    provider: "qdrant",
    addDocuments: jest.fn(async () => undefined),
    updateDocuments: jest.fn(async () => undefined),
    deleteDocuments: jest.fn(async () => undefined),
    searchDocuments: jest.fn(async () => []),
    searchByEmbedding: jest.fn(async (collection, embedding, options) => {
      if (opts.shouldThrow) throw new Error("vector-store offline")
      return opts.onSearch ? opts.onSearch(collection, embedding, options) : []
    }),
    getDocuments: jest.fn(async () => []),
    createCollection: jest.fn(async () => undefined),
    deleteCollection: jest.fn(async () => undefined),
    listCollections: jest.fn(async () => []),
    getCollectionInfo: jest.fn(async () => ({ name: "x", documentCount: 0 })),
  }
}

const FAKE_EMBEDDING = [0.1, 0.2, 0.3]

const baseDeps: ApplyTwinContextDeps = {
  store: makeFakeStore(),
  embedding: {
    provider: "openai",
    model: "text-embedding-3-small",
    apiKey: "sk-test",
  },
}

/** The retrieval settings without a vector leg: the caller's deps supply one. */
const retrievalSettings = {
  ...DEFAULT_RETRIEVAL_SETTINGS,
  storage: { vectorBackend: "native" as const },
}
const keywordRuntime: RetrievalRuntime = { settings: retrievalSettings }
const expansionRuntime: RetrievalRuntime = {
  settings: { ...retrievalSettings, queryExpansion: { enabled: true, strategy: "hyde" } },
}

async function seedTwinChunk(opts: {
  content: string
  vectorDocId: string
  title?: string
  fingerprint?: string
}) {
  const source = await createTwinSource({
    twinId: "twin_alice",
    kind: "document",
    format: "markdown",
    source: "/notes.md",
    title: opts.title ?? "Onboarding notes",
    bytes: 100,
    fingerprint: opts.fingerprint ?? `f-${opts.vectorDocId}`,
    redacted: false,
  })
  const [chunk] = await bulkCreateTwinChunks([
    {
      twinId: "twin_alice",
      sourceId: source.id,
      content: opts.content,
      contentRedacted: opts.content,
      charStart: 0,
      charEnd: opts.content.length,
      vectorBackend: "qdrant",
      vectorCollection: "cognia_twin_twin_alice",
      vectorDocId: opts.vectorDocId,
      strategy: "paragraph",
      tokenCount: 5,
      metadata: {},
    },
  ])
  return { source, chunk }
}

beforeEach(() => {
  mockEmbeddingResult = { embedding: FAKE_EMBEDDING }
})

function mockEmbedding(returnValue: number[] = FAKE_EMBEDDING) {
  mockEmbeddingResult = { embedding: returnValue }
}

function mockEmbeddingFailure(error: Error | string) {
  mockEmbeddingResult = error
}

describe("applyTwinContext", () => {
  it("returns null applied result when character has no twinId", async () => {
    mockEmbedding()
    const result = await applyTwinContext({
      character: makeCharacter({ twinId: undefined }),
      userMessage: "hi",
      deps: baseDeps,
    })
    expect(result.applied).toBeNull()
    expect(result.degraded).toBe(false)
  })

  it("renders an identity-only prompt when the profile is empty", async () => {
    mockEmbedding()
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "hi",
      deps: { ...baseDeps, store: makeFakeStore() },
    })
    expect(result.applied).not.toBeNull()
    expect(result.applied?.systemPrompt).toContain("BASE_SYSTEM_PROMPT")
    expect(result.applied?.systemPrompt).toContain("You are Twin Alice.")
    expect(result.applied?.metadata.retrievedChunkIds).toEqual([])
  })

  it("injects the profile's distilled playbooks into the stable prompt", async () => {
    mockEmbedding()
    await ensureTwinProfile("twin_alice")
    await appendPlaybooks("twin_alice", [
      {
        id: "pb_1",
        title: "Escalation",
        trigger: "a deploy fails",
        steps: [
          { order: 1, action: "roll back" },
          { order: 2, action: "page on-call" },
        ],
        examples: [],
        confidence: 0.9,
      },
      {
        id: "pb_2",
        title: "Promoted",
        trigger: "already a skill",
        steps: [{ order: 1, action: "noop" }],
        examples: [],
        confidence: 0.95,
        promotedToSkillId: "skill_x",
      },
    ])

    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "hi",
      deps: { ...baseDeps, store: makeFakeStore() },
    })

    expect(result.applied?.systemPrompt).toContain("## How you typically handle situations")
    expect(result.applied?.systemPrompt).toContain("When a deploy fails: roll back → page on-call")
    // Promoted playbooks are filtered out — they already live as Skills.
    expect(result.applied?.systemPrompt).not.toContain("already a skill")
    // Playbooks ride the cached prefix, not the per-turn dynamic segment.
    expect(result.applied?.cacheSegments.stable).toContain("## How you typically handle situations")
  })

  it("injects retrieved chunks + their source titles into the prompt", async () => {
    mockEmbedding()

    const source = await createTwinSource({
      twinId: "twin_alice",
      kind: "document",
      format: "markdown",
      source: "/notes.md",
      title: "Onboarding notes",
      bytes: 100,
      fingerprint: "f1",
      redacted: false,
    })
    const [chunk] = await bulkCreateTwinChunks([
      {
        twinId: "twin_alice",
        sourceId: source.id,
        content: "Welcome to the team",
        contentRedacted: "Welcome to the team",
        charStart: 0,
        charEnd: 19,
        vectorBackend: "qdrant",
        vectorCollection: "cognia_twin_twin_alice",
        vectorDocId: "vec_1",
        strategy: "paragraph",
        tokenCount: 5,
        metadata: {},
      },
    ])

    const store = makeFakeStore({
      onSearch: () => [{ id: chunk.vectorDocId, content: "Welcome to the team", score: 0.91 }],
    })

    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "what should I do on day one?",
      deps: { ...baseDeps, store },
    })

    expect(result.applied?.systemPrompt).toContain("## Relevant historical material")
    expect(result.applied?.systemPrompt).toContain("Onboarding notes (score ")
    expect(store.searchByEmbedding).toHaveBeenCalledWith(
      "cognia_twin_twin_alice",
      FAKE_EMBEDDING,
      expect.any(Object)
    )
    expect(result.applied?.metadata.retrievedChunkIds).toEqual([chunk.id])
    expect(result.retrievedChunks[0]).toEqual(
      expect.objectContaining({
        chunk: expect.objectContaining({
          id: chunk.id,
          contentRedacted: "Welcome to the team",
        }),
      })
    )
    expect(result.retrievedChunks[0]?.chunk).not.toHaveProperty("content")
    expect(result.degraded).toBe(false)
  })

  it("ranks a keyword match the vector search missed alongside the vector hit", async () => {
    mockEmbedding()
    await seedTwinChunk({ content: "team onboarding overview and welcome", vectorDocId: "vec_sem" })
    await seedTwinChunk({
      content: "annual payroll reconciliation procedure",
      vectorDocId: "vec_kw",
    })
    // Vector search returns ONLY the semantic chunk — it misses the keyword one.
    const store = makeFakeStore({
      onSearch: () => [
        { id: "vec_sem", content: "team onboarding overview and welcome", score: 0.9 },
      ],
    })
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "what is the payroll reconciliation procedure?",
      deps: { ...baseDeps, store },
    })
    const contents = result.retrievedChunks.map((rc) => rc.chunk.contentRedacted)
    expect(contents).toEqual(
      expect.arrayContaining([
        "annual payroll reconciliation procedure",
        "team onboarding overview and welcome",
      ])
    )
    expect(result.degraded).toBe(false)
  })

  it("searches by keyword alone when no vector leg is configured", async () => {
    const generateEmbeddingMock = jest.requireMock("@cognia/vector/embedding")
      .generateEmbedding as jest.Mock
    generateEmbeddingMock.mockClear()
    const { chunk } = await seedTwinChunk({
      content: "annual payroll reconciliation procedure",
      vectorDocId: "vec_kw_only",
      title: "Finance runbook",
    })
    await seedTwinChunk({ content: "a cooking recipe for the weekend", vectorDocId: "vec_other" })
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "payroll reconciliation",
    })
    expect(result.retrievedChunks.map((rc) => rc.chunk.id)).toEqual([chunk.id])
    expect(result.retrievedChunks[0]?.sourceTitle).toBe("Finance runbook")
    expect(result.applied?.systemPrompt).toContain("annual payroll reconciliation procedure")
    expect(generateEmbeddingMock).not.toHaveBeenCalled()
    // Keyword only is a configured mode, not a degradation.
    expect(result.degraded).toBe(false)
  })

  it("passes the reranker through the caller's guard", async () => {
    await seedTwinChunk({
      content: "annual payroll reconciliation procedure",
      vectorDocId: "vec_g",
    })
    await seedTwinChunk({ content: "payroll calendar for the year", vectorDocId: "vec_g2" })
    const scorer = jest.fn(async () => 0.5)
    const guard = jest.fn(() => ({ model: "lexical", scorer }))
    await applyTwinContext({
      character: makeCharacter(),
      userMessage: "payroll reconciliation",
      runtime: { ...keywordRuntime, reranker: { model: "lexical", scorer: async () => 1 } },
      guardReranker: guard,
    })
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ scorer: expect.any(Function) }))
    expect(scorer).toHaveBeenCalled()
  })
  it("degrades to keyword search when embedding fails", async () => {
    mockEmbeddingFailure(new Error("openai is down"))
    const { chunk } = await seedTwinChunk({ content: "anything goes here", vectorDocId: "vec_e" })
    const store = makeFakeStore()
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "anything",
      deps: { ...baseDeps, store },
    })
    expect(result.degraded).toBe(true)
    expect(result.degradedReason).toContain("embed-failed")
    expect(store.searchByEmbedding).not.toHaveBeenCalled()
    expect(result.retrievedChunks.map((rc) => rc.chunk.id)).toEqual([chunk.id])
    expect(result.applied?.systemPrompt).toContain("You are Twin Alice.")
  })
  it("degrades, keeping keyword hits, when the vector store call throws", async () => {
    mockEmbedding()
    const { chunk } = await seedTwinChunk({ content: "anything goes here", vectorDocId: "vec_t" })
    const store = makeFakeStore({ shouldThrow: true })
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "anything",
      deps: { ...baseDeps, store },
    })
    expect(result.degraded).toBe(true)
    expect(result.degradedReason).toBe("retrieve-failed: cognia_twin_twin_alice")
    expect(result.retrievedChunks.map((rc) => rc.chunk.id)).toEqual([chunk.id])
  })
  it("includes style few-shot samples when enableStyleFewShot is true", async () => {
    mockEmbedding()
    await ensureTwinProfile("twin_alice")
    await appendStyleSamples("twin_alice", [
      {
        id: "ss_1",
        contextLabel: "rejection",
        original: "Sorry, not now.",
        summary: "polite rejection",
        sourceChunkId: "c1",
        tone: ["concise"],
        addedAt: 1,
        addedBy: "distill",
      },
    ])
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "draft a polite no",
      deps: baseDeps,
    })
    expect(result.applied?.systemPrompt).toContain("## Style examples")
    expect(result.applied?.metadata.styleSampleIds).toEqual(["ss_1"])
  })

  it("lazily backfills missing style-sample embeddings in the background", async () => {
    mockEmbedding([0.5, 0.5, 0.5])
    await ensureTwinProfile("twin_alice")
    await appendStyleSamples("twin_alice", [
      {
        id: "ss_nofill",
        contextLabel: "rejection",
        original: "Sorry, not now.",
        summary: "polite rejection",
        sourceChunkId: "c1",
        tone: ["concise"],
        addedAt: 1,
        addedBy: "distill",
      },
    ])
    // Pre-condition: the sample has no embedding yet.
    const before = await getTwinProfile("twin_alice")
    expect(before?.styleSamples[0].embedding).toBeUndefined()

    await applyTwinContext({
      character: makeCharacter(),
      userMessage: "draft a polite no",
      deps: baseDeps,
    })
    // The backfill is fire-and-forget — wait for it to settle.
    await __flushStyleBackfills()

    const after = await getTwinProfile("twin_alice")
    expect(after?.styleSamples[0].embedding).toEqual([0.5, 0.5, 0.5])
  })

  it("respects character.twinSettings.enableRag = false", async () => {
    mockEmbedding()
    const character = makeCharacter({
      twinSettings: { enableRag: false, enableStyleFewShot: true, ragTopK: 6, styleSamplesK: 3 },
    })
    const store = makeFakeStore({
      onSearch: () => [{ id: "vec_1", content: "x", score: 0.9 }],
    })
    const result = await applyTwinContext({
      character,
      userMessage: "anything",
      deps: { ...baseDeps, store },
    })
    expect(store.searchByEmbedding).not.toHaveBeenCalled()
    expect(result.applied?.metadata.retrievedChunkIds).toEqual([])
  })

  it("degrades with 'embed-failed: unknown' when embed rejects with a non-Error value", async () => {
    // Mock embedding to reject with a string instead of Error instance
    mockEmbeddingResult = "non-error rejection"
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "anything",
      deps: baseDeps,
    })
    expect(result.degraded).toBe(true)
    expect(result.degradedReason).toBe("embed-failed: unknown")
    expect(result.applied?.systemPrompt).toContain("You are Twin Alice.")
  })

  it("degrades (does not throw) when getTwinProfile fails to load (T2.3)", async () => {
    mockEmbedding()
    ;(getTwinProfile as jest.Mock).mockRejectedValueOnce(new Error("db locked"))
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "hello",
      deps: baseDeps,
    })
    // Never throws — degrades and still renders the base prompt.
    expect(result.degraded).toBe(true)
    expect(result.degradedReason).toContain("profile-load-failed")
    expect(result.applied?.systemPrompt).toContain("BASE_SYSTEM_PROMPT")
  })

  it("answers by keyword when the store cannot search by embedding (T2.3)", async () => {
    mockEmbedding()
    const { chunk } = await seedTwinChunk({ content: "anything goes here", vectorDocId: "vec_n" })
    const store = { ...makeFakeStore(), searchByEmbedding: undefined } as unknown as IVectorStore
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "anything",
      deps: { ...baseDeps, store },
    })
    expect(result.retrievedChunks.map((rc) => rc.chunk.id)).toEqual([chunk.id])
    expect(result.applied?.systemPrompt).toContain("You are Twin Alice.")
  })
  it("resolves the template scaffolding against the twin's character (ADR-0236)", async () => {
    mockEmbedding()
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob-twin",
          promptId: TWIN_SYSTEM_TEMPLATE_PROMPTS.identity.id,
          scope: "agent",
          targetId: "char_1",
          revisionId: "por-apply-twin-identity",
          body: "Speak as {{twinName}}.",
          contractVersion: TWIN_SYSTEM_TEMPLATE_PROMPTS.identity.contractVersion,
        },
      ])
    )
    try {
      const own = await applyTwinContext({
        character: makeCharacter(),
        userMessage: "hi",
        deps: { ...baseDeps, store: makeFakeStore() },
      })
      expect(own.applied?.systemPrompt).toContain("Speak as Twin Alice.")
      const other = await applyTwinContext({
        character: makeCharacter({ id: "char_2" }),
        userMessage: "hi",
        deps: { ...baseDeps, store: makeFakeStore() },
      })
      expect(other.applied?.systemPrompt).toContain("You are Twin Alice.")
    } finally {
      __setPromptOverrideSnapshotForTests(null)
      __resetPromptVerdictsForTests()
    }
  })

  it("falls back to twinId for twinName when character.name is empty", async () => {
    mockEmbedding()
    const character = makeCharacter({ name: "" })
    const result = await applyTwinContext({
      character,
      userMessage: "hello",
      deps: baseDeps,
    })
    expect(result.applied?.systemPrompt).toContain("You are twin_alice.")
  })

  it("falls back to twinId for twinName when character.name is undefined", async () => {
    mockEmbedding()
    const character = makeCharacter({ name: undefined })
    const result = await applyTwinContext({
      character,
      userMessage: "hello",
      deps: baseDeps,
    })
    expect(result.applied?.systemPrompt).toContain("You are twin_alice.")
  })

  it("skips internal embed when precomputedQueryEmbedding is provided", async () => {
    const generateEmbeddingMock = jest.requireMock("@cognia/vector/embedding")
      .generateEmbedding as jest.Mock
    generateEmbeddingMock.mockClear()
    const character = makeCharacter({ twinId: "twin_alice" })
    const result = await applyTwinContext({
      character,
      userMessage: "what did Alice say last month?",
      precomputedQueryEmbedding: [0.1, 0.2, 0.3],
      deps: {
        store: makeFakeStore(),
        embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "k" },
      },
    })
    expect(generateEmbeddingMock).not.toHaveBeenCalled()
    expect(result.degraded).toBe(false)
  })

  it("dispatches onRAGContextRetrieved with the retrieved chunks", async () => {
    mockEmbedding()
    const source = await createTwinSource({
      twinId: "twin_alice",
      kind: "document",
      format: "markdown",
      source: "/notes.md",
      title: "Onboarding notes",
      bytes: 100,
      fingerprint: "f-rag",
      redacted: false,
    })
    const [chunk] = await bulkCreateTwinChunks([
      {
        twinId: "twin_alice",
        sourceId: source.id,
        content: "the rag-dispatch payload",
        contentRedacted: "the rag-dispatch payload",
        charStart: 0,
        charEnd: 24,
        vectorBackend: "qdrant",
        vectorCollection: "cognia_twin_twin_alice",
        vectorDocId: "vec_rag",
        strategy: "paragraph",
        tokenCount: 4,
        metadata: {},
      },
    ])
    const store = makeFakeStore({
      onSearch: () => [{ id: chunk.vectorDocId, content: "the rag-dispatch payload", score: 0.7 }],
    })
    const dispatchSpy = jest
      .spyOn(getPluginEventHooks(), "dispatchRAGContextRetrieved")
      .mockImplementation(() => {})

    await applyTwinContext({
      character: makeCharacter(),
      userMessage: "rag plz",
      sessionId: "session-rag",
      deps: { ...baseDeps, store },
    })
    expect(dispatchSpy).toHaveBeenCalledWith("session-rag", [
      { id: "vec_rag", content: "the rag-dispatch payload", score: expect.any(Number) },
    ])
  })

  it("falls back to twin:<twinId> when sessionId is omitted on the RAG dispatch", async () => {
    mockEmbedding()
    const source = await createTwinSource({
      twinId: "twin_alice",
      kind: "document",
      format: "markdown",
      source: "/notes.md",
      title: "Onboarding notes",
      bytes: 100,
      fingerprint: "f-rag-2",
      redacted: false,
    })
    const [chunk] = await bulkCreateTwinChunks([
      {
        twinId: "twin_alice",
        sourceId: source.id,
        content: "another payload",
        contentRedacted: "another payload",
        charStart: 0,
        charEnd: 14,
        vectorBackend: "qdrant",
        vectorCollection: "cognia_twin_twin_alice",
        vectorDocId: "vec_rag2",
        strategy: "paragraph",
        tokenCount: 2,
        metadata: {},
      },
    ])
    const store = makeFakeStore({
      onSearch: () => [{ id: chunk.vectorDocId, content: "another payload", score: 0.42 }],
    })
    const dispatchSpy = jest
      .spyOn(getPluginEventHooks(), "dispatchRAGContextRetrieved")
      .mockImplementation(() => {})

    await applyTwinContext({
      character: makeCharacter(),
      userMessage: "no session",
      deps: { ...baseDeps, store },
    })
    expect(dispatchSpy).toHaveBeenCalledWith("twin:twin_alice", expect.any(Array))
  })
})

describe("applyTwinContext — flagship stages (Part 2)", () => {
  const seedChunk = seedTwinChunk

  it("attaches formatted citations when enableCitations is on", async () => {
    const { chunk } = await seedChunk({
      content: "Welcome to the team and your first day",
      vectorDocId: "vec_cite",
      title: "Onboarding notes",
    })
    const store = makeFakeStore({
      onSearch: () => [{ id: chunk.vectorDocId, content: "Welcome", score: 0.91 }],
    })
    const result = await applyTwinContext({
      character: makeCharacter({ twinSettings: { enableCitations: true } }),
      userMessage: "what should I do on day one?",
      deps: { ...baseDeps, store },
    })
    expect(result.citations?.length).toBeGreaterThan(0)
    expect(result.citations?.[0].source).toBe("Onboarding notes")
  })

  it("omits citations when enableCitations is off (default)", async () => {
    const { chunk } = await seedChunk({ content: "Welcome to the team", vectorDocId: "vec_nocite" })
    const store = makeFakeStore({
      onSearch: () => [{ id: chunk.vectorDocId, content: "Welcome", score: 0.9 }],
    })
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "day one",
      deps: { ...baseDeps, store },
    })
    expect(result.citations).toBeUndefined()
  })

  it("drops an irrelevant chunk under corrective filtering, keeps the relevant one", async () => {
    const rel = await seedChunk({
      content: "how to triage incidents runbook escalation steps",
      vectorDocId: "vec_rel",
      title: "Incident runbook",
      fingerprint: "f-rel",
    })
    const irrel = await seedChunk({
      content: "a cooking recipe for weekend dinner with friends",
      vectorDocId: "vec_irrel",
      title: "Recipes",
      fingerprint: "f-irrel",
    })
    const store = makeFakeStore({
      onSearch: () => [
        { id: rel.chunk.vectorDocId, content: "x", score: 0.9 },
        { id: irrel.chunk.vectorDocId, content: "y", score: 0.85 },
      ],
    })
    const result = await applyTwinContext({
      character: makeCharacter({
        twinSettings: { enableCorrectiveFilter: true, correctiveMinKeep: 1 },
      }),
      userMessage: "triage incidents runbook",
      deps: { ...baseDeps, store },
    })
    const ids = result.retrievedChunks.map((rc) => rc.chunk.vectorDocId)
    expect(ids).toContain("vec_rel")
    expect(ids).not.toContain("vec_irrel")
  })

  it("widens the keyword query with synonyms when the twin and the settings opt in", async () => {
    // "delete" expands to "remove"; the chunk only says "remove".
    const { chunk } = await seedChunk({ content: "remove the record", vectorDocId: "vec_kw" })
    const plain = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "delete",
      runtime: expansionRuntime,
    })
    expect(plain.retrievedChunks).toEqual([])
    const expanded = await applyTwinContext({
      character: makeCharacter({ twinSettings: { enableQueryExpansion: true } }),
      userMessage: "delete",
      runtime: expansionRuntime,
    })
    expect(expanded.retrievedChunks.map((rc) => rc.chunk.id)).toEqual([chunk.id])
    const settingsOff = await applyTwinContext({
      character: makeCharacter({ twinSettings: { enableQueryExpansion: true } }),
      userMessage: "delete",
      runtime: keywordRuntime,
    })
    expect(settingsOff.retrievedChunks).toEqual([])
  })

  it("runs the LLM expansion leg (second vector search) on a PII-clean query", async () => {
    const { chunk } = await seedChunk({ content: "welcome content", vectorDocId: "vec_llm" })
    const store = makeFakeStore({
      onSearch: () => [{ id: chunk.vectorDocId, content: "x", score: 0.8 }],
    })
    const searchSpy = store.searchByEmbedding as jest.Mock
    const result = await applyTwinContext({
      character: makeCharacter({ twinSettings: { enableQueryExpansion: true } }),
      userMessage: "how do I onboard a new hire",
      runtime: expansionRuntime,
      deps: {
        ...baseDeps,
        store,
        expansion: { model: {} as never, providerId: "openai", strategy: "hyde" },
      },
    })
    expect(generateHypotheticalAnswer).toHaveBeenCalled()
    expect(searchSpy.mock.calls.length).toBe(2)
    expect(result.degraded).toBe(false)
  })

  it("skips the LLM expansion leg when the message carries PII", async () => {
    const { chunk } = await seedChunk({ content: "welcome content", vectorDocId: "vec_pii" })
    const store = makeFakeStore({
      onSearch: () => [{ id: chunk.vectorDocId, content: "x", score: 0.8 }],
    })
    const searchSpy = store.searchByEmbedding as jest.Mock
    const result = await applyTwinContext({
      character: makeCharacter({ twinSettings: { enableQueryExpansion: true } }),
      userMessage: "please email me at jane.doe@example.com about it",
      runtime: expansionRuntime,
      deps: {
        ...baseDeps,
        store,
        expansion: { model: {} as never, providerId: "openai", strategy: "hyde" },
      },
    })
    expect(searchSpy.mock.calls.length).toBe(1)
    expect(result.degradedReason).toBe("expansion-pii-skip")
  })
})

describe("applyTwinContext — twin index record", () => {
  const generateEmbeddingMock = () =>
    jest.requireMock("@cognia/vector/embedding").generateEmbedding as jest.Mock

  const styleSample = {
    id: "ss_style",
    contextLabel: "rejection",
    original: "Sorry, not now.",
    summary: "polite rejection",
    sourceChunkId: "c1",
    tone: ["concise"],
    addedAt: 1,
    addedBy: "distill" as const,
    embedding: [1, 0, 0],
  }

  beforeEach(() => {
    generateEmbeddingMock().mockClear()
  })

  it("reuses the precomputed vector: every twin embeds with the retrieval model", async () => {
    await createTwin({ id: "twin_alice", name: "Alice" })
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "hello",
      precomputedQueryEmbedding: [0.4, 0.5, 0.6],
      deps: baseDeps,
    })
    expect(generateEmbeddingMock()).not.toHaveBeenCalled()
    expect(result.degraded).toBe(false)
  })

  it("degrades with rebuild-required, searches by keyword only, and keeps token-overlap style few-shot", async () => {
    await createTwin({ id: "twin_alice", name: "Alice" })
    await setTwinEmbeddingIndex("twin_alice", {
      provider: "cohere",
      model: "embed-english-v3.0",
      dimensions: 1024,
      fingerprint: "cohere::embed-english-v3.0::1024",
      builtAt: 1,
    })
    await ensureTwinProfile("twin_alice")
    await appendStyleSamples("twin_alice", [styleSample])
    const { chunk } = await seedTwinChunk({
      content: "a polite rejection template",
      vectorDocId: "vec_stale",
    })
    const store = makeFakeStore()

    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "draft a polite rejection",
      precomputedQueryEmbedding: [0.1, 0.2, 0.3],
      deps: { ...baseDeps, store },
    })

    expect(result.degraded).toBe(true)
    expect(result.degradedReason).toMatch(/^rebuild-required: /)
    expect(result.degradedReason).toContain("cohere::embed-english-v3.0::1024")
    expect(store.searchByEmbedding).not.toHaveBeenCalled()
    expect(generateEmbeddingMock()).not.toHaveBeenCalled()
    expect(result.retrievedChunks.map((rc) => rc.chunk.id)).toEqual([chunk.id])
    expect(result.selectedStyleSamples.map((sample) => sample.id)).toEqual(["ss_style"])
    await __flushStyleBackfills()
  })

  it("keeps searching behind the dimension guard when the twin row cannot be read", async () => {
    const result = await applyTwinContext({
      character: makeCharacter(),
      userMessage: "hello",
      precomputedQueryEmbedding: [0.1, 0.2, 0.3],
      deps: baseDeps,
      resolveTwinEmbedding: async () => {
        throw new Error("dexie locked")
      },
    })
    expect(generateEmbeddingMock()).not.toHaveBeenCalled()
    expect(result.degraded).toBe(false)
  })
})
