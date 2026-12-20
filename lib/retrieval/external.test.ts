jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn() }))
jest.mock("./tools-state", () => ({ captureRetrievalToolsState: jest.fn() }))
jest.mock("./agent-tools", () => ({
  RETRIEVAL_TOOL_NAMES: jest.requireActual("./agent-tools").RETRIEVAL_TOOL_NAMES,
  runRetrievalTool: jest.fn(),
  searchCapturedDomains: jest.fn(),
}))

import { getSettings } from "@/lib/db/settings"
import type { ContextTurnContext, ToolCallContext } from "@/lib/modules/manifest-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { RetrievalDomainId } from "@/types/modules/ports/retrieval-domain"
import { runRetrievalTool, searchCapturedDomains } from "./agent-tools"
import {
  captureSelectedRetrieval,
  runExternalRetrievalTool,
  searchSelectedRetrieval,
  type ExternalRetrievalSelection,
} from "./external"
import { createReadingBudget } from "./reading/budget"
import { captureRetrievalToolsState, type RetrievalToolsState } from "./tools-state"

const project = { id: "p1", name: "Demo", knowledgeBase: [] } as unknown as Project
const settings = { builtinTools: { codeGraph: true } }

/** What the domain members would capture from `ctx`, the way their `scope(ctx)` reads it. */
function captureLikeTheMembers(ctx: ContextTurnContext): RetrievalToolsState {
  const domains: RetrievalToolsState["domains"][number][] = []
  const unavailable: Partial<Record<RetrievalDomainId, string>> = {}
  const add = (domain: RetrievalDomainId, readable: boolean) =>
    domains.push({
      domain,
      scope: { domain } as never,
      tools: { scope: () => null, describe: async () => new Map() },
      reader: readable
        ? {
            listSources: async () => ({}),
            readOutline: async () => ({}),
            read: async () => ({}),
            locate: async () => ({}),
          }
        : null,
    })
  const codeScope = ctx.hostDeps.codeScope as { cwd?: string } | undefined
  if (codeScope?.cwd) add("code", false)
  // The code member reports a missing working directory whenever Code Graph is on.
  else unavailable.code = "the session has no working directory"
  if (ctx.activeProject) add("project", true)
  if ((ctx.agent?.knowledgeBaseIds ?? []).length > 0) add("kb", true)
  if (ctx.agent?.twinId && ctx.hostDeps.twinRerankerGuard) add("twin", true)
  if (ctx.hostDeps.memoryRead) add("memory", false)
  return {
    domains,
    unavailable,
    budget: createReadingBudget({
      maxCalls: 5,
      maxReadChars: 100,
      totalReadChars: 100,
      maxOutlineNodes: 10,
    }),
    promptScope: {},
    lastUsedAt: Date.now(),
  }
}

function capturedContext(): ContextTurnContext {
  return jest.mocked(captureRetrievalToolsState).mock.calls.at(-1)![0]
}

function lastToolCall(): [string, Record<string, unknown>, ToolCallContext] {
  return jest.mocked(runRetrievalTool).mock.calls.at(-1) as [
    string,
    Record<string, unknown>,
    ToolCallContext,
  ]
}

const everything: ExternalRetrievalSelection = {
  code: { cwd: "/repo" },
  project: { project },
  kb: { knowledgeBaseIds: ["kb-1", "kb-2"], entrypoint: "mcp" },
  twin: { twinId: "twin-1" },
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getSettings).mockResolvedValue(settings as never)
  jest
    .mocked(captureRetrievalToolsState)
    .mockImplementation(async (ctx) => captureLikeTheMembers(ctx))
  jest.mocked(runRetrievalTool).mockResolvedValue({ ok: true, hits: [{ id: "h1" }], degraded: [] })
})

describe("the context an external call is answered in", () => {
  it("is made of the selection alone, as a conversation would carry it", async () => {
    await runExternalRetrievalTool({
      tool: "retrieval_search",
      args: { query: "q" },
      selection: everything,
    })
    const ctx = capturedContext()
    expect(ctx.host).toBe("desktop")
    expect(ctx.activeProject).toBe(project)
    expect(ctx.session).toBeNull()
    expect(ctx.grant).toBeNull()
    expect(ctx.settings).toBe(settings)
    expect(ctx.agent?.knowledgeBaseIds).toEqual(["kb-1", "kb-2"])
    expect(ctx.agent?.twinId).toBe("twin-1")
    expect(ctx.hostDeps.codeScope).toEqual({ cwd: "/repo" })
    // Every knowledge source passes the MCP entrypoint's ACL rule (D29).
    expect(ctx.hostDeps.knowledgeAccess).toEqual({
      allowedKnowledgeBaseIds: ["kb-1", "kb-2"],
      entrypoint: "mcp",
    })
    // No session proves who reads: a search with the twin drops the model reranker.
    const guard = ctx.hostDeps.twinRerankerGuard as (reranker: unknown) => unknown
    expect(guard({ scorer: () => 1 })).toBeUndefined()
  })

  it("carries nothing for a domain the selection leaves out or cannot reach", async () => {
    await runExternalRetrievalTool({
      tool: "retrieval_search",
      args: { query: "q" },
      selection: {
        code: { unavailable: "no root" },
        twin: { unavailable: "no such twin" },
        kb: { knowledgeBaseIds: [], entrypoint: "mcp" },
      },
    })
    const ctx = capturedContext()
    expect(ctx.activeProject).toBeNull()
    expect(ctx.agent?.knowledgeBaseIds).toEqual([])
    expect(ctx.agent?.twinId).toBeUndefined()
    expect(ctx.hostDeps).toEqual({})
  })
})

describe("a capture for a workflow run", () => {
  it("carries the run's host, its ACL rule and pinned revisions, and its workspace", async () => {
    const state = await captureSelectedRetrieval({
      selection: {
        kb: {
          knowledgeBaseIds: ["kb-1"],
          entrypoint: "desktop",
          triggeredBy: { source: "desktop" },
          revisionBindings: { "kb-1": ["gen-2"] },
        },
        code: { cwd: "/repo" },
      },
      host: "brain",
      workspaceId: "p1",
    })
    const ctx = capturedContext()
    expect(ctx.host).toBe("brain")
    expect(ctx.hostDeps.knowledgeAccess).toEqual({
      allowedKnowledgeBaseIds: ["kb-1"],
      entrypoint: "desktop",
      triggeredBy: { source: "desktop" },
      revisionBindings: { "kb-1": ["gen-2"] },
    })
    expect(state.promptScope).toEqual({ workspaceId: "p1" })
    expect(state.domains.map((domain) => domain.domain).sort()).toEqual(["code", "kb"])
  })

  it("hands a step's memory read to the memory member, or reports why it cannot", async () => {
    const memory = { workflowRunId: "run-1", executionRunId: "execution:workflow:run-1" }
    const state = await captureSelectedRetrieval({ selection: { memory }, host: "brain" })
    expect(capturedContext().hostDeps.memoryRead).toEqual(memory)
    expect(state.domains.map((domain) => domain.domain)).toEqual(["memory"])
    const refused = await captureSelectedRetrieval({
      selection: { memory: { unavailable: "memory is off" } },
    })
    expect(capturedContext().hostDeps.memoryRead).toBeUndefined()
    expect(refused.unavailable).toMatchObject({ memory: "memory is off" })
  })

  it("never gives memory to a capture that does not select it", async () => {
    await captureSelectedRetrieval({ selection: everything })
    expect(capturedContext().hostDeps.memoryRead).toBeUndefined()
  })
})

describe("a whole-text search over a selection", () => {
  it("searches the narrowed capture with the caller's limits", async () => {
    jest
      .mocked(searchCapturedDomains)
      .mockResolvedValue({ hits: [], degraded: [], failedDomains: [] })
    await searchSelectedRetrieval(
      { selection: { project: { project }, twin: { unavailable: "no such twin" } } },
      { query: "q", domains: ["project", "twin"], topK: 5, tokenBudget: 900 }
    )
    const [state, input] = jest.mocked(searchCapturedDomains).mock.calls.at(-1)!
    expect(state.domains.map((domain) => domain.domain)).toEqual(["project"])
    expect(state.unavailable).toEqual({ twin: "no such twin" })
    expect(input).toEqual({ query: "q", domains: ["project", "twin"], topK: 5, tokenBudget: 900 })
  })
})

describe("an external search", () => {
  it("searches the reachable domains and reports the others with why (D27)", async () => {
    const answer = await runExternalRetrievalTool({
      tool: "retrieval_search",
      args: { query: "q" },
      selection: { code: { unavailable: "no root is granted" }, project: { project } },
      refused: { kb: "not granted to this client (retrieval:kb)" },
    })
    const [name, args, call] = lastToolCall()
    expect(name).toBe("retrieval_search")
    expect(args).toEqual({ query: "q", domains: ["project"] })
    expect(call.sessionId).toBe("")
    expect(call.executionRunId).toBe("")
    expect(call.sessionState?.("reader")).toMatchObject({
      domains: [expect.objectContaining({ domain: "project" })],
    })
    expect(answer).toEqual({
      ok: true,
      hits: [{ id: "h1" }],
      degraded: [
        { domain: "code", reason: "no root is granted" },
        { domain: "kb", reason: "not granted to this client (retrieval:kb)" },
      ],
    })
  })

  it("keeps the client's domain list, narrowed to what it can reach", async () => {
    await runExternalRetrievalTool({
      tool: "retrieval_search",
      args: { query: "q", domains: ["kb", "code"] },
      selection: everything,
    })
    expect(lastToolCall()[1]).toEqual({ query: "q", domains: ["kb", "code"] })
  })

  it("answers empty, without searching, when nothing it asked for can answer", async () => {
    const answer = await runExternalRetrievalTool({
      tool: "retrieval_search",
      args: { query: "q", domains: ["twin"] },
      selection: { code: { cwd: "/repo" }, twin: { unavailable: "no such twin" } },
    })
    expect(runRetrievalTool).not.toHaveBeenCalled()
    expect(answer).toEqual({
      ok: true,
      hits: [],
      degraded: [{ domain: "twin", reason: "no such twin" }],
    })
  })

  it("never reports a domain the selection did not name, and names an empty one", async () => {
    // Code is not selected: the member's own "no working directory" stays out.
    const answer = await runExternalRetrievalTool({
      tool: "retrieval_search",
      args: { query: "q" },
      selection: { kb: { knowledgeBaseIds: ["kb-1"], entrypoint: "mcp" }, project: { project } },
    })
    expect(answer.degraded).toEqual([])
    jest
      .mocked(captureRetrievalToolsState)
      .mockImplementation(async (ctx) => ({ ...captureLikeTheMembers(ctx), domains: [] }))
    const empty = await runExternalRetrievalTool({
      tool: "retrieval_search",
      args: { query: "q" },
      selection: { project: { project } },
    })
    expect(empty.degraded).toEqual([{ domain: "project", reason: "nothing to search here" }])
  })

  it("answers a call whose domains were all refused without searching", async () => {
    const answer = await runExternalRetrievalTool({
      tool: "retrieval_search",
      args: { query: "q" },
      selection: {},
      refused: { twin: "not granted to this client (retrieval:twin)" },
    })
    expect(runRetrievalTool).not.toHaveBeenCalled()
    expect(answer).toEqual({
      ok: true,
      hits: [],
      degraded: [{ domain: "twin", reason: "not granted to this client (retrieval:twin)" }],
    })
  })

  it("passes a failed search through unchanged", async () => {
    jest.mocked(runRetrievalTool).mockResolvedValue({ ok: false, code: "search_failed" })
    const failed = await runExternalRetrievalTool({
      tool: "retrieval_search",
      args: { query: "q" },
      selection: { project: { project } },
    })
    expect(failed).toEqual({ ok: false, code: "search_failed" })
  })
})

describe("an external read", () => {
  it("reads a readable domain from the same capture", async () => {
    jest.mocked(runRetrievalTool).mockResolvedValue({ ok: true, text: "body" })
    const answer = await runExternalRetrievalTool({
      tool: "retrieval_read",
      args: { domain: "kb", source: "s1" },
      selection: everything,
    })
    expect(answer).toEqual({ ok: true, text: "body" })
    const [name, args, call] = lastToolCall()
    expect(name).toBe("retrieval_read")
    expect(args).toEqual({ domain: "kb", source: "s1" })
    expect(call.sessionState?.("reader")).toBeDefined()
  })

  it("points code reads at workspace_read: the bridge has no codegraph tools", async () => {
    const answer = await runExternalRetrievalTool({
      tool: "retrieval_read",
      args: { domain: "code", source: "src/a.ts" },
      selection: everything,
    })
    expect(answer).toMatchObject({ ok: false, code: "code_read_unavailable" })
    expect(runRetrievalTool).not.toHaveBeenCalled()
  })

  it("names why a domain cannot be read", async () => {
    const answer = await runExternalRetrievalTool({
      tool: "retrieval_read_outline",
      args: { domain: "twin", source: "s1" },
      selection: { twin: { unavailable: "no such twin" } },
    })
    expect(answer).toEqual({ ok: false, code: "domain_unavailable", reason: "no such twin" })
  })

  it("refuses a tool that is not a retrieval tool", async () => {
    expect(
      await runExternalRetrievalTool({ tool: "workspace_read", args: {}, selection: everything })
    ).toEqual({ ok: false, code: "invalid_arguments" })
    expect(captureRetrievalToolsState).not.toHaveBeenCalled()
  })
})
