import type { ToolCallContext, ToolSurfaceContext } from "@/lib/modules/manifest-types"
import type { ProjectHistoryToolDeps } from "./project-history-tool"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { bindPersonalMessageRun } from "@/lib/execution/personal-marks"
import { commitMessageDelta, listMessages } from "@/lib/db/messages"
import { saveSettings } from "@/lib/db/settings"

jest.mock("@/lib/chat/search/engine", () => ({ searchChatHistory: jest.fn() }))
jest.mock("@/lib/chat/search/indexer", () => ({
  drainSearchIndex: jest.fn(async () => undefined),
  markSessionDirty: jest.fn(),
}))
jest.mock("@/lib/db/chat-result-index", () => ({
  searchChatResultPage: jest.fn(async () => ({ rows: [] })),
}))
import { searchChatHistory } from "@/lib/chat/search/engine"
import { searchChatResultPage, type ChatResultIndexRow } from "@/lib/db/chat-result-index"

/** The result index answering with these rows, through the caller's own gate. */
function resultIndexOf(rows: readonly unknown[]) {
  return async ({ accept }: { accept?: (rows: readonly ChatResultIndexRow[]) => unknown }) => ({
    rows: (accept ? await accept(rows as ChatResultIndexRow[]) : rows) as ChatResultIndexRow[],
  })
}

const mockRecordEvidence = jest.fn()
jest.mock("@/lib/chat/history-evidence-registry", () => ({
  recordProjectHistoryEvidence: (sessionId: string, evidence: unknown) =>
    mockRecordEvidence(sessionId, evidence),
}))

import { __setProjectHistoryToolDepsForTesting, toolFamily } from "./agent-tools"

const on = {
  memory: { enableProjectContinuity: true },
} as unknown as ToolSurfaceContext["settings"]

function surfaceCtx(fields: Partial<ToolSurfaceContext> = {}): ToolSurfaceContext {
  return {
    session: { id: "s1", projectId: "ws1" } as ToolSurfaceContext["session"],
    agent: null,
    settings: on,
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    host: "desktop",
    activeProject: null,
    ...fields,
  }
}

const call: ToolCallContext = {
  sessionId: "s1",
  toolUseId: "tu-1",
  executionRunId: "run-1",
  outboundAuthorization: { kind: "tool-call", sessionId: "s1", toolUseId: "tu-1" },
}

function makeDeps(overrides: Partial<ProjectHistoryToolDeps> = {}): ProjectHistoryToolDeps {
  return {
    isAllowed: async () => true,
    resolveProjectId: async () => "ws1",
    drainIndex: async () => {},
    searchMessages: async () => ({ results: [], moreOlderHistory: false, indexIncomplete: false }),
    searchResults: async () => ({ rows: [] }),
    getSessions: async () => [],
    locateMessage: async () => null,
    canReadMessage: async () => true,
    readSessionTitle: async () => "Conversation",
    buildWindow: async () => null,
    now: () => 0,
    ...overrides,
  }
}

afterEach(() => {
  __setProjectHistoryToolDepsForTesting(null)
  mockRecordEvidence.mockReset()
})

describe("surface", () => {
  it("offers project_history_search to a workspace chat with project continuity on", async () => {
    const surface = await toolFamily.surface(surfaceCtx())
    expect(surface?.tools.map((tool) => tool.name)).toEqual(["project_history_search"])
  })

  it("takes the run's workspace when the session names none", async () => {
    const surface = await toolFamily.surface(
      surfaceCtx({
        session: { id: "s1" } as ToolSurfaceContext["session"],
        activeProject: { id: "ws2" } as ToolSurfaceContext["activeProject"],
      })
    )
    expect(surface?.tools).toHaveLength(1)
  })

  it("offers nothing while continuity is off, in a temporary chat, or without a session or workspace", async () => {
    expect(await toolFamily.surface(surfaceCtx({ settings: null }))).toBeNull()
    expect(
      await toolFamily.surface(
        surfaceCtx({
          settings: {
            memory: { enableProjectContinuity: true, temporary: true },
          } as unknown as ToolSurfaceContext["settings"],
        })
      )
    ).toBeNull()
    expect(await toolFamily.surface(surfaceCtx({ session: null }))).toBeNull()
    expect(
      await toolFamily.surface(surfaceCtx({ session: { id: "s1" } as never, activeProject: null }))
    ).toBeNull()
  })
})

describe("surface policy", () => {
  // The tool reads every conversation in the workspace, so it takes the same
  // permission as the memory that would be put in the prompt.
  const surfaceWith = (fields: Partial<ToolSurfaceContext>) =>
    Promise.resolve(toolFamily.surface(surfaceCtx(fields)))
  const settings = (memory: Record<string, unknown>) =>
    ({
      memory: { enableProjectContinuity: true, ...memory },
    }) as unknown as ToolSurfaceContext["settings"]

  it.each([
    ["memory is off", { settings: settings({ enabled: false }) }],
    ["memory may not be used in chats", { settings: settings({ useMemory: false }) }],
    [
      "this chat may not use memory",
      { session: { id: "s1", projectId: "ws1", memoryUse: false } as never },
    ],
    [
      "the agent may not read workspace memory",
      { agent: { id: "a1", memoryPolicy: { readableScopes: ["global"] } } as never },
    ],
  ])("offers nothing when %s", async (_name, fields) => {
    expect(await surfaceWith(fields as Partial<ToolSurfaceContext>)).toBeNull()
  })
})

describe("run", () => {
  it("searches the calling conversation's workspace and records evidence under it", async () => {
    const resolveProjectId = jest.fn(async () => "ws1")
    __setProjectHistoryToolDepsForTesting(() => makeDeps({ resolveProjectId }))
    const result = await toolFamily.run("project_history_search", { queries: ["pnpm"] }, call)
    expect(resolveProjectId).toHaveBeenCalledWith("s1")
    expect(result).toMatchObject({ ok: true, coverage: "complete" })
    expect(mockRecordEvidence).toHaveBeenCalledWith("s1", [])
  })

  it("returns a refusal as a result", async () => {
    __setProjectHistoryToolDepsForTesting(() => makeDeps({ resolveProjectId: async () => null }))
    const result = await toolFamily.run("project_history_search", { queries: ["pnpm"] }, call)
    expect(result).toMatchObject({ ok: false, code: "no_workspace" })
  })

  it("refuses a call made after the permission was withdrawn, before reading anything", async () => {
    const searchMessages = jest.fn()
    const isAllowed = jest.fn(async () => false)
    __setProjectHistoryToolDepsForTesting(() => makeDeps({ isAllowed, searchMessages }))
    const result = await toolFamily.run("project_history_search", { queries: ["pnpm"] }, call)
    expect(result).toMatchObject({ ok: false, code: "memory_off" })
    expect(isAllowed).toHaveBeenCalledWith("s1")
    expect(searchMessages).not.toHaveBeenCalled()
  })
})

describe("personal recall consumption", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(async () => {
    await fixture.restore()
    jest
      .mocked(searchChatHistory)
      .mockResolvedValue({ results: [], moreOlderHistory: false, indexIncomplete: false })
    jest.mocked(searchChatResultPage).mockResolvedValue({ rows: [] })
    await getDb().sessions.bulkPut([
      { id: "s1", projectId: "ws1", title: "Reader" },
      { id: "source", projectId: "ws1", title: "Source" },
    ] as never)
    await saveSettings({ memory: { enableProjectContinuity: true } } as never)
  })
  afterAll(fixture.dispose)
  const mark = {
    person: { kind: "local-person" as const },
    source: "memory-tool-source",
    markedAt: 1,
  }

  it.each(["messages", "results", "expand"] as const)(
    "marks returned %s provenance before the tool result and assistant reply leave the run",
    async (leg) => {
      const root = await startToolExecutionRun("root", { localAuthorization: LOCAL_PERSON_RUN })
      const run = await startToolExecutionRun("s1", { parentRunId: root.id })
      await getDb().messages.bulkPut([
        {
          id: "anchor",
          sessionId: "source",
          createdAt: 1,
          role: "assistant",
          parts: [{ type: "text", text: "pnpm release" }],
          metadata: leg === "expand" ? { personalMarkVersion: 1 } : { personalMarks: [mark] },
        },
        {
          id: "neighbour",
          sessionId: "source",
          createdAt: 2,
          role: "user",
          parts: [{ type: "text", text: "private release preference" }],
          metadata: { personalMarks: [mark] },
        },
      ] as never)
      if (leg === "messages")
        jest.mocked(searchChatHistory).mockResolvedValue({
          results: [
            {
              messageId: "anchor",
              sessionId: "source",
              role: "assistant",
              createdAt: 1,
              snippet: { text: "pnpm release" },
            },
          ],
          moreOlderHistory: false,
          indexIncomplete: false,
        } as never)
      if (leg === "results")
        jest.mocked(searchChatResultPage).mockImplementation(
          resultIndexOf([
            {
              resultId: "result",
              messageId: "anchor",
              sessionId: "source",
              projectId: "ws1",
              title: "release",
              preview: "pnpm release",
              createdAt: 1,
              toolName: "read",
              bytes: 10,
            },
          ] as never)
        )
      const result = await toolFamily.run(
        "project_history_search",
        leg === "expand" ? { expand: ["anchor"] } : { queries: ["pnpm"], scope: leg },
        { ...call, executionRunId: run.id }
      )
      expect(result).toMatchObject({ ok: true })
      expect(JSON.stringify(result)).toContain(
        leg === "expand" ? "private release preference" : "pnpm release"
      )
      for (const id of [run.id, root.id])
        expect((await getDb().executionRuns.get(id))?.personalMarks).toContainEqual(mark)
      bindPersonalMessageRun("reply", run.id)
      await commitMessageDelta("s1", {
        upserts: [
          { id: "reply", role: "assistant", parts: [{ type: "text", text: "pnpm release" }] },
        ],
      })
      expect((await listMessages("s1"))[0].metadata).toMatchObject({
        personalMarks: expect.arrayContaining([mark]),
      })
    }
  )

  it("reads the switches again at the call instead of trusting the offer", async () => {
    await saveSettings({ memory: { enableProjectContinuity: false } } as never)
    await expect(
      toolFamily.run("project_history_search", { queries: ["pnpm"] }, call)
    ).resolves.toMatchObject({ ok: false, code: "memory_off" })
    await saveSettings({ memory: { enableProjectContinuity: true } } as never)
    await getDb().sessions.update("s1", { memoryUse: false } as never)
    await expect(
      toolFamily.run("project_history_search", { queries: ["pnpm"] }, call)
    ).resolves.toMatchObject({ ok: false, code: "memory_off" })
    expect(searchChatHistory).not.toHaveBeenCalled()
  })

  it("does not mark a run for a personal hit withheld by the output PII gate", async () => {
    const run = await startToolExecutionRun("s1", { localAuthorization: LOCAL_PERSON_RUN })
    await getDb().messages.put({
      id: "private",
      sessionId: "source",
      role: "assistant",
      createdAt: 1,
      metadata: { personalMarks: [mark] },
    } as never)
    jest.mocked(searchChatHistory).mockResolvedValue({
      results: [
        {
          messageId: "private",
          sessionId: "source",
          role: "assistant",
          createdAt: 1,
          snippet: { text: "contact alice@example.com" },
        },
      ],
      moreOlderHistory: false,
      indexIncomplete: false,
    } as never)
    await expect(
      toolFamily.run(
        "project_history_search",
        { queries: ["contact"], scope: "messages" },
        { ...call, executionRunId: run.id }
      )
    ).resolves.toMatchObject({ ok: true, hits: [] })
    expect((await getDb().executionRuns.get(run.id))?.personalMarks).toBeUndefined()
  })

  it.each([true, false])(
    "receipts only readable window sources even when the session title is withheld (personal neighbour: %s)",
    async (personalNeighbour) => {
      const run = await startToolExecutionRun("s1", { localAuthorization: LOCAL_PERSON_RUN })
      const otherMark = {
        ...mark,
        person: { kind: "platform", platform: "lark", adapterId: "a", remoteUserId: "other" },
      }
      await getDb().messages.bulkPut([
        {
          id: "anchor",
          sessionId: "source",
          createdAt: 10,
          role: "assistant",
          parts: [{ type: "text", text: "public anchor" }],
          metadata: { personalMarkVersion: 1 },
        },
        {
          id: "neighbour",
          sessionId: "source",
          createdAt: 11,
          role: "user",
          parts: [{ type: "text", text: "release preference" }],
          metadata: personalNeighbour ? { personalMarks: [mark] } : { personalMarkVersion: 1 },
        },
        {
          id: "padding",
          sessionId: "source",
          createdAt: 12,
          role: "assistant",
          parts: [{ type: "text", text: "public padding" }],
          metadata: { personalMarkVersion: 1 },
        },
        {
          id: "outside",
          sessionId: "source",
          createdAt: 100,
          role: "user",
          parts: [{ type: "text", text: "another person's private fact" }],
          metadata: { personalMarks: [otherMark] },
        },
      ] as never)
      const result = await toolFamily.run(
        "project_history_search",
        { expand: ["anchor"] },
        { ...call, executionRunId: run.id }
      )
      expect(result).toMatchObject({
        ok: true,
        windows: [
          expect.objectContaining({ transcript: expect.stringContaining("release preference") }),
        ],
      })
      expect(JSON.stringify(result)).not.toContain("another person's private fact")
      const marks = (await getDb().executionRuns.get(run.id))?.personalMarks
      if (personalNeighbour) expect(marks).toEqual([mark])
      else expect(marks).toBeUndefined()
    }
  )

  // B02: the window was joined in time order and cut at the end, so a long
  // turn before the anchor pushed the anchor itself out of what the model read.
  // The anchor is kept first; a neighbour that does not fit is left out whole.
  // (The run's marks also carry the session title's provenance, which covers
  // the whole conversation, so they are not what this pins.)
  it("keeps the anchor when a neighbour does not fit the window", async () => {
    const run = await startToolExecutionRun("s1", { localAuthorization: LOCAL_PERSON_RUN })
    await getDb().messages.bulkPut([
      {
        id: "long-before",
        sessionId: "source",
        createdAt: 9,
        role: "user",
        parts: [{ type: "text", text: "personal ".repeat(4_000) }],
        metadata: { personalMarks: [mark] },
      },
      {
        id: "anchor",
        sessionId: "source",
        createdAt: 10,
        role: "assistant",
        parts: [{ type: "text", text: "public anchor" }],
        metadata: { personalMarkVersion: 1 },
      },
    ] as never)
    const result = await toolFamily.run(
      "project_history_search",
      { expand: ["anchor"] },
      { ...call, executionRunId: run.id }
    )
    expect(result).toMatchObject({
      ok: true,
      windows: [expect.objectContaining({ transcript: expect.stringContaining("public anchor") })],
    })
    expect(JSON.stringify(result)).not.toContain("personal personal")
  })
})
