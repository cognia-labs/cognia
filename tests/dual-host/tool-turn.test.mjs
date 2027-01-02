import assert from "node:assert/strict"
import { test } from "node:test"
import {
  TOOL_TURN_MARKER,
  TOOL_TURN_FINAL_TEXT,
  TOOL_TURN_ID,
  TOOL_TURN_INPUT,
  toolTurnResponse,
} from "../real-e2e/scenarios/tool-turn.mjs"

const prompt = { role: "user", content: TOOL_TURN_MARKER }
const tools = [{ name: "Glob" }]
const result = {
  role: "user",
  content: [{ type: "tool_result", tool_use_id: TOOL_TURN_ID, content: "No files found" }],
}
const events = (sse) =>
  sse
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)))

test("first response calls Glob with a confined pattern in JSON and SSE", () => {
  const response = toolTurnResponse({ tools, model: "test-model", messages: [prompt] })
  assert.equal(response.message.model, "test-model")
  assert.equal(response.message.stop_reason, "tool_use")
  assert.deepEqual(response.message.content, [
    {
      type: "tool_use",
      id: TOOL_TURN_ID,
      name: "Glob",
      input: { pattern: "cognia-e2e-tool-turn-*.md" },
    },
  ])
  const wire = events(response.sse)
  assert.deepEqual(
    wire.map((event) => event.type),
    [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]
  )
  assert.equal(wire[1].content_block.name, "Glob")
  assert.deepEqual(
    JSON.parse(
      wire
        .filter((event) => event.delta?.type === "input_json_delta")
        .map((event) => event.delta.partial_json)
        .join("")
    ),
    TOOL_TURN_INPUT
  )
  assert.equal(wire.at(-2).delta.stop_reason, "tool_use")
})

test("a matching tool result ends the turn; a different id does not", () => {
  const response = toolTurnResponse({ tools, messages: [prompt, result] })
  assert.equal(response.message.stop_reason, "end_turn")
  assert.deepEqual(response.message.content, [{ type: "text", text: TOOL_TURN_FINAL_TEXT }])
  assert.equal(events(response.sse)[2].delta.text, TOOL_TURN_FINAL_TEXT)
  const wrongResult = { role: "user", content: [{ type: "tool_result", tool_use_id: "other" }] }
  assert.equal(
    toolTurnResponse({ tools, messages: [prompt, wrongResult] }).message.stop_reason,
    "tool_use"
  )
})

test("failed and stale tool results never complete the current marked turn", () => {
  const failed = { role: "user", content: [{ ...result.content[0], is_error: true }] }
  const response = toolTurnResponse({ tools, messages: [prompt, failed] })
  assert.equal(response.message.stop_reason, "end_turn")
  assert.equal(response.message.content[0].text, "[dual-host] tool turn failed")
  assert.equal(events(response.sse)[2].delta.text, "[dual-host] tool turn failed")
  assert.equal(
    toolTurnResponse({ tools, messages: [prompt, result, prompt] }).message.stop_reason,
    "tool_use"
  )
})

test("an auxiliary call without Glob cannot start a tool turn", () => {
  assert.equal(toolTurnResponse({ messages: [prompt] }), null)
  assert.equal(toolTurnResponse({ messages: [prompt], tools: [] }), null)
  assert.equal(toolTurnResponse({ messages: [prompt], tools: [{ name: "Read" }] }), null)
})

test("marker selection preserves unrelated scenarios and ignores older marked turns", () => {
  assert.equal(toolTurnResponse({ tools, messages: [] }), null)
  assert.equal(
    toolTurnResponse({ tools, messages: [{ role: "assistant", content: TOOL_TURN_MARKER }] }),
    null
  )
  assert.equal(
    toolTurnResponse({
      tools,
      messages: [prompt, result, { role: "user", content: "ordinary prompt" }],
    }),
    null
  )
  assert.ok(
    toolTurnResponse({
      tools,
      messages: [{ role: "user", content: [{ type: "text", text: TOOL_TURN_MARKER }] }],
    })
  )
})
