/** @jest-environment jsdom */
import { unverifiedPersonalSinkContext } from "@/lib/execution/personal-sink"

/**
 * Team-collaboration built-in tools — manifest + host-side router.
 *
 * Uses injected fake deps so the routing / identity-binding logic is exercised
 * without the Zustand store or the delegation runtime.
 */

import "fake-indexeddb/auto"
import { waitFor } from "@testing-library/react"
import { launchChildRun, type LaunchChildRunInput } from "@/lib/execution/launch-child-run"
import {
  TEAM_TOOL_NAMES,
  buildTeamToolEntries,
  defaultTeamToolDeps,
  isTeamTool,
  runTeamTool,
  TEAM_MESSAGING_PROTOCOL,
  __setTeamToolDepsForTesting,
  teamHasKnowledgeTwins,
  teamToolFamily,
  type TeamToolCaller,
  type TeamToolDeps,
} from "./collaboration-tools"
import {
  __overridePromptsForTests,
  __setPromptOverrideSnapshotForTests,
} from "@/lib/prompts/snapshot"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { openSquadPlanDesk } from "./autonomy/desk"
import { SQUAD_TASK_TOOL_NAMES } from "./autonomy/task-tools"
import { TEAMMATE_AUTONOMY_PROMPT } from "./team-prompts"
import {
  registerTeamRunContext,
  unregisterTeamRunContext,
  type TeamRunContext,
} from "./team-run-context"
import type {
  ConsensusRequest,
  SharedMemoryEntry,
} from "@cognia/plugin-contract/types/agent/agent-team"
import type { ToolCallContext, ToolSurfaceContext } from "@/lib/modules/manifest-types"
import {
  clearTeamDispatchContext,
  registerTeamDispatchContext,
} from "@/lib/ai/agent/execution/delegation/dispatch-context-registry"
import { preparePersonalDerivedHistory } from "@/lib/execution/personal-visibility"
import { filterSharedMemoryEntriesForRun } from "@/lib/squads/memory/shared-memory-orchestrator"

jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalDerivedHistory: jest.fn(async (_sessionId: unknown, messages: unknown[]) => ({
    messages,
    withheldMessageIds: [],
    visibilityDigest: "team-tool-test",
    readers: [],
  })),
}))
jest.mock("@/lib/squads/memory/shared-memory-orchestrator", () => ({
  ...jest.requireActual("@/lib/squads/memory/shared-memory-orchestrator"),
  filterSharedMemoryEntriesForRun: jest.fn(async (_teamId: string, entries: unknown[]) => entries),
}))

beforeEach(() => {
  jest.mocked(preparePersonalDerivedHistory<{ id: string; content: string }>).mockClear()
  jest
    .mocked(
      filterSharedMemoryEntriesForRun<
        Pick<SharedMemoryEntry, "key" | "value" | "writtenBy" | "version">
      >
    )
    .mockClear()
})

// All three delegation engines now use the Host launcher. Keep the real
// orchestrator/store binding while controlling its engine boundary, and wait
// for settlement below so no child outlives this suite's environment.
jest.mock("@/lib/execution/launch-child-run", () => ({
  ...jest.requireActual("@/lib/execution/launch-child-run"),
  launchChildRun: jest.fn(async (input: LaunchChildRunInput) => ({
    started: true,
    childId: `test-${input.target.kind}`,
    executionRunId:
      input.target.kind === "squad"
        ? "execution:team:test-squad"
        : `execution:job:test-${input.target.kind}`,
    outcome: Promise.resolve({ status: "completed", text: "done" }),
  })),
}))
// Twin runtime is dynamic-imported by defaultTeamToolDeps.searchTwinKnowledge.
const tryBuildRetrievalVectorDepsMock = jest.fn()
jest.mock("@/lib/retrieval/runtime", () => ({
  tryBuildRetrievalVectorDeps: (...a: unknown[]) => tryBuildRetrievalVectorDepsMock(...a),
}))
const runTwinSearchMock = jest.fn()
jest.mock("@/lib/squads/teammate/twin-context", () => ({
  searchTwinKnowledge: (...a: unknown[]) => runTwinSearchMock(...a),
}))
// team_post_to_chat (W5) default-deps seams — all dynamic-imported by
// defaultTeamToolDeps, so the factories run lazily during the tests.
const enqueueOutboundMock = jest.fn()
jest.mock("@/lib/db/outbound-jobs", () => ({
  enqueueOutbound: (...a: unknown[]) => enqueueOutboundMock(...a),
}))
jest.mock("@/lib/connectors/delivery-gateway", () => ({
  enqueueAuthorized: (...a: unknown[]) => enqueueOutboundMock(...a),
}))
const appendAuditMock = jest.fn()
jest.mock("@/lib/connectors/audit", () => ({
  appendAudit: (...a: unknown[]) => appendAuditMock(...a),
}))
const findSessionByConversationKeyMock = jest.fn()
const listSiblingConversationsDbMock = jest.fn()
jest.mock("@/lib/connectors/session-bindings", () => ({
  findSessionByConversationKey: (...a: unknown[]) => findSessionByConversationKeyMock(...a),
  listSiblingConversations: (...a: unknown[]) => listSiblingConversationsDbMock(...a),
}))

const caller: TeamToolCaller = {
  teamId: "team-1",
  teammateId: "tm-a",
  teammateName: "Ada",
  runId: "run-1",
}

function makeDeps(over: Partial<TeamToolDeps> = {}): {
  deps: TeamToolDeps
  calls: Record<string, unknown[]>
} {
  const calls: Record<string, unknown[]> = {}
  const rec =
    (k: string) =>
    (...a: unknown[]) => {
      ;(calls[k] ??= []).push(a)
    }
  const deps: TeamToolDeps = {
    addMessage: rec("addMessage") as TeamToolDeps["addMessage"],
    publishEntry: ((input) => {
      rec("publishEntry")(input)
      return { key: input.key, version: 1 } as SharedMemoryEntry
    }) as TeamToolDeps["publishEntry"],
    listMemory: (() => [
      { key: "k1", value: "v1", writerName: "Bob" } as SharedMemoryEntry,
      { key: "k2", value: "v2", writerName: "Ada" } as SharedMemoryEntry,
    ]) as TeamToolDeps["listMemory"],
    createConsensus: ((input) => {
      rec("createConsensus")(input)
      return { id: "cons-1", ...input } as unknown as ConsensusRequest
    }) as TeamToolDeps["createConsensus"],
    castVote: ((input) => {
      rec("castVote")(input)
      return { id: input.consensusId, status: "open" } as unknown as ConsensusRequest
    }) as TeamToolDeps["castVote"],
    delegate: ((input, executionRunId) => {
      rec("delegate")(input, executionRunId)
      return { id: "del-1", status: "active" }
    }) as TeamToolDeps["delegate"],
    listMembers: (() => [{ id: "tm-a", name: "Ada", role: "lead" }]) as TeamToolDeps["listMembers"],
    recentMessages: (() => []) as TeamToolDeps["recentMessages"],
    addTaskComment: ((input) => {
      rec("addTaskComment")(input)
      return { id: "cmt-1" }
    }) as TeamToolDeps["addTaskComment"],
    getTask: ((taskId) => {
      rec("getTask")(taskId)
      return {
        id: taskId,
        title: "T",
        status: "in_progress",
        description: "d",
        comments: [
          { authorName: "Ada", text: "first finding", createdAt: "2026-06-29T00:00:00.000Z" },
        ],
      }
    }) as TeamToolDeps["getTask"],
    searchTwinKnowledge: (async (input) => {
      rec("searchTwinKnowledge")(input)
      return {
        ok: true,
        twinId: "tw1",
        hits: [{ text: "redacted passage", sourceTitle: "Doc", score: 0.9 }],
      }
    }) as TeamToolDeps["searchTwinKnowledge"],
    // team_post_to_chat (W5) — origin bound to lark:bot-a:chat-1 with one sibling.
    resolveOriginConversation: (async () => ({
      adapterId: "bot-a",
      conversationKey: "lark:bot-a:chat-1",
    })) as TeamToolDeps["resolveOriginConversation"],
    listSiblingConversations: (async () => [
      { adapterId: "bot-b", conversationKey: "lark:bot-b:chat-1", sessionId: "sess-b" },
    ]) as TeamToolDeps["listSiblingConversations"],
    messagePassesPiiGate: (async () => true) as TeamToolDeps["messagePassesPiiGate"],
    postToConversation: (async (input) => {
      rec("postToConversation")(input)
      return "queued"
    }) as TeamToolDeps["postToConversation"],
    appendAuditEntry: (async (entry) => {
      rec("appendAuditEntry")(entry)
    }) as TeamToolDeps["appendAuditEntry"],
    ...over,
  }
  return { deps, calls }
}

describe("collaboration tool entries", () => {
  it("isTeamTool recognises exactly the canonical names", () => {
    for (const n of Object.values(TEAM_TOOL_NAMES)) expect(isTeamTool(n)).toBe(true)
    expect(isTeamTool("Skill")).toBe(false)
    expect(isTeamTool("team_unknown")).toBe(false)
  })

  it("every entry is named and described, and every name is routable", () => {
    // With the optional twin-knowledge tool, the manifest covers every canonical name.
    const entries = buildTeamToolEntries({
      includeTwinKnowledgeSearch: true,
    })
    const names = entries.map((e) => e.name).sort()
    expect(names).toEqual(Object.values(TEAM_TOOL_NAMES).sort())
    for (const e of entries) {
      expect(typeof e.description).toBe("string")
      expect(e.jsonSchema).toBeTruthy()
    }
  })

  it("offers twin_knowledge_search only when asked for", () => {
    const names = (opts?: Parameters<typeof buildTeamToolEntries>[0]) =>
      buildTeamToolEntries(opts).map((e) => e.name)
    expect(names()).not.toContain(TEAM_TOOL_NAMES.twinKnowledgeSearch)
    expect(names({ includeTwinKnowledgeSearch: true })).toContain(
      TEAM_TOOL_NAMES.twinKnowledgeSearch
    )
  })
})

describe("runTeamTool", () => {
  it("filters task titles and comments with the exact Host caller", async () => {
    const placeholder = "[Withheld: personal content of Host owner]"
    jest
      .mocked(preparePersonalDerivedHistory<{ id: string; content: string }>)
      .mockResolvedValueOnce({
        messages: [{ id: "team-tool:team-1", content: placeholder }],
        visibilityDigest: "withheld",
        withheldMessageIds: ["team-tool:team-1"],
        readers: [],
      })
    const { deps } = makeDeps()
    const hostCaller: TeamToolCaller = {
      ...caller,
      executionRunId: "execution:actual-tool-run",
      toolCall: { kind: "tool-call", sessionId: "caller-session", toolUseId: "tool-1" },
    }
    expect(await runTeamTool(TEAM_TOOL_NAMES.getTask, { taskId: "task-1" }, hostCaller, deps)).toBe(
      placeholder
    )
    expect(preparePersonalDerivedHistory).toHaveBeenLastCalledWith(
      "caller-session",
      [expect.objectContaining({ content: expect.stringContaining("first finding") })],
      { legacyOwnerArtifact: true, executionRunId: "execution:actual-tool-run" }
    )
  })

  it("uses each shared-memory publication's Host provenance before returning it", async () => {
    const placeholder = "[Withheld: personal content of Host owner]"
    jest
      .mocked(
        filterSharedMemoryEntriesForRun<
          Pick<SharedMemoryEntry, "key" | "value" | "writtenBy" | "version">
        >
      )
      .mockResolvedValueOnce([
        { key: "withheld:opaque", value: placeholder, writtenBy: "withheld", version: 0 },
      ])
    const { deps } = makeDeps()
    const result = await runTeamTool(
      TEAM_TOOL_NAMES.readMemory,
      {},
      {
        ...caller,
        executionRunId: "execution:board-reader",
      },
      deps
    )
    expect(result).toEqual([
      { key: "withheld:opaque", value: placeholder, writtenBy: "withheld", version: 0 },
    ])
    expect(filterSharedMemoryEntriesForRun).toHaveBeenLastCalledWith(
      "team-1",
      [expect.objectContaining({ key: "k1" }), expect.objectContaining({ key: "k2" })],
      { sessionId: undefined, executionRunId: "execution:board-reader" }
    )
  })

  it("rechecks a twin result after retrieval and does not expose its title or twin id", async () => {
    const placeholder = "[Withheld: personal content of Host owner]"
    const { deps } = makeDeps({
      searchTwinKnowledge: async () => {
        jest
          .mocked(preparePersonalDerivedHistory<{ id: string; content: string }>)
          .mockResolvedValueOnce({
            messages: [{ id: "team-tool:team-1", content: placeholder }],
            visibilityDigest: "changed-readers",
            withheldMessageIds: ["team-tool:team-1"],
            readers: [],
          })
        return {
          ok: true,
          twinId: "private-twin-title",
          hits: [{ text: "private passage", score: 1 }],
        }
      },
    })
    const result = await runTeamTool(
      TEAM_TOOL_NAMES.twinKnowledgeSearch,
      { query: "q" },
      {
        ...caller,
        executionRunId: "execution:actual-tool-run",
      },
      deps
    )
    expect(result).toBe(placeholder)
    expect(preparePersonalDerivedHistory).toHaveBeenLastCalledWith(
      undefined,
      [expect.objectContaining({ content: expect.stringContaining("private-twin-title") })],
      { legacyOwnerArtifact: true, executionRunId: "execution:actual-tool-run" }
    )
  })

  it("rejects an unknown tool name", async () => {
    const { deps } = makeDeps()
    expect(await runTeamTool("nope", {}, caller, deps)).toMatch(/unknown team tool/)
  })

  it("routes evidence-backed durable decision proposals with caller identity", async () => {
    const proposeDecision = jest.fn(async () => ({
      id: "decision-1",
      version: 2,
      conflict: { resolution: "escalate" },
    }))
    const { deps } = makeDeps({ proposeDecision })

    await expect(
      runTeamTool(
        TEAM_TOOL_NAMES.proposeDecision,
        {
          title: "Migration shape",
          detail: "Use an additive migration",
          evidenceIds: ["evidence-1"],
          impacts: ["migration"],
          compatibilityScopes: ["lib/db"],
        },
        caller,
        deps
      )
    ).resolves.toMatchObject({ id: "decision-1", version: 2, status: "proposed" })
    expect(proposeDecision).toHaveBeenCalledWith({
      runId: "run-1",
      teamId: "team-1",
      authorId: "tm-a",
      title: "Migration shape",
      detail: "Use an additive migration",
      evidenceIds: ["evidence-1"],
      impacts: ["migration"],
      compatibilityScopes: ["lib/db"],
    })

    await expect(
      runTeamTool(
        TEAM_TOOL_NAMES.proposeDecision,
        { title: "No evidence", detail: "Unsupported", evidenceIds: [] },
        caller,
        deps
      )
    ).resolves.toMatch(/requires title, detail, and evidenceIds/)
  })

  it("team_send_message broadcasts when no recipient, direct otherwise", async () => {
    const { deps, calls } = makeDeps({
      listMembers: () => [
        { id: "tm-a", name: "Ada", role: "lead" },
        { id: "tm-b", name: "Bob", role: "teammate" },
      ],
    })
    expect(await runTeamTool(TEAM_TOOL_NAMES.sendMessage, { content: "hi" }, caller, deps)).toMatch(
      /broadcast/
    )
    expect((calls.addMessage[0] as [{ type: string }])[0].type).toBe("broadcast")
    await runTeamTool(TEAM_TOOL_NAMES.sendMessage, { content: "yo", to: "tm-b" }, caller, deps)
    expect((calls.addMessage[1] as [{ type: string; recipientId: string }])[0]).toMatchObject({
      type: "direct",
      recipientId: "tm-b",
    })
  })

  it("team_send_message rejects empty content", async () => {
    const { deps } = makeDeps()
    expect(await runTeamTool(TEAM_TOOL_NAMES.sendMessage, { content: "  " }, caller, deps)).toMatch(
      /requires non-empty/
    )
  })

  it("team_send_message suppresses idle/ack-only chatter without writing", async () => {
    const { deps, calls } = makeDeps()
    const out = await runTeamTool(
      TEAM_TOOL_NAMES.sendMessage,
      { content: "understood" },
      caller,
      deps
    )
    expect(out).toMatch(/Suppressed: idle\/ack/)
    expect(calls.addMessage).toBeUndefined()
  })

  it("team_send_message suppresses a duplicate of a recent message", async () => {
    const recent = [
      {
        senderId: caller.teammateId,
        content: "Deploy is green and stable.",
        createdAt: Date.now(),
      },
    ]
    const { deps, calls } = makeDeps({
      recentMessages: (() => recent) as TeamToolDeps["recentMessages"],
    })
    const out = await runTeamTool(
      TEAM_TOOL_NAMES.sendMessage,
      { content: "  deploy is GREEN and stable. " },
      caller,
      deps
    )
    expect(out).toMatch(/Suppressed: duplicate/)
    expect(calls.addMessage).toBeUndefined()
  })

  it("team_publish_memory writes with the caller as writer and surfaces PII errors", async () => {
    const { deps, calls } = makeDeps()
    const ok = await runTeamTool(
      TEAM_TOOL_NAMES.publishMemory,
      { key: "decision", value: "ship it", tags: ["x"] },
      caller,
      deps
    )
    expect(ok).toMatch(/Published "decision"/)
    expect((calls.publishEntry[0] as [{ writer: { id: string } }])[0].writer.id).toBe("tm-a")

    const piiDeps = makeDeps({
      publishEntry: () => {
        throw new Error("SharedMemory write blocked: PII detected")
      },
    }).deps
    expect(
      await runTeamTool(TEAM_TOOL_NAMES.publishMemory, { key: "k", value: "v" }, caller, piiDeps)
    ).toMatch(/PII detected/)
  })

  it("team_read_memory returns entries, filtered by keys when provided", async () => {
    const { deps } = makeDeps()
    const all = (await runTeamTool(TEAM_TOOL_NAMES.readMemory, {}, caller, deps)) as unknown[]
    expect(all).toHaveLength(2)
    const filtered = (await runTeamTool(
      TEAM_TOOL_NAMES.readMemory,
      { keys: ["k2"] },
      caller,
      deps
    )) as Array<{ key: string }>
    expect(filtered).toEqual([{ key: "k2", value: "v2", writerName: "Ada" }])
  })

  it("team_read_memory hands out a long value in pages, and an overview in part", async () => {
    const long = `${"a".repeat(8_000)}the end`
    const { deps } = makeDeps({
      listMemory: () =>
        [
          { key: "task:t1", value: long, writerName: "Ada" },
          { key: "short", value: "v", writerName: "Ada" },
          { key: "table", value: { rows: ["r".repeat(2_000)] }, writerName: "Ada" },
        ] as unknown as SharedMemoryEntry[],
    })
    const readKeys = (args: Record<string, unknown>) =>
      runTeamTool(TEAM_TOOL_NAMES.readMemory, args, caller, deps) as Promise<
        Array<{ key: string; value: string; from?: number; size?: number; next?: number | null }>
      >
    const [first] = await readKeys({ keys: ["task:t1"] })
    expect(first).toMatchObject({ from: 0, size: long.length, next: 8_000 })
    expect(first.value).toHaveLength(8_000)
    expect(await readKeys({ keys: ["task:t1"], from: first.next })).toEqual([
      {
        key: "task:t1",
        value: "the end",
        writerName: "Ada",
        from: 8_000,
        size: long.length,
        next: null,
      },
    ])
    const overview = await readKeys({})
    expect(overview.map((entry) => entry.value.length)).toEqual([600, 1, 600])
    expect(overview[1]).toEqual({ key: "short", value: "v", writerName: "Ada" })
    // One offset cannot mean the same place in two values.
    expect((await readKeys({ keys: ["task:t1", "short"], from: 5 }))[1].value).toBe("v")
  })

  it("team_request_consensus needs a question and >=2 options", async () => {
    const { deps, calls } = makeDeps()
    expect(
      await runTeamTool(
        TEAM_TOOL_NAMES.requestConsensus,
        { question: "q", options: ["a"] },
        caller,
        deps
      )
    ).toMatch(/at least two/)
    const ok = await runTeamTool(
      TEAM_TOOL_NAMES.requestConsensus,
      { question: "Pick", options: ["a", "b"], type: "unanimous" },
      caller,
      deps
    )
    expect(ok).toMatch(/Consensus opened/)
    expect((calls.createConsensus[0] as [{ initiatorId: string; type: string }])[0]).toMatchObject({
      initiatorId: "tm-a",
      type: "unanimous",
    })
  })

  it("team_vote records the caller as voter and reports resolution", async () => {
    const resolvedDeps = makeDeps({
      castVote: () =>
        ({ id: "c", status: "resolved", winningOption: 1 }) as unknown as ConsensusRequest,
    }).deps
    expect(
      await runTeamTool(
        TEAM_TOOL_NAMES.vote,
        { consensusId: "c", optionIndex: 1 },
        caller,
        resolvedDeps
      )
    ).toMatch(/consensus resolved \(option 2\)/)
  })

  it("team_delegate validates target and forwards source identity", async () => {
    const { deps, calls } = makeDeps()
    expect(
      await runTeamTool(TEAM_TOOL_NAMES.delegate, { target: "nope", reason: "r" }, caller, deps)
    ).toMatch(/must be background/)
    const ok = await runTeamTool(
      TEAM_TOOL_NAMES.delegate,
      { target: "background", reason: "offload", prompt: "do x" },
      caller,
      deps
    )
    expect(ok).toMatch(/Delegated to background/)
    expect((calls.delegate[0] as [{ sourceTeamId: string; target: string }])[0]).toMatchObject({
      sourceTeamId: "team-1",
      target: "background",
    })
  })

  it("team_list_members returns the roster", async () => {
    const { deps } = makeDeps()
    expect(await runTeamTool(TEAM_TOOL_NAMES.listMembers, {}, caller, deps)).toEqual([
      { id: "tm-a", name: "Ada", role: "lead" },
    ])
  })

  it("team_delegate routes target=twin and requires a twinId", async () => {
    const { deps, calls } = makeDeps()
    expect(
      await runTeamTool(
        TEAM_TOOL_NAMES.delegate,
        { target: "twin", reason: "ask the expert" },
        caller,
        deps
      )
    ).toMatch(/target=twin requires a `twinId`/)
    const ok = await runTeamTool(
      TEAM_TOOL_NAMES.delegate,
      { target: "twin", reason: "ask the expert", twinId: "tw1", prompt: "how?" },
      caller,
      deps
    )
    expect(ok).toMatch(/Delegated to twin/)
    expect((calls.delegate[0] as [{ target: string; twinId: string }])[0]).toMatchObject({
      target: "twin",
      twinId: "tw1",
    })
  })

  it("twin_knowledge_search requires a query and returns redacted hits", async () => {
    const { deps, calls } = makeDeps()
    expect(
      await runTeamTool(TEAM_TOOL_NAMES.twinKnowledgeSearch, { query: "  " }, caller, deps)
    ).toMatch(/requires a non-empty `query`/)
    const out = await runTeamTool(
      TEAM_TOOL_NAMES.twinKnowledgeSearch,
      { query: "how to deploy", topK: 3 },
      caller,
      deps
    )
    expect(out).toMatchObject({ twinId: "tw1" })
    expect((out as { hits: Array<{ text: string }> }).hits[0]!.text).toBe("redacted passage")
    expect(
      (calls.searchTwinKnowledge[0] as [{ teamId: string; query: string; topK: number }])[0]
    ).toMatchObject({ teamId: "team-1", query: "how to deploy", topK: 3 })
  })

  it("twin_knowledge_search surfaces the dep error and the empty-hits case", async () => {
    const errDeps = makeDeps({
      searchTwinKnowledge: (async () => ({
        ok: false,
        error: "no sources",
      })) as TeamToolDeps["searchTwinKnowledge"],
    }).deps
    expect(
      await runTeamTool(TEAM_TOOL_NAMES.twinKnowledgeSearch, { query: "q" }, caller, errDeps)
    ).toMatch(/Error: no sources/)
    const emptyDeps = makeDeps({
      searchTwinKnowledge: (async () => ({
        ok: true,
        twinId: "twX",
        hits: [],
      })) as TeamToolDeps["searchTwinKnowledge"],
    }).deps
    expect(
      await runTeamTool(TEAM_TOOL_NAMES.twinKnowledgeSearch, { query: "q" }, caller, emptyDeps)
    ).toMatch(/No knowledge found in twin "twX"/)
  })

  it("team_vote rejects a missing consensusId / non-integer option", async () => {
    const { deps } = makeDeps()
    expect(await runTeamTool(TEAM_TOOL_NAMES.vote, { optionIndex: 0 }, caller, deps)).toMatch(
      /requires `consensusId`/
    )
  })

  it("team_delegate falls back to a synthetic source task + default reason", async () => {
    const { deps, calls } = makeDeps()
    const callerNoRun: TeamToolCaller = {
      teamId: "team-1",
      teammateId: "tm-a",
      teammateName: "Ada",
    }
    await runTeamTool(TEAM_TOOL_NAMES.delegate, { target: "background" }, callerNoRun, deps)
    expect((calls.delegate[0] as [{ sourceTaskId: string; reason: string }])[0]).toMatchObject({
      sourceTaskId: "adhoc:tm-a",
      reason: "delegated by teammate",
    })
  })

  it("team_vote forwards optional reasoning", async () => {
    const { deps, calls } = makeDeps()
    await runTeamTool(
      TEAM_TOOL_NAMES.vote,
      { consensusId: "c", optionIndex: 0, reasoning: "because" },
      caller,
      deps
    )
    expect((calls.castVote[0] as [{ reasoning: string }])[0].reasoning).toBe("because")
  })

  it("team_delegate forwards optional fields for team / external / background targets", async () => {
    const { deps, calls } = makeDeps()
    await runTeamTool(
      TEAM_TOOL_NAMES.delegate,
      { target: "team", reason: "r", targetTeamId: "t2", ultracode: true },
      caller,
      deps
    )
    await runTeamTool(
      TEAM_TOOL_NAMES.delegate,
      { target: "external", reason: "r", targetAgentId: "cc" },
      caller,
      deps
    )
    await runTeamTool(
      TEAM_TOOL_NAMES.delegate,
      { target: "background", reason: "r", prompt: "p", systemPrompt: "s" },
      caller,
      deps
    )
    expect(calls.delegate).toHaveLength(3)
    expect((calls.delegate[0] as [{ targetTeamId: string; ultracode: boolean }])[0]).toMatchObject({
      targetTeamId: "t2",
      ultracode: true,
    })
  })

  it("falls back to the default store-backed deps when none are injected", async () => {
    useAgentTeamStore.getState().reset()
    useAgentTeamStore.setState({
      teams: { "team-1": { id: "team-1", name: "T", config: {} } } as never,
      teammates: {
        "tm-a": { id: "tm-a", teamId: "team-1", name: "Ada", role: "lead", status: "idle" },
      } as never,
    })
    const r = await runTeamTool(TEAM_TOOL_NAMES.listMembers, {}, caller)
    expect(Array.isArray(r)).toBe(true)
  })

  it("task_add_comment records a comment authored by the caller", async () => {
    const { deps, calls } = makeDeps()
    const out = await runTeamTool(
      TEAM_TOOL_NAMES.addTaskComment,
      {
        taskId: "task-9",
        content: "Root cause: stale cache key.",
        attachments: [
          { name: "patch.diff", kind: "file", ref: "fix/patch.diff" },
          { name: "bad", ref: "" }, // dropped: no ref
        ],
      },
      caller,
      deps
    )
    expect(out).toMatch(/Comment added to task-9/)
    const arg = (calls.addTaskComment[0] as [Record<string, unknown>])[0]
    expect(arg).toMatchObject({ taskId: "task-9", authorId: caller.teammateId })
    expect((arg.attachments as unknown[]).length).toBe(1)
  })

  it("task_add_comment validates taskId and content", async () => {
    const { deps } = makeDeps()
    expect(
      await runTeamTool(TEAM_TOOL_NAMES.addTaskComment, { content: "x" }, caller, deps)
    ).toMatch(/requires a `taskId`/)
    expect(
      await runTeamTool(
        TEAM_TOOL_NAMES.addTaskComment,
        { taskId: "t", content: "   " },
        caller,
        deps
      )
    ).toMatch(/requires non-empty/)
  })

  it("task_add_comment reports a missing task", async () => {
    const { deps } = makeDeps({ addTaskComment: (() => null) as TeamToolDeps["addTaskComment"] })
    expect(
      await runTeamTool(
        TEAM_TOOL_NAMES.addTaskComment,
        { taskId: "ghost", content: "hi" },
        caller,
        deps
      )
    ).toMatch(/not found/)
  })

  it("task_get returns the task with its comment thread", async () => {
    const { deps } = makeDeps()
    const out = (await runTeamTool(
      TEAM_TOOL_NAMES.getTask,
      { taskId: "task-9" },
      caller,
      deps
    )) as { comments: unknown[] }
    expect(out.comments).toHaveLength(1)
  })

  it("task_get validates taskId and reports a missing task", async () => {
    const { deps } = makeDeps()
    expect(await runTeamTool(TEAM_TOOL_NAMES.getTask, {}, caller, deps)).toMatch(
      /requires a `taskId`/
    )
    const { deps: nullDeps } = makeDeps({ getTask: (() => null) as TeamToolDeps["getTask"] })
    expect(
      await runTeamTool(TEAM_TOOL_NAMES.getTask, { taskId: "ghost" }, caller, nullDeps)
    ).toMatch(/not found/)
  })

  it("never throws — a dep that throws becomes an Error string", async () => {
    const boom = makeDeps({
      listMembers: () => {
        throw new Error("store down")
      },
    }).deps
    expect(await runTeamTool(TEAM_TOOL_NAMES.listMembers, {}, caller, boom)).toMatch(/store down/)
  })
})

describe("defaultTeamToolDeps (real store-backed orchestrators)", () => {
  beforeEach(() => {
    useAgentTeamStore.getState().reset()
  })

  it("wires every dep through to the real store / orchestrators", async () => {
    const deps = await defaultTeamToolDeps()

    // message → store
    deps.addMessage({
      teamId: "team-1",
      senderId: "tm-a",
      type: "broadcast",
      content: "hello team",
    })
    expect(Object.values(useAgentTeamStore.getState().messages)).toHaveLength(1)

    // publish + read back blackboard
    deps.publishEntry({
      teamId: "team-1",
      key: "k",
      value: "clean value",
      writer: { id: "tm-a", name: "Ada" },
    })
    const entries = deps.listMemory("team-1", "tm-a")
    expect(entries.map((e) => e.key)).toContain("k")

    // consensus create + vote
    const cons = deps.createConsensus({
      teamId: "team-1",
      initiatorId: "tm-a",
      question: "Ship?",
      options: ["yes", "no"],
    })
    expect(useAgentTeamStore.getState().consensus[cons.id]).toBeDefined()
    const voted = deps.castVote({ consensusId: cons.id, voterId: "tm-a", optionIndex: 0 })
    expect(voted.votes).toHaveLength(1)

    // delegate — all three target branches use the mocked engine boundary.
    const delExt = deps.delegate({
      target: "external",
      sourceTeamId: "team-1",
      sourceTaskId: "task-1",
      reason: "offload",
      targetAgentId: "claude-code",
    })
    expect(useAgentTeamStore.getState().delegations[delExt.id]).toBeDefined()

    const delTeam = deps.delegate({
      target: "team",
      sourceTeamId: "team-1",
      sourceTaskId: "task-1",
      reason: "handoff",
      targetTeamId: "team-2",
      ultracode: true,
    })
    expect(useAgentTeamStore.getState().delegations[delTeam.id]).toBeDefined()

    const delBg = deps.delegate({
      target: "background",
      sourceTeamId: "team-1",
      sourceTaskId: "task-1",
      reason: "offload bg",
      prompt: "do work",
      systemPrompt: "be terse",
    })
    expect(useAgentTeamStore.getState().delegations[delBg.id]).toBeDefined()
    await waitFor(() => {
      for (const delegation of [delExt, delTeam, delBg])
        expect(useAgentTeamStore.getState().delegations[delegation.id].status).toBe("completed")
    })
    expect(jest.mocked(launchChildRun).mock.calls.map(([input]) => input.target.kind)).toEqual(
      expect.arrayContaining(["external", "squad", "agent"])
    )

    // members roster reflects the store
    useAgentTeamStore.setState(
      (s) =>
        ({
          teammates: {
            ...s.teammates,
            "tm-a": { id: "tm-a", teamId: "team-1", name: "Ada", role: "lead" },
          },
        }) as never
    )
    const members = deps.listMembers("team-1")
    expect(members.some((m) => m.id === "tm-a")).toBe(true)

    // task comment round-trip through the store
    const team = useAgentTeamStore.getState().createTeam({ name: "RT", task: "t" })
    const task = useAgentTeamStore
      .getState()
      .createTask({ teamId: team.id, title: "Task", description: "" })

    // recentMessages reflects a broadcast on a real team (getTeamMessages needs the team)
    deps.addMessage({ teamId: team.id, senderId: "tm-a", type: "broadcast", content: "hello team" })
    const recent = deps.recentMessages(team.id)
    expect(recent.some((m) => m.content === "hello team")).toBe(true)
    const added = deps.addTaskComment({
      teamId: team.id,
      taskId: task.id,
      authorId: "tm-a",
      text: "found the bug",
      attachments: [{ name: "log", kind: "file", ref: "logs/a.txt" }],
    })
    expect(added?.id).toBeTruthy()
    const fetched = deps.getTask(task.id, team.id)
    expect(fetched?.comments).toHaveLength(1)
    expect(fetched?.comments[0].text).toBe("found the bug")
    expect(
      deps.addTaskComment({ teamId: team.id, taskId: "ghost", authorId: "tm-a", text: "x" })
    ).toBeNull()
    expect(deps.getTask("ghost", team.id)).toBeNull()
  })

  it("enforces same-Squad ownership, provenance filtering, indistinguishable not-found errors, and mid-run revocation across two real Squads (T02)", async () => {
    const { __enableDbRuntimeForTesting, __resetDbForTesting, getDb } =
      await import("@/lib/db/schema")
    const disableDb = __enableDbRuntimeForTesting()
    __resetDbForTesting()
    const store = useAgentTeamStore.getState()
    const squadA = store.createTeam({ name: "Squad A", task: "alpha" })
    const squadB = store.createTeam({ name: "Squad B", task: "beta" })
    const mateA = store.addTeammate({ teamId: squadA.id, name: "Alice", role: "teammate" })
    const mateB = store.addTeammate({ teamId: squadB.id, name: "Mallory", role: "teammate" })
    const taskA = store.createTask({
      teamId: squadA.id,
      title: "Alpha secret task",
      description: "sensitive alpha plan",
    })
    const taskB = store.createTask({
      teamId: squadB.id,
      title: "Beta confidential task",
      description: "do not leak",
    })
    const consensusB = (await defaultTeamToolDeps()).createConsensus({
      teamId: squadB.id,
      initiatorId: squadB.leadId,
      question: "Beta vote?",
      options: ["approve", "reject"],
    })

    registerTeamDispatchContext("sess-squad-a", {
      teamId: squadA.id,
      teammateId: mateA.id,
      teammateName: mateA.name,
      runId: "run-squad-a",
    })
    const callA: ToolCallContext = {
      sessionId: "sess-squad-a",
      toolUseId: "tu-a",
      executionRunId: "execution:team:run-squad-a",
      outboundAuthorization: { kind: "tool-call", sessionId: "sess-squad-a", toolUseId: "tu-a" },
    }
    try {
      // 1. Authorized same-Squad task comment + task_get succeed on real Host store.
      const ownComment = await teamToolFamily.run(
        TEAM_TOOL_NAMES.addTaskComment,
        { taskId: taskA.id, content: "Verified alpha invariant" },
        callA
      )
      expect(ownComment).toMatch(new RegExp(`Comment added to ${taskA.id}`))
      const ownTask = await teamToolFamily.run(TEAM_TOOL_NAMES.getTask, { taskId: taskA.id }, callA)
      expect(ownTask).toMatchObject({
        id: taskA.id,
        title: "Alpha secret task",
        comments: [expect.objectContaining({ text: "Verified alpha invariant" })],
      })

      // 2. Same-Squad task_get withholds personal content when provenance check marks withheld.
      const withheldPlaceholder = "[Withheld: personal content of Host owner]"
      jest
        .mocked(preparePersonalDerivedHistory<{ id: string; content: string }>)
        .mockResolvedValueOnce({
          messages: [{ id: `team-tool:${squadA.id}`, content: withheldPlaceholder }],
          withheldMessageIds: [`team-tool:${squadA.id}`],
          visibilityDigest: "withheld-t02",
          readers: [],
        })
      expect(await teamToolFamily.run(TEAM_TOOL_NAMES.getTask, { taskId: taskA.id }, callA)).toBe(
        withheldPlaceholder
      )

      // 3. Cross-Squad task_get & task_add_comment return indistinguishable not-found errors and 0 writes.
      const crossGet = String(
        await teamToolFamily.run(TEAM_TOOL_NAMES.getTask, { taskId: taskB.id }, callA)
      )
      const missingGet = String(
        await teamToolFamily.run(TEAM_TOOL_NAMES.getTask, { taskId: "task-missing" }, callA)
      )
      expect(crossGet).toBe(`Error: task ${taskB.id} not found.`)
      expect(crossGet.replace(taskB.id, "<id>")).toBe(missingGet.replace("task-missing", "<id>"))

      const crossComment = String(
        await teamToolFamily.run(
          TEAM_TOOL_NAMES.addTaskComment,
          { taskId: taskB.id, content: "cross-team write attempt" },
          callA
        )
      )
      const missingComment = String(
        await teamToolFamily.run(
          TEAM_TOOL_NAMES.addTaskComment,
          { taskId: "task-missing", content: "cross-team write attempt" },
          callA
        )
      )
      expect(crossComment).toBe(`Error: could not add comment — task ${taskB.id} not found.`)
      expect(crossComment.replace(taskB.id, "<id>")).toBe(
        missingComment.replace("task-missing", "<id>")
      )
      expect(useAgentTeamStore.getState().tasks[taskB.id].comments ?? []).toHaveLength(0)

      // 4. Cross-Squad team_vote & team_send_message are refused with zero writes.
      const crossVote = String(
        await teamToolFamily.run(
          TEAM_TOOL_NAMES.vote,
          { consensusId: consensusB.id, optionIndex: 0 },
          callA
        )
      )
      expect(crossVote).toBe(`Error: consensus ${consensusB.id} not found`)
      expect(useAgentTeamStore.getState().consensus[consensusB.id].votes).toHaveLength(0)

      const crossMsg = String(
        await teamToolFamily.run(
          TEAM_TOOL_NAMES.sendMessage,
          { to: mateB.id, content: "cross-squad ping with details" },
          callA
        )
      )
      expect(crossMsg).toBe(`Error: teammate ${mateB.id} not found.`)
      expect(useAgentTeamStore.getState().getTeamMessages(squadA.id)).toHaveLength(0)
      expect(useAgentTeamStore.getState().getTeamMessages(squadB.id)).toHaveLength(0)

      // 5. Mid-run revocation (run cancelled or teammate shut down) blocks further writes.
      await getDb().agentTeamRuns.put({
        id: "run-squad-a",
        teamId: squadA.id,
        objective: "alpha",
        status: "cancelled",
        priority: 0,
        decisionVersion: 0,
        createdAt: 1,
        completedAt: 2,
        updatedAt: 2,
      })
      const afterCancel = String(
        await teamToolFamily.run(
          TEAM_TOOL_NAMES.addTaskComment,
          { taskId: taskA.id, content: "post-cancel write" },
          callA
        )
      )
      expect(afterCancel).toMatch(/squad run is no longer active/)
      expect(useAgentTeamStore.getState().tasks[taskA.id].comments).toHaveLength(1)

      await getDb().agentTeamRuns.delete("run-squad-a")
      useAgentTeamStore.getState().updateTeammate(mateA.id, { status: "shutdown" })
      const afterShutdown = String(
        await teamToolFamily.run(
          TEAM_TOOL_NAMES.addTaskComment,
          { taskId: taskA.id, content: "post-shutdown write" },
          callA
        )
      )
      expect(afterShutdown).toMatch(/no longer an active member/)
      expect(useAgentTeamStore.getState().tasks[taskA.id].comments).toHaveLength(1)
    } finally {
      clearTeamDispatchContext("sess-squad-a")
      await getDb()
        .agentTeamRuns.delete("run-squad-a")
        .catch(() => undefined)
      __resetDbForTesting()
      disableDb()
    }
  })
})

describe("defaultTeamToolDeps.searchTwinKnowledge (authorization + redaction)", () => {
  beforeEach(() => {
    useAgentTeamStore.getState().reset()
    tryBuildRetrievalVectorDepsMock.mockReset()
    runTwinSearchMock.mockReset()
  })

  it("errors when the team has no digital-employee knowledge sources", async () => {
    const team = useAgentTeamStore.getState().createTeam({ name: "T", task: "t" })
    const deps = await defaultTeamToolDeps()
    const res = await deps.searchTwinKnowledge({ teamId: team.id, query: "q" })
    expect(res.ok).toBe(false)
    expect((res as { ok: false; error: string }).error).toMatch(/no digital-employee knowledge/)
    expect(runTwinSearchMock).not.toHaveBeenCalled()
  })

  it("rejects a twinId that is not an authorized source", async () => {
    const team = useAgentTeamStore.getState().createTeam({ name: "T", task: "t" })
    const cfg = useAgentTeamStore.getState().teams[team.id]!.config
    useAgentTeamStore.getState().updateTeamConfig(team.id, { ...cfg, knowledgeTwinIds: ["tw1"] })
    const deps = await defaultTeamToolDeps()
    const res = await deps.searchTwinKnowledge({ teamId: team.id, query: "q", twinId: "other" })
    expect(res.ok).toBe(false)
    expect((res as { ok: false; error: string }).error).toMatch(/not an authorized/)
  })

  it("searches by keyword when no vector leg is configured", async () => {
    const team = useAgentTeamStore.getState().createTeam({ name: "T", task: "t" })
    const cfg = useAgentTeamStore.getState().teams[team.id]!.config
    useAgentTeamStore.getState().updateTeamConfig(team.id, { ...cfg, knowledgeTwinIds: ["tw1"] })
    tryBuildRetrievalVectorDepsMock.mockResolvedValue(undefined)
    runTwinSearchMock.mockResolvedValue({ hits: [], degraded: false })
    const deps = await defaultTeamToolDeps()
    const res = await deps.searchTwinKnowledge({ teamId: team.id, query: "q" })
    expect(res.ok).toBe(true)
    expect(runTwinSearchMock).toHaveBeenCalledWith(
      expect.not.objectContaining({ twinDeps: expect.anything() })
    )
  })

  it("returns redacted hits for an authorized member-bound twin", async () => {
    const team = useAgentTeamStore.getState().createTeam({ name: "T", task: "t" })
    useAgentTeamStore.getState().addTeammate({
      teamId: team.id,
      name: "Member",
      role: "teammate",
      config: { twinId: "twMember" },
    })
    tryBuildRetrievalVectorDepsMock.mockResolvedValue({ store: {}, embedding: {} })
    runTwinSearchMock.mockResolvedValue({
      hits: [{ text: "REDACTED passage", sourceTitle: "Doc", score: 0.9 }],
      degraded: false,
    })
    const deps = await defaultTeamToolDeps()
    const res = await deps.searchTwinKnowledge({ teamId: team.id, query: "how" })
    expect(res).toMatchObject({ ok: true, twinId: "twMember" })
    expect((res as { ok: true; hits: Array<{ text: string }> }).hits[0]!.text).toBe(
      "REDACTED passage"
    )
    expect(runTwinSearchMock).toHaveBeenCalledWith(
      expect.objectContaining({ twinId: "twMember", query: "how" })
    )
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// team_post_to_chat (W5 multi-bot same-group collaboration)
// ─────────────────────────────────────────────────────────────────────────────

describe("team_post_to_chat", () => {
  it("validates conversationKey and message", async () => {
    const { deps } = makeDeps()
    expect(await runTeamTool(TEAM_TOOL_NAMES.postToChat, { message: "hi" }, caller, deps)).toMatch(
      /requires a `conversationKey`/
    )
    expect(
      await runTeamTool(
        TEAM_TOOL_NAMES.postToChat,
        { conversationKey: "lark:bot-a:chat-1", message: "  " },
        caller,
        deps
      )
    ).toMatch(/requires non-empty `message`/)
  })

  it("errors when the run has no IM origin", async () => {
    const { deps, calls } = makeDeps({
      resolveOriginConversation: (async () => null) as TeamToolDeps["resolveOriginConversation"],
    })
    expect(
      await runTeamTool(
        TEAM_TOOL_NAMES.postToChat,
        { conversationKey: "lark:bot-a:chat-1", message: "hi" },
        caller,
        deps
      )
    ).toMatch(/not bound to an IM conversation/)
    expect(calls.postToConversation).toBeUndefined()
  })

  it("posts to the run's own conversation and audits team.posted_as_bot", async () => {
    const { deps, calls } = makeDeps()
    const out = await runTeamTool(
      TEAM_TOOL_NAMES.postToChat,
      { conversationKey: "lark:bot-a:chat-1", message: "status: done" },
      caller,
      deps
    )
    expect(out).toMatch(/Posted to this run's conversation/)
    expect((calls.postToConversation[0] as [Record<string, unknown>])[0]).toEqual({
      personalContext: unverifiedPersonalSinkContext("team producer unavailable"),
      adapterId: "bot-a",
      conversationKey: "lark:bot-a:chat-1",
      text: "status: done",
      // No tool call to name: a reply into the run's own chat (ADR-0239).
      authorization: { kind: "origin-reply", inboundConversationKey: "lark:bot-a:chat-1" },
    })
    expect((calls.appendAuditEntry[0] as [Record<string, unknown>])[0]).toMatchObject({
      kind: "team.posted_as_bot",
      adapterId: "bot-a",
      fields: expect.objectContaining({
        fromAdapterId: "bot-a",
        targetAdapterId: "bot-a",
        teamId: "team-1",
        teammateId: "tm-a",
      }),
    })
  })

  it("posts to a SIBLING conversation under the sibling adapter's identity", async () => {
    const { deps, calls } = makeDeps()
    const out = await runTeamTool(
      TEAM_TOOL_NAMES.postToChat,
      { conversationKey: "lark:bot-b:chat-1", message: "posting as B" },
      caller,
      deps
    )
    expect(out).toMatch(/sibling conversation .* adapter bot-b/)
    expect((calls.postToConversation[0] as [Record<string, unknown>])[0]).toEqual({
      personalContext: unverifiedPersonalSinkContext("team producer unavailable"),
      adapterId: "bot-b",
      conversationKey: "lark:bot-b:chat-1",
      text: "posting as B",
      authorization: { kind: "origin-reply", inboundConversationKey: "lark:bot-a:chat-1" },
    })
    expect((calls.appendAuditEntry[0] as [Record<string, unknown>])[0]).toMatchObject({
      kind: "team.posted_as_bot",
      fields: expect.objectContaining({ fromAdapterId: "bot-a", targetAdapterId: "bot-b" }),
    })
  })

  it("delivers under the tool call's own authorization when it has one", async () => {
    const { deps, calls } = makeDeps()
    const toolCall = { kind: "tool-call", sessionId: "s1", toolUseId: "toolu_1" } as const
    await runTeamTool(
      TEAM_TOOL_NAMES.postToChat,
      { conversationKey: "lark:bot-a:chat-1", message: "status: done" },
      { ...caller, toolCall },
      deps
    )
    expect((calls.postToConversation[0] as [Record<string, unknown>])[0]).toMatchObject({
      authorization: toolCall,
    })
  })

  it("tells the model a post held as a draft is not to be retried", async () => {
    const { deps, calls } = makeDeps({
      postToConversation: (async () => "drafted") as TeamToolDeps["postToConversation"],
    })
    const out = await runTeamTool(
      TEAM_TOOL_NAMES.postToChat,
      { conversationKey: "lark:bot-a:chat-1", message: "status: done" },
      caller,
      deps
    )
    expect(out).toMatch(/Held as a draft/)
    expect(calls.appendAuditEntry).toBeUndefined()
  })

  it("rejects a target that is neither the origin nor a sibling", async () => {
    const { deps, calls } = makeDeps()
    expect(
      await runTeamTool(
        TEAM_TOOL_NAMES.postToChat,
        { conversationKey: "lark:bot-x:chat-99", message: "hi" },
        caller,
        deps
      )
    ).toMatch(/not this run's conversation or a sibling.*im_broadcast/)
    expect(calls.postToConversation).toBeUndefined()
    expect(calls.appendAuditEntry).toBeUndefined()
  })

  it("denies + audits when the PII gate rejects the message", async () => {
    const { deps, calls } = makeDeps({
      messagePassesPiiGate: (async () => false) as TeamToolDeps["messagePassesPiiGate"],
    })
    expect(
      await runTeamTool(
        TEAM_TOOL_NAMES.postToChat,
        { conversationKey: "lark:bot-b:chat-1", message: "alice@example.com" },
        caller,
        deps
      )
    ).toMatch(/rejected by the PII gate/)
    expect(calls.postToConversation).toBeUndefined()
    expect((calls.appendAuditEntry[0] as [Record<string, unknown>])[0]).toMatchObject({
      kind: "adapter.error",
      reason: "pii_blocked",
      adapterId: "bot-b",
    })
  })

  it("manifest offers team_post_to_chat alongside the base tools", () => {
    const names = buildTeamToolEntries().map((e) => e.name)
    expect(names).toContain(TEAM_TOOL_NAMES.postToChat)
  })
})

describe("defaultTeamToolDeps — team_post_to_chat wiring", () => {
  beforeEach(() => {
    enqueueOutboundMock.mockReset().mockResolvedValue({ kind: "queued", job: { id: "job-1" } })
    appendAuditMock.mockReset().mockResolvedValue(undefined)
    findSessionByConversationKeyMock.mockReset().mockResolvedValue(undefined)
    listSiblingConversationsDbMock.mockReset().mockResolvedValue([])
  })

  it("resolveOriginConversation reads the run's triggeredFrom from TeamRunContext", async () => {
    const { registerTeamRunContext, unregisterTeamRunContext } =
      await import("@/lib/squads/team-run-context")
    registerTeamRunContext({
      runId: "run-w5",
      teamId: "team-1",
      triggeredFrom: { source: "im", adapterId: "bot-a", conversationKey: "lark:bot-a:chat-1" },
    } as unknown as import("@/lib/squads/team-run-context").TeamRunContext)
    try {
      const deps = await defaultTeamToolDeps()
      expect(await deps.resolveOriginConversation({ ...caller, runId: "run-w5" })).toEqual({
        adapterId: "bot-a",
        conversationKey: "lark:bot-a:chat-1",
      })
      // No runId → no origin; unknown runId → no origin.
      expect(
        await deps.resolveOriginConversation({ teamId: "t", teammateId: "m", teammateName: "M" })
      ).toBeNull()
      expect(await deps.resolveOriginConversation({ ...caller, runId: "ghost" })).toBeNull()
    } finally {
      unregisterTeamRunContext("run-w5")
    }
  })

  it("postToConversation enqueues on the durable outbound queue with a fresh idempotency key", async () => {
    const deps = await defaultTeamToolDeps()
    await deps.postToConversation({
      personalContext: unverifiedPersonalSinkContext("team producer unavailable"),
      adapterId: "bot-b",
      conversationKey: "lark:bot-b:chat-1",
      text: "hello",
      authorization: { kind: "origin-reply", inboundConversationKey: "lark:bot-a:chat-1" },
    })
    expect(enqueueOutboundMock).toHaveBeenCalledTimes(1)
    const job = enqueueOutboundMock.mock.calls[0]![0] as {
      adapterId: string
      conversationKey: string
      source: string
      request: {
        conversationRef: Record<string, unknown>
        segments: Array<{ type: string; text: string }>
        metadata: { idempotencyKey: string }
      }
    }
    expect(job).toMatchObject({
      adapterId: "bot-b",
      conversationKey: "lark:bot-b:chat-1",
      source: "skill",
      authorization: { kind: "origin-reply", inboundConversationKey: "lark:bot-a:chat-1" },
    })
    expect(job.request.segments).toEqual([{ type: "text", text: "hello" }])
    expect(job.request.metadata.idempotencyKey).toBeTruthy()
    // No bound session → synthesized conversationRef from the parsed key.
    expect(job.request.conversationRef).toMatchObject({
      platform: "lark",
      adapterId: "bot-b",
      channelId: "chat-1",
    })
  })

  it("postToConversation prefers the bound session's conversationRef", async () => {
    findSessionByConversationKeyMock.mockResolvedValue({
      id: "s1",
      platformBinding: {
        conversationRef: { platform: "lark", adapterId: "bot-b", chatId: "oc_native" },
      },
    } as never)
    const deps = await defaultTeamToolDeps()
    await deps.postToConversation({
      personalContext: unverifiedPersonalSinkContext("team producer unavailable"),
      adapterId: "bot-b",
      conversationKey: "lark:bot-b:chat-1",
      text: "hello",
      authorization: { kind: "origin-reply", inboundConversationKey: "lark:bot-a:chat-1" },
    })
    expect(
      (enqueueOutboundMock.mock.calls[0]![0] as { request: { conversationRef: unknown } }).request
        .conversationRef
    ).toEqual({ platform: "lark", adapterId: "bot-b", chatId: "oc_native" })
  })

  it("listSiblingConversations and appendAuditEntry delegate to the real modules", async () => {
    listSiblingConversationsDbMock.mockResolvedValue([
      { adapterId: "bot-b", conversationKey: "lark:bot-b:chat-1", sessionId: "s" },
    ] as never)
    const deps = await defaultTeamToolDeps()
    expect(await deps.listSiblingConversations("lark:bot-a:chat-1")).toHaveLength(1)
    expect(listSiblingConversationsDbMock).toHaveBeenCalledWith("lark:bot-a:chat-1")
    await deps.appendAuditEntry({
      adapterId: "bot-b",
      kind: "team.posted_as_bot",
      conversationKey: "lark:bot-b:chat-1",
    })
    expect(appendAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({ adapterId: "bot-b", kind: "team.posted_as_bot" })
    )
    expect((appendAuditMock.mock.calls[0]![0] as unknown as { at: number }).at).toBeGreaterThan(0)
  })

  it("messagePassesPiiGate delegates to hasNoLeakingPiiDeep", async () => {
    const deps = await defaultTeamToolDeps()
    const { hasNoLeakingPiiDeep } = await import("@cognia/redact")
    expect(await deps.messagePassesPiiGate("plain safe text")).toBe(
      hasNoLeakingPiiDeep("plain safe text")
    )
  })
})

describe("teamToolFamily", () => {
  const settingsOn = {
    selfInvokeTools: { teamCollaboration: true },
  } as unknown as ToolSurfaceContext["settings"]

  function surfaceCtx(fields: Partial<ToolSurfaceContext> = {}): ToolSurfaceContext {
    return {
      session: { id: "team-sess", kind: "team" } as ToolSurfaceContext["session"],
      agent: null,
      settings: settingsOn,
      activeGoal: null,
      prompts: { snapshot: null, context: {} },
      host: "desktop",
      activeProject: null,
      ...fields,
    }
  }

  const call = (sessionId: string): ToolCallContext => ({
    sessionId,
    toolUseId: "use-1",
    executionRunId: "run-1",
    outboundAuthorization: { kind: "tool-call", sessionId, toolUseId: "use-1" },
  })

  afterEach(() => {
    __setTeamToolDepsForTesting(null)
    clearTeamDispatchContext("team-sess")
  })

  const dispatched = () =>
    registerTeamDispatchContext("team-sess", {
      teamId: "team-1",
      teammateId: "tm-a",
      teammateName: "Ada",
    })

  it("offers the tools with the messaging protocol to a dispatched teammate once opted in", async () => {
    dispatched()
    const surface = await teamToolFamily.surface(surfaceCtx())
    expect(surface?.instructions).toBe(TEAM_MESSAGING_PROTOCOL)
    const names = surface!.tools.map((t) => t.name)
    expect(names).toContain(TEAM_TOOL_NAMES.sendMessage)
    // No knowledge twin anywhere: the twin search is not offered.
    expect(names).not.toContain(TEAM_TOOL_NAMES.twinKnowledgeSearch)
  })

  it("offers an autonomous Squad's member the task tools without the app-wide switch", async () => {
    registerTeamDispatchContext("team-sess", {
      teamId: "team-1",
      teammateId: "tm-a",
      teammateName: "Ada",
      runId: "run-1",
    })
    const off = surfaceCtx({ settings: {} as ToolSurfaceContext["settings"] })
    expect(await teamToolFamily.surface(off)).toBeNull()
    let title = "Read the log"
    const desk = {
      budget: () => ({ used: 5, limit: 100 }),
      members: () => [{ id: "tm-a", name: "Ada" }],
      planVersion: () => "v1",
      tasks: () => [{ id: "t1", title, status: "in_progress", assignedTo: "tm-a" }],
      unmetDependencies: () => [],
    }
    registerTeamRunContext({ runId: "run-1", team: {}, desk } as unknown as TeamRunContext)
    try {
      const own = await teamToolFamily.surface(off)
      // The plan comes with the turn, so that nobody spends a call on it.
      expect(own!.instructions).toContain("[t1] Read the log · running · yours")
      title = "Write to ada.lovelace@example.com"
      expect((await teamToolFamily.surface(off))!.instructions).not.toContain("ada.lovelace")
      title = "Read the log"
      __overridePromptsForTests([[TEAMMATE_AUTONOMY_PROMPT, "The user's own rules."]])
      const edited = await teamToolFamily.surface(off)
      __setPromptOverrideSnapshotForTests(null)
      expect(edited!.instructions).toContain("The user's own rules.")
      expect(edited!.instructions).not.toContain("DECIDING AS A TEAM")
      expect(own!.tools.map((t) => t.name).sort()).toEqual(
        [
          ...Object.values(SQUAD_TASK_TOOL_NAMES),
          "task_add_comment",
          "task_get",
          "team_publish_memory",
          "team_read_memory",
          "team_send_message",
        ].sort()
      )
      expect(own!.instructions).toContain("DECIDING AS A TEAM")
      const all = await teamToolFamily.surface(surfaceCtx())
      expect(all!.tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(["task_claim", TEAM_TOOL_NAMES.delegate])
      )
    } finally {
      unregisterTeamRunContext("run-1")
    }
  })

  it("offers twin_knowledge_search to a twin-bound teammate", async () => {
    dispatched()
    const surface = await teamToolFamily.surface(
      surfaceCtx({ agent: { id: "c1", twinId: "tw-1" } as ToolSurfaceContext["agent"] })
    )
    expect(surface?.tools.map((t) => t.name)).toContain(TEAM_TOOL_NAMES.twinKnowledgeSearch)
  })

  it("offers nothing to a character-team room, where no teammate is dispatched", async () => {
    // A room is a `kind: "team"` session too; every call there would be refused.
    expect(await teamToolFamily.surface(surfaceCtx())).toBeNull()
  })

  it("offers nothing off a team session or with the switch off", async () => {
    dispatched()
    expect(
      await teamToolFamily.surface(
        surfaceCtx({ session: { id: "s", kind: "direct" } as ToolSurfaceContext["session"] })
      )
    ).toBeNull()
    expect(await teamToolFamily.surface(surfaceCtx({ settings: null }))).toBeNull()
  })

  it("runs a call as the teammate the session was dispatched as, under the call's authority", async () => {
    registerTeamDispatchContext("team-sess", {
      teamId: "team-1",
      teammateId: "tm-a",
      teammateName: "Ada",
    })
    const listMembers = jest.fn(() => [{ id: "tm-a", name: "Ada", role: "lead" }])
    __setTeamToolDepsForTesting(() => makeDeps({ listMembers }).deps)
    expect(await teamToolFamily.run(TEAM_TOOL_NAMES.listMembers, {}, call("team-sess"))).toEqual([
      { id: "tm-a", name: "Ada", role: "lead" },
    ])
    expect(listMembers).toHaveBeenCalledWith("team-1")
  })

  it("refuses a call from a session no teammate was dispatched in", async () => {
    expect(
      await teamToolFamily.run(TEAM_TOOL_NAMES.sendMessage, { content: "hi" }, call("plain"))
    ).toMatch(/only available to a teammate during a team run/)
  })
})

describe("teamHasKnowledgeTwins", () => {
  afterEach(() => clearTeamDispatchContext("kt-sess"))

  it("counts a twin-bound teammate without a lookup", async () => {
    expect(await teamHasKnowledgeTwins("kt-sess", "tw-1")).toBe(true)
  })

  it("is false without a dispatch context", async () => {
    expect(await teamHasKnowledgeTwins("kt-sess", undefined)).toBe(false)
  })

  it("reads the team's knowledge twins and its members' twins from the store", async () => {
    registerTeamDispatchContext("kt-sess", {
      teamId: "kt-team",
      teammateId: "tm-x",
      teammateName: "X",
    })
    const state = useAgentTeamStore.getState()
    const previousTeams = state.teams
    const previousTeammates = state.teammates
    try {
      useAgentTeamStore.setState({
        teams: { "kt-team": { id: "kt-team", config: { knowledgeTwinIds: [] } } } as never,
        teammates: {},
      })
      expect(await teamHasKnowledgeTwins("kt-sess", undefined)).toBe(false)
      useAgentTeamStore.setState({
        teammates: {
          "tm-x": { id: "tm-x", teamId: "kt-team", config: { twinId: "tw-2" } },
        } as never,
      })
      expect(await teamHasKnowledgeTwins("kt-sess", undefined)).toBe(true)
      useAgentTeamStore.setState({
        teams: { "kt-team": { id: "kt-team", config: { knowledgeTwinIds: ["tw-3"] } } } as never,
        teammates: {},
      })
      expect(await teamHasKnowledgeTwins("kt-sess", undefined)).toBe(true)
    } finally {
      useAgentTeamStore.setState({ teams: previousTeams, teammates: previousTeammates })
    }
  })
})

describe("F09 durable teammate messaging & opt-in atomic task self-claim", () => {
  afterEach(async () => {
    const { __resetDurableTeamCoordinatorForTesting } =
      await import("@/lib/squads/durable/durable-runtime")
    __resetDurableTeamCoordinatorForTesting()
    const { getDb } = await import("@/lib/db/schema")
    const db = getDb()
    await Promise.all([
      db.agentTeamRuns.clear(),
      db.agentTeamChildRuns.clear(),
      db.agentTeamSteeringReceipts.clear(),
      db.agentTeamTrajectory.clear(),
    ])
  })

  it("records queued/delivered durable steering receipts for team_send_message, deduplicates retries, and reports no_active_target on settled peers", async () => {
    const { getDurableTeamCoordinator, __resetDurableTeamCoordinatorForTesting } =
      await import("@/lib/squads/durable/durable-runtime")
    const { listAgentTeamSteeringReceipts } = await import("@/lib/db/agent-team-runtime")
    __resetDurableTeamCoordinatorForTesting()

    const store = useAgentTeamStore.getState()
    const team = store.createTeam({
      name: "F09 Squad",
      task: "Coordinate",
      config: { workingDir: "/repo" },
    })
    const bob = store.addTeammate({ teamId: team.id, name: "Bob", description: "Worker B" })
    const cara = store.addTeammate({ teamId: team.id, name: "Cara", description: "Worker C" })
    const freshTeam = useAgentTeamStore.getState().getTeam(team.id)!

    const runId = `f09-run-${Date.now()}`
    const coordinator = getDurableTeamCoordinator()
    await coordinator.prepareRun(freshTeam, runId)
    // Bob is queued/running without an instant live handler → receipt lands `queued`
    await coordinator.registerChild({
      runId,
      childRunId: `${runId}:bob`,
      teammateId: bob.id,
      taskId: "t-bob",
      repositoryId: "primary",
      access: "read",
      runtime: "claude",
    })
    // Cara already completed → must NOT receive a steer or start a new turn
    await coordinator.registerChild({
      runId,
      childRunId: `${runId}:cara`,
      teammateId: cara.id,
      taskId: "t-cara",
      repositoryId: "primary",
      access: "read",
      runtime: "claude",
    })
    await coordinator.store.updateChild(`${runId}:cara`, {
      status: "completed",
      completedAt: Date.now(),
      updatedAt: Date.now(),
    })

    const realDeps = await defaultTeamToolDeps()
    const leadCaller: TeamToolCaller = {
      teamId: team.id,
      teammateId: team.leadId,
      teammateName: "Ada",
      runId,
    }

    // 1. Direct message to Bob → durable `queued` receipt + stored delivery metadata
    const toBob = await runTeamTool(
      TEAM_TOOL_NAMES.sendMessage,
      { to: bob.id, content: "Check the auth token expiry boundary." },
      leadCaller,
      realDeps
    )
    expect(String(toBob)).toContain("status=queued")
    const receiptsAfterBob = await listAgentTeamSteeringReceipts(runId)
    expect(receiptsAfterBob).toHaveLength(1)
    expect(receiptsAfterBob[0].status).toBe("queued")

    // Replaying deliverPeerMessage with the same messageId is idempotent (still 1 receipt!)
    const storedMsg = useAgentTeamStore.getState().getTeamMessages(team.id)[0]!
    expect(storedMsg.metadata?.delivery).toMatchObject({ runId, status: "queued" })
    const replay = await realDeps.deliverPeerMessage!({
      runId,
      teamId: team.id,
      senderId: team.leadId,
      senderName: "Ada",
      messageId: storedMsg.id,
      recipientId: bob.id,
      content: "Check the auth token expiry boundary.",
    })
    expect(replay.receipts).toHaveLength(1)
    expect(await listAgentTeamSteeringReceipts(runId)).toHaveLength(1)

    // 2. Direct message to settled Cara → honest `no_active_target` (0 new receipts)
    const toCara = await runTeamTool(
      TEAM_TOOL_NAMES.sendMessage,
      { to: cara.id, content: "Review the schema diff before merge." },
      leadCaller,
      realDeps
    )
    expect(String(toCara)).toContain("status=no_active_target")
    expect(await listAgentTeamSteeringReceipts(runId)).toHaveLength(1)
  })

  it("lets the members of an autonomous run claim and hand over tasks on the live board", async () => {
    const store = useAgentTeamStore.getState()
    const team = store.createTeam({
      name: "Open Squad",
      task: "Work",
      config: { executionMode: "autonomous", tokenBudget: 50_000 },
    })
    const alice = store.addTeammate({ teamId: team.id, name: "Alice", description: "A" })
    const bob = store.addTeammate({ teamId: team.id, name: "Bob", description: "B" })
    const open = store.createTask({ teamId: team.id, title: "Open task", description: "" })
    const caller = (member: { id: string; name: string }): TeamToolCaller => ({
      teamId: team.id,
      teammateId: member.id,
      teammateName: member.name,
      runId: "run-open",
    })
    const deliver = jest.fn<
      ReturnType<NonNullable<TeamToolDeps["deliverPeerMessage"]>>,
      [{ recipientId?: string }]
    >(async () => ({
      status: "delivered",
      receipts: [],
    }))
    const deps: TeamToolDeps = {
      ...(await defaultTeamToolDeps()),
      verifyCaller: () => ({ ok: true }),
      deliverPeerMessage: deliver,
    }
    // No run of this Squad is live yet, so nobody can move its tasks.
    expect(await runTeamTool("task_claim", { taskId: open.id }, caller(alice), deps)).toContain(
      "only available while an autonomous Squad runs"
    )

    const desk = openSquadPlanDesk({
      runId: "run-open",
      team: useAgentTeamStore.getState().teams[team.id]!,
      storeReader: { getTeamTasks: (id) => useAgentTeamStore.getState().getTeamTasks(id) },
      storeWriter: {
        addMessage: () => undefined,
        setTaskStatus: () => undefined,
        updateTeammate: () => undefined,
        addTask: (input) => useAgentTeamStore.getState().createTask(input),
        updateTask: (id, updates) => useAgentTeamStore.getState().updateTask(id, updates),
      },
      pool: { members: () => [alice, bob] },
      budget: { status: () => ({ used: 0, limit: 50_000, level: "ok" }) },
      notifier: { notify: () => undefined },
      attended: true,
      signal: new AbortController().signal,
    })!
    registerTeamRunContext({
      runId: "run-open",
      teamId: team.id,
      team,
      desk,
    } as unknown as TeamRunContext)
    try {
      // Both ask in the same moment: one gets it, the other is told who has it.
      const answers = await Promise.all([
        runTeamTool("task_claim", { taskId: open.id }, caller(alice), deps),
        runTeamTool("task_claim", { taskId: open.id }, caller(bob), deps),
      ])
      expect(answers[0]).toContain("is yours")
      expect(answers[1]).toContain("Alice holds it")

      const offer = { taskId: open.id, to: "Bob", note: "you know it" }
      expect(await runTeamTool("task_hand_over", offer, caller(alice), deps)).toContain(
        "Offered to Bob"
      )
      expect(deliver.mock.calls[0]![0].recipientId).toBe(bob.id)
      expect(useAgentTeamStore.getState().getTeamMessages(team.id)).toEqual([
        expect.objectContaining({ recipientId: bob.id, taskId: open.id }),
      ])
      await runTeamTool(
        "task_answer_handover",
        { taskId: open.id, accept: true },
        caller(bob),
        deps
      )
      expect(useAgentTeamStore.getState().tasks[open.id]).toMatchObject({
        status: "claimed",
        claimedBy: bob.id,
      })
      expect(String(await runTeamTool("task_list", {}, caller(bob), deps))).toContain("yours")

      // The scheduler starts it with the member who holds it.
      expect(
        store.claimTaskForDispatch(team.id, open.id, { claimantId: "scheduler:run-open" })
      ).toMatchObject({ ok: true, task: { assignedTo: bob.id, status: "in_progress" } })
    } finally {
      unregisterTeamRunContext("run-open")
    }
  })

  it("uses caller.taskId as sourceTaskId and exposes team_delegation_status / team_collect_delegation", async () => {
    const delegateMock = jest.fn(() => ({ id: "del-42", status: "active" }))
    const getStatusMock = jest.fn(async () => [
      {
        id: "del-42",
        targetType: "sub_agent",
        targetId: "codex",
        status: "completed",
        reason: "review",
        hasResult: true,
        executionRunId: "execution:job:ext-42",
        createdAt: "2026-12-21T00:00:00.000Z",
      },
    ])
    const collectMock = jest.fn(async () => ({
      found: true as const,
      id: "del-42",
      status: "completed",
      result: "Looks good!",
      executionRunId: "execution:job:ext-42",
    }))
    const customDeps = {
      ...(await defaultTeamToolDeps()),
      verifyCaller: async () => ({ ok: true as const }),
      delegate: delegateMock,
      getDelegationStatus: getStatusMock,
      collectDelegation: collectMock,
    }
    const richCaller = {
      teamId: "team-1",
      teammateId: "tm-a",
      teammateName: "Reviewer",
      runId: "run-99",
      taskId: "task-real-7",
    }

    const msg = await runTeamTool(
      TEAM_TOOL_NAMES.delegate,
      { target: "external", targetAgentId: "codex", prompt: "review", reason: "review" },
      richCaller,
      customDeps
    )
    expect(String(msg)).toContain("del-42")
    expect(delegateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceTaskId: "task-real-7",
        metadata: { sourceTeammateId: "tm-a", sourceRunId: "run-99" },
      }),
      undefined
    )

    const status = await runTeamTool(
      TEAM_TOOL_NAMES.delegationStatus,
      { delegationId: "del-42" },
      richCaller,
      customDeps
    )
    expect(status).toEqual([expect.objectContaining({ id: "del-42", hasResult: true })])

    const collected = await runTeamTool(
      TEAM_TOOL_NAMES.collectDelegation,
      { delegationId: "del-42" },
      richCaller,
      customDeps
    )
    expect(collected).toMatchObject({ found: true, id: "del-42", result: "Looks good!" })
  })
})
