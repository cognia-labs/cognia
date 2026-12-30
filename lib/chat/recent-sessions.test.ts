jest.mock("dexie", () => {
  // Align Dexie's async-zone probe with Jest's callback Promise realm while
  // retaining real WebCrypto and real IndexedDB transactions.
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  const probe = jest
    .spyOn(crypto.subtle, "digest")
    .mockImplementation((...args) => Promise.resolve(digest(...args)))
  try {
    return jest.requireActual("dexie")
  } finally {
    probe.mockRestore()
  }
})
import type { ChatSession } from "@cognia/agent-config-types"

import { listRecentSessions } from "./recent-sessions"
import { getDb } from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"

function session(id: string, updatedAt: number, over: Partial<ChatSession> = {}): ChatSession {
  return { id, title: id, kind: "direct", createdAt: 1, updatedAt, ...over } as ChatSession
}

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().sessions.clear()
})
afterAll(dbFixture.dispose)

const ids = async (limit: number) => (await listRecentSessions(limit)).map((s) => s.id)

test("lists the latest worked-in conversations of every workspace, capped", async () => {
  await getDb().sessions.bulkPut([
    session("oldest", 1),
    session("elsewhere", 4, { projectId: "p2" }),
    session("newest", 9, { projectId: "p1" }),
    session("middle", 6),
  ])
  expect(await ids(3)).toEqual(["newest", "middle", "elsewhere"])
})

test("leaves out archived and embedded ones without shortening the list", async () => {
  await getDb().sessions.bulkPut([
    session("archived", 9, { archivedAt: 9 }),
    session("embedded", 8, { kind: "resource-workbench", visibility: "embedded" }),
    session("one", 7),
    session("two", 6),
  ])
  expect(await ids(2)).toEqual(["one", "two"])
})
