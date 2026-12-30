import type { MemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import { listLearningProgress } from "@/lib/db/learning-progress"
import { claimMemoryJob, finishMemoryJob, listMemoryJobs } from "@/lib/db/memory-governance"
import { enqueueTurnMemory, LEARNING_QUIET_MS } from "./enqueue-turn-memory"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  await configure({})
  await session({})
})
afterAll(fixture.dispose)

const configure = (memory: Partial<MemoryConfig>) =>
  saveSettings({ memory: { enabled: true, learnFromChats: true, ...memory } as MemoryConfig })

const session = (over: Record<string, unknown>) =>
  getDb().sessions.put({ id: "s1", title: "", createdAt: 1, updatedAt: 1, ...over } as never)

let clock = 0
beforeEach(() => {
  clock = 0
})

/** "u1 a1 u2" → stored messages one second apart. `x2` is an automation's prompt. */
async function say(spec: string, text = "why does pnpm build fail in packages/a/index.ts") {
  for (const id of spec.split(" ")) {
    clock += 1_000
    await getDb().messages.put({
      id,
      sessionId: "s1",
      role: id.startsWith("a") ? "assistant" : "user",
      createdAt: clock,
      parts: [{ type: "text", text }],
      ...(id.startsWith("x")
        ? { metadata: { automatedTurn: { producer: "background-result" } } }
        : {}),
    } as never)
  }
}

const END = 100_000
const turnEnded = (over: Partial<Parameters<typeof enqueueTurnMemory>[0]> = {}) =>
  enqueueTurnMemory({ sessionId: "s1", endedAt: END, ...over })

const LEARNERS = ["turn-extraction", "session-distill", "project-mining"]
/** Oldest first. Jobs of one turn can share a millisecond, so those go by learner. */
const jobs = async () =>
  (await listMemoryJobs())
    .filter((job) => LEARNERS.includes(job.kind))
    .sort((a, b) => a.queuedAt - b.queuedAt || LEARNERS.indexOf(a.kind) - LEARNERS.indexOf(b.kind))
/** "turn-extraction u1-a1 @0": the kind, its window, and the wait after the turn's end. */
const queued = async () =>
  (await jobs()).map(
    ({ kind, checkpoint, nextAttemptAt }) =>
      `${kind} ${checkpoint?.firstMessageId}-${checkpoint?.lastMessageId} @${(nextAttemptAt ?? 0) - END}`
  )
const positions = async () => {
  const rows = await listLearningProgress("s1")
  return Object.fromEntries(Object.entries(rows).map(([kind, row]) => [kind, row.lastMessageId]))
}
const audits = async () =>
  (await getDb().memoryAuditEvents.toArray()).map(({ action, reason }) => `${action}: ${reason}`)

describe("enqueueTurnMemory", () => {
  it("queues facts at once, and an episode once the conversation has been quiet", async () => {
    await say("u1 a1 u2 a2")
    const result = await turnEnded()
    expect(await queued()).toEqual([
      "turn-extraction u2-a2 @0",
      `session-distill u2-a2 @${LEARNING_QUIET_MS}`,
    ])
    expect(result).toEqual({ enqueued: true, jobIds: (await jobs()).map((job) => job.id) })
    expect(await audits()).toEqual(["learn-allowed: allowed"])
  })

  it("starts a conversation it has never read with the turn that just ended", async () => {
    await say("u1 a1 u2 a2 u3 a3")
    await turnEnded()
    expect(await positions()).toEqual({ facts: "a2", episodes: "a2" })
  })

  it("adds no job and repeats nothing over a burst of turns", async () => {
    for (const turn of ["u1 a1", "u2 a2", "u3 a3", "u4 a4", "u5 a5"]) {
      await say(turn)
      await turnEnded()
    }
    // One job per learner, and its window runs from the first turn to the last.
    expect(await queued()).toEqual([
      "turn-extraction u1-a5 @0",
      `session-distill u1-a5 @${LEARNING_QUIET_MS}`,
    ])
  })

  it("leaves what a running job reads to it", async () => {
    await say("u1 a1")
    await turnEnded()
    const [running] = await jobs()
    await claimMemoryJob(running!.id, "w", END)
    await say("u2 a2")
    await turnEnded()
    expect(await queued()).toContain("turn-extraction u1-a1 @-100000")
    expect((await jobs()).filter((job) => job.kind === "turn-extraction")).toHaveLength(2)
  })

  it("waits for quiet after a turn that did not complete", async () => {
    await say("u1 a1 u2 a2")
    await turnEnded({ outcome: "failed" })
    expect(await queued()).toEqual([
      `turn-extraction u2-a2 @${LEARNING_QUIET_MS}`,
      `session-distill u2-a2 @${LEARNING_QUIET_MS}`,
    ])
    await say("u3 a3")
    await turnEnded({ outcome: "completed" })
    expect((await queued())[0]).toBe("turn-extraction u2-a3 @0")
  })

  it("wants two answers before it calls a conversation an episode", async () => {
    await say("u1 a1")
    await turnEnded()
    expect(await queued()).toEqual(["turn-extraction u1-a1 @0"])
  })

  it("takes nothing from a turn only automations wrote in", async () => {
    await say("u1 a1")
    await turnEnded()
    const [facts] = await jobs()
    await claimMemoryJob(facts!.id, "w", END)
    await finishMemoryJob(facts!.id, "succeeded", "memories_applied")
    await getDb().learningProgress.where("sessionId").equals("s1").modify({
      lastMessageId: "a1",
      lastMessageAt: 2_000,
    })
    await say("x2 a2")
    await expect(turnEnded()).resolves.toEqual({ enqueued: false, reason: "nothing_new" })
  })

  it("writes where the settings and the conversation say", async () => {
    await configure({ scopeDefault: "character" })
    await session({ characterId: "c1", projectId: "p1" })
    await say("u1 a1")
    await turnEnded()
    expect((await jobs())[0]).toMatchObject({
      scope: "character",
      characterId: "c1",
      projectId: "p1",
      provenance: "user",
      evidenceIds: [],
    })
  })

  describe("when learning is not allowed", () => {
    it.each([
      ["memory is off", { enabled: false }, {}, {}, "disabled", []],
      ["memory is temporary", { temporary: true }, {}, {}, "disabled", []],
      [
        "learning is off",
        { learnFromChats: false },
        {},
        {},
        "learn_denied",
        ["learn-denied: disabled_for_chat"],
      ],
      [
        "automatic learning is off",
        { autoExtract: false },
        {},
        {},
        "learn_denied",
        ["learn-denied: disabled"],
      ],
      [
        "it is off for this conversation",
        {},
        { memoryLearn: false },
        {},
        "learn_denied",
        ["learn-denied: disabled_for_chat"],
      ],
      [
        "the room keeps no memory",
        {},
        {},
        { learn: false },
        "learn_denied",
        ["learn-denied: disabled_for_chat"],
      ],
    ])(
      "skips this turn and never comes back to it: %s",
      async (_name, memory, row, turn, reason, expectedAudits) => {
        await say("u1 a1")
        await turnEnded()
        await getDb().memoryAuditEvents.clear()
        await configure(memory)
        await session(row)
        await say("u2 a2")
        await expect(turnEnded(turn)).resolves.toEqual({ enqueued: false, reason })
        expect(await audits()).toEqual(expectedAudits)
        expect(await positions()).toEqual({ facts: "a2", episodes: "a2" })

        // Learning is on again: only what follows is read.
        await configure({})
        await session({})
        await say("u3 a3")
        await turnEnded()
        expect(await queued()).toContain("turn-extraction u3-a3 @0")
      }
    )

    it("keeps no position for a conversation it was never allowed to read", async () => {
      await configure({ learnFromChats: false })
      await say("u1 a1")
      await turnEnded()
      expect(await positions()).toEqual({})
    })

    it("leaves a connector's conversation alone", async () => {
      await session({ platformBinding: { platform: "slack" } })
      await say("u1 a1")
      await expect(turnEnded()).resolves.toEqual({ enqueued: false, reason: "inbound" })
      expect(await getDb().memoryAuditEvents.count()).toBe(0)
    })

    it("does nothing for a conversation that is gone", async () => {
      await getDb().sessions.delete("s1")
      await expect(turnEnded()).resolves.toEqual({ enqueued: false, reason: "session_missing" })
    })
  })

  describe("project mining", () => {
    beforeEach(() => session({ projectId: "p1" }))

    it("waits for quiet while the window grows", async () => {
      await say("u1 a1")
      await turnEnded()
      await say("u2 a2")
      await turnEnded()
      expect(await queued()).toContain(`project-mining u1-a2 @${LEARNING_QUIET_MS}`)
      expect((await jobs()).filter((job) => job.kind === "project-mining")).toHaveLength(1)
      expect((await jobs()).find((job) => job.kind === "project-mining")).toMatchObject({
        scope: "workspace",
        projectId: "p1",
      })
    })

    it("does not mine without a workspace, or with mining off", async () => {
      await session({})
      await say("u1 a1")
      await turnEnded()
      await configure({ mineProjectContext: false })
      await session({ projectId: "p1" })
      await say("u2 a2")
      await turnEnded()
      expect((await jobs()).map((job) => job.kind)).not.toContain("project-mining")
    })
  })

  describe("the daily upkeep", () => {
    const upkeep = async () =>
      (await listMemoryJobs())
        .map((job) => job.kind)
        .filter((kind) => !LEARNERS.includes(kind))
        .sort()

    it("is queued once a day, by whichever turn comes first", async () => {
      await configure({ mineProjectContext: true, compactColdEpisodic: true })
      await say("u1 a1")
      await turnEnded()
      await turnEnded()
      expect(await upkeep()).toEqual([
        "memory-lifecycle-sweep",
        "project-claim-revalidate",
        "vector-reconcile",
      ])
    })

    it("sweeps cold memories even when this conversation may not teach anything", async () => {
      await configure({ dedupColdClusters: true })
      await session({ memoryLearn: false })
      await say("u1 a1")
      await turnEnded()
      expect(await upkeep()).toEqual(["memory-lifecycle-sweep"])
    })
  })
})
