/** @jest-environment jsdom */
import {
  deleteBrowserAgentBindings,
  listBrowserAgentBindings,
  putBrowserAgentBinding,
} from "./browser-agent-bindings"
import { clearBrowserSubmissions, putBrowserSubmission } from "./browser-submissions"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().browserAgentBindings.clear()
  await getDb().browserSubmissions.clear()
})
afterAll(dbFixture.dispose)

describe("browser agent bindings", () => {
  it("keeps one binding per conversation, rebinding keeps the first createdAt", async () => {
    await putBrowserAgentBinding({ sessionId: "s1", deviceId: "browser-a", tabId: 7 }, 1_000)
    await putBrowserAgentBinding({ sessionId: "s2", deviceId: "browser-a" }, 2_000)
    await putBrowserAgentBinding({ sessionId: "s1", deviceId: "browser-b" }, 3_000)
    expect(await listBrowserAgentBindings()).toEqual([
      { sessionId: "s1", deviceId: "browser-b", createdAt: 1_000, updatedAt: 3_000 },
      { sessionId: "s2", deviceId: "browser-a", createdAt: 2_000, updatedAt: 2_000 },
    ])
  })

  // B09: the binding is not history. Clearing a browser's submission history
  // (or its retention) leaves the conversation bound.
  it("survives clearing the submission history it was made from", async () => {
    await putBrowserSubmission(
      {
        submissionId: "sub-1",
        deviceId: "browser-a",
        sessionId: "s1",
        title: "t",
        sourceHost: "example.com",
        targetId: "browser-agent:new",
        captureMode: "selection",
        contentBytes: 1,
        truncated: false,
        status: "queued",
        submittedAt: 1_000,
        updatedAt: 1_000,
      },
      { now: 1_000, liveIds: async () => new Set() }
    )
    await putBrowserAgentBinding({ sessionId: "s1", deviceId: "browser-a", tabId: 7 }, 1_000)
    await clearBrowserSubmissions("browser-a")
    expect(await listBrowserAgentBindings()).toEqual([
      { sessionId: "s1", deviceId: "browser-a", tabId: 7, createdAt: 1_000, updatedAt: 1_000 },
    ])
  })

  it("forgets only the named conversations and says how many went", async () => {
    await putBrowserAgentBinding({ sessionId: "s1", deviceId: "browser-a" }, 1_000)
    await putBrowserAgentBinding({ sessionId: "s2", deviceId: "browser-a" }, 2_000)
    expect(await deleteBrowserAgentBindings([])).toBe(0)
    expect(await deleteBrowserAgentBindings(["s1", "gone"])).toBe(1)
    expect((await listBrowserAgentBindings()).map((row) => row.sessionId)).toEqual(["s2"])
  })
})
