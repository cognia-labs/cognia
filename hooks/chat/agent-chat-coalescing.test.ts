/** @jest-environment jsdom */

import { waitFor } from "@testing-library/react"
import type { UIMessage } from "ai"

import { createSession } from "@/lib/db/sessions"
import { listMessages, persistMessages } from "@/lib/db/messages"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { useChatStore } from "@/stores/chat"
import { createAgentChatCoalescing } from "./agent-chat-coalescing"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const question: UIMessage = {
  id: "q",
  role: "user",
  parts: [{ type: "text", text: "hi" }],
  metadata: { createdAt: 1 },
}
const reply = (text: string): UIMessage => ({
  id: "a",
  role: "assistant",
  parts: [{ type: "text", text }],
  metadata: { createdAt: 2 },
})

it("commits the newest text once a frame and checkpoints it to the message table", async () => {
  const { id } = await createSession({ title: "Streamed" })
  await persistMessages(id, [question])
  useChatStore.getState().setActiveSession(id)
  useChatStore.getState().replaceSessionMessages(id, [question])
  const shown: string[] = []
  const unsubscribe = useChatStore.subscribe((state) => {
    const part = state.sessions[id]?.messages.at(-1)?.parts[0]
    if (part?.type === "text" && shown.at(-1) !== part.text) shown.push(part.text)
  })

  const registry = createAgentChatCoalescing(0)
  try {
    for (const text of ["a", "ab", "abc"]) registry.get(id).commit.call([question, reply(text)])
    expect(shown).toEqual([])
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(shown).toEqual(["abc"])

    registry.get(id).persist.call([question, reply("abc")])
    await waitFor(async () =>
      expect((await listMessages(id)).map((message) => message.id)).toEqual(["q", "a"])
    )
  } finally {
    unsubscribe()
    registry.clear()
    useChatStore.getState().clear()
  }
})
