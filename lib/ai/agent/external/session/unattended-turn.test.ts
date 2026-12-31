/** @jest-environment jsdom */
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createSession } from "@/lib/db/sessions"
import { externalLink } from "@/lib/chat/engine-session"
import type { HostExternalSession } from "@/lib/background-tasks/host-session-runtime"
import {
  bookExternalTurnUsage,
  externalReplyMessage,
  keepExternalConversation,
} from "./unattended-turn"

it("says in the answer that it waits for a person", () => {
  const reply = { id: "r1", text: "Half", agentId: "codex", startedAt: 1, completedAt: 2 }
  expect(externalReplyMessage(reply)).toMatchObject({
    id: "r1",
    role: "assistant",
    metadata: { run: { providerId: "external" }, externalAgent: { agentId: "codex" } },
  })
  expect(externalReplyMessage(reply).metadata).not.toHaveProperty("run.finishReason")
  expect(externalReplyMessage({ ...reply, needsApproval: true }).metadata).toHaveProperty(
    "run.finishReason"
  )
})

describe("what is kept", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it("goes on in the agent's own conversation, and keeps who may open it", async () => {
    const { id } = await createSession({ title: "Task" })
    await keepExternalConversation(id, "codex", "native-1", "rev-1")
    await keepExternalConversation(id, "codex", "native-2", "rev-2", "native-1")
    const row = (await getDb().sessions.get(id)) as HostExternalSession
    expect(externalLink(row.engineSession)).toMatchObject({
      agentId: "codex",
      nativeId: "native-2",
    })
    expect(row.remoteExternalOwners?.["codex:native-2"]).toMatchObject({ revision: "rev-2" })
  })

  it("books what the turn used on its conversation", async () => {
    const { id } = await createSession({ title: "Task" })
    await bookExternalTurnUsage({
      sessionId: id,
      messageId: "m1",
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      agentId: "codex",
      model: "gpt-x",
      at: 5,
    })
    await expect(getDb().sessionUsage.where("sessionId").equals(id).toArray()).resolves.toEqual([
      expect.objectContaining({ messageId: "m1", model: "gpt-x" }),
    ])
  })
})
