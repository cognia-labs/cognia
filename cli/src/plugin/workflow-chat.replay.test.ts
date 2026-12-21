/** @jest-environment node */
import { createSession } from "@/lib/db/sessions"
import { listMessages, persistMessages } from "@/lib/db/messages"
import { __resetDbForTesting } from "@/lib/db/schema"
import { installNodeIndexedDb } from "@/lib/headless/node-indexeddb"
import type { ClaudeEvent } from "@cognia/agent-config-types"

import { installCliSidecarTransport } from "../runtime/shared-sidecar"
import { createWorkflowChat } from "./workflow-chat"

// node Jest runs CommonJS. The CLI loads the actual ESM translator.
jest.mock("next-intl", () => ({ createTranslator: () => (key: string) => key }))

afterEach(__resetDbForTesting)

it("reduces tool calls and results on the Host and reloads the durable transcript after disconnect", async () => {
  await installNodeIndexedDb()
  installCliSidecarTransport()
  const { id } = await createSession({ title: "Workflow" })
  const user = { id: "q", role: "user" as const, parts: [{ type: "text" as const, text: "Read" }] }
  await persistMessages(id, [user])
  const context = await createWorkflowChat(id)
  const { chat } = context
  const frame = (type: "user" | "assistant", mid: string, content: unknown[]) =>
    chat.enqueueClaudeEvent({
      type: "event",
      sessionId: id,
      event: {
        type,
        session_id: id,
        parent_tool_use_id: null,
        uuid: crypto.randomUUID(),
        message: { type: "message", role: type, id: mid, content },
      },
    } as ClaudeEvent)
  try {
    await frame("assistant", "call", [
      { type: "tool_use", id: "t1", name: "wf_read_graph", input: { workflowId: "flow" } },
    ])
    await frame("user", "tool", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }])
    await frame("assistant", "answer", [{ type: "text", text: "Answer" }])
    await chat.enqueueClaudeEvent({ type: "session_ended", sessionId: id } as ClaudeEvent)
    const state = chat.store.getState().sessions[id]
    expect(state.status).toBe("idle")
    expect(state.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
    ])
    expect(state.messages[1].parts[0]).toMatchObject({
      type: "tool-wf_read_graph",
      state: "output-available",
      toolCallId: "t1",
      output: "ok",
    })
    expect(state.messages[2].parts[0]).toMatchObject({ type: "text", text: "Answer" })
  } finally {
    await context.dispose()
  }
  const persisted = await listMessages(id)
  expect(persisted).toHaveLength(3)
  chat.store.getState().clear()
  const reopened = await createWorkflowChat(id)
  try {
    expect(reopened.chat.store.getState().sessions[id].messages).toEqual(persisted)
  } finally {
    await reopened.dispose()
  }
}, 30000)
