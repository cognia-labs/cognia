import type { ExternalAgentEvent } from "@cognia/plugin-contract/types/agent/external-agent"

import { agentTurnId, agentTurnInputId, isAgentTurnInput, withAgentTurnInput } from "./agent-turn"

const at = new Date("2026-12-30T10:00:00.123Z")
const start = { type: "session_start", sessionId: "native-1", timestamp: at } as ExternalAgentEvent

const input = (block: object, over: object = {}) => {
  const event = {
    type: "content_block_start",
    role: "user",
    block,
    sessionId: "native-1",
    timestamp: at,
    ...over,
  } as unknown as ExternalAgentEvent
  if (!isAgentTurnInput(event)) throw new Error("not an input")
  return event
}

it("names a turn alike on the Host and on a page that got its event as JSON", () => {
  const onPage = JSON.parse(JSON.stringify(start)) as ExternalAgentEvent
  expect(agentTurnId(onPage)).toBe(agentTurnId(start))
  expect(agentTurnId({ ...start, timestamp: new Date(at.getTime() + 1) })).not.toBe(
    agentTurnId(start)
  )
  expect(agentTurnId({ ...start, sessionId: "native-2" })).not.toBe(agentTurnId(start))
})

it("gathers what the agent was given into one message that no person typed", () => {
  const first = withAgentTurnInput(undefined, "turn", input({ type: "text", text: "Job done" }))
  const both = withAgentTurnInput(
    first,
    "turn",
    input({ type: "image", mimeType: "image/png", data: "aGk=" })
  )
  expect(both).toEqual({
    id: "external-user:turn",
    role: "user",
    parts: [
      { type: "text", text: "Job done" },
      { type: "file", mediaType: "image/png", url: "data:image/png;base64,aGk=" },
    ],
    metadata: { automatedTurn: expect.anything() },
  })
})

it("uses the agent's own id for the message where it has one", () => {
  const named = input({ type: "text", text: "x" }, { messageId: "m1" })
  expect(agentTurnInputId("turn", named)).toBe("m1")
  expect(withAgentTurnInput(undefined, "turn", named)?.id).toBe("m1")
})

it("leaves out a block that cannot be shown", () => {
  expect(withAgentTurnInput(undefined, "turn", input({ type: "resource_link" }))).toBeUndefined()
})
