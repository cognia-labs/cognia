jest.mock("@/lib/retrieval/external", () => ({ runExternalRetrievalTool: jest.fn() }))

import { runExternalRetrievalTool } from "@/lib/retrieval/external"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ExternalBridgeSettings } from "@cognia/plugin-contract/types/external-bridge/index"
import { retrievalToolCore, type RetrievalToolDeps, type RetrievalToolInput } from "./retrieval"

const CALLER = "mcp:cursor"

function project(id: string, roots: Array<{ id: string; path: string; label?: string }>) {
  return { id, name: `Project ${id}`, roots, knowledgeBase: [] } as unknown as Project
}

function deps(over: Partial<RetrievalToolDeps> & { grants?: string[] } = {}): RetrievalToolDeps {
  const settings: ExternalBridgeSettings = {
    enabled: true,
    enabledScopes: [],
    workspaceGrants: { [CALLER]: over.grants ?? ["r1"] },
  }
  return {
    loadSettings: async () => settings,
    loadProjects: async () => [
      project("p1", [{ id: "r1", path: "/repo/one", label: "one" }]),
      project("p2", [{ id: "r2", path: "/repo/two", label: "two" }]),
    ],
    listKnowledgeBaseIds: async () => ["kb-1", "kb-2"],
    getTwin: async (id) =>
      id === "twin-1" ? { id, archived: false } : id === "old" ? { id, archived: true } : undefined,
    listTwins: async () => [
      { id: "twin-1", name: "Work twin" },
      { id: "twin-2", name: "alice@example.com" },
    ],
    ...over,
  }
}

function input(over: Partial<RetrievalToolInput> = {}): RetrievalToolInput {
  return {
    caller: CALLER,
    tool: "retrieval_search",
    args: { query: "q" },
    granted: ["code", "project"],
    notGranted: [],
    ...over,
  }
}

function forwarded() {
  return jest.mocked(runExternalRetrievalTool).mock.calls.at(-1)![0]
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(runExternalRetrievalTool).mockResolvedValue({ ok: true, hits: [], degraded: [] })
})

describe("code and project follow the workspace grants (D26)", () => {
  it("reach the one granted root and the project it belongs to", async () => {
    await retrievalToolCore(input(), deps())
    const call = forwarded()
    expect(call.selection.code).toEqual({ cwd: "/repo/one" })
    expect(call.selection.project).toEqual({ project: expect.objectContaining({ id: "p1" }) })
    expect(call.args).toEqual({ query: "q" })
    expect(call.tool).toBe("retrieval_search")
  })

  it("reach nothing without a granted root, and say where to grant one", async () => {
    await retrievalToolCore(input(), deps({ grants: [] }))
    const { code, project: reached } = forwarded().selection
    expect(code).toEqual({ unavailable: expect.stringMatching(/no workspace root is granted/) })
    expect(reached).toEqual(code)
  })

  it("need root when several are granted, and use the one named", async () => {
    await retrievalToolCore(input(), deps({ grants: ["r1", "r2"] }))
    expect(forwarded().selection.code).toEqual({
      unavailable: expect.stringMatching(/pass root, one of: r1 \(one\), r2 \(two\)/),
    })
    await retrievalToolCore(
      input({ args: { query: "q", root: "r2" } }),
      deps({ grants: ["r1", "r2"] })
    )
    expect(forwarded().selection.code).toEqual({ cwd: "/repo/two" })
    expect(forwarded().selection.project).toEqual({
      project: expect.objectContaining({ id: "p2" }),
    })
    expect(forwarded().args).toEqual({ query: "q" })
  })

  it("refuse a root the client was not granted", async () => {
    const answer = await retrievalToolCore(input({ args: { query: "q", root: "r2" } }), deps())
    expect(answer).toEqual({ ok: false, code: "root_not_granted" })
    expect(runExternalRetrievalTool).not.toHaveBeenCalled()
  })

  it("look nothing up when neither scope is open", async () => {
    const loadProjects = jest.fn(async () => [])
    await retrievalToolCore(input({ granted: ["kb"] }), deps({ loadProjects }))
    expect(loadProjects).not.toHaveBeenCalled()
    expect(forwarded().selection).toEqual({
      kb: { knowledgeBaseIds: ["kb-1", "kb-2"], entrypoint: "mcp" },
    })
  })

  it("only project open: code is not selected", async () => {
    await retrievalToolCore(input({ granted: ["project"] }), deps())
    expect(forwarded().selection.code).toBeUndefined()
    expect(forwarded().selection.project).toBeDefined()
  })
})

describe("knowledge bases (D29)", () => {
  it("reach every base, or only the ones named", async () => {
    await retrievalToolCore(input({ granted: ["kb"] }), deps())
    expect(forwarded().selection.kb).toEqual({
      knowledgeBaseIds: ["kb-1", "kb-2"],
      entrypoint: "mcp",
    })
    await retrievalToolCore(
      input({ granted: ["kb"], args: { query: "q", knowledgeBaseIds: ["kb-2", "gone"] } }),
      deps()
    )
    expect(forwarded().selection.kb).toEqual({ knowledgeBaseIds: ["kb-2"], entrypoint: "mcp" })
  })

  it("say why when none is there", async () => {
    await retrievalToolCore(
      input({ granted: ["kb"], args: { query: "q", knowledgeBaseIds: ["gone"] } }),
      deps()
    )
    expect(forwarded().selection.kb).toEqual({
      unavailable: "none of the named knowledge bases exists",
    })
    await retrievalToolCore(
      input({ granted: ["kb"] }),
      deps({ listKnowledgeBaseIds: async () => [] })
    )
    expect(forwarded().selection.kb).toEqual({ unavailable: "there is no knowledge base" })
  })
})

describe("the twin the client names (D28)", () => {
  it("reaches a live twin by id, and nothing else", async () => {
    await retrievalToolCore(
      input({ granted: ["twin"], args: { query: "q", twinId: "twin-1" } }),
      deps()
    )
    expect(forwarded().selection.twin).toEqual({ twinId: "twin-1" })
    for (const twinId of ["old", "missing"]) {
      await retrievalToolCore(input({ granted: ["twin"], args: { query: "q", twinId } }), deps())
      expect(forwarded().selection.twin).toEqual({ unavailable: "no such twin" })
    }
    await retrievalToolCore(input({ granted: ["twin"] }), deps())
    expect(forwarded().selection.twin).toEqual({
      unavailable: expect.stringMatching(/pass twinId/),
    })
  })

  it("lists the twins a client may name, without names that carry personal data", async () => {
    const answer = await retrievalToolCore(
      input({ granted: ["twin"], tool: "retrieval_list_sources", args: { domain: "twin" } }),
      deps()
    )
    expect(answer).toEqual({
      ok: true,
      twins: [{ twinId: "twin-1", name: "Work twin" }, { twinId: "twin-2" }],
      hint: expect.any(String),
    })
    expect(runExternalRetrievalTool).not.toHaveBeenCalled()
  })

  it("lists a twin's own sources once one is named", async () => {
    await retrievalToolCore(
      input({
        granted: ["twin"],
        tool: "retrieval_list_sources",
        args: { domain: "twin", twinId: "twin-1" },
      }),
      deps()
    )
    expect(forwarded()).toMatchObject({
      tool: "retrieval_list_sources",
      args: { domain: "twin" },
      selection: { twin: { twinId: "twin-1" } },
    })
  })
})

describe("the call itself", () => {
  it("reports each refused domain with the scope it needs (D27)", async () => {
    await retrievalToolCore(input({ notGranted: ["kb", "twin"] }), deps())
    expect(forwarded().refused).toEqual({
      kb: "not granted to this client (retrieval:kb)",
      twin: "not granted to this client (retrieval:twin)",
    })
  })

  it("refuses malformed selectors before anything runs", async () => {
    for (const args of [
      { query: "q", root: "" },
      { query: "q", twinId: 4 },
      { query: "q", knowledgeBaseIds: "kb-1" },
      { query: "q", knowledgeBaseIds: [] },
      { query: "q", knowledgeBaseIds: Array.from({ length: 101 }, (_, i) => `kb-${i}`) },
    ])
      expect(await retrievalToolCore(input({ args }), deps())).toEqual({
        ok: false,
        code: "invalid_arguments",
      })
    expect(runExternalRetrievalTool).not.toHaveBeenCalled()
  })
})
