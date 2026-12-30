/**
 * The whole path from a finished turn to a stored memory, against a real
 * database: queue, claim, read, write, move on. Only the model is scripted.
 */
import type { MemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import { createExecutionRun } from "@/lib/db/execution-runs"
import { listLearningProgress } from "@/lib/db/learning-progress"
import { listMemories } from "@/lib/db/memories"
import {
  listMemoryJobs,
  retryMemoryJob,
  revokeMemoryEvidenceForMessages,
} from "@/lib/db/memory-governance"
import { enqueueTurnMemory, LEARNING_QUIET_MS } from "./enqueue-turn-memory"
import { drainMemoryJobs } from "./job-worker"

type Call = { feature: string; prompt: string }
const calls: Call[] = []
/** The next answers per feature; a feature with none left answers that it found nothing. */
const answers = new Map<string, (string | Error | (() => Promise<string>))[]>()
const nothing: Record<string, string> = {
  "memory-extraction": '{"memories":[]}',
  "memory-episodic-distill": '{"episodes":[]}',
  "memory-project-mining": '{"claims":[]}',
}
const mockClient = (feature: string) => ({
  complete: async (prompt: string) => {
    calls.push({ feature, prompt })
    const next = answers.get(feature)?.shift() ?? nothing[feature]!
    if (next instanceof Error) throw next
    return typeof next === "function" ? next() : next
  },
})
jest.mock("@/lib/ai/generation/utility-client", () => ({
  ...jest.requireActual("@/lib/ai/generation/utility-client"),
  buildUtilityLlmClient: ({ featureId }: { featureId: string }) => mockClient(featureId),
}))
jest.mock("@/lib/ai/generation/agent-backed-client", () => ({
  ...jest.requireActual("@/lib/ai/generation/agent-backed-client"),
  buildAgentBackedLlmClient: async ({ featureId }: { featureId: string }) => mockClient(featureId),
}))

const facts = (...texts: string[]) =>
  JSON.stringify({ memories: texts.map((text) => ({ type: "semantic", text, importance: 6 })) })
const episodes = (...items: { text: string; from?: number[] }[]) =>
  JSON.stringify({ episodes: items.map((item) => ({ importance: 6, ...item })) })
const answer = (feature: string, ...next: (string | Error | (() => Promise<string>))[]) =>
  answers.set(feature, [...(answers.get(feature) ?? []), ...next])

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  jest.useFakeTimers({ doNotFake: ["setImmediate", "setTimeout", "queueMicrotask", "nextTick"] })
  jest.setSystemTime(1_000_000)
  calls.length = 0
  answers.clear()
  await configure({})
  await getDb().sessions.put({ id: "s1", title: "", createdAt: 1, updatedAt: 1 } as never)
})
afterEach(() => jest.useRealTimers())
afterAll(fixture.dispose)

const configure = (memory: Partial<MemoryConfig>) =>
  saveSettings({
    memory: {
      enabled: true,
      learnFromChats: true,
      mineProjectContext: false,
      ...memory,
    } as MemoryConfig,
  })

const pass = (ms: number) => jest.setSystemTime(Date.now() + ms)

async function store(id: string, text: string, extra: Record<string, unknown> = {}) {
  pass(1_000)
  await getDb().messages.put({
    id,
    sessionId: "s1",
    role: id.startsWith("a") ? "assistant" : "user",
    createdAt: Date.now(),
    parts: [{ type: "text", text }],
    ...extra,
  } as never)
}

/** One finished turn: what was asked, what was answered, and the end every engine shares. */
async function turn(n: number, said: string, reply = `Reply ${n}.`, extra = {}) {
  await store(`u${n}`, said, extra)
  await store(`a${n}`, reply)
  await enqueueTurnMemory({ sessionId: "s1", endedAt: Date.now() })
}

const startTurn = (id: string) =>
  createExecutionRun({
    id,
    kind: "agent-turn",
    sourceId: id,
    sessionId: "s1",
    title: "Chat run",
    status: "running",
    startedAt: Date.now(),
    updatedAt: Date.now(),
  } as never)

const drain = () => drainMemoryJobs({ maxJobs: 20 })
const goQuiet = async () => {
  pass(LEARNING_QUIET_MS)
  await drain()
}
const memories = async () => (await listMemories({ status: "active" })).map(({ text }) => text)
const sourcesOf = async (text: string) => {
  const memory = (await listMemories({})).find((row) => row.text === text)
  const evidence = await getDb().memoryEvidence.where("memoryId").equals(memory!.id).toArray()
  return evidence
    .filter((row) => row.validationState !== "revoked")
    .map((row) => row.messageId)
    .sort()
}
const position = async (kind: "facts" | "episodes" | "project") =>
  (await listLearningProgress("s1"))[kind]?.lastMessageId
const lastJob = async (kind: string) =>
  (await listMemoryJobs()).find((job) => job.kind === kind && job.resultCode !== undefined)
const promptsFor = (feature: string) =>
  calls.filter((call) => call.feature === feature).map((call) => call.prompt)

describe("facts, after each turn", () => {
  it("reads each turn once, with a little of what came before", async () => {
    await turn(1, "I always use pnpm")
    await drain()
    await turn(2, "I prefer tabs")
    await drain()
    await turn(3, "I live in Oslo")
    await drain()

    const [, , third] = promptsFor("memory-extraction")
    expect(promptsFor("memory-extraction")).toHaveLength(3)
    expect(third).toContain("Recent messages:\nuser: I prefer tabs\nassistant: Reply 2.")
    expect(third).toContain("New turn:\nuser: I live in Oslo")
    expect(third).not.toContain("pnpm")
    expect(await position("facts")).toBe("a3")
  })

  it("rests a fact on what the person said, not on the reply", async () => {
    answer("memory-extraction", facts("Uses pnpm"))
    await turn(1, "I always use pnpm")
    await drain()
    expect(await memories()).toEqual(["Uses pnpm"])
    expect(await sourcesOf("Uses pnpm")).toEqual(["u1"])
    expect(await lastJob("turn-extraction")).toMatchObject({
      status: "succeeded",
      resultCode: "memories_applied",
    })
  })

  it("tries again from the turn it failed at, without repeating the ones that worked", async () => {
    await turn(1, "I always use pnpm")
    await turn(2, "I prefer tabs")
    await turn(3, "I live in Oslo")
    answer("memory-extraction", facts("Uses pnpm"), new Error("provider down"))
    await drain()
    expect(await position("facts")).toBe("a1")
    expect(await lastJob("turn-extraction")).toMatchObject({ status: "retry_wait" })

    calls.length = 0
    answer("memory-extraction", facts("Prefers tabs"), facts("Lives in Oslo"))
    pass(60 * 60_000)
    await drain()
    expect(promptsFor("memory-extraction")).toHaveLength(2)
    expect((await memories()).sort()).toEqual(["Lives in Oslo", "Prefers tabs", "Uses pnpm"])
    expect(await position("facts")).toBe("a3")
  })

  it("gives up on an answer nobody can read only after every attempt", async () => {
    await turn(1, "I always use pnpm")
    answer("memory-extraction", "sorry", "sorry", "sorry", "sorry")
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await drain()
      expect(await position("facts")).toBeNull()
      pass(24 * 60 * 60_000)
    }
    await drain()
    const failed = await lastJob("turn-extraction")
    expect(failed).toMatchObject({ status: "failed", errorCode: "extraction_parse_failed" })
    expect(await position("facts")).toBe("a1")

    // A person can still have that turn read again.
    answer("memory-extraction", facts("Uses pnpm"))
    await retryMemoryJob(failed!.id)
    await drain()
    expect(await memories()).toEqual(["Uses pnpm"])
  })

  it("reads a regenerated answer's question again, and counts it once", async () => {
    answer("memory-extraction", facts("Uses pnpm"))
    await turn(1, "I always use pnpm")
    await drain()
    await getDb().messages.delete("a1")
    await store("a9", "A better reply.")
    await enqueueTurnMemory({ sessionId: "s1", endedAt: Date.now() })
    await drain()
    expect(promptsFor("memory-extraction")[1]).toContain("A better reply.")
    expect(await sourcesOf("Uses pnpm")).toEqual(["u1"])
    expect(await position("facts")).toBe("a9")
  })

  it("learns from the next independent turn after an attachment", async () => {
    const attached = {
      parts: [
        { type: "text", text: "I always sign contracts like this one" },
        { type: "file", mediaType: "application/pdf", filename: "contract.pdf", url: "blob:x" },
      ],
    }
    await turn(1, "", "The contract says…", attached)
    await drain()
    expect(calls).toEqual([])
    expect(await lastJob("turn-extraction")).toMatchObject({
      status: "skipped",
      resultCode: "external_context",
    })

    // Still beside the attachment: what it refers to may come from there.
    await turn(2, "I prefer the second clause")
    await drain()
    expect(calls).toEqual([])

    await turn(3, "I live in Oslo")
    await drain()
    expect(promptsFor("memory-extraction")).toHaveLength(1)
    expect(await position("facts")).toBe("a3")
  })

  it("never shows the model a turn marked for one person", async () => {
    const metadata = {
      personalMarks: [{ person: { kind: "local-person" }, source: "test", markedAt: 1 }],
    }
    await turn(1, "My salary is 100", "Noted.", { metadata })
    await turn(2, "I prefer tabs")
    await drain()
    await goQuiet()
    expect(promptsFor("memory-extraction")).toHaveLength(1)
    expect(promptsFor("memory-episodic-distill")).toHaveLength(1)
    expect(calls.map(({ prompt }) => prompt).join()).not.toContain("salary")
    expect(await position("facts")).toBe("a2")
    expect(await position("episodes")).toBe("a2")
  })

  it("leaves a turn still running to its own end", async () => {
    await store("u1", "I always use pnpm")
    await store("a1", "Reply 1.")
    await enqueueTurnMemory({ sessionId: "s1", endedAt: Date.now() })
    pass(1_000)
    await startTurn("run-2")
    await store("u2", "I prefer tabs")
    await store("a2", "Half a rep")
    await drain()
    expect(promptsFor("memory-extraction")).toHaveLength(1)
    expect(await position("facts")).toBe("a1")
  })
})

describe("episodes, once the conversation is quiet", () => {
  it("waits, and reads everything since the last time", async () => {
    await turn(1, "Should we use Postgres or Mongo?", "Postgres.")
    await turn(2, "Agreed, Postgres it is", "Done.")
    await drain()
    expect(promptsFor("memory-episodic-distill")).toEqual([])

    answer("memory-episodic-distill", episodes({ text: "Chose Postgres", from: [2, 3] }))
    await goQuiet()
    expect(await memories()).toEqual(["Chose Postgres"])
    expect(await sourcesOf("Chose Postgres")).toEqual(["a1", "u2"])
    expect(await lastJob("session-distill")).toMatchObject({
      status: "succeeded",
      resultCode: "episodes_applied",
    })

    await turn(3, "Now add an index on created_at", "Added.")
    await goQuiet()
    const [, second] = promptsFor("memory-episodic-distill")
    expect(second).toContain(
      "[earlier] user: Agreed, Postgres it is\n[earlier] assistant: Done.\n[1] user: Now add"
    )
    expect(second).not.toContain("Mongo")
  })

  it("waits again when a turn is running as it comes due", async () => {
    await turn(1, "Should we use Postgres or Mongo?")
    await turn(2, "Agreed, Postgres it is")
    await startTurn("run-3")
    await goQuiet()
    expect(promptsFor("memory-episodic-distill")).toEqual([])
    const waiting = (await listMemoryJobs()).find((job) => job.kind === "session-distill")
    expect(waiting).toMatchObject({ status: "queued", attempt: 0 })

    await getDb().executionRuns.update("run-3", { status: "completed" })
    await goQuiet()
    expect(promptsFor("memory-episodic-distill")).toHaveLength(1)
  })

  it("tells a failed answer from a conversation with nothing in it", async () => {
    await turn(1, "Should we use Postgres or Mongo?")
    await turn(2, "Agreed, Postgres it is")
    answer("memory-episodic-distill", new Error("provider down"))
    await goQuiet()
    expect((await listMemoryJobs()).find((job) => job.kind === "session-distill")).toMatchObject({
      status: "retry_wait",
      errorCode: "extraction_provider_failed",
    })
    expect(await position("episodes")).toBeNull()

    pass(60 * 60_000)
    await drain()
    expect(await lastJob("session-distill")).toMatchObject({
      status: "no_output",
      resultCode: "nothing_durable",
    })
    expect(await position("episodes")).toBe("a2")
  })
})

describe("deleting what a memory came from", () => {
  it("takes away one message's support and keeps the others'", async () => {
    answer("memory-episodic-distill", episodes({ text: "Chose Postgres", from: [1, 3] }))
    await turn(1, "Should we use Postgres or Mongo?")
    await turn(2, "Agreed, Postgres it is")
    await goQuiet()
    expect(await sourcesOf("Chose Postgres")).toEqual(["u1", "u2"])

    await revokeMemoryEvidenceForMessages(["u1"])
    expect(await sourcesOf("Chose Postgres")).toEqual(["u2"])
    const [memory] = await listMemories({})
    expect(memory?.beliefInputs).toMatchObject({ evidenceCount: 1 })
  })
})
