import type { MemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import type { MemoryJob } from "@cognia/memory/types"
import { createExecutionRun } from "@/lib/db/execution-runs"
import { getLearningProgress, moveLearningProgress } from "@/lib/db/learning-progress"
import { getDb } from "@/lib/db/schema"
import { getSession } from "@/lib/db/sessions"
import { saveSettings } from "@/lib/db/settings"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { MemoryJobPostponedError } from "./job-errors"
import {
  hashLearningSource,
  learningWriteGuard,
  loadLearningContext,
  mayLearn,
  readUnread,
} from "./job-learning-context"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  await configure({})
  await getDb().sessions.put({ id: "s1", title: "", projectId: "p1", createdAt: 1 } as never)
  await getDb().messages.bulkPut(
    ["u1", "a1", "u2", "a2"].map((id, index) => ({
      id,
      sessionId: "s1",
      role: id.startsWith("u") ? "user" : "assistant",
      createdAt: (index + 1) * 1_000,
      parts: [{ type: "text", text: `${id} says` }],
    })) as never
  )
})
afterAll(fixture.dispose)

const configure = (memory: Partial<MemoryConfig>) =>
  saveSettings({ memory: { enabled: true, learnFromChats: true, ...memory } as MemoryConfig })

const job = (over: Partial<MemoryJob> = {}): MemoryJob =>
  ({
    id: "j1",
    dedupeKey: "k",
    kind: "turn-extraction",
    status: "running",
    sessionId: "s1",
    scope: "global",
    provenance: "user",
    evidenceIds: [],
    queuedAt: 1,
    retryCount: 0,
    ...over,
  }) as MemoryJob

const window = (firstMessageId: string, lastMessageId: string) => ({
  transcriptRevision: 0,
  firstMessageId,
  lastMessageId,
  messageCount: 2,
})
const read = async (over: Partial<MemoryJob> = {}, whenQuiet = false) => {
  const unread = await readUnread(job(over), (await getSession("s1"))!, { whenQuiet })
  return unread.exchanges.map(({ messages }) => messages.map(({ id }) => id).join(" "))
}
const positionOf = async (kind: "facts" | "episodes" | "project") =>
  (await getLearningProgress("s1", kind))?.lastMessageId

describe("loadLearningContext", () => {
  it("ends a job whose conversation is gone", async () => {
    await expect(loadLearningContext(job({ sessionId: undefined }))).rejects.toMatchObject({
      code: "session_missing",
    })
    await expect(loadLearningContext(job({ sessionId: "gone" }))).rejects.toMatchObject({
      code: "session_unavailable",
    })
  })

  it("passes over what was queued before the conversation moved", async () => {
    const queued = job({ projectId: "p0", checkpoint: window("u1", "a1") })
    await expect(loadLearningContext(queued)).rejects.toMatchObject({ code: "project_changed" })
    expect(await positionOf("facts")).toBe("a1")

    const other = job({
      kind: "session-distill",
      characterId: "c0",
      checkpoint: window("u1", "a1"),
    })
    await expect(loadLearningContext(other)).rejects.toMatchObject({ code: "character_changed" })
    expect(await positionOf("episodes")).toBe("a1")
  })

  it("passes over everything said while learning was off", async () => {
    await configure({ learnFromChats: false })
    await expect(loadLearningContext(job())).rejects.toMatchObject({ code: "learning_denied" })
    expect(await positionOf("facts")).toBe("a2")
    expect(await getDb().memoryAuditEvents.toArray()).toEqual([
      expect.objectContaining({ action: "learn-denied", sessionId: "s1" }),
    ])
  })

  it("leaves the live position alone when a history backfill is refused", async () => {
    await configure({ learnFromChats: false })
    const mining = job({ kind: "project-mining", runId: "r1", scope: "workspace" })
    await expect(loadLearningContext(mining)).rejects.toMatchObject({ code: "learning_denied" })
    expect(await positionOf("project")).toBeUndefined()
  })
})

describe("mayLearn", () => {
  it("asks the per-turn switch only for facts, and always the scope", () => {
    const policy = {
      canAutoLearn: false,
      canLearnSession: true,
      writableScopes: ["global"],
    } as unknown as Parameters<typeof mayLearn>[1]
    expect(mayLearn({ kind: "turn-extraction", scope: "global" }, policy)).toBe(false)
    expect(mayLearn({ kind: "session-distill", scope: "global" }, policy)).toBe(true)
    expect(mayLearn({ kind: "session-distill", scope: "workspace" }, policy)).toBe(false)
  })
})

describe("readUnread", () => {
  const startTurn = (startedAt: number, status = "running") =>
    createExecutionRun({
      id: `run-${startedAt}`,
      kind: "agent-turn",
      sourceId: `run-${startedAt}`,
      sessionId: "s1",
      title: "Chat run",
      status,
      startedAt,
      updatedAt: startedAt,
    } as never)

  it("starts after the learner's position", async () => {
    await moveLearningProgress("s1", "facts", { id: "a1", createdAt: 2_000 })
    expect(await read()).toEqual(["u2 a2"])
    await moveLearningProgress("s1", "facts", { id: "a2", createdAt: 4_000 })
    expect(await read()).toEqual([])
  })

  it("leaves a running turn to its end, or waits for it when asked to", async () => {
    await moveLearningProgress("s1", "facts", { id: "a1", createdAt: 2_000 })
    await startTurn(2_500)
    expect(await read()).toEqual([])
    await expect(read({}, true)).rejects.toBeInstanceOf(MemoryJobPostponedError)
  })

  it("is not held up by an old turn that never ended", async () => {
    await startTurn(500)
    await startTurn(3_500, "completed")
    expect(await read({}, true)).toEqual(["u2 a2"])
  })

  it("reads the same stretch again when a person retries a job", async () => {
    await moveLearningProgress("s1", "facts", { id: "a2", createdAt: 4_000 })
    const retry = { retryOfJobId: "j0", checkpoint: window("u1", "a1") }
    expect(await read(retry)).toEqual(["u1 a1"])
    await getDb().messages.delete("u1")
    await expect(read(retry)).rejects.toMatchObject({ code: "source_missing" })
  })
})

describe("the hash a write checks its messages against", () => {
  const said = { role: "user", parts: [{ type: "text", text: "I use pnpm" }] }

  it("changes with the words and with who may read them, not with labels", () => {
    const hash = hashLearningSource(said)
    expect(hashLearningSource({ ...said, metadata: { timelineLabel: "pnpm" } })).toBe(hash)
    expect(hashLearningSource({ ...said, parts: [{ type: "text", text: "I use npm" }] })).not.toBe(
      hash
    )
    expect(
      hashLearningSource({ ...said, metadata: { personalMarks: [{ source: "x" }] } })
    ).not.toBe(hash)
  })

  it("is checked together with the workspace the job was queued in", async () => {
    const session = (await getSession("s1"))!
    const hashes = new Map([["u1", "h"]])
    expect(learningWriteGuard(job(), session, hashes)).toMatchObject({
      expectedSourceHashes: hashes,
      projectMessage: hashLearningSource,
      projectId: "p1",
    })
    expect(learningWriteGuard(job({ projectId: "p0" }), session, hashes).projectId).toBe("p0")
  })
})
