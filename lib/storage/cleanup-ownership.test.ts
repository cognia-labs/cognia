import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { surfaceBindingKey } from "@/lib/db/surface-binding-key"
import {
  cleanupParentTable,
  cleanupSourceIsAllowed,
  readCleanupRowOwnership,
  tableNeedsRowOwnership,
} from "./cleanup-ownership"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

it("protects native sync sources without session provenance", () => {
  for (const source of ["skills", "memories", "terminalHistory", "mcpServerSummaries"]) {
    expect(cleanupSourceIsAllowed(source, "session-rows")).toBe(false)
    expect(cleanupSourceIsAllowed(source, "local")).toBe(true)
  }
  for (const source of ["sessions", "messages", "sessionState", "sessionUsage"]) {
    expect(cleanupSourceIsAllowed(source, "session-rows")).toBe(true)
    expect(cleanupSourceIsAllowed(source, "host-managed")).toBe(false)
    expect(cleanupSourceIsAllowed(source, "unknown")).toBe(false)
  }
  expect(cleanupSourceIsAllowed("backupHistory", "unknown")).toBe(true)
  // A child row is never offered apart from the parent that shows it.
  expect(cleanupParentTable("skillResources")).toBe("skills")
  expect(cleanupParentTable("mcpServerSummaries")).toBe("mcpServers")
  expect(cleanupParentTable("mcpServers")).toBeUndefined()
})

it("protects persisted mirror cascades and any parent that could delete or reparent them", async () => {
  const db = getDb()
  await db.sessions.bulkPut([
    { id: "local" },
    { id: "host", programmaticCreator: "host-state" },
    {
      id: "attached",
      parentSessionId: "host",
      attachedChild: { parentSessionId: "host", lifecycleOwnerSessionId: "host" },
    },
    { id: "sidechat", surfaceBindingKey: "session:host" },
    { id: "ordinary-local-branch", parentSessionId: "host" },
    { id: "local-parent" },
    { id: "host-child", programmaticCreator: "host-state", parentSessionId: "local-parent" },
    {
      id: "sibling",
      parentSessionId: "local-parent",
      attachedChild: { parentSessionId: "local-parent", lifecycleOwnerSessionId: "local-parent" },
    },
    { id: "delivery", deliverySourceHosts: [{ hostId: "host" }] },
    { id: "existing-bound" },
    { id: "orphan-sidechat", surfaceBindingKey: "session:missing-host" },
    { id: "message-marker" },
  ] as never)
  await db.messages.put({
    id: "host-message",
    sessionId: "message-marker",
    metadata: { hostState: { optimistic: true } },
  } as never)
  await db.hostStateChannels.put({
    channel: "index",
    hostId: "host",
    state: {
      kind: "session-index",
      sessions: [{ sessionId: "existing-bound" }, { sessionId: "missing-host" }],
    },
  } as never)
  await db.chatGoals.put({ id: "host-goal", sessionId: "host" } as never)
  await db.agentPlans.put({ id: "host-plan", sessionId: "host" } as never)
  await db.loops.put({ id: "host-loop", sessionId: "host" } as never)
  await db.executionRuns.bulkPut([
    { id: "host-run", sessionId: "host" },
    { id: "local-run", sessionId: "local" },
  ] as never)
  const ownership = await readCleanupRowOwnership(db)
  for (const id of [
    "host",
    "attached",
    "sidechat",
    "local-parent",
    "host-child",
    "sibling",
    "delivery",
    "existing-bound",
    "orphan-sidechat",
    "message-marker",
  ]) {
    expect(ownership.allows("sessions", { id })).toBe(false)
    expect(ownership.allows("messages", { sessionId: id })).toBe(false)
    expect(ownership.allows("messageMediaRefs", { sessionId: id })).toBe(false)
  }
  for (const id of ["local", "ordinary-local-branch"]) {
    expect(ownership.allows("sessions", { id })).toBe(true)
    expect(ownership.allows("messages", { sessionId: id })).toBe(true)
  }
  expect(ownership.allows("messages", { sessionId: "missing" })).toBe(false)
  expect(
    ownership.allows("messages", {
      sessionId: "local",
      metadata: { hostState: { optimistic: true } },
    })
  ).toBe(false)
  expect(
    ownership.allows("sessionPeerMessages", { senderSessionId: "local", receiverSessionId: "host" })
  ).toBe(false)
  expect(ownership.allows("chatGoalEvents", { goalId: "host-goal" })).toBe(false)
  expect(ownership.allows("agentPlanEvents", { planId: "host-plan" })).toBe(false)
  expect(ownership.allows("loopEvents", { loopId: "host-loop" })).toBe(false)
  expect(ownership.allows("executionRunEvents", { runId: "host-run" })).toBe(false)
  expect(ownership.allows("executionRunBindings", { runId: "host-run" })).toBe(false)
  expect(ownership.allows("executionRunBindings", { runId: "local-run" })).toBe(true)
  expect(ownership.allows("executionRunBindings", { runId: "missing" })).toBe(false)
})

it("skips row-ownership locking for non-session tables and scopes message scans without messages.each", async () => {
  expect(tableNeedsRowOwnership("backupHistory", [{ id: "bh_1", completedAt: 1 }])).toBe(false)
  expect(tableNeedsRowOwnership("connectorAudit", [{ id: "ca_1", at: 1 }])).toBe(false)
  expect(tableNeedsRowOwnership("messages", [{ id: "m1", sessionId: "s1" }])).toBe(true)
  expect(tableNeedsRowOwnership("agentTraces", [{ id: "t1", sessionId: "s1" }])).toBe(true)

  const db = getDb()
  await db.sessions.bulkPut([{ id: "local" }, { id: "other" }] as never)
  await db.messages.bulkPut([
    { id: "m-local", sessionId: "local", parts: [] },
    { id: "m-other", sessionId: "other", parts: [], metadata: { hostState: { optimistic: true } } },
  ] as never)
  const eachSpy = jest.spyOn(db.messages, "each")
  try {
    const scoped = await readCleanupRowOwnership(db, {
      candidates: { table: "sessions", rows: [{ id: "local" }] },
    })
    expect(eachSpy).not.toHaveBeenCalled()
    expect(scoped.allows("sessions", { id: "local" })).toBe(true)

    const full = await readCleanupRowOwnership(db)
    expect(eachSpy).not.toHaveBeenCalled()
    expect(full.allows("sessions", { id: "other" })).toBe(false)
    expect(full.allows("sessions", { id: "local" })).toBe(true)
  } finally {
    eachSpy.mockRestore()
  }
})

it("checks the last page of a long session before allowing its removal", async () => {
  const db = getDb()
  await db.sessions.put({ id: "large" } as never)
  await db.messages.bulkPut(
    Array.from({ length: 501 }, (_, i) => ({
      sessionId: "large",
      id: String(1000 + i),
      parts: [],
      metadata: i === 500 ? { hostState: { optimistic: true } } : undefined,
    })) as never
  )
  const read = jest.spyOn(db.messages, "bulkGet")
  try {
    const scoped = await readCleanupRowOwnership(db, {
      candidates: { table: "sessions", rows: [{ id: "large" }] },
    })
    expect(scoped.allows("sessions", { id: "large" })).toBe(false)
    expect(read.mock.calls.map(([keys]) => keys.length)).toEqual([500, 1])
  } finally {
    read.mockRestore()
  }
})

it("finds a protected session's side chat by the data layer's persisted binding key", async () => {
  const db = getDb()
  // An id the key encodes: a second derivation that skipped the encoding would
  // miss this side chat and let cleanup delete it from under the Host mirror.
  const hostId = "host mirror/1"
  await db.sessions.bulkPut([
    { id: hostId, programmaticCreator: "host-state" },
    {
      id: "bound-aside",
      surfaceBindingKey: surfaceBindingKey({ kind: "session", sessionId: hostId }),
    },
    { id: "unencoded-aside", surfaceBindingKey: `session:${hostId}` },
  ] as never)
  const ownership = await readCleanupRowOwnership(db)
  expect(ownership.allows("sessions", { id: hostId })).toBe(false)
  expect(ownership.allows("sessions", { id: "bound-aside" })).toBe(false)
  expect(ownership.allows("sessions", { id: "unencoded-aside" })).toBe(true)
})

describe("ownership for one page of candidates", () => {
  async function seedLineages() {
    const db = getDb()
    await db.sessions.bulkPut([
      { id: "local" },
      { id: "host", programmaticCreator: "host-state" },
      { id: "local-parent" },
      { id: "host-child", programmaticCreator: "host-state", parentSessionId: "local-parent" },
      { id: "aside", surfaceBindingKey: "session:host" },
      ...Array.from({ length: 20 }, (_, i) => ({ id: `unrelated-${i}` })),
    ] as never)
    await db.sessionPeerMessages.bulkPut([
      { id: "p-host", senderSessionId: "local", receiverSessionId: "host" },
      { id: "p-local", senderSessionId: "local", receiverSessionId: "unrelated-0" },
    ] as never)
    await db.chatGoals.bulkPut([
      { id: "g-host", sessionId: "host" },
      { id: "g-local", sessionId: "local" },
    ] as never)
    await db.executionRuns.put({ id: "r-local", sessionId: "local" } as never)
    return db
  }

  it("answers like a full read without loading unrelated conversations", async () => {
    const db = await seedLineages()
    const whole = [db.sessions, db.chatGoals, db.agentPlans, db.loops, db.executionRuns].map(
      (table) => jest.spyOn(table, "toArray")
    )
    try {
      const pages: Array<[string, Array<Record<string, unknown>>]> = [
        ["sessions", ["local", "local-parent", "aside"].map((id) => ({ id }))],
        ["sessionPeerMessages", (await db.sessionPeerMessages.toArray()) as never],
        ["chatGoalEvents", [{ goalId: "g-host" }, { goalId: "g-local" }, { goalId: "gone" }]],
        ["executionRunBindings", [{ runId: "r-local" }, { runId: "gone" }]],
        ["messages", [{ sessionId: "local" }, { sessionId: "missing" }]],
      ]
      const scoped: boolean[][] = []
      for (const [table, rows] of pages) {
        const ownership = await readCleanupRowOwnership(db, { candidates: { table, rows } })
        scoped.push(rows.map((row) => ownership.allows(table, row)))
      }
      for (const read of whole) expect(read).not.toHaveBeenCalled()
      const full = await readCleanupRowOwnership(db)
      expect(scoped).toEqual(
        pages.map(([table, rows]) => rows.map((row) => full.allows(table, row)))
      )
      expect(scoped[0]).toEqual([true, false, false])
      expect(scoped[1]).toEqual([false, true])
    } finally {
      for (const read of whole) read.mockRestore()
    }
  })

  it("refuses a row that links outside the conversations it read", async () => {
    const db = await seedLineages()
    const ownership = await readCleanupRowOwnership(db, {
      candidates: { table: "sessions", rows: [{ id: "unrelated-1" }] },
    })
    expect(ownership.allows("chatDrafts", { sessionId: "unrelated-1" })).toBe(true)
    expect(ownership.allows("chatDrafts", { sessionId: "host" })).toBe(false)
    expect(ownership.allows("sessions", { id: "unrelated-2" })).toBe(false)
  })

  it("re-reads a conversation's messages only after a newer one arrives", async () => {
    const db = getDb()
    await db.sessions.put({ id: "s" } as never)
    await db.messages.bulkPut([
      { id: "m1", sessionId: "s", createdAt: 1, parts: [] },
      { id: "m2", sessionId: "s", createdAt: 2, parts: [] },
    ] as never)
    const bodies = jest.spyOn(db.messages, "bulkGet")
    try {
      const messageScans = new Map()
      const read = () =>
        readCleanupRowOwnership(db, {
          candidates: { table: "messages", rows: [{ sessionId: "s" }] },
          messageScans,
        })
      expect((await read()).allows("messages", { sessionId: "s" })).toBe(true)
      await db.messages.delete("m1")
      expect((await read()).allows("messages", { sessionId: "s" })).toBe(true)
      expect(bodies).toHaveBeenCalledTimes(1)
      await db.messages.put({
        id: "m3",
        sessionId: "s",
        createdAt: 3,
        parts: [],
        metadata: { hostState: { optimistic: true } },
      } as never)
      expect((await read()).allows("messages", { sessionId: "s" })).toBe(false)
      expect(bodies).toHaveBeenCalledTimes(2)
    } finally {
      bodies.mockRestore()
    }
  })
})
