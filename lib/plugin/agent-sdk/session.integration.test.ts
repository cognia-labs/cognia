/** Agent sessions against the real message and session tables; only the model is faked. */
import { createPluginAgentSession, resumePluginAgentSession } from "./session"
import * as messagesDb from "@/lib/db/messages"
import * as sessionsDb from "@/lib/db/sessions"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

const mockTurn = jest.fn()
jest.mock("@/lib/ai/agent/execution/agent-execution-service", () => ({
  __esModule: true,
  executeAgentTurnFromRenderer: (...args: unknown[]) => mockTurn(...args),
}))
jest.mock("@/lib/db/messages", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/db/messages"),
}))
jest.mock("@/lib/db/sessions", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/db/sessions"),
}))

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  mockTurn.mockReset().mockImplementation(async (prompt: string) => answer(`re: ${prompt}`))
})
afterEach(() => jest.restoreAllMocks())
afterAll(fixture.dispose)

const answer = (text: string, totalTokens = 0) => ({
  text,
  channel: "text",
  toolsAvailable: false,
  ...(totalTokens ? { usage: { inputTokens: 0, outputTokens: totalTokens, totalTokens } } : {}),
})
const contents = async (session: { history: () => Promise<{ content: string }[]> }) =>
  (await session.history()).map(({ content }) => content)

it("keeps every turn of sends that overlap, and what was written meanwhile (A01)", async () => {
  const session = await createPluginAgentSession()
  const other = await resumePluginAgentSession(session.id)
  const finish: Record<string, () => void> = {}
  mockTurn.mockImplementation(
    (prompt: string) =>
      new Promise((resolve) => {
        finish[prompt] = () => resolve(answer(`re: ${prompt}`))
      })
  )
  const sends = [session.send("one"), other.send("two")]
  while (!finish.one || !finish.two) await new Promise((resolve) => setTimeout(resolve, 5))
  await messagesDb.commitMessageDelta(session.id, {
    upserts: [{ id: "person", role: "user", parts: [{ type: "text", text: "from the person" }] }],
  })
  finish.two()
  finish.one()
  for (const sent of await Promise.all(sends)) expect(sent).not.toHaveProperty("historyError")

  const history = await contents(session)
  expect(history).toHaveLength(5)
  expect(history[0]).toBe("from the person")
  for (const prompt of ["one", "two"]) {
    const at = history.indexOf(prompt)
    expect(history[at + 1]).toBe(`re: ${prompt}`)
  }
  expect((await getDb().sessions.get(session.id))?.lastMessagePreview).toBe(history.at(-1))
})

it("says a turn was not saved, then saves it without running it again (A02)", async () => {
  const session = await createPluginAgentSession({ maxTokens: 100 })
  mockTurn.mockResolvedValue(answer("reply", 10))
  const commit = jest.spyOn(messagesDb, "commitMessageDelta")
  commit.mockRejectedValue(new Error("disk full"))

  await expect(session.send("ask")).resolves.toMatchObject({
    text: "reply",
    historyError: "disk full",
  })
  // Nothing new is paid for while the last turn has no place to go.
  await expect(session.send("more")).rejects.toThrow("disk full")
  await expect(session.history()).rejects.toThrow("disk full")
  expect(mockTurn).toHaveBeenCalledTimes(1)

  commit.mockRestore()
  await expect(contents(session)).resolves.toEqual(["ask", "reply"])
  expect(mockTurn).toHaveBeenCalledTimes(1)
  // The tokens were counted on the first attempt, and only once.
  expect((await getDb().sessions.get(session.id))?.agentBudget?.usedTokens).toBe(10)
})

it("reports a delete that failed, and can be asked again (A03)", async () => {
  const session = await createPluginAgentSession()
  await session.send("ask")
  jest.spyOn(sessionsDb, "deleteSession").mockRejectedValueOnce(new Error("database closed"))
  await expect(session.end()).rejects.toThrow("database closed")
  expect(await getDb().sessions.get(session.id)).toBeDefined()

  await session.end()
  expect(await getDb().sessions.get(session.id)).toBeUndefined()
  expect(await getDb().messages.where("sessionId").equals(session.id).count()).toBe(0)
  await expect(session.end()).resolves.toBeUndefined()

  mockTurn.mockClear()
  await expect(session.send("after the end")).rejects.toMatchObject({ name: "NotFoundError" })
  expect(mockTurn).not.toHaveBeenCalled()
})

it("does not bring back a session that ended while the model answered", async () => {
  const session = await createPluginAgentSession()
  mockTurn.mockImplementation(async () => {
    await session.end()
    return answer("too late")
  })
  await expect(session.send("ask")).resolves.toMatchObject({
    text: "too late",
    historyError: expect.stringContaining("no longer exists"),
  })
  expect(await getDb().messages.where("sessionId").equals(session.id).count()).toBe(0)
})

it("counts every handle against one token budget, resumed ones included (A04)", async () => {
  mockTurn.mockResolvedValue(answer("reply", 10))
  const session = await createPluginAgentSession({ maxTokens: 20 })
  await session.send("first")
  const resumed = await resumePluginAgentSession(session.id)
  await resumed.send("second")
  for (const handle of [session, resumed, await resumePluginAgentSession(session.id)]) {
    await expect(handle.send("third")).rejects.toMatchObject({
      name: "PluginBudgetExceededError",
      status: { usedTokens: 20, maxTokens: 20, exhausted: true },
    })
  }
  expect(mockTurn).toHaveBeenCalledTimes(2)
})
