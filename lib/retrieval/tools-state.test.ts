jest.mock("@/lib/modules/ports", () => ({ loadPortCollection: jest.fn() }))

import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import { loadPortCollection } from "@/lib/modules/ports"
import { captureRetrievalToolsState, liveRetrievalToolsState } from "./tools-state"

function turn(fields: Partial<ContextTurnContext> = {}): ContextTurnContext {
  return {
    session: { id: "s1", knowledgeReading: { maxCalls: 3 } } as ContextTurnContext["session"],
    agent: { id: "agent-1" } as ContextTurnContext["agent"],
    settings: { knowledgeReading: { maxCalls: 9, totalReadChars: 500 } } as never,
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    host: "desktop",
    activeProject: { id: "ws-1" } as ContextTurnContext["activeProject"],
    query: { text: null, embedding: null },
    hostDeps: {},
    grant: null,
    kernelRetrieval: { identityTexts: [] },
    ...fields,
  }
}

const reader = {
  listSources: jest.fn(),
  readOutline: jest.fn(),
  read: jest.fn(),
  locate: jest.fn(),
}
const guard = jest.fn()

beforeEach(() => {
  jest.mocked(loadPortCollection).mockResolvedValue({
    members: [
      {
        module: "project-knowledge",
        port: {
          domain: "project",
          tools: {
            scope: () => ({ projectId: "ws-1" }),
            describe: jest.fn(),
            reader: () => reader,
          },
        },
      },
      {
        module: "retrieval",
        port: {
          domain: "code",
          tools: { scope: () => ({ unavailable: "no cwd" }), describe: jest.fn() },
        },
      },
      {
        module: "twin",
        port: {
          domain: "twin",
          tools: { scope: () => null, describe: jest.fn(), rerankerGuard: () => guard },
        },
      },
      { module: "knowledge-base", port: { domain: "kb" } },
    ],
    failures: [],
  } as never)
})

describe("captureRetrievalToolsState", () => {
  it("asks every member for its scope, reader and guard, under one budget", async () => {
    const captured = await captureRetrievalToolsState(turn())
    expect(captured.domains.map((domain) => domain.domain)).toEqual(["project"])
    expect(captured.domains[0]).toMatchObject({ scope: { projectId: "ws-1" }, reader })
    expect(captured.unavailable).toEqual({ code: "no cwd" })
    expect(captured.promptScope).toEqual({ workspaceId: "ws-1", agentId: "agent-1" })
    // The session's limit is the narrowest layer's.
    expect(captured.budget.report()).toMatchObject({ maxCalls: 3, totalReadChars: 500 })
  })

  it("keeps a domain's reranker guard with it", async () => {
    jest.mocked(loadPortCollection).mockResolvedValue({
      members: [
        {
          module: "twin",
          port: {
            domain: "twin",
            tools: {
              scope: () => ({ twinId: "t" }),
              describe: jest.fn(),
              rerankerGuard: () => guard,
            },
          },
        },
      ],
      failures: [],
    } as never)
    const captured = await captureRetrievalToolsState(turn())
    expect(captured.domains[0]).toMatchObject({
      domain: "twin",
      reader: null,
      rerankerGuard: guard,
    })
  })
})

describe("liveRetrievalToolsState", () => {
  it("reads a fresh capture and refreshes it; an hour-old or malformed one is absent", async () => {
    const captured = await captureRetrievalToolsState(turn())
    const before = captured.lastUsedAt
    expect(liveRetrievalToolsState(captured)).toBe(captured)
    expect(captured.lastUsedAt).toBeGreaterThanOrEqual(before)
    expect(
      liveRetrievalToolsState({ ...captured, lastUsedAt: Date.now() - 61 * 60_000 })
    ).toBeUndefined()
    expect(liveRetrievalToolsState({ lastUsedAt: Date.now() })).toBeUndefined()
    expect(liveRetrievalToolsState(undefined)).toBeUndefined()
  })
})
