jest.mock("@/lib/modules/ports", () => ({ loadPortCollection: jest.fn() }))
jest.mock("@/lib/db/retrieval-control", () => ({
  isRetrievalKillSwitchEngaged: jest.fn(async () => false),
}))

import { loadPortCollection } from "@/lib/modules/ports"
import { isRetrievalKillSwitchEngaged } from "@/lib/db/retrieval-control"
import type { RetrievalDegradeCode } from "@cognia/rag/retrieval-kernel"
import type {
  RetrievalDomainId,
  RetrievalDomainPort,
  RetrievalSearchRow,
} from "@/types/modules/ports/retrieval-domain"
import { DEFAULT_RETRIEVAL_SETTINGS } from "@/types/retrieval/settings"
import { RetrievalDomainUnavailableError } from "./domain-errors"
import type { RetrievalRuntime } from "./runtime"
import { __resetRetrievalSearchCache, searchRetrieval } from "./search"

function row(id: string, content: string, extra: Partial<RetrievalSearchRow> = {}) {
  return {
    id,
    sourceId: `src-${id}`,
    keywordText: content,
    content,
    tokenCount: 5,
    citation: { sourceRevision: "gen", startOffset: 0, endOffset: content.length },
    ...extra,
  } satisfies RetrievalSearchRow
}

const rowsByDomain: Partial<Record<RetrievalDomainId, RetrievalSearchRow[]>> = {}
const generationKeys: Partial<Record<RetrievalDomainId, string>> = {}
const failing = new Set<RetrievalDomainId>()
const unavailable = new Map<RetrievalDomainId, string>()
/** Domains that rank their own rows (memory, D33), with the reasons they report. */
const ranking = new Map<RetrievalDomainId, readonly RetrievalDegradeCode[]>()
const notes = new Map<RetrievalDomainId, string[]>()

function member(domain: RetrievalDomainId): { module: string; port: RetrievalDomainPort } {
  return {
    module: domain,
    port: {
      domain,
      corpusPrefix: `${domain}:`,
      listCorpora: async () => [],
      rebuildCorpus: async () => ({ status: "gone" }),
      searchRows: jest.fn(async () => {
        if (failing.has(domain)) throw new Error(`${domain} rows unreadable`)
        if (unavailable.has(domain))
          throw new RetrievalDomainUnavailableError(unavailable.get(domain)!)
        return {
          rows: rowsByDomain[domain] ?? [],
          generationKey: generationKeys[domain] ?? `${domain}-g1`,
          ...(ranking.has(domain)
            ? {
                ranked: true as const,
                ...(ranking.get(domain)!.length ? { reasons: ranking.get(domain) } : {}),
              }
            : {}),
          ...(notes.has(domain) ? { notes: notes.get(domain) } : {}),
        }
      }),
    } as unknown as RetrievalDomainPort,
  }
}

const keywordRuntime: RetrievalRuntime = {
  settings: { ...DEFAULT_RETRIEVAL_SETTINGS, storage: { vectorBackend: "native" } },
}

function vectorRuntime(store: {
  getCollectionInfo: (name: string) => Promise<{ name: string; dimension?: number }>
  searchByEmbedding: (
    collection: string,
    embedding: number[],
    options?: { limit?: number }
  ) => Promise<Array<{ id: string; content: string; score: number }>>
}): RetrievalRuntime {
  return {
    settings: keywordRuntime.settings,
    vector: {
      store: store as never,
      embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "k" },
      vectorBackend: "native",
    },
  }
}

beforeEach(() => {
  __resetRetrievalSearchCache()
  for (const key of Object.keys(rowsByDomain)) delete rowsByDomain[key as RetrievalDomainId]
  for (const key of Object.keys(generationKeys)) delete generationKeys[key as RetrievalDomainId]
  failing.clear()
  unavailable.clear()
  ranking.clear()
  notes.clear()
  jest.mocked(isRetrievalKillSwitchEngaged).mockResolvedValue(false)
  jest.mocked(loadPortCollection).mockResolvedValue({
    members: [member("project"), member("kb"), member("twin"), member("code"), member("memory")],
    failures: [],
  } as never)
})

describe("searchRetrieval — keyword", () => {
  it("ranks the union of the requested domains in one index, ids kept apart by domain", async () => {
    rowsByDomain.project = [row("same-id", "pnpm workspace layout"), row("p2", "unrelated note")]
    rowsByDomain.kb = [row("same-id", "pnpm install refunds policy")]
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { project: {} as never, kb: {} as never },
      topK: 5,
      runtime: keywordRuntime,
    })
    expect(result.hits.map((hit) => `${hit.domain}:${hit.row.id}`).sort()).toEqual([
      "kb:same-id",
      "project:same-id",
    ])
    // Keyword only is a configured mode, not a degradation.
    expect(result.degraded).toBe(false)
    expect(result.failedDomains).toEqual([])
  })

  it("searches only the domains named in the scopes", async () => {
    rowsByDomain.project = [row("p1", "pnpm")]
    rowsByDomain.kb = [row("k1", "pnpm")]
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { kb: {} as never },
      topK: 5,
      runtime: keywordRuntime,
    })
    expect(result.hits.map((hit) => hit.domain)).toEqual(["kb"])
  })

  it("leaves out a row the caller keeps out, before it is scored", async () => {
    rowsByDomain.project = [row("p1", "pnpm a"), row("p2", "pnpm b")]
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { project: {} as never },
      topK: 5,
      keepRow: (_domain, candidate) => candidate.id !== "p2",
      runtime: keywordRuntime,
    })
    expect(result.hits.map((hit) => hit.row.id)).toEqual(["p1"])
  })

  it("keeps the top-K within the token budget and reports what was used", async () => {
    rowsByDomain.project = [
      row("p1", "pnpm pnpm pnpm", { tokenCount: 40 }),
      row("p2", "pnpm pnpm", { tokenCount: 40 }),
      row("p3", "pnpm", { tokenCount: 40 }),
    ]
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { project: {} as never },
      topK: 3,
      tokenBudget: 90,
      runtime: keywordRuntime,
    })
    expect(result.hits).toHaveLength(2)
    expect(result.budget).toEqual({ limit: 90, used: 80, truncated: true })
  })

  it("still answers from the other domains when one cannot be read", async () => {
    rowsByDomain.kb = [row("k1", "pnpm")]
    failing.add("project")
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { project: {} as never, kb: {} as never },
      topK: 5,
      runtime: keywordRuntime,
    })
    expect(result.hits.map((hit) => hit.row.id)).toEqual(["k1"])
    expect(result.failedDomains).toEqual(["project"])
    // A member's own error message never reaches the result.
    expect(result.domainFailures).toEqual([{ domain: "project", reason: "unreadable" }])
    expect(result.degraded).toBe(true)
  })

  it("reports the reason a domain gave for being unavailable", async () => {
    rowsByDomain.project = [row("p1", "pnpm")]
    unavailable.set("code", "the session has no working directory")
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { project: {} as never, code: { cwd: "", sandbox: null } },
      topK: 5,
      runtime: keywordRuntime,
    })
    expect(result.hits.map((hit) => hit.row.id)).toEqual(["p1"])
    expect(result.failedDomains).toEqual(["code"])
    expect(result.domainFailures).toEqual([
      { domain: "code", reason: "the session has no working directory" },
    ])
    expect(result.degraded).toBe(true)
  })

  it("hands every domain the query and a candidate budget sized to top-K", async () => {
    rowsByDomain.code = [row("c1", "formatInput trims")]
    const result = await searchRetrieval({
      query: "formatInput",
      scopes: { code: { cwd: "/repo", sandbox: null } },
      topK: 8,
      runtime: keywordRuntime,
    })
    expect(result.hits.map((hit) => `${hit.domain}:${hit.row.id}`)).toEqual(["code:c1"])
    const { members } = await jest.mocked(loadPortCollection).mock.results[0]!.value
    const code = members.find((m: { module: string }) => m.module === "code").port
    expect(code.searchRows).toHaveBeenCalledWith({ cwd: "/repo", sandbox: null }, undefined, {
      query: "formatInput",
      candidates: 32,
      topK: 8,
    })
  })

  it("reports a domain no module provides as not installed", async () => {
    jest.mocked(loadPortCollection).mockResolvedValue({
      members: [member("project")],
      failures: [],
    } as never)
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { code: { cwd: "/repo", sandbox: null } },
      topK: 5,
      runtime: keywordRuntime,
    })
    expect(result.domainFailures).toEqual([{ domain: "code", reason: "not-installed" }])
  })

  it("returns nothing for a blank query, a zero top-K or a zero budget", async () => {
    rowsByDomain.project = [row("p1", "pnpm")]
    for (const input of [
      { query: "  ", topK: 5 },
      { query: "pnpm", topK: 0 },
      { query: "pnpm", topK: 5, tokenBudget: 0 },
    ]) {
      const result = await searchRetrieval({
        ...input,
        scopes: { project: {} as never },
        runtime: keywordRuntime,
      })
      expect(result.hits).toEqual([])
      expect(result.degraded).toBe(false)
    }
    expect(loadPortCollection).not.toHaveBeenCalled()
  })

  it("reuses the keyword index while the domain's generation key is unchanged", async () => {
    rowsByDomain.project = [row("p1", "alpha")]
    const search = (query: string) =>
      searchRetrieval({ query, scopes: { project: {} as never }, topK: 5, runtime: keywordRuntime })
    expect((await search("alpha")).hits).toHaveLength(1)
    // Same key, new rows: the cached index still answers for the old corpus.
    rowsByDomain.project = [row("p2", "beta")]
    expect((await search("beta")).hits).toHaveLength(0)
    generationKeys.project = "project-g2"
    expect((await search("beta")).hits.map((hit) => hit.row.id)).toEqual(["p2"])
  })
})

describe("searchRetrieval — vector", () => {
  it("fuses the vector hits of every collection the rows live in with the keyword ranking", async () => {
    rowsByDomain.project = [
      row("p1", "pnpm workspace", { vectorCollection: "c_project" }),
      row("p2", "semantic neighbour", { vectorCollection: "c_project" }),
    ]
    const searchByEmbedding = jest.fn(async () => [{ id: "p2", content: "", score: 0.9 }])
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { project: {} as never },
      topK: 5,
      precomputedEmbedding: [1, 0, 0],
      runtime: vectorRuntime({
        getCollectionInfo: async (name) => ({ name, dimension: 3 }),
        searchByEmbedding,
      }),
    })
    expect(searchByEmbedding).toHaveBeenCalledWith("c_project", [1, 0, 0], expect.any(Object))
    expect(result.hits.map((hit) => hit.row.id).sort()).toEqual(["p1", "p2"])
    expect(result.degraded).toBe(false)
  })

  it("skips a collection built with another model, reports it, and keeps the others", async () => {
    rowsByDomain.project = [row("p1", "pnpm", { vectorCollection: "c_project" })]
    rowsByDomain.kb = [row("k1", "refunds", { vectorCollection: "c_kb" })]
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { project: {} as never, kb: {} as never },
      topK: 5,
      precomputedEmbedding: [1, 0, 0],
      runtime: vectorRuntime({
        getCollectionInfo: async (name) => ({ name, dimension: name === "c_kb" ? 1024 : 3 }),
        searchByEmbedding: async (collection) =>
          collection === "c_project" ? [{ id: "p1", content: "", score: 0.8 }] : [],
      }),
    })
    expect(result.vectorFailures).toEqual([
      { domain: "kb", collection: "c_kb", reason: "dimension-mismatch" },
    ])
    expect(result.hits.map((hit) => hit.row.id)).toEqual(["p1"])
    expect(result.degraded).toBe(true)
  })

  it("is not degraded for a corpus with no vectors yet, even with an embedding configured", async () => {
    rowsByDomain.project = [row("p1", "pnpm")]
    const searchByEmbedding = jest.fn(async () => [])
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { project: {} as never },
      topK: 5,
      precomputedEmbedding: [1, 0, 0],
      runtime: vectorRuntime({ getCollectionInfo: async (name) => ({ name }), searchByEmbedding }),
    })
    expect(searchByEmbedding).not.toHaveBeenCalled()
    expect(result.hits.map((hit) => hit.row.id)).toEqual(["p1"])
    expect(result.degraded).toBe(false)
  })

  it("never sends a query that leaks PII to the expansion model", async () => {
    rowsByDomain.project = [row("p1", "pnpm", { vectorCollection: "c_project" })]
    const runtime = vectorRuntime({
      getCollectionInfo: async (name) => ({ name, dimension: 3 }),
      searchByEmbedding: async () => [{ id: "p1", content: "", score: 0.5 }],
    })
    runtime.settings = { ...runtime.settings, queryExpansion: { enabled: true, strategy: "hyde" } }
    runtime.vector!.expansion = { model: {} as never, providerId: "openai", strategy: "hyde" }
    const result = await searchRetrieval({
      query: "pnpm for jane.doe@example.com",
      scopes: { project: {} as never },
      topK: 5,
      precomputedEmbedding: [1, 0, 0],
      runtime,
    })
    expect(result.expansion).toBe("pii-skip")
    expect(result.hits.map((hit) => hit.row.id)).toEqual(["p1"])
  })

  it("stays on keyword search while the retrieval kill switch is engaged", async () => {
    jest.mocked(isRetrievalKillSwitchEngaged).mockResolvedValue(true)
    rowsByDomain.project = [row("p1", "pnpm", { vectorCollection: "c_project" })]
    const searchByEmbedding = jest.fn(async () => [])
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { project: {} as never },
      topK: 5,
      precomputedEmbedding: [1, 0, 0],
      runtime: vectorRuntime({
        getCollectionInfo: async (name) => ({ name, dimension: 3 }),
        searchByEmbedding,
      }),
    })
    expect(searchByEmbedding).not.toHaveBeenCalled()
    expect(result.hits.map((hit) => hit.row.id)).toEqual(["p1"])
    expect(result.reasons).toContain("kill_switch_active")
  })
})

describe("searchRetrieval — corrective filter", () => {
  it("drops a weak hit but never below the minimum kept", async () => {
    rowsByDomain.project = [
      row("p1", "how to triage incidents runbook escalation steps"),
      row("p2", "triage"),
    ]
    const result = await searchRetrieval({
      query: "triage incidents runbook escalation",
      scopes: { project: {} as never },
      topK: 5,
      corrective: { minKeep: 1 },
      runtime: keywordRuntime,
    })
    expect(result.hits.map((hit) => hit.row.id)).toContain("p1")
    expect(result.hits.length).toBeGreaterThanOrEqual(1)
  })
})

describe("searchRetrieval — member-ranked domains (D33)", () => {
  const memoryScope = { workflowRunId: "run-1", executionRunId: "execution:workflow:run-1" }

  it("keeps a member's own order and scores when it is searched alone", async () => {
    ranking.set("memory", [])
    // Its order is not what keyword search would give: the kernel must not re-score it.
    rowsByDomain.memory = [
      row("m-late", "unrelated wording", { score: 0.9 }),
      row("m-exact", "pnpm pnpm pnpm", { score: 0.4 }),
    ]
    const result = await searchRetrieval({
      query: "pnpm",
      scopes: { memory: memoryScope },
      topK: 5,
      runtime: keywordRuntime,
    })
    expect(result.hits.map((hit) => [hit.row.id, hit.score])).toEqual([
      ["m-late", 0.9],
      ["m-exact", 0.4],
    ])
    expect(result.degraded).toBe(false)
  })

  it("asks the member for top-K and keeps its hits within top-K and the token budget", async () => {
    ranking.set("memory", [])
    rowsByDomain.memory = [
      row("m1", "a", { score: 3, tokenCount: 4 }),
      row("m2", "b", { score: 2, tokenCount: 4 }),
      row("m3", "c", { score: 1, tokenCount: 1 }),
      row("m4", "d", { score: 0.5, tokenCount: 1 }),
    ]
    const result = await searchRetrieval({
      query: "anything",
      scopes: { memory: memoryScope },
      topK: 3,
      tokenBudget: 6,
      runtime: keywordRuntime,
    })
    // m2 does not fit after m1; m3 still does; m4 is past top-K.
    expect(result.hits.map((hit) => hit.row.id)).toEqual(["m1", "m3"])
    expect(result.budget).toEqual({ limit: 6, used: 5, truncated: true })
    const { members } = await jest.mocked(loadPortCollection).mock.results[0]!.value
    const memory = members.find((m: { module: string }) => m.module === "memory").port
    expect(memory.searchRows).toHaveBeenCalledWith(memoryScope, undefined, {
      query: "anything",
      candidates: 20,
      topK: 3,
    })
  })

  it("fuses a member's ranking with the kernel's ranking of the other domains", async () => {
    ranking.set("memory", [])
    rowsByDomain.kb = [row("k1", "refund policy refund"), row("k2", "refund")]
    rowsByDomain.memory = [row("m1", "the user prefers email", { score: 0.8 })]
    const result = await searchRetrieval({
      query: "refund",
      scopes: { kb: {} as never, memory: memoryScope },
      topK: 5,
      runtime: keywordRuntime,
    })
    const order = result.hits.map((hit) => `${hit.domain}:${hit.row.id}`)
    expect(order.sort()).toEqual(["kb:k1", "kb:k2", "memory:m1"])
    // Fused scores are reciprocal-rank scores: each list's first hit ties.
    const first = result.hits.filter((hit) => hit.row.id === "m1" || hit.row.id === "k1")
    expect(first[0]!.score).toBeCloseTo(first[1]!.score)
    expect(result.hits.every((hit) => hit.score < 0.1)).toBe(true)
  })

  it("leaves out a member's rows the caller refuses, and fills their places", async () => {
    ranking.set("code", [])
    rowsByDomain.code = [
      row("c1", "leaks", { score: 1 }),
      row("c2", "fine", { score: 0.5 }),
      row("c3", "fine too", { score: 0.3 }),
    ]
    const result = await searchRetrieval({
      query: "x",
      scopes: { code: { cwd: "/repo", sandbox: null } },
      topK: 2,
      keepRow: (_domain, { content }) => content !== "leaks",
      runtime: keywordRuntime,
    })
    expect(result.hits.map((hit) => hit.row.id)).toEqual(["c2", "c3"])
  })

  it("passes on what a domain says its answer may be missing, hits or not", async () => {
    ranking.set("code", [])
    notes.set("code", ["The index is still being built."])
    const domainNotes = [{ domain: "code", note: "The index is still being built." }]
    const ask = (scopes: object) =>
      searchRetrieval({ query: "refund", scopes, topK: 5, runtime: keywordRuntime })
    const empty = await ask({ code: { cwd: "/repo", sandbox: null } })
    expect(empty).toMatchObject({ hits: [], degraded: false, domainNotes })
    rowsByDomain.kb = [row("k1", "refund policy")]
    const mixed = await ask({ kb: {}, code: { cwd: "/repo", sandbox: null } })
    expect(mixed.hits.map((hit) => hit.row.id)).toEqual(["k1"])
    expect(mixed.domainNotes).toEqual(domainNotes)
  })

  it("reports the reasons a member gives, even when it found nothing", async () => {
    ranking.set("memory", ["retrieval_timeout"])
    rowsByDomain.kb = [row("k1", "refund policy")]
    const empty = await searchRetrieval({
      query: "refund",
      scopes: { memory: memoryScope },
      topK: 5,
      runtime: keywordRuntime,
    })
    expect(empty).toMatchObject({
      hits: [],
      degraded: true,
      reasons: ["retrieval_timeout"],
      memberReasons: [{ domain: "memory", reason: "retrieval_timeout" }],
    })
    const mixed = await searchRetrieval({
      query: "refund",
      scopes: { kb: {} as never, memory: memoryScope },
      topK: 5,
      runtime: keywordRuntime,
    })
    expect(mixed.hits.map((hit) => hit.row.id)).toEqual(["k1"])
    expect(mixed.degraded).toBe(true)
    expect(mixed.reasons).toContain("retrieval_timeout")
    expect(mixed.memberReasons).toEqual([{ domain: "memory", reason: "retrieval_timeout" }])
  })

  it("is not degraded by the kernel's keyword-only mode when fused", async () => {
    ranking.set("memory", [])
    rowsByDomain.kb = [row("k1", "refund policy")]
    rowsByDomain.memory = [row("m1", "refund preference", { score: 0.5 })]
    const result = await searchRetrieval({
      query: "refund",
      scopes: { kb: {} as never, memory: memoryScope },
      topK: 5,
      runtime: keywordRuntime,
    })
    expect(result.degraded).toBe(false)
    expect(result.failedDomains).toEqual([])
  })
})

const mockReserve = jest.fn()
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () =>
    mockReserve.getMockImplementation()
      ? { routerFusion: { enabled: true, surfaces: { utilityLedger: true } } }
      : null,
}))
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({ beginLedgeredUtilityCall: mockReserve }),
}))

it.each([
  ["hyde", "rag.hyde"],
  ["stepback", "rag.step-back"],
] as const)("reserves %s via the package seam before sending", async (strategy, stage) => {
  mockReserve.mockResolvedValue({ kind: "refused", code: "BUDGET_EXHAUSTED" })
  rowsByDomain.project = [row("p1", "pnpm", { vectorCollection: "c_project" })]
  const runtime = vectorRuntime({
    getCollectionInfo: async (name) => ({ name, dimension: 3 }),
    searchByEmbedding: async () => [{ id: "p1", content: "", score: 0.5 }],
  })
  const doGenerate = jest.fn()
  runtime.vector!.expansion = {
    model: { modelId: "fixture", doGenerate } as never,
    providerId: "openai",
    strategy,
  }
  runtime.settings = { ...runtime.settings, queryExpansion: { enabled: true, strategy } }
  const result = await searchRetrieval({
    query: "pnpm",
    scopes: { project: {} as never },
    topK: 5,
    precomputedEmbedding: [1, 0, 0],
    runtime,
    promptScope: { workspaceId: "ws" },
  })
  expect(mockReserve).toHaveBeenCalledWith(
    expect.objectContaining({
      featureId: "retrieval-query-expansion:" + stage,
      providerId: "openai",
      modelId: "fixture",
      workspaceId: "ws",
    })
  )
  expect(doGenerate).not.toHaveBeenCalled()
  expect(result.hits.map((hit) => hit.row.id)).toEqual(["p1"])
})
