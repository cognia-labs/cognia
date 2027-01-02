import { createDbTestFixture } from "./test-fixture"
import {
  enqueueLearningJob,
  getLearningProgress,
  listLearningProgress,
  moveLearningProgress,
  pruneLearningProgress,
  readLearningTail,
  startLearningProgress,
} from "./learning-progress"
import { claimMemoryJob, failMemoryJob, listMemoryJobs } from "./memory-governance"
import { getDb } from "./schema"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const message = (index: number) => ({ id: `m${index}`, createdAt: index * 1_000 })

describe("a learner's position", () => {
  it("starts once and then only moves forward", async () => {
    await startLearningProgress("s1", "facts", { lastMessageId: null, lastMessageAt: 0 }, 1)
    await startLearningProgress("s1", "facts", { lastMessageId: "m9", lastMessageAt: 9_000 }, 2)
    expect(await getLearningProgress("s1", "facts")).toMatchObject({ lastMessageId: null })

    await moveLearningProgress("s1", "facts", message(4), 3)
    await moveLearningProgress("s1", "facts", message(2), 4)
    expect(await getLearningProgress("s1", "facts")).toEqual({
      sessionId: "s1",
      kind: "facts",
      lastMessageId: "m4",
      lastMessageAt: 4_000,
      updatedAt: 3,
    })
  })

  it("is kept for each learner and conversation", async () => {
    await moveLearningProgress("s1", "facts", message(4))
    await moveLearningProgress("s1", "episodes", message(2))
    await moveLearningProgress("s2", "facts", message(7))
    const rows = await listLearningProgress("s1")
    expect([rows.facts?.lastMessageId, rows.episodes?.lastMessageId, rows.project]).toEqual([
      "m4",
      "m2",
      undefined,
    ])
  })

  it("finishes cleanup when WebKit refuses the empty session index cursor", async () => {
    const table = getDb().learningProgress
    const failure = Object.assign(new Error("Unable to open cursor"), { name: "UnknownError" })
    const cursor = jest
      .spyOn(Object.getPrototypeOf(table.toCollection()), "uniqueKeys")
      .mockRejectedValueOnce(failure)
    try {
      await expect(pruneLearningProgress()).resolves.toBe(0)
      expect(cursor).toHaveBeenCalled()
    } finally {
      cursor.mockRestore()
    }
  })

  it("goes with its conversation", async () => {
    await getDb().sessions.put({ id: "alive" } as never)
    await moveLearningProgress("alive", "facts", message(1))
    await moveLearningProgress("deleted", "facts", message(1))
    await moveLearningProgress("deleted", "project", message(1))
    expect(await pruneLearningProgress()).toBe(2)
    expect((await getDb().learningProgress.toArray()).map((row) => row.sessionId)).toEqual([
      "alive",
    ])
  })
})

describe("readLearningTail", () => {
  beforeEach(async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 80 }, (_, index) => ({
        ...message(index + 1),
        sessionId: "s1",
        role: index % 2 ? "assistant" : "user",
        parts: [],
      })) as never
    )
  })
  const ids = async (...args: Parameters<typeof readLearningTail>) =>
    (await readLearningTail(...args)).map((entry) => entry.id)

  it("reads from a little before the position to the end", async () => {
    expect(await ids("s1", { lastMessageId: "m77", lastMessageAt: 77_000 })).toEqual(
      ["m71", "m72", "m73", "m74", "m75", "m76"].concat("m77", "m78", "m79", "m80")
    )
  })

  it("reads the recent messages when there is no position", async () => {
    const recent = await ids("s1", undefined)
    expect(recent).toHaveLength(50)
    expect(recent.at(-1)).toBe("m80")
  })
})

describe("enqueueLearningJob", () => {
  const draft = (first: number, last: number, over: Record<string, unknown> = {}) => ({
    dedupeKey: `turn-extraction:s1:m${first}:m${last}`,
    kind: "turn-extraction" as const,
    sessionId: "s1",
    projectId: "p1",
    checkpoint: {
      transcriptRevision: 0,
      firstMessageId: `m${first}`,
      lastMessageId: `m${last}`,
      messageCount: last - first + 1,
    },
    scope: "global" as const,
    provenance: "user" as const,
    evidenceIds: [],
    ...over,
  })

  it("moves the end of the waiting job instead of adding one", async () => {
    const first = await enqueueLearningJob(draft(1, 2), 1_000)
    const second = await enqueueLearningJob(draft(1, 4), 2_000)
    expect(second.id).toBe(first.id)
    expect(await listMemoryJobs()).toEqual([
      expect.objectContaining({
        nextAttemptAt: 2_000,
        checkpoint: expect.objectContaining({ lastMessageId: "m4" }),
      }),
    ])
  })

  it("leaves a running job's window alone", async () => {
    const running = await enqueueLearningJob(draft(1, 2), 1_000)
    await claimMemoryJob(running.id, "w", 1_000)
    const next = await enqueueLearningJob(draft(3, 4), 2_000)
    expect(next.id).not.toBe(running.id)
    expect(await getDb().memoryJobs.get(running.id)).toMatchObject({
      checkpoint: { lastMessageId: "m2" },
    })
  })

  it("keeps the wait a failed attempt earned", async () => {
    const job = await enqueueLearningJob(draft(1, 2), 1_000)
    await claimMemoryJob(job.id, "w", 1_000)
    await failMemoryJob(job.id, "extraction_provider_failed", 1_000)
    const { nextAttemptAt } = (await getDb().memoryJobs.get(job.id))!
    expect(await enqueueLearningJob(draft(1, 4), 1_500)).toMatchObject({
      id: job.id,
      status: "retry_wait",
      nextAttemptAt,
      attempt: 1,
    })
  })

  it("never rebinds a job to another workspace", async () => {
    const old = await enqueueLearningJob(draft(1, 2), 1_000)
    const next = await enqueueLearningJob(draft(1, 4, { projectId: "p2" }), 1_000)
    expect(next.id).not.toBe(old.id)
    expect(await getDb().memoryJobs.get(old.id)).toMatchObject({ projectId: "p1" })
  })

  it("matches a mining job by where its window starts", async () => {
    const mining = { kind: "project-mining" as const }
    const full = await enqueueLearningJob(
      draft(1, 12, { ...mining, dedupeKey: "project-mining:s1:m1:m12" }),
      1_000
    )
    const growing = await enqueueLearningJob(
      draft(11, 14, { ...mining, dedupeKey: "project-mining:s1:m11:m14" }),
      1_000
    )
    const grown = await enqueueLearningJob(
      draft(11, 16, { ...mining, dedupeKey: "project-mining:s1:m11:m16" }),
      1_000
    )
    expect(growing.id).not.toBe(full.id)
    expect(grown.id).toBe(growing.id)
  })
})
