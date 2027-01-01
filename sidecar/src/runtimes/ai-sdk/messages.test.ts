import { test } from "node:test"
import assert from "node:assert/strict"
import {
  errorToMessage,
  isContextOverflowError,
  terminalErrorMessage,
  toolOutputHasImage,
} from "./messages.ts"

test("structured provider failures reveal only their code in the error message", () => {
  assert.equal(
    terminalErrorMessage({
      message: "private upstream response",
      responseBody: JSON.stringify({
        error: { code: "upstream_refused", resetAt: 123, secret: "private" },
      }),
    }),
    "upstream_refused"
  )
  assert.equal(errorToMessage(new Error("ordinary failure")), "ordinary failure")
  assert.equal(
    errorToMessage({
      message: "context window exceeded",
      responseBody: JSON.stringify({ error: { code: "invalid_request_error" } }),
    }),
    "context window exceeded"
  )
})

test("a refusal for size is told apart from a throttled or unauthorised request", () => {
  const refusal = (statusCode: number | undefined, message: string, code?: string) =>
    isContextOverflowError(
      Object.assign(new Error(message), {
        ...(statusCode === undefined ? {} : { statusCode }),
        ...(code ? { responseBody: JSON.stringify({ error: { code } }) } : {}),
      })
    )
  assert.equal(refusal(400, "prompt is too long: 224864 tokens > 200000 maximum"), true)
  assert.equal(refusal(400, "Bad Request", "context_length_exceeded"), true)
  assert.equal(refusal(undefined, "maximum context length is 32768 tokens"), true)
  // Bedrock words its throttling the same way as an overflow.
  assert.equal(refusal(429, "Too many tokens, please wait before trying again."), false)
  assert.equal(refusal(401, "context window access denied"), false)
  assert.equal(refusal(503, "context limit service unavailable"), false)
  assert.equal(refusal(400, "invalid tool schema"), false)
})

test("an image is seen through the envelope a deferred tool's result travels in", () => {
  const wrap = (output: unknown) => ({
    __cogniaDeferredProxyResult: true,
    targetToolName: "mcp__cam__shot",
    output,
  })
  const text = { type: "text", text: "Captured." }
  const raw = { content: [text, { type: "image", data: "QUJD", mimeType: "image/png" }] }
  const mapped = {
    type: "content",
    value: [{ type: "file", mediaType: "image/png", data: { type: "data", data: "QUJD" } }],
  }
  for (const output of [raw, mapped]) {
    assert.equal(toolOutputHasImage(output), true)
    assert.equal(toolOutputHasImage(wrap(output)), true)
  }
  for (const output of ["Captured.", null, { content: [text] }])
    assert.equal(toolOutputHasImage(wrap(output)), false)
})
