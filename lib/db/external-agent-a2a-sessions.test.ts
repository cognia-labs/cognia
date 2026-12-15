/** @jest-environment jsdom */

import { setupDbTestFixture } from "./test-fixture"

import { getDb } from "./schema"
import {
  A2A_SESSION_RETENTION_DAYS,
  deleteA2aSession,
  getA2aSession,
  putA2aSession,
  type A2aSessionRow,
} from "./external-agent-a2a-sessions"

const DAY = 24 * 60 * 60_000
const NOW = Date.UTC(2026, 11, 4)

function row(overrides: Partial<A2aSessionRow> = {}): A2aSessionRow {
  return {
    sessionId: "session-1",
    agentId: "agent-1",
    endpointKey: "key",
    contextId: "ctx-1",
    taskId: "task-1",
    createdAt: NOW - DAY,
    updatedAt: NOW,
    ...overrides,
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

describe("external-agent A2A sessions", () => {
  it("keeps a session's context and task by session id", async () => {
    await putA2aSession(row(), NOW)
    expect(await getA2aSession("session-1", NOW)).toEqual(row())

    await putA2aSession(row({ taskId: undefined, updatedAt: NOW + 1 }), NOW + 1)
    const updated = await getA2aSession("session-1", NOW + 1)
    expect(updated).toMatchObject({ contextId: "ctx-1", updatedAt: NOW + 1 })
    expect(updated?.taskId).toBeUndefined()
    expect(await getA2aSession("session-2", NOW)).toBeUndefined()
  })

  it("ignores a row past retention and deletes expired rows on the next write", async () => {
    const expiry = A2A_SESSION_RETENTION_DAYS * DAY
    await putA2aSession(row({ sessionId: "old", updatedAt: NOW - expiry }), NOW - expiry)
    await putA2aSession(row({ sessionId: "kept", updatedAt: NOW - expiry + 1 }), NOW - expiry)

    expect(await getA2aSession("old", NOW)).toBeUndefined()
    expect(await getA2aSession("kept", NOW)).toBeDefined()
    expect(await getDb().externalAgentA2aSessions.get("old")).toBeDefined()

    await putA2aSession(row({ sessionId: "new" }), NOW)
    expect(await getDb().externalAgentA2aSessions.get("old")).toBeUndefined()
    expect(await getDb().externalAgentA2aSessions.get("kept")).toBeDefined()
  })

  it("deletes one session", async () => {
    await putA2aSession(row(), NOW)
    await putA2aSession(row({ sessionId: "session-2" }), NOW)
    await deleteA2aSession("session-1")
    expect(await getA2aSession("session-1", NOW)).toBeUndefined()
    expect(await getA2aSession("session-2", NOW)).toBeDefined()
  })
})
