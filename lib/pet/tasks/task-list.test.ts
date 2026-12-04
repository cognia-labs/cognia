import {
  buildPetTaskList,
  collectPetTaskRows,
  PET_TASK_LIST_LIMIT,
  PET_TASK_TEXT_MAX,
  petTaskSeenKey,
  samePetTaskList,
  type PetTaskListInput,
  type PetTaskSessionInfo,
} from "./task-list"
import type { AttentionItem } from "@/lib/attention/types"

const NOW = 1_000_000

function input(overrides: Partial<PetTaskListInput> = {}): PetTaskListInput {
  return {
    attention: [],
    sessions: {},
    unreadSessionIds: [],
    sessionInfo: new Map(),
    firstSeen: new Map(),
    now: NOW,
    ...overrides,
  }
}

const info = (entries: Record<string, PetTaskSessionInfo>) => new Map(Object.entries(entries))

function attention(overrides: Partial<AttentionItem>): AttentionItem {
  return {
    id: "chat:req1",
    source: "chat",
    kind: "tool-approval",
    title: "Bash",
    openedAt: 100,
    stale: false,
    ...overrides,
  }
}

describe("collectPetTaskRows", () => {
  it("lists each kind of work once, most pressing first", () => {
    const rows = collectPetTaskRows(
      input({
        attention: [attention({ sessionId: "s-wait" })],
        sessions: {
          "s-run": { status: "streaming", startedAt: 500 },
          "s-fail": { status: "error", startedAt: null },
          "s-wait": { status: "awaiting_approval", startedAt: 50 },
        },
        unreadSessionIds: ["s-done", "s-run"],
        sessionInfo: info({
          "s-wait": { title: "Deploy" },
          "s-run": { title: "Refactor" },
          "s-fail": { title: "Migrate" },
          "s-done": { title: "Write docs", lastMessageAt: 700 },
        }),
      })
    )
    expect(rows.map((r) => [r.state, r.title])).toEqual([
      ["waiting", "Deploy"],
      ["failed", "Migrate"],
      ["done", "Write docs"],
      ["running", "Refactor"],
    ])
    // The waiting conversation names what it waits on, and opens itself.
    expect(rows[0]).toMatchObject({
      id: "chat:s-wait",
      detail: "Bash",
      at: 100,
      target: { source: "chat", sessionId: "s-wait" },
    })
    expect(rows[2]).toMatchObject({ at: 700 })
    expect(rows[3]).toMatchObject({ at: 500 })
  })

  it("targets each waiter's own place, and skips waiters that are gone", () => {
    const rows = collectPetTaskRows(
      input({
        attention: [
          attention({
            id: "run:r1",
            source: "run",
            kind: "run-approval",
            runId: "r1",
            title: "Gate",
          }),
          attention({
            id: "team:t:g",
            source: "team",
            kind: "hitl-gate",
            teamId: "t1",
            title: "Review",
          }),
          attention({
            id: "fleet:codex:f1",
            source: "fleet",
            kind: "fleet-waiting",
            title: "codex",
            fleetSession: { sessionId: "f1" } as AttentionItem["fleetSession"],
          }),
          attention({ id: "chat:gone", sessionId: "s9", stale: true }),
        ],
      })
    )
    expect(rows.map((r) => r.target)).toEqual(
      expect.arrayContaining([
        { source: "run", runId: "r1" },
        { source: "team", teamId: "t1" },
        { source: "fleet", sessionId: "f1" },
      ])
    )
    expect(rows).toHaveLength(3)
  })

  it("falls back to the waiter's label when the conversation has no title yet", () => {
    const [row] = collectPetTaskRows(input({ attention: [attention({ sessionId: "s1" })] }))
    expect(row).toMatchObject({ title: "Bash", target: { source: "chat", sessionId: "s1" } })
    expect(row?.detail).toBeUndefined()
  })

  it("leaves out conversations without a title and idle ones", () => {
    const rows = collectPetTaskRows(
      input({
        sessions: {
          untitled: { status: "streaming", startedAt: 1 },
          idle: { status: "idle", startedAt: null },
        },
        unreadSessionIds: ["missing"],
        sessionInfo: info({ idle: { title: "Idle" } }),
      })
    )
    expect(rows).toEqual([])
  })

  it("uses the first time a row was seen when its state carries no time", () => {
    const seen = new Map([[petTaskSeenKey({ id: "chat:s1", state: "failed" }), 42]])
    const [row] = collectPetTaskRows(
      input({
        sessions: { s1: { status: "error", startedAt: null } },
        sessionInfo: info({ s1: { title: "x" } }),
        firstSeen: seen,
      })
    )
    expect(row?.at).toBe(42)
    const [fresh] = collectPetTaskRows(
      input({
        sessions: { s2: { status: "error", startedAt: null } },
        sessionInfo: info({ s2: { title: "y" } }),
      })
    )
    expect(fresh?.at).toBe(NOW)
  })

  it("flattens and clips long text", () => {
    const [row] = collectPetTaskRows(
      input({
        unreadSessionIds: ["s1"],
        sessionInfo: info({ s1: { title: `a\n${"b".repeat(400)}` } }),
      })
    )
    expect(row?.title.length).toBe(PET_TASK_TEXT_MAX)
    expect(row?.title.startsWith("a b")).toBe(true)
    expect(row?.title.endsWith("…")).toBe(true)
  })
})

describe("buildPetTaskList", () => {
  it("caps the rows and counts the rest", () => {
    const ids = Array.from({ length: PET_TASK_LIST_LIMIT + 3 }, (_, i) => `s${i}`)
    const list = buildPetTaskList(
      input({
        unreadSessionIds: ids,
        sessionInfo: info(
          Object.fromEntries(ids.map((id, i) => [id, { title: id, lastMessageAt: i }]))
        ),
      })
    )
    expect(list.rows).toHaveLength(PET_TASK_LIST_LIMIT)
    expect(list.total).toBe(PET_TASK_LIST_LIMIT + 3)
    // Newest first within a state.
    expect(list.rows[0]?.title).toBe(`s${PET_TASK_LIST_LIMIT + 2}`)
  })
})

describe("samePetTaskList", () => {
  it("compares by content", () => {
    const a = buildPetTaskList(
      input({ unreadSessionIds: ["s1"], sessionInfo: info({ s1: { title: "x" } }) })
    )
    const b = buildPetTaskList(
      input({ unreadSessionIds: ["s1"], sessionInfo: info({ s1: { title: "x" } }) })
    )
    expect(samePetTaskList(a, b)).toBe(true)
    expect(samePetTaskList(a, { ...b, total: 2 })).toBe(false)
    expect(samePetTaskList(null, null)).toBe(true)
    expect(samePetTaskList(a, null)).toBe(false)
  })
})
