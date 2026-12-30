import type { UIMessage } from "ai"
import type { ExternalAgentEvent } from "@cognia/plugin-contract/types/agent/external-agent"

import { listMessages, persistMessages } from "@/lib/db/messages"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import type { RunRecord } from "./run-record"
import {
  agentFailure,
  openAgentTurnKeeper,
  openRunTranscript,
  parseRunRecord,
  promptWithHistory,
  type RunTranscript,
  type RunTranscriptEnd,
} from "./run-transcript"

const NOW = 1_700_000_000_000
const fixture = createDbTestFixture()

let clock = NOW

const said = (id: string, role: UIMessage["role"], text: string, createdAt: number, more = {}) => ({
  id,
  role,
  parts: [{ type: "text" as const, text }],
  metadata: { createdAt, ...more },
})

const REPLY = {
  messageId: "a-new",
  metadata: {
    delegatedTo: { agentId: "eac_1", ruleId: "r", ruleName: "Rule" },
    run: {
      providerId: "external",
      modelId: "kimi-k2",
      startedAt: NOW - 1_000,
      agent: { name: "Kimi Code" },
    },
  },
}

const record = (over: Partial<RunRecord> = {}): RunRecord => ({
  messages: [said("q-new", "user", "What changed?", NOW - 500)],
  questionId: "q-new",
  reply: REPLY,
  ...over,
})

const open = (over: Partial<RunRecord> = {}): Promise<RunTranscript | null> =>
  openRunTranscript({
    runId: "rer_1",
    chatSessionId: "s1",
    agentId: "eac_1",
    record: record(over),
    now: () => clock,
    decisionId: (requestId) => `rer_1:${requestId}`,
  })

const event = (over: { type: string } & Record<string, unknown>): ExternalAgentEvent =>
  ({ timestamp: new Date(0), sessionId: "native-1", ...over }) as unknown as ExternalAgentEvent

const text = (value: string) =>
  event({ type: "message_delta", delta: { type: "text", text: value } })

async function rows() {
  return (await listMessages("s1")).map((row) => ({
    ...row,
    metadata: row.metadata as Record<string, unknown>,
  }))
}

const session = () => getDb().sessions.get("s1")

beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  clock = NOW
  await getDb().sessions.put({ id: "s1", title: "New conversation", createdAt: 1, updatedAt: 1 })
})
afterAll(fixture.dispose)

describe("what the Host stores before the agent starts", () => {
  it("adds the question and shows it in the conversation list", async () => {
    await open()

    expect(await rows()).toMatchObject([{ id: "q-new", role: "user" }])
    expect(await session()).toMatchObject({
      lastMessagePreview: "What changed?",
      updatedAt: NOW,
      transcriptRevision: 1,
    })
  })

  it("does not start the workflows that the sending page already started", async () => {
    await open()

    expect((await rows())[0].metadata.triggerWorkflows).toBe(false)
  })

  it("adds a conversation it held nothing of, in order, with the variants on show", async () => {
    await open({
      messages: [
        said("q1", "user", "first", 10),
        said("a1", "assistant", "one", 11, { branchGroupId: "q1", branchIndex: 0 }),
        said("a2", "assistant", "two", 12, { branchGroupId: "q1", branchIndex: 1 }),
        said("q-new", "user", "next", 13),
      ],
      activeBranches: { q1: "a1" },
    })

    expect((await rows()).map((row) => [row.id, row.metadata.createdAt])).toEqual([
      ["q1", 10],
      ["a1", 11],
      ["a2", 12],
      ["q-new", 13],
    ])
    expect((await session())?.activeBranchByGroup).toEqual({ q1: "a1" })
  })

  it("leaves the messages it holds as they are", async () => {
    await persistMessages("s1", [said("q1", "user", "kept here", 10)])

    await open({ messages: [said("q1", "user", "from the page", 10), ...record().messages] })

    expect((await rows()).map((row) => row.parts[0])).toMatchObject([
      { text: "kept here" },
      { text: "What changed?" },
    ])
  })

  it("orders a page whose clock is wrong after what the conversation holds", async () => {
    await persistMessages("s1", [said("q1", "user", "old", NOW - 10)])

    await open({
      messages: [
        said("q-failed", "user", "slow clock", NOW - 86_400_000),
        said("q-new", "user", "fast clock", NOW + 86_400_000),
      ],
    })

    expect((await rows()).map((row) => [row.id, row.metadata.createdAt])).toEqual([
      ["q1", NOW - 10],
      ["q-failed", NOW - 9],
      ["q-new", NOW],
    ])
  })

  it("is not opened for a conversation the Host does not hold", async () => {
    await getDb().sessions.delete("s1")

    expect(await open()).toBeNull()
    expect(await getDb().messages.count()).toBe(0)
  })
})

describe("the reply", () => {
  const settle = async (
    events: ExternalAgentEvent[],
    end: Partial<RunTranscriptEnd> = {},
    over: Partial<RunRecord> = {}
  ) => {
    const transcript = (await open(over))!
    events.forEach(transcript.observe)
    clock = NOW + 5_000
    await transcript.settle({ outcome: "completed", ...end })
    return (await rows()).at(-1)!
  }

  it("is stored under the page's id with what the turn said and cost", async () => {
    const reply = await settle([text("All "), text("good.")], {
      externalSessionId: "native-1",
      tokenUsage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    })

    expect(reply).toMatchObject({
      id: "a-new",
      role: "assistant",
      parts: [{ type: "text", text: "All good." }],
      metadata: {
        createdAt: NOW + 5_000,
        delegatedTo: REPLY.metadata.delegatedTo,
        run: {
          providerId: "external",
          modelId: "kimi-k2",
          startedAt: NOW - 1_000,
          completedAt: NOW + 5_000,
          durationMs: 6_000,
          agent: { name: "Kimi Code" },
          externalAgent: { agentId: "eac_1", route: "native" },
        },
        usage: { inputTokens: 100, outputTokens: 20 },
      },
    })
    expect(await session()).toMatchObject({
      lastMessagePreview: "All good.",
      updatedAt: NOW + 5_000,
    })
  })

  it("takes the agent's final answer when nothing was streamed", async () => {
    const reply = await settle([], { finalResponse: "Done." })

    expect(reply.parts).toMatchObject([{ type: "text", text: "Done." }])
  })

  it("keeps what a failed turn had said, with its open tool calls closed", async () => {
    const reply = await settle(
      [
        text("Looking."),
        event({ type: "tool_use_start", toolUseId: "t1", toolName: "bash", input: {} }),
      ],
      { outcome: agentFailure("The agent exited") }
    )

    expect(reply.id).toBe("a-new")
    expect((reply.metadata.run as { finishReason?: string }).finishReason).toBe(
      "error_incomplete_stream"
    )
    expect(reply.parts.at(-1)).toMatchObject({ toolCallId: "t1", state: "output-error" })
  })

  it("marks the question of a failed turn that said nothing", async () => {
    const last = await settle([], { outcome: { code: "runPlaceRefused", detail: "No worktree" } })

    expect(last).toMatchObject({
      id: "q-new",
      metadata: {
        turnAdmission: { state: "failed", code: "runPlaceRefused", detail: "No worktree" },
      },
    })
  })

  // A provider's refusal arrives as an event of a turn that then "succeeds".
  it("marks the question when the agent only reported an error", async () => {
    const last = await settle([event({ type: "error", error: "402 Insufficient Balance" })])

    expect(last).toMatchObject({
      id: "q-new",
      metadata: {
        turnAdmission: { state: "failed", ...agentFailure("402 Insufficient Balance") },
      },
    })
  })

  it("leaves the question of a stopped turn that said nothing as it is", async () => {
    const last = await settle([], { outcome: "cancelled" })

    expect(last.id).toBe("q-new")
    expect(last.metadata.turnAdmission).toBeUndefined()
  })

  it("keeps what a stopped turn had said", async () => {
    const reply = await settle([text("Half")], { outcome: "cancelled" })

    expect(reply).toMatchObject({ id: "a-new", parts: [{ text: "Half", state: "done" }] })
  })

  it("closes the cards that asked through the run", async () => {
    const settings = await import("@/lib/db/settings")
    await settings.saveSettings({ inlineQuestions: { enabled: true } } as never)

    const reply = await settle([
      event({
        type: "async_questions",
        requestId: "ask-1",
        questions: [{ title: "Which one?" }],
      }),
    ])

    expect(reply.parts[0]).toMatchObject({
      type: "data-async-questions",
      data: { requestId: "rer_1:ask-1", responseRequestId: "ask-1", closed: true },
    })
  })

  it("follows a message the person sent into the running turn", async () => {
    const transcript = (await open())!
    transcript.observe(text("Working."))
    clock = NOW + 1_000
    await transcript.follow(
      said("s-1", "user", "also the tests", 0, {
        steer: { entryId: "e", state: "queued", intent: "steer" },
      })
    )
    clock = NOW + 5_000
    await transcript.settle({ outcome: "completed" })

    expect((await rows()).map((row) => row.id)).toEqual(["q-new", "s-1", "a-new"])
    // The agent has it, whatever the page knew when it sent it.
    expect((await rows())[1].metadata.steer).toMatchObject({ entryId: "e", state: "applied" })
  })
})

describe("a turn that replaces an earlier one", () => {
  beforeEach(async () => {
    await persistMessages("s1", [
      said("q1", "user", "ask", 10, { turnAdmission: { state: "failed", code: "x", at: 1 } }),
      said("a1", "assistant", "old answer", 11),
    ])
  })

  const answer = async (over: Partial<RunRecord>) => {
    const transcript = (await open(over))!
    transcript.observe(text("new answer"))
    await transcript.settle({ outcome: "completed" })
    return Object.fromEntries((await rows()).map((row) => [row.id, row.metadata]))
  }

  it("regenerates into the next variant of the reply and shows it", async () => {
    await getDb().sessions.update("s1", { activeBranchByGroup: { q1: "a1", other: "z" } })

    const stored = await answer({
      messages: [],
      questionId: "q1",
      branch: { kind: "regenerate" },
      // The page has no start for a reply it asks for again.
      reply: { messageId: "a-new", metadata: { run: { providerId: "external" } } },
    })

    expect(stored.a1).toMatchObject({ branchGroupId: "q1", branchIndex: 0 })
    expect(stored["a-new"]).toMatchObject({
      branchGroupId: "q1",
      branchIndex: 1,
      run: { startedAt: clock },
    })
    expect(stored.q1.turnAdmission).toBeUndefined()
    expect((await session())?.activeBranchByGroup).toEqual({ other: "z" })
  })

  it("edits into a variant of the question that owns the new reply", async () => {
    const stored = await answer({ branch: { kind: "edit", editsMessageId: "q1" } })

    expect(stored.q1).toMatchObject({ branchIndex: 0 })
    expect(stored["q-new"]).toMatchObject({
      branchGroupId: stored.q1.branchGroupId,
      branchIndex: 1,
    })
    expect(stored.a1).toMatchObject({ branchOwnerId: "q1" })
    expect(stored["a-new"]).toMatchObject({ branchOwnerId: "q-new" })
  })
})

describe("parseRunRecord", () => {
  it("takes what a page sends and refuses anything beside it", () => {
    expect(parseRunRecord(undefined)).toBeUndefined()
    expect(parseRunRecord(record())).toEqual(record())
    expect(() => parseRunRecord({ ...record(), sessionId: "other" })).toThrow()
    expect(() =>
      parseRunRecord(record({ messages: [{ id: "x", role: "tool", parts: [] } as never] }))
    ).toThrow()
  })
})

describe("a turn the agent starts by itself", () => {
  const START = event({ type: "session_start", timestamp: new Date(NOW) })
  const ID = `external-turn:native-1:${NOW}`
  const input = event({
    type: "content_block_start",
    role: "user",
    block: { type: "text", text: "The build finished" },
  })
  const keep = async (events: ExternalAgentEvent[]) => {
    const keeper = openAgentTurnKeeper({ chatSessionId: "s1", agentId: "eac_1", now: () => clock })
    for (const each of events) await keeper(each)
  }

  beforeEach(async () => {
    await persistMessages("s1", [
      said("q1", "user", "Build it in the background", NOW),
      said("a1", "assistant", "Started.", NOW + 1),
    ])
  })

  it("is kept behind the turn before it, under the names a page gives it", async () => {
    await keep([
      START,
      input,
      text("All "),
      text("green."),
      event({
        type: "done",
        success: true,
        tokenUsage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
      }),
    ])

    const kept = await rows()
    expect(kept.map((row) => row.id)).toEqual(["q1", "a1", `external-user:${ID}`, ID])
    expect(kept[2].metadata).toMatchObject({ triggerWorkflows: false })
    expect(kept[2].metadata).toHaveProperty("automatedTurn")
    expect(kept[3]).toMatchObject({
      role: "assistant",
      parts: [{ type: "text", text: "All green." }],
      metadata: {
        usage: { inputTokens: 3, outputTokens: 4 },
        run: { providerId: "external", externalAgent: { agentId: "eac_1" } },
      },
    })
    expect(await session()).toMatchObject({ lastMessagePreview: "All green." })
  })

  it("is kept with what it said when it broke off", async () => {
    await keep([
      START,
      text("Half of"),
      event({ type: "session_end", reason: "error", error: "the process exited" }),
    ])

    expect((await rows()).at(-1)).toMatchObject({
      id: ID,
      parts: [{ text: "Half of" }],
      metadata: { run: { finishReason: "error_incomplete_stream" } },
    })
  })

  it("leaves nothing behind when it said nothing", async () => {
    await keep([START, event({ type: "done", success: true })])

    expect(await rows()).toHaveLength(2)
  })

  it("does not take events outside such a turn for one", async () => {
    await keep([text("late word"), event({ type: "done", success: true })])

    expect(await rows()).toHaveLength(2)
  })

  it("keeps one turn after the other apart", async () => {
    const next = event({ type: "session_start", timestamp: new Date(NOW + 60_000) })
    const done = event({ type: "done", success: true })
    await keep([START, text("one"), done, next, text("two"), done])

    expect((await rows()).slice(2).map((row) => [row.id, row.parts[0]])).toMatchObject([
      [ID, { text: "one" }],
      [`external-turn:native-1:${NOW + 60_000}`, { text: "two" }],
    ])
  })
})

describe("what the Host tells the agent before the question", () => {
  const answered = (id: string, value: string, at: number, agentId = "eac_1", more = {}) =>
    said(id, "assistant", value, at, {
      run: { providerId: "external", externalAgent: { agentId, route: "native" } },
      ...more,
    })
  const prompt = (
    continued: boolean,
    over: Partial<Parameters<typeof promptWithHistory>[1]> = {}
  ) =>
    promptWithHistory("What changed?", {
      chatSessionId: "s1",
      agentId: "eac_1",
      record: record(),
      continued,
      executionRunId: "run-1",
      ...over,
    })

  it("is nothing where the agent answered every earlier turn in this session", async () => {
    await persistMessages("s1", [said("q1", "user", "first", 10), answered("a1", "one", 11)])
    await open()

    await expect(prompt(true)).resolves.toBe("What changed?")
  })

  it("is the whole conversation, without the question, for a new session", async () => {
    await persistMessages("s1", [said("q1", "user", "first", 10), answered("a1", "one", 11)])
    await open()

    const told = await prompt(false)

    expect(told).toContain("first")
    expect(told).toContain("one")
    expect(told).toMatch(/Current user request:\nWhat changed\?$/)
    expect(told.match(/What changed\?/g)).toHaveLength(1)
  })

  it("is what others answered since, for a session that goes on", async () => {
    await persistMessages("s1", [
      said("q1", "user", "first", 10),
      answered("a1", "one", 11),
      said("q2", "user", "second", 12),
      answered("a2", "two", 13, "eac_other"),
    ])
    await open()

    const told = await prompt(true)

    expect(told).toContain("second")
    expect(told).toContain("two")
    expect(told).not.toContain("first")
  })

  it("follows the variants the page shows, and leaves out the reply being replaced", async () => {
    await persistMessages("s1", [
      said("q1", "user", "first", 10),
      answered("a1", "older answer", 11, "eac_1", { branchGroupId: "q1", branchIndex: 0 }),
      answered("a2", "newer answer", 12, "eac_1", { branchGroupId: "q1", branchIndex: 1 }),
      said("q-new", "user", "What changed?", 13),
      answered("a3", "replaced answer", 14),
    ])
    const again = { branch: { kind: "regenerate" as const }, activeBranches: { q1: "a1" } }
    await open(again)

    const told = await prompt(false, { record: record(again) })

    expect(told).toContain("older answer")
    expect(told).not.toContain("newer answer")
    expect(told).not.toContain("replaced answer")
  })

  it("comes from the turn itself where the Host does not hold the conversation", async () => {
    const told = await prompt(false, {
      record: record({ messages: [said("q1", "user", "first", 10), ...record().messages] }),
    })

    expect(told).toContain("first")
    expect(told).toMatch(/Current user request:\nWhat changed\?$/)
  })
})
